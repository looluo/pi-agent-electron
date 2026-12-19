import { test, expect, type Frame, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentHomeFixture, launchApp } from "./helpers";

/**
 * The file hosts of `pifile://` (`local`, `session`) answer the app's own document only
 * (electron/main/pifile-request-guard.ts). Their responses carry `Access-Control-Allow-Origin: *`
 * — the document sits on file://, cross-origin to pifile:// — and `*` admits an opaque origin
 * as well. Before the guard, any script the app framed could read every file the allow-list
 * covers, `.env` included: an HTML file previewed from a repository, a web card. Chromium gives
 * the protocol handler no Origin to tell the two apart, so the guard reads the frame tree.
 */

const FIXTURE_MESSAGE = "pifile file hosts fixture e2e";

/** 1x1 transparent PNG. */
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** One page with the text "probe pdf": enough for Chromium's viewer to load. */
const PDF_BYTES = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R>>endobj
4 0 obj<</Length 44>>stream
BT /F1 18 Tf 20 100 Td (probe pdf) Tj ET
endstream
endobj
xref
0 5
0000000000 65535 f
0000000009 00000 n
0000000052 00000 n
0000000101 00000 n
0000000185 00000 n
trailer<</Size 5/Root 1 0 R>>
startxref
262
%%EOF
`;

function pifileUrl(file: string, query = ""): string {
  const encoded = file.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return `pifile://local/${encoded}${query}`;
}

async function createFixture(): Promise<{ agentHome: string; workspace: string }> {
  const agentHome = await createAgentHomeFixture([
    JSON.stringify({
      type: "message", id: "e2e-u1", parentId: null, timestamp: "2026-09-08T00:01:01.000Z",
      message: { role: "user", content: [{ type: "text", text: FIXTURE_MESSAGE }] },
    }),
  ]);
  const workspace = join(agentHome, "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "notes.txt"), "a file in the project\n");
  writeFileSync(join(workspace, ".env"), "E2E_SECRET=not-for-a-frame\n");
  writeFileSync(join(workspace, "img.png"), PNG_BYTES);
  writeFileSync(join(workspace, "app.js"), "window.__loadedFromFileHost = true;\n");
  writeFileSync(join(workspace, "doc.pdf"), PDF_BYTES);
  return { agentHome, workspace };
}

function fileHostUrls(workspace: string) {
  return {
    read: pifileUrl(join(workspace, "notes.txt"), "?type=read"),
    env: pifileUrl(join(workspace, ".env"), "?type=read"),
    list: pifileUrl(workspace, "?type=list"),
    image: pifileUrl(join(workspace, "img.png"), "?type=read"),
    script: pifileUrl(join(workspace, "app.js"), "?type=read"),
    sessionImage: `pifile://session/01e2e000-0000-7000-8000-00000000f1a7/entries/e2e-a1/tool-result-image`,
  };
}

/** The srcDoc frame `title` names, directly under the app's document. A sandboxed frame is
 *  looked up by what it shows: its opaque origin clears the name its iframe element was
 *  given, and Playwright reports neither an address nor a title for it. */
async function srcdocFrameTitled(page: Page, title: string): Promise<Frame> {
  const find = async () => {
    const titled = await Promise.all(page.mainFrame().childFrames().map(async (frame) => ({
      frame,
      title: await frame.evaluate(() => document.title).catch(() => ""),
    })));
    return titled.find((entry) => entry.title === title)?.frame ?? null;
  };
  await expect.poll(find, { timeout: 10_000 }).not.toBeNull();
  return (await find())!;
}

/** What a script in `frame` gets when it asks the file hosts for these files. */
function askFileHosts(frame: Page | Frame, urls: ReturnType<typeof fileHostUrls>) {
  return frame.evaluate(async (urls: Record<string, string>) => {
    const fetchIt = async (url: string, init?: RequestInit) => {
      try {
        const response = await fetch(url, init);
        return `answered ${response.status}`;
      } catch {
        return "refused";
      }
    };
    const element = (make: (settle: (outcome: string) => void) => HTMLElement) =>
      new Promise<string>((resolve) => {
        make(resolve);
        setTimeout(() => resolve("timeout"), 4_000);
      });
    const image = (url: string) => element((settle) => {
      const img = new Image();
      img.onload = () => settle(`loaded ${img.naturalWidth}`);
      img.onerror = () => settle("refused");
      img.src = url;
      document.body.appendChild(img);
      return img;
    });
    return {
      read: await fetchIt(urls.read),
      env: await fetchIt(urls.env),
      list: await fetchIt(urls.list),
      post: await fetchIt(urls.read, { method: "POST" }),
      sessionImage: await fetchIt(urls.sessionImage),
      image: await image(urls.image),
      script: await element((settle) => {
        const script = document.createElement("script");
        script.onload = () => settle("loaded");
        script.onerror = () => settle("refused");
        script.src = urls.script;
        document.head.appendChild(script);
        return script;
      }),
      // The frame is alive and loads what it is allowed to: only the file hosts refuse it.
      dataImage: await image(`data:image/png;base64,${urls.png}`),
    };
  }, { ...urls, png: PNG_BYTES.toString("base64") });
}

test("the app's own document reads, lists, posts to and frames the file hosts as before", async () => {
  const { agentHome, workspace } = await createFixture();
  const { app, page } = await launchApp({ PI_CODING_AGENT_DIR: agentHome });
  const urls = fileHostUrls(workspace);

  try {
    await page.getByText(FIXTURE_MESSAGE).first().click({ timeout: 20_000 });

    await test.step("fetches, images and posts from the document reach the handler", async () => {
      const read = await page.evaluate(async (url: string) => {
        const response = await fetch(url);
        return { status: response.status, body: await response.json() };
      }, urls.read);
      expect(read.status).toBe(200);
      expect(read.body.content).toBe("a file in the project\n");

      const listed = await page.evaluate(async (url: string) => (await fetch(url)).status, urls.list);
      expect(listed).toBe(200);

      // A JSON post (the directory-link approval's shape) is answered by the handler, not stopped.
      const posted = await page.evaluate(async (url: string) => {
        try {
          const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
          return `answered ${response.status}`;
        } catch {
          return "refused";
        }
      }, pifileUrl(workspace, "?type=allow-link"));
      expect(posted).toBe("answered 400");

      // The session host too: an id that names nothing is the handler's own refusal, not a
      // request stopped on the way.
      const sessionImage = await page.evaluate(async (url: string) => {
        try {
          return `answered ${(await fetch(url)).status}`;
        } catch {
          return "refused";
        }
      }, urls.sessionImage);
      expect(sessionImage).toMatch(/^answered 4\d\d$/);

      const image = await page.evaluate((url: string) => new Promise<string>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(`loaded ${img.naturalWidth}`);
        img.onerror = () => resolve("refused");
        img.src = url;
        setTimeout(() => resolve("timeout"), 5_000);
      }), urls.image);
      expect(image).toBe("loaded 1");
    });

    await test.step("a PDF the viewer frames from the file host loads, viewer and all", async () => {
      await page.locator(".file-tree-row", { hasText: "doc.pdf" }).first().click({ timeout: 20_000 });
      // The viewer's frame is a pifile://local document once its navigation was let through.
      await expect
        .poll(() => page.frames().some((frame) => frame.url().includes("/doc.pdf?type=read")), { timeout: 20_000 })
        .toBe(true);
      const pdfFrame = page.frames().find((frame) => frame.url().includes("/doc.pdf?type=read"))!;
      // Chromium draws a PDF in a guest document of its own, framed inside that one.
      await expect.poll(() => pdfFrame.childFrames().length, { timeout: 20_000 }).toBeGreaterThan(0);
    });
  } finally {
    await app.close();
  }
});

test("a sandboxed frame the document shows third-party content in gets nothing from the file hosts", async () => {
  const { agentHome, workspace } = await createFixture();
  const { app, page } = await launchApp({ PI_CODING_AGENT_DIR: agentHome });
  const urls = fileHostUrls(workspace);

  try {
    await page.getByText(FIXTURE_MESSAGE).first().click({ timeout: 20_000 });

    // The frame the viewer falls back to for an HTML file it was granted no folder for, and
    // the one a web card runs in: a srcDoc document that may run scripts and has no origin.
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.srcdoc = "<!doctype html><title>e2e sandbox</title><body></body>";
      document.body.appendChild(frame);
    });
    const sandbox = await srcdocFrameTitled(page, "e2e sandbox");
    await sandbox.waitForLoadState("load");
    expect(await sandbox.evaluate(() => String(window.origin))).toBe("null");

    await test.step("no read, no listing, no image, no script, nothing from the session host", async () => {
      const answers = await askFileHosts(sandbox, urls);
      expect(answers).toEqual({
        read: "refused",
        env: "refused",
        list: "refused",
        post: "refused",
        sessionImage: "refused",
        image: "refused",
        script: "refused",
        dataImage: "loaded 1",
      });
    });

    await test.step("a frame it makes, and its own navigation, do not reach a file host either", async () => {
      // What a frame shows: its address, and the text on it.
      const showing = (frame: Frame) => frame.evaluate(() => ({ address: location.href, text: document.body?.innerText ?? "" }));

      await sandbox.evaluate((url: string) => {
        const nested = document.createElement("iframe");
        nested.src = url;
        document.body.appendChild(nested);
      }, urls.read);
      await expect.poll(() => sandbox.childFrames().length, { timeout: 10_000 }).toBe(1);
      const [nested] = sandbox.childFrames();
      // The nested frame lands on Chromium's failed-navigation page, never on the file.
      await expect.poll(async () => (await showing(nested!)).address, { timeout: 10_000 }).not.toBe("about:blank");
      const nestedShow = await showing(nested!);
      expect(nestedShow.address).not.toMatch(/^pifile:/);
      expect(nestedShow.text).not.toContain("a file in the project");

      await sandbox.evaluate((url: string) => { location.href = url; }).catch(() => {});
      // Nor does the frame itself move onto the host: it stays on the document it shows.
      await page.waitForTimeout(1_500);
      const moved = await showing(sandbox);
      expect(moved.address).toBe("about:srcdoc");
      expect(moved.text).not.toContain("a file in the project");
    });
  } finally {
    await app.close();
  }
});
