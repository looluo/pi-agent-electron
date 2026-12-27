import fs from "fs";
import path from "path";
import {
  allowFileRoot,
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
} from "@/lib/file-access";
import { checkLinkedDirectoryApproval, withOutsideLinkTargets } from "@/lib/linked-directory";
import { hasParentDirectorySegment } from "@/lib/path-security";
import { FILE_WATCH_HEARTBEAT_MS } from "@/lib/file-version";
import {
  DOCX_PREVIEW_MAX_BYTES,
  HTML_PREVIEW_MAX_BYTES,
  IMAGE_PREVIEW_MAX_BYTES,
  documentPreviewKind,
  getAudioMime,
  getVideoMime,
  getDocumentMime,
  getFileExt,
  getImageMime,
  getWebAssetMime,
} from "@/lib/file-types";
import { resolveDirentIsDirectory } from "@/lib/file-dirent";
import { isFilePathReferencedBySession } from "@/lib/session-file-references";
import { filePathFromApiSegments, samePath } from "@/lib/paths";
import { readTextPreviewChunk } from "@/lib/text-preview";
import { EXT_TO_LANGUAGE } from "@/lib/file-languages";
import { resolveEditableFile } from "@/lib/text-edit-write";
import { streamFile } from "@/lib/file-stream-response";
import {
  grantHtmlPreview,
  htmlPreviewCharset,
  htmlPreviewPage,
  htmlPreviewRoot,
  htmlPreviewUrl,
  lookupHtmlPreview,
  resolveHtmlPreviewFile,
} from "@/lib/html-preview";
import { HTML_PREVIEW_SANDBOX } from "@/lib/html-preview-sandbox";
import { compareFileNames } from "@/lib/search-tree";

/**
 * Port of app/api/files/[...path] (GET) and app/api/html-preview/[token]/[...path],
 * serving through the in-process `pifile://` protocol (spec ADR-0003: no
 * listening port). The route bodies are preserved; the protocol handler and
 * the watch channel call into them.
 */

const IGNORED_NAMES = new Set([
  "node_modules", ".git", ".next", "dist", "build", "__pycache__",
  ".turbo", ".cache", "coverage", ".pytest_cache", ".mypy_cache",
  "target", "vendor", ".DS_Store", ".git",
]);

const IGNORED_SUFFIXES = [".pyc"];

function getLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === ".env" || base.startsWith(".env.")) return "bash";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const ext = base.split(".").pop() ?? "";
  return EXT_TO_LANGUAGE[ext] ?? "text";
}

export function filePathFromSegments(segments: string[]): string {
  // Upstream 0c525c8: bare Windows drive roots (e.g. `C:`) must resolve to
  // `C:/` or the route misreads them as relative POSIX paths.
  return filePathFromApiSegments(segments);
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", ...headers },
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapDocxPreviewHtml(bodyHtml: string, fileName: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; min-height: 100%; background: #eef1f5; color: #171717; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 28px; }
  main {
    box-sizing: border-box;
    max-width: 840px;
    min-height: calc(100vh - 56px);
    margin: 0 auto;
    padding: 56px 64px;
    background: #fff;
    box-shadow: 0 8px 28px rgba(15, 23, 42, 0.14);
  }
  .file-title {
    margin: 0 0 28px;
    padding-bottom: 10px;
    border-bottom: 1px solid #e5e7eb;
    color: #6b7280;
    font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    word-break: break-word;
  }
  h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.1em 0 0.45em; color: #111827; }
  p { margin: 0.65em 0; line-height: 1.7; }
  table { border-collapse: collapse; max-width: 100%; margin: 1em 0; }
  th, td { border: 1px solid #d1d5db; padding: 6px 9px; vertical-align: top; }
  img { max-width: 100%; height: auto; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  a { color: #2563eb; }
  @media (max-width: 720px) {
    body { padding: 0; background: #fff; }
    main { min-height: 100vh; padding: 28px 22px; box-shadow: none; }
  }
</style>
</head>
<body>
<main>
<div class="file-title">${escapeHtml(fileName)}</div>
${bodyHtml}
</main>
</body>
</html>`;
}

/** GET core, shared by the pifile protocol handler. Mirrors the route. */
/** Port of POST /api/files/<path>?type=allow-link (upstream 687af27): the
 *  operator explicitly widens the browsable roots to a directory link's
 *  target — the same grant cwd-validate gives any chosen directory, in
 *  memory only. Rides the pifile:// protocol instead of a route. */
export async function handleFilesAllowLink(
  filePath: string,
  contentType: string | null,
  body: unknown,
): Promise<Response> {
  try {
    if (!contentType?.toLowerCase().includes("application/json")) {
      return json({ error: "Content-Type must be application/json" }, 415);
    }
    const target = (body as { target?: unknown } | null)?.target;
    if (typeof target !== "string" || !target) {
      return json({ error: "target must be the link target shown in the listing" }, 400);
    }
    if (hasParentDirectorySegment(filePath)) {
      return json({ error: "Access denied" }, 403);
    }
    const approval = checkLinkedDirectoryApproval(filePath, target, await getAllowedFileRoots());
    if (!approval.ok) {
      return json({ error: approval.error }, approval.status);
    }
    if (!approval.alreadyAllowed) allowFileRoot(approval.target);
    return json({ path: approval.target });
  } catch (error) {
    return json({ error: String(error) }, 500);
  }
}

function isEditableFile(filePath: string, allowedRoots: Set<string>): boolean {
  try {
    resolveEditableFile(filePath, allowedRoots);
    return true;
  } catch {
    return false;
  }
}

export async function handleFilesGet(
  filePath: string,
  rawType: string,
  sessionId: string | null,
  rangeHeader: string | null,
  rawOffset: string | null = null,
): Promise<Response> {
  try {
    const type = rawType || "list";
    if (![
      "list",
      "read",
      "download",
      "meta",
      "preview",
      "watch",
      "html-preview",
      "allow-link",
    ].includes(type)) {
      return json({ error: "Invalid file request type" }, 400);
    }

    // Authorization collapses `..` lexically, but the filesystem applies it
    // after following links, so `link/../x` names a file beside the link's
    // target, outside the roots. URL parsing already drops real `..` segments;
    // only an encoded slash inside a segment still carries one here. The
    // existing-path check refuses them too, but a file referenced by the
    // session skips that check.
    if (hasParentDirectorySegment(filePath)) {
      return json({ error: "Access denied" }, 403);
    }

    const allowedRoots = await getAllowedFileRoots();
    const allowedByRoot = isFilePathAllowed(filePath, allowedRoots);
    const allowedBySessionReference =
      !allowedByRoot &&
      type !== "list" &&
      await isFilePathReferencedBySession(filePath, sessionId);
    if (!allowedByRoot && !allowedBySessionReference) {
      return json({ error: "Access denied" }, 403);
    }

    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(filePath);
    } catch {
      if (type !== "watch") {
        return json({ error: "Not found" }, 404);
      }
    }

    const existingAuthorizationPath = stat ? filePath : path.dirname(filePath);
    if (
      !allowedBySessionReference
      && !isExistingFilePathAllowed(existingAuthorizationPath, allowedRoots)
    ) {
      return json({ error: "Access denied" }, 403);
    }

    if (type === "html-preview") {
      // A grant reads the file's folder tree, so a file reachable only because
      // a session named it gets none: the viewer previews it on its own.
      if (allowedBySessionReference) {
        return json({ error: "Access denied" }, 403);
      }
      if (!stat?.isFile() || getLanguage(filePath) !== "html") {
        return json({ error: "Not an HTML file" }, 400);
      }
      const realFile = fs.realpathSync(filePath);
      const root = htmlPreviewRoot(realFile, allowedRoots);
      if (!root) return json({ error: "Access denied" }, 403);
      const token = grantHtmlPreview(root, path.dirname(realFile));
      return json({ url: htmlPreviewUrl(token, root, realFile) }, 200, { "Cache-Control": "no-store" });
    }

    if (type === "read") {
      if (!stat?.isFile()) return json({ error: "Not a file" }, 400);
      const imageMime = getImageMime(filePath);
      if (imageMime) {
        if (stat.size > IMAGE_PREVIEW_MAX_BYTES) {
          return json({ error: "Image too large (>10MB)" }, 413);
        }
        return streamFile(filePath, stat, imageMime, rangeHeader);
      }
      const audioMime = getAudioMime(filePath);
      if (audioMime) {
        return streamFile(filePath, stat, audioMime, rangeHeader);
      }
      const videoMime = getVideoMime(filePath);
      if (videoMime) {
        return streamFile(filePath, stat, videoMime, rangeHeader);
      }
      const documentMime = getDocumentMime(filePath);
      if (documentMime) {
        return streamFile(filePath, stat, documentMime, rangeHeader);
      }
      const rawOffsetValue = rawOffset;
      if (rawOffsetValue !== null && !/^\d+$/.test(rawOffsetValue)) {
        return json({ error: "Invalid text preview offset" }, 400);
      }
      const offset = Number(rawOffsetValue ?? 0);
      if (!Number.isSafeInteger(offset) || offset > stat.size) {
        return json({ error: "Invalid text preview offset" }, 400);
      }
      const chunk = readTextPreviewChunk(filePath, stat.size, offset);
      const language = getLanguage(filePath);
      // Editing goes through the explorer's write checks: a file only a
      // session referenced, a link, or one inside .git is shown but not edited.
      if (chunk.edit?.editable && !isEditableFile(filePath, allowedRoots)) {
        chunk.edit = { editable: false, reason: "access" };
      }
      return json({ ...chunk, language, size: stat.size, mtime: stat.mtime.toISOString() });
    }

    if (type === "download") {
      if (!stat?.isFile()) return json({ error: "Not a file" }, 400);
      const mime = getImageMime(filePath) || getAudioMime(filePath) || getVideoMime(filePath) || getDocumentMime(filePath) || "application/octet-stream";
      return streamFile(filePath, stat, mime, rangeHeader, true);
    }

    if (type === "meta") {
      if (!stat?.isFile()) return json({ error: "Not a file" }, 400);
      const imageMime = getImageMime(filePath);
      const audioMime = getAudioMime(filePath);
      const videoMime = getVideoMime(filePath);
      const documentMime = getDocumentMime(filePath);
      return json({
        size: stat.size,
        mtime: stat.mtime.toISOString(),
        language: getLanguage(filePath),
        mime: imageMime || audioMime || videoMime || documentMime || "text/plain",
        previewKind: documentPreviewKind(filePath),
      });
    }

    if (type === "preview") {
      if (!stat?.isFile()) return json({ error: "Not a file" }, 400);
      if (getFileExt(filePath) !== "docx") {
        return json({ error: "Preview not available for this file type" }, 400);
      }
      if (stat.size > DOCX_PREVIEW_MAX_BYTES) {
        return json({ error: "DOCX too large for preview (>10MB)" }, 413);
      }

      const mammoth = await import("mammoth");
      const result = await mammoth.convertToHtml(
        { path: filePath },
        {
          externalFileAccess: false,
          convertImage: mammoth.images.dataUri,
        }
      );
      const html = wrapDocxPreviewHtml(result.value, path.basename(filePath));
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors *",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    // type === "list"
    if (!stat?.isDirectory()) {
      return json({ error: "Not a directory" }, 400);
    }

    const dirents = fs.readdirSync(filePath, { withFileTypes: true });
    const entries = dirents
      .filter((d) => !IGNORED_NAMES.has(d.name) && !IGNORED_SUFFIXES.some((s) => d.name.endsWith(s)))
      .flatMap((d) => {
        const isDir = resolveDirentIsDirectory(d, path.join(filePath, d.name));
        return isDir === null ? [] : [{ name: d.name, isDir, size: 0, modified: "" }];
      })
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return compareFileNames(a.name, b.name);
      });

    return json({
      entries: withOutsideLinkTargets(filePath, entries, dirents, allowedRoots),
      path: filePath,
    });
  } catch (error) {
    return json({ error: String(error) }, 500);
  }
}

// A previewed page and the files it loads (lib/html-preview.ts), answered at
// pifile://html-preview/<token>/<path> (upstream's app/api/html-preview route).
// The frame is an opaque origin, so these requests arrive cross-site with no
// credentials: the token in the URL is what authorizes them.
//
// Every answer is sandboxed by its own policy, so even opened outside the
// viewer's frame (a link, a new window) a page or SVG never runs in the
// renderer's origin. No frame-ancestors: a page that frames another of its
// own pages has an opaque ancestor, which no source list matches. The page's
// own requests need CORS (modules, fetch), as they are cross-site too.
const HTML_PREVIEW_HEADERS: Record<string, string> = {
  "Content-Security-Policy": `sandbox ${HTML_PREVIEW_SANDBOX}`,
  "Access-Control-Allow-Origin": "*",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store, no-transform",
};

function htmlPreviewNotFound(): Response {
  return new Response("Not found", { status: 404, headers: HTML_PREVIEW_HEADERS });
}

/** The route answers GET only: a sandboxed page's form POST gets nothing back. */
export function handleHtmlPreviewGet(rawSegments: string[], method: string, rangeHeader: string | null): Response {
  if (method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { ...HTML_PREVIEW_HEADERS, Allow: "GET" } });
  }
  const segments: string[] = [];
  for (const raw of rawSegments) {
    try {
      segments.push(decodeURIComponent(raw));
    } catch {
      // A malformed escape is no name for a file.
      return htmlPreviewNotFound();
    }
  }
  const grant = lookupHtmlPreview(segments[0] ?? "");
  if (!grant) return htmlPreviewNotFound();
  const filePath = resolveHtmlPreviewFile(grant, segments.slice(1));
  if (!filePath) return htmlPreviewNotFound();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return htmlPreviewNotFound();
  }
  if (!stat.isFile()) return htmlPreviewNotFound();

  const contentType = getWebAssetMime(filePath);
  if (contentType === "text/html" && stat.size <= HTML_PREVIEW_MAX_BYTES) {
    // The storage shim goes into every page, as the viewer's frame cannot
    // grant real storage, and so does the element picker with each tag's
    // source lines; the file on disk is never changed.
    const bytes = fs.readFileSync(filePath);
    const body = htmlPreviewPage(bytes);
    const charset = htmlPreviewCharset(bytes);
    return new Response(new Uint8Array(body), {
      headers: {
        ...HTML_PREVIEW_HEADERS,
        "Content-Type": charset ? `${contentType}; charset=${charset}` : contentType,
        "Content-Length": String(body.length),
      },
    });
  }
  return streamFile(filePath, stat, contentType, rangeHeader, false, HTML_PREVIEW_HEADERS);
}

/** Port of the watch branch: returns a disposer. Frames match SSE events. */
export function openFileWatch(
  filePath: string,
  onEvent: (eventName: string, data: Record<string, unknown>) => void,
  onClosed: () => void,
): () => void {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(filePath);
  } catch {
    // watched-before-exists is allowed
  }
  if (stat && !stat.isFile()) {
    onEvent("error", { message: "Not a file" });
    onClosed();
    return () => {};
  }

  let watcher: fs.FSWatcher | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let lastMtimeMs = stat?.mtimeMs ?? 0;
  let lastCtimeMs = stat?.ctimeMs ?? 0;
  let lastIno = stat?.ino ?? 0;
  let lastSize = stat?.size ?? 0;
  let lastExists = stat !== undefined;

  const watchedDirectory = path.dirname(filePath);
  try {
    watcher = fs.watch(watchedDirectory, (_eventType, changedName) => {
      if (
        changedName != null
        && !samePath(path.join(watchedDirectory, changedName.toString()), filePath)
      ) return;
      try {
        const s = fs.statSync(filePath);
        if (
          lastExists
          && s.mtimeMs === lastMtimeMs
          && s.ctimeMs === lastCtimeMs
          && s.ino === lastIno
          && s.size === lastSize
        ) return;
        lastExists = true;
        lastMtimeMs = s.mtimeMs;
        lastCtimeMs = s.ctimeMs;
        lastIno = s.ino;
        lastSize = s.size;
        onEvent("change", { mtime: s.mtime.toISOString(), size: s.size });
      } catch {
        if (!lastExists) return;
        lastExists = false;
        onEvent("change", { mtime: new Date().toISOString(), size: 0 });
      }
    });
    watcher.on("error", () => {
      close();
    });
    // The client snapshots only after this event, so emit it after the
    // watcher exists to avoid dropping changes between those steps.
    onEvent("connected", { filePath });
    // Heartbeat: a watcher whose push channel went quiet (half-open IPC, a
    // renderer that never got the unsubscribe through) is re-opened by the
    // client's supervisor once the pings stop arriving.
    heartbeat = setInterval(() => onEvent("ping", {}), FILE_WATCH_HEARTBEAT_MS);
  } catch {
    onEvent("error", { message: "Failed to watch file" });
    onClosed();
    return () => {};
  }

  function close() {
    clearInterval(heartbeat);
    try { watcher?.close(); } catch { /* ignore */ }
    watcher = null;
    onClosed();
  }

  return () => {
    clearInterval(heartbeat);
    try { watcher?.close(); } catch { /* ignore */ }
    watcher = null;
  };
}
