import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentHomeFixture, launchApp } from "./helpers";

/**
 * Upstream 0.23.0 previews an HTML file as a served page, so its relative CSS,
 * scripts and fetches load as they do from disk (pi-web #2118 and #2122).
 * There the page comes from /api/html-preview/<token>/<path>; in this fork it
 * is the pifile:// protocol's own host. This spec drives the real protocol
 * handler end to end: the grant, the page with a stylesheet and a script under
 * the same token, the sandbox that keeps the page out of the renderer's
 * origin, the element picker, and what a grant must not hand out.
 */

const FIXTURE_MESSAGE = "html preview fixture e2e";

const INDEX_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="style.css">
</head>
<body>
<h1 id="title">Preview fixture</h1>
<p id="status">script-not-run</p>
<script src="app.js"></script>
</body>
</html>
`;

const STYLE_CSS = "body { --e2e-preview: loaded; }\n#status { color: rgb(7, 8, 9); }\n";

const APP_JS = `document.getElementById("status").textContent = [
  "script-ran",
  String(window.origin),
  getComputedStyle(document.body).getPropertyValue("--e2e-preview").trim(),
].join("|");
`;

async function createPreviewFixture(): Promise<string> {
  const agentHome = await createAgentHomeFixture([
    JSON.stringify({
      type: "message", id: "e2e-u1", parentId: null, timestamp: "2026-09-08T00:01:01.000Z",
      message: { role: "user", content: [{ type: "text", text: FIXTURE_MESSAGE }] },
    }),
  ]);
  const report = join(agentHome, "workspace", "report");
  mkdirSync(report, { recursive: true });
  writeFileSync(join(report, "index.html"), INDEX_HTML);
  writeFileSync(join(report, "style.css"), STYLE_CSS);
  writeFileSync(join(report, "app.js"), APP_JS);
  writeFileSync(join(report, "notes.txt"), "a file beside the page\n");
  // A dot entry beside the page: the grant never covers one.
  writeFileSync(join(report, ".env"), "E2E_SECRET=not-for-the-page\n");
  return agentHome;
}

/** The preview's frame, once the viewer has its page. */
async function previewFrame(page: Page) {
  await expect
    .poll(() => page.frames().some((frame) => frame.url().startsWith("pifile://html-preview/")), { timeout: 20_000 })
    .toBe(true);
  const frame = page.frames().find((candidate) => candidate.url().startsWith("pifile://html-preview/"));
  if (!frame) throw new Error("preview frame not found");
  return frame;
}

test("HTML preview is served through the pifile protocol under a token", async () => {
  const agentHome = await createPreviewFixture();
  const { app, page } = await launchApp({ PI_CODING_AGENT_DIR: agentHome });

  try {
    await test.step("the viewer asks for a grant and frames the served page", async () => {
      await page.getByText(FIXTURE_MESSAGE).first().click({ timeout: 20_000 });
      // The sidebar's file tree lists the session's folder; a file opens in the right panel.
      const reportRow = page.locator(".file-tree-row", { hasText: "report" }).first();
      await reportRow.click({ timeout: 20_000 });
      await page.locator(".file-tree-row", { hasText: "index.html" }).first().click({ timeout: 20_000 });
    });

    const frame = await previewFrame(page);
    const pageUrl = frame.url();
    expect(pageUrl).toMatch(/^pifile:\/\/html-preview\/[A-Za-z0-9_-]{20,}\/report\/index\.html$/);

    await test.step("the page's own stylesheet and script load under the same token", async () => {
      await expect(frame.locator("#status")).toHaveText("script-ran|null|loaded", { timeout: 20_000 });
      const color = await frame.locator("#status").evaluate((element) => getComputedStyle(element).color);
      expect(color).toBe("rgb(7, 8, 9)");
    });

    await test.step("the answer carries the sandbox policy, and the page never runs in the renderer's origin", async () => {
      // The viewer reads the page itself: the renderer is cross-origin to the frame too.
      const answer = await page.evaluate(async (url: string) => {
        const response = await fetch(url);
        return {
          status: response.status,
          type: response.headers.get("content-type"),
          policy: response.headers.get("content-security-policy"),
          allowOrigin: response.headers.get("access-control-allow-origin"),
          cache: response.headers.get("cache-control"),
          html: await response.text(),
        };
      }, pageUrl);
      expect(answer.status).toBe(200);
      expect(answer.type).toBe("text/html; charset=utf-8");
      expect(answer.policy).toMatch(/^sandbox allow-scripts\b/);
      expect(answer.policy).not.toContain("allow-same-origin");
      expect(answer.allowOrigin).toBe("*");
      expect(answer.cache).toContain("no-store");
      // Each start tag carries its source lines for the picker, which the page's own script then takes away.
      expect(answer.html).toContain('<h1 data-pi-l="8" id="title">');
      expect(answer.html).toContain("pi-web/pick-hello");

      const tagged = await frame.locator("#title").evaluate((element) => element.hasAttribute("data-pi-l"));
      expect(tagged).toBe(false);
    });

    await test.step("the grant reads its folder, and nothing else", async () => {
      const statuses = await frame.evaluate(async () => {
        const read = async (url: string) => {
          try {
            return (await fetch(url)).status;
          } catch {
            return "failed";
          }
        };
        const token = location.pathname.split("/")[1];
        return {
          beside: await read("notes.txt"),
          ownScript: await read("app.js"),
          dotEntry: await read(".env"),
          otherToken: await read(`pifile://html-preview/not-a-token/report/notes.txt`),
        };
      });
      expect(statuses).toEqual({ beside: 200, ownScript: 200, dotEntry: 404, otherToken: 404 });
    });

    await test.step("outside its grant, the page gets nothing from the file hosts", async () => {
      // The page is third-party content in a sandboxed frame: the files it may read are the
      // ones its token covers, not the ones the app's allow-list covers (pifile-request-guard.ts).
      const answers = await frame.evaluate(async (workspace: string) => {
        const encoded = (file: string) => file.split("/").filter(Boolean).map(encodeURIComponent).join("/");
        const ask = async (url: string) => {
          try {
            return `answered ${(await fetch(url)).status}`;
          } catch {
            return "refused";
          }
        };
        return {
          besideOnFileHost: await ask(`pifile://local/${encoded(`${workspace}/report/notes.txt`)}?type=read`),
          dotEntryOnFileHost: await ask(`pifile://local/${encoded(`${workspace}/report/.env`)}?type=read`),
          listing: await ask(`pifile://local/${encoded(workspace)}?type=list`),
          ownPage: await ask(location.href),
        };
      }, join(agentHome, "workspace"));
      expect(answers).toEqual({
        besideOnFileHost: "refused",
        dotEntryOnFileHost: "refused",
        listing: "refused",
        ownPage: "answered 200",
      });
    });

    await test.step("picking an element names its source lines in the composer", async () => {
      // In preview mode the toolbar's only toggle of this kind is the picker.
      const pick = page.locator(".file-viewer-actions button.file-viewer-icon-button[aria-pressed]");
      await expect(pick).toBeVisible({ timeout: 20_000 });
      await expect(pick).toHaveAttribute("aria-pressed", "false");
      await pick.click();
      await frame.locator("#title").click();
      const composer = page.locator("textarea").first();
      await expect
        .poll(async () => composer.inputValue(), { timeout: 10_000 })
        .toMatch(/index\.html:8\b/);
    });
  } finally {
    await app.close();
  }
});

test("only an HTML file an allowed root covers gets a grant", async () => {
  const agentHome = await createPreviewFixture();
  // Outside the session's project and every other root: the viewer previews it on its own.
  const outside = join(process.env.PI_E2E_TEST_DIR!, "outside-root");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "page.html"), "<p>outside</p>\n");
  const { app, page } = await launchApp({ PI_CODING_AGENT_DIR: agentHome });
  try {
    const answers = await page.evaluate(async ({ beside, outsideFile }) => {
      const ask = async (file: string) => {
        const encoded = file.split("/").filter(Boolean).map(encodeURIComponent).join("/");
        const response = await fetch(`pifile://local/${encoded}?type=html-preview`);
        return { status: response.status, body: await response.json() };
      };
      return { beside: await ask(beside), outside: await ask(outsideFile) };
    }, { beside: join(agentHome, "workspace", "report", "notes.txt"), outsideFile: join(outside, "page.html") });

    expect(answers.beside).toEqual({ status: 400, body: { error: "Not an HTML file" } });
    expect(answers.outside).toEqual({ status: 403, body: { error: "Access denied" } });
  } finally {
    await app.close();
  }
});
