import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The file hosts of pifile:// (`local`, `session`) answer the app's own document only.
// Chromium gives the protocol handler no Origin header to tell frames apart, so the guard
// reads the frame tree instead (electron/main/pifile-request-guard.ts). These are its
// decisions on a frame tree; tests/e2e/pifile-file-hosts.spec.ts drives the real one.
const { FILE_HOST_PATTERNS, isTrustedPifileRequest } =
  await createJiti(import.meta.url).import("../../../electron/main/pifile-request-guard.ts");

let nextRoutingId = 1;
/** A frame as webRequest shows it; `parent` is null for a top-level document. */
function frame(url, parent = null) {
  return { processId: 1, routingId: nextRoutingId++, url, parent };
}

/** The app's window: its document, and a maker of frames that document holds the elements of. */
function appWindow() {
  const main = frame("file:///app/out/renderer/index.html");
  return { main, child: (url) => frame(url, main) };
}

function ask(mainFrame, request) {
  return isTrustedPifileRequest({ resourceType: "xhr", frame: null, mainFrame, ...request });
}

test("the app's own document may read, list, show and frame whatever it asks for", () => {
  const { main } = appWindow();
  for (const resourceType of ["xhr", "image", "script", "subFrame", "mainFrame"]) {
    assert.equal(ask(main, { frame: main, resourceType }), true, resourceType);
  }
});

test("a request Chromium attributes to no frame gets nothing", () => {
  const { main } = appWindow();
  assert.equal(ask(main, { frame: null }), false);
  assert.equal(ask(null, { frame: frame("file:///app/index.html") }), false);
});

test("third-party content the document frames gets nothing from the file hosts", () => {
  // A previewed page served from the html-preview host, and a srcDoc frame: the fallback
  // preview, a web card.
  for (const url of ["pifile://html-preview/tok-a/report/index.html", "about:srcdoc"]) {
    const { main, child } = appWindow();
    const card = child(url);
    for (const resourceType of ["xhr", "image", "script", "stylesheet", "websocket", "other"]) {
      assert.equal(ask(main, { frame: card, resourceType }), false, `${url} ${resourceType}`);
    }
    // Nor does it move onto a file host by navigating itself.
    assert.equal(ask(main, { frame: card, resourceType: "subFrame" }), false, `${url} subFrame`);
  }
});

test("nothing nested below third-party content gets anything, whatever it claims to show", () => {
  const { main, child } = appWindow();
  const card = child("about:srcdoc");
  for (const url of ["", "about:blank", "pifile://local/home/.env?type=read", "pifile://session/s/entries/e/tool-result-image"]) {
    const nested = frame(url, card);
    assert.equal(ask(main, { frame: nested, resourceType: "subFrame" }), false, url);
    assert.equal(ask(main, { frame: nested }), false, url);
  }
  // The same under a preview served from the html-preview host.
  const preview = child("pifile://html-preview/tok-a/report/index.html");
  assert.equal(ask(main, { frame: frame("", preview), resourceType: "subFrame" }), false);
});

test("the document may frame a file preview, and only the framing is the frame's own", () => {
  const { main, child } = appWindow();
  assert.equal(ask(main, { frame: child(""), resourceType: "subFrame" }), true, "a frame being made");
  assert.equal(ask(main, { frame: child("about:blank"), resourceType: "subFrame" }), true, "a frame not navigated yet");
  assert.equal(ask(main, { frame: child("") }), false, "asks for nothing by itself");
  assert.equal(ask(main, { frame: child("about:blank") }), false, "asks for nothing by itself");
});

test("a file preview the document framed stays on the host, and may ask it for more", () => {
  const { main, child } = appWindow();
  // The PDF viewer's document, and a DOCX page: both are pifile://local documents.
  const pdf = child("pifile://local/home/proj/doc.pdf?type=read&v=2");
  for (const resourceType of ["xhr", "image", "media", "other"]) {
    assert.equal(ask(main, { frame: pdf, resourceType }), true, resourceType);
  }
  assert.equal(ask(main, { frame: child("pifile://session/s/entries/e/tool-result-image") }), true);
  // A frame it makes is not the document's own framing.
  assert.equal(ask(main, { frame: frame("", pdf), resourceType: "subFrame" }), false);
});

test("only the two file hosts count; a look-alike does not", () => {
  const { main, child } = appWindow();
  for (const url of [
    "pifile://local.evil/home/secret",
    "pifile://localhost/x",
    "pifile://html-preview/tok-a/report/index.html",
    "file:///local/home/secret",
    "https://local/home/secret",
    "not a url",
  ]) {
    assert.equal(ask(main, { frame: child(url) }), false, url);
  }
});

test("a frame is known by its process and routing id, never by its address", () => {
  const { main, child } = appWindow();
  // Another frame showing the app's address is still not the app's document.
  assert.equal(ask(main, { frame: child("file:///app/out/renderer/index.html") }), false);
  // The same ids in another process are another frame.
  assert.equal(ask(main, { frame: { ...main, processId: main.processId + 1 } }), false);
});

test("Chromium's PDF viewer, a guest with a document of its own, is that tree's document", () => {
  const guestMain = frame("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html", null);
  assert.equal(ask(guestMain, { frame: guestMain }), true);
});

test("the guard covers both file hosts, and files-protocol.ts installs it", () => {
  assert.deepEqual([...FILE_HOST_PATTERNS], ["pifile://local/*", "pifile://session/*"]);
  const source = readFileSync(new URL("../../../electron/main/files-protocol.ts", import.meta.url), "utf8");
  assert.match(source, /protocol\.handle\("pifile"/);
  // On the session the protocol serves, which is the default one.
  assert.match(source, /installPifileRequestGuard\(session\.defaultSession\);/);
  assert.match(source, /import \{ protocol, session \} from "electron";/);
});

test("nothing else may take the session's one onBeforeRequest listener", () => {
  // webRequest keeps one listener per event per session: a later `onBeforeRequest` on the
  // default session would replace the guard without a word.
  const electron = fileURLToPath(new URL("../../../electron/", import.meta.url));
  const users = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.ts$/.test(entry.name) && /\.onBeforeRequest\s*\(/.test(readFileSync(full, "utf8"))) users.push(full.slice(electron.length).replaceAll("\\", "/"));
    }
  };
  walk(electron);
  assert.deepEqual(users, ["main/pifile-request-guard.ts"]);
});

test("installed, the guard cancels what the rule refuses and lets the rest through to the handler", async () => {
  const { installPifileRequestGuard } =
    await createJiti(import.meta.url).import("../../../electron/main/pifile-request-guard.ts");
  let filter;
  let listener;
  installPifileRequestGuard({ webRequest: { onBeforeRequest(f, l) { filter = f; listener = l; } } });
  assert.deepEqual(filter, { urls: ["pifile://local/*", "pifile://session/*"] });

  const main = frame("file:///app/index.html");
  const card = frame("about:srcdoc", main);
  const decide = (details) => new Promise((resolve) => listener({ ...details, url: "pifile://local/home/.env?type=read" }, resolve));
  // Electron's WebFrameMain objects, as webRequest hands them over.
  assert.deepEqual(await decide({ resourceType: "xhr", frame: main, webContents: { mainFrame: main } }), {});
  assert.deepEqual(await decide({ resourceType: "xhr", frame: card, webContents: { mainFrame: main } }), { cancel: true });
  // What went away while the request was made names nothing, and nothing is assumed.
  const gone = { processId: 1, get routingId() { throw new Error("Frame is destroyed"); } };
  assert.deepEqual(await decide({ resourceType: "xhr", frame: gone, webContents: { mainFrame: main } }), { cancel: true });
  const goneToo = { get mainFrame() { throw new Error("WebContents was destroyed"); } };
  assert.deepEqual(await decide({ resourceType: "xhr", frame: main, webContents: goneToo }), { cancel: true });
  assert.deepEqual(await decide({ resourceType: "xhr", frame: null, webContents: undefined }), { cancel: true });
});
