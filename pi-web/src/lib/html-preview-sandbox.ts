// The HTML preview's sandbox, shared by the viewer's iframe and the preview
// answers' `Content-Security-Policy: sandbox`. Never `allow-same-origin`: the
// page must not run in the renderer's origin, where it could call every
// window.pi bridge method.
// The rest lets a page do what it does opened from disk: dialogs, forms,
// links in a new tab (which leave the sandbox, as a link opened by hand
// would) and downloads it builds itself. No `allow-top-navigation`: a page
// must not navigate the app away.
export const HTML_PREVIEW_SANDBOX = [
  "allow-scripts",
  "allow-forms",
  "allow-modals",
  "allow-popups",
  "allow-popups-to-escape-sandbox",
  "allow-downloads",
].join(" ");

/** Where a token's folder is served: `<prefix><token>/<path>`. Fork: upstream's
 *  /api/html-preview/ route is the pifile:// protocol's own host. */
export const HTML_PREVIEW_PATH_PREFIX = "pifile://html-preview/";
