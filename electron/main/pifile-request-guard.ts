import type { OnBeforeRequestListenerDetails, Session, WebFrameMain } from "electron";

/**
 * Who may ask the file hosts of `pifile://` for a file: `local` (`/api/files/[...path]`)
 * and `session` (a session's tool-result images). `files-protocol.ts` installs this as a
 * webRequest guard on the session the protocol serves (ADR-0003).
 *
 * Their answers carry `Access-Control-Allow-Origin: *`, because the app's own document needs
 * it: it sits on `file://` (on the dev server's origin under electron-vite), which is
 * cross-origin to `pifile://`. A sandboxed frame is cross-origin too, and `*` admits an
 * opaque origin as well. So without this check any script the app frames could read every
 * file the allow-list covers, `.env` included: an HTML file previewed from a repository, a
 * web card. Upstream has no such door, since its route answers the page's origin only, which
 * an opaque-origin frame does not have.
 *
 * Electron's protocol handler cannot tell the two apart itself: Chromium gives it neither an
 * `Origin` nor a `Sec-Fetch-*` header. webRequest does name the frame that asks, so the
 * question is answered from the frame tree instead.
 */

/** The hosts whose answers are files. */
export const FILE_HOSTS: readonly string[] = ["local", "session"];

/** webRequest patterns for every request to them. */
export const FILE_HOST_PATTERNS: readonly string[] = ["pifile://local/*", "pifile://session/*"];

export interface GuardFrame {
  processId: number;
  routingId: number;
  /** The document the frame shows: "" while it is being made, `about:blank` until it first navigates. */
  url: string;
  /** The frame whose document holds the element this one came from; null for a top-level document. */
  parent: GuardFrame | null;
}

export interface GuardRequest {
  /** As webRequest names it: `mainFrame`, `subFrame`, `xhr`, `image`, … */
  resourceType: string;
  /** The frame that asks; null when Chromium attributes the request to none. */
  frame: GuardFrame | null;
  /** The top-level document of the frame tree the asking frame is in. */
  mainFrame: GuardFrame | null;
}

function sameFrame(a: GuardFrame | null, b: GuardFrame | null): boolean {
  return a !== null && b !== null && a.processId === b.processId && a.routingId === b.routingId;
}

function showsFileHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "pifile:" && FILE_HOSTS.includes(parsed.host);
  } catch {
    return false;
  }
}

/**
 * Whether a request to a file host comes from the app's own document, or from a file preview
 * that document framed itself. Anything framed below it that is not one of those previews is
 * third-party content, and gets nothing from these hosts: not a read, not a listing, not an
 * image, not a script.
 */
export function isTrustedPifileRequest(request: GuardRequest): boolean {
  const { frame, mainFrame } = request;
  // Nothing is assumed about a request Chromium attributes to no frame.
  if (!frame) return false;
  // The app's document, for whatever it asks. A PDF is drawn by Chromium's viewer, a guest
  // with a document of its own, which is the main frame of its own web contents.
  if (sameFrame(frame, mainFrame)) return true;
  if (!sameFrame(frame.parent, mainFrame)) return false;
  // The document's file previews are `pifile://local` documents it framed itself (a PDF, a
  // DOCX page): the preview stays on the host and may ask it for what it still needs.
  if (showsFileHost(frame.url)) return true;
  // A frame the document is framing now shows nothing yet. One that already shows third-party
  // content (`about:srcdoc`, `pifile://html-preview/…`) does not move onto a file host by
  // navigating itself.
  return request.resourceType === "subFrame" && (frame.url === "" || frame.url === "about:blank");
}

/** A frame as the guard reads it; null for one that navigated or went away meanwhile. */
function guardFrame(frame: WebFrameMain | null | undefined): GuardFrame | null {
  if (!frame) return null;
  try {
    return {
      processId: frame.processId,
      routingId: frame.routingId,
      url: frame.url,
      parent: guardFrame(frame.parent),
    };
  } catch {
    return null;
  }
}

function guardRequest(details: OnBeforeRequestListenerDetails): GuardRequest {
  let mainFrame: GuardFrame | null = null;
  try {
    mainFrame = details.webContents ? guardFrame(details.webContents.mainFrame) : null;
  } catch {
    mainFrame = null;
  }
  return { resourceType: details.resourceType, frame: guardFrame(details.frame), mainFrame };
}

/**
 * Cancels every request to the file hosts that `isTrustedPifileRequest` refuses; the page
 * sees a failed request. Install it once, on the session the protocol serves: webRequest
 * keeps one listener per event per session, so nothing else may register `onBeforeRequest`
 * there.
 */
export function installPifileRequestGuard(ses: Session): void {
  ses.webRequest.onBeforeRequest({ urls: [...FILE_HOST_PATTERNS] }, (details, callback) => {
    callback(isTrustedPifileRequest(guardRequest(details)) ? {} : { cancel: true });
  });
}
