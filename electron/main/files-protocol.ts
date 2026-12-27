import { protocol, session } from "electron";
import {
  handleFilesAllowLink,
  handleFilesGet,
  filePathFromSegments,
  handleHtmlPreviewGet,
} from "./services/files";
import { sessionHistoryImage } from "./services/sessions";
import { installPifileRequestGuard } from "./pifile-request-guard";

/**
 * In-process `pifile://` protocol: serves file reads/previews/media for the
 * renderer without opening any port (ADR-0003). URL shapes mirror the retired
 * routes:
 * - pifile://local/<encoded segments>?type=...&sessionId=...   (/api/files/[...path])
 * - pifile://html-preview/<token>/<path>                        (/api/html-preview/[token]/[...path])
 *
 * The file hosts (`local`, `session`) answer the app's own document only: a
 * sandboxed frame (a previewed page, a web card) is stopped before the handler
 * (pifile-request-guard.ts). The `html-preview` host is open to the frame it
 * was granted for; its token is the authorization.
 *
 * registerSchemesAsPrivileged must run before app ready (called from
 * registerEarlySchemes).
 */
export function registerEarlySchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "pifile",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ]);
}

export function registerFilesProtocol(): void {
  protocol.handle("pifile", async (request) => {
    const url = new URL(request.url);
    // pifile://session/<sessionId>/entries/<entryId>/tool-result-image — lazy
    // historical tool-result images (upstream 70c871b), served from the session
    // file instead of an HTTP route.
    if (url.host === "session") {
      return handleSessionEntryGet(url);
    }
    if (url.host === "html-preview") {
      // A previewed HTML page and the files it loads (upstream #2118): the
      // sandboxed frame asks cross-site, and the token in the path authorizes it.
      return handleHtmlPreviewGet(
        url.pathname.split("/").filter(Boolean),
        request.method,
        request.headers.get("range"),
      );
    }
    const segments = url.pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
    const filePath = filePathFromSegments(segments);
    const type = url.searchParams.get("type") ?? "list";
    if (request.method === "POST" && type === "allow-link") {
      // Operator-approved root widening for a directory link (upstream
      // 687af27): the body carries the target the listing showed.
      let body: unknown = null;
      try {
        body = await request.json();
      } catch {
        body = null;
      }
      return handleFilesAllowLink(filePath, request.headers.get("content-type"), body);
    }
    const sessionId = url.searchParams.get("sessionId");
    const offset = url.searchParams.get("offset");
    const range = request.headers.get("range");
    return handleFilesGet(filePath, type, sessionId, range, offset);
  });
  // The protocol serves the default session; the guard goes on the same one.
  installPifileRequestGuard(session.defaultSession);
}

async function handleSessionEntryGet(url: URL): Promise<Response> {
  const segments = url.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  const [sessionId, entriesLiteral, entryId, action] = segments;
  const blockIndexParam = url.searchParams.get("blockIndex");
  const blockIndex = blockIndexParam && /^\d+$/.test(blockIndexParam) ? Number(blockIndexParam) : Number.NaN;

  const role = action === "tool-result-image"
    ? "toolResult"
    : action === "user-image"
      ? "user"
      : null;
  if (entriesLiteral !== "entries" || !role) {
    return jsonError("Unknown session resource", 404);
  }

  const result = await sessionHistoryImage(sessionId ?? "", entryId ?? "", blockIndex, role);
  if ("error" in result) {
    return jsonError(result.error, result.status);
  }

  const body = new ArrayBuffer(result.bytes.byteLength);
  new Uint8Array(body).set(result.bytes);
  return new Response(body, {
    headers: {
      "Content-Type": result.mime,
      "Content-Length": String(result.bytes.byteLength),
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
