import { test, expect } from "@playwright/test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentHomeFixture, launchApp } from "./helpers";

const SESSION_ONE_TEXT = "shortcuts fixture alpha";
const SESSION_TWO_TEXT = "shortcuts fixture beta";

async function createTwoSessionFixture(): Promise<string> {
  const agentHome = await createAgentHomeFixture([
    JSON.stringify({
      type: "message",
      id: "e2e-u1",
      parentId: null,
      timestamp: "2026-09-08T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: SESSION_ONE_TEXT }] },
    }),
  ]);
  const workspace = join(agentHome, "workspace");
  const fixtureRoot = join(agentHome, "sessions", "fixture");
  const sessionDirs = readdirSync(fixtureRoot, { withFileTypes: true });
  const targetDir = sessionDirs.some((entry) => entry.isDirectory())
    ? join(fixtureRoot, sessionDirs.find((entry) => entry.isDirectory())!.name)
    : fixtureRoot;

  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "01e2e000-0000-7000-8000-00000000f1a8",
    timestamp: "2026-09-08T00:01:00.000Z",
    cwd: workspace,
  });
  const msg = JSON.stringify({
    type: "message",
    id: "e2e-u2",
    parentId: null,
    timestamp: "2026-09-08T00:01:01.000Z",
    message: { role: "user", content: [{ type: "text", text: SESSION_TWO_TEXT }] },
  });
  writeFileSync(
    join(targetDir, "2026-09-08T00-01-00-000Z_01e2e000-0000-7000-8000-00000000f1a8.jsonl"),
    [header, msg].join("\n") + "\n",
  );
  // A provider that needs no credentials, so the composer's model picker has a row to open on.
  writeFileSync(join(agentHome, "models.json"), JSON.stringify({
    providers: {
      "shortcuts-fixture": {
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "fixture-key",
        api: "openai-completions",
        models: [{
          id: "fixture-model-alpha",
          name: "Fixture Model Alpha",
          contextWindow: 8192,
          maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  }));
  return agentHome;
}

test("keyboard shortcuts and application menu work end-to-end", async () => {
  const agentHome = await createTwoSessionFixture();
  const userDataDir = join(process.env.PI_E2E_TEST_DIR!, "user-data-shortcuts");
  const { app, page } = await launchApp({
    PI_CODING_AGENT_DIR: agentHome,
    PI_WEB_USER_DATA_DIR: userDataDir,
  });

  try {
    const rowAlpha = page.getByText(SESSION_ONE_TEXT).first();
    const rowBeta = page.getByText(SESSION_TWO_TEXT).first();
    await test.step("the fixture sessions are listed", async () => {
      await expect(rowAlpha).toBeVisible({ timeout: 20_000 });
      await expect(rowBeta).toBeVisible({ timeout: 20_000 });
    });

    await test.step("the Chromium profile is the isolated one and the menu registers no window-level accelerator", async () => {
      const menuInfo = await app.evaluate(({ app: electronApp, Menu }) => {
        const menu = Menu.getApplicationMenu();
        const collect = (items: Electron.MenuItem[]): Array<{
          id: string;
          label: string;
          role?: string;
          accelerator?: string;
          registerAccelerator?: boolean;
        }> => {
          const out: Array<{
            id: string;
            label: string;
            role?: string;
            accelerator?: string;
            registerAccelerator?: boolean;
          }> = [];
          for (const item of items) {
            out.push({
              id: item.id,
              label: item.label,
              role: item.role,
              accelerator: item.accelerator,
              registerAccelerator: item.registerAccelerator,
            });
            if (item.submenu) out.push(...collect(item.submenu.items));
          }
          return out;
        };
        return {
          userData: electronApp.getPath("userData"),
          items: menu ? collect(menu.items) : [],
        };
      });

      expect(menuInfo.userData).toBe(userDataDir);
      expect(menuInfo.items.some((item) => item.role?.toLowerCase() === "close")).toBe(false);

      const exitItem = menuInfo.items.find((item) => item.role?.toLowerCase() === "quit");
      expect(exitItem).toBeDefined();
      expect(exitItem?.accelerator || "").toBe("");

      const newSessionItem = menuInfo.items.find((item) => item.id === "app.session.new");
      expect(newSessionItem).toBeDefined();
      expect(newSessionItem?.accelerator).toMatch(/^(CmdOrCtrl|Ctrl)\+N$/);
      expect(newSessionItem?.registerAccelerator).toBe(false);
    });

    const alphaMessage = page.locator("p", { hasText: SESSION_ONE_TEXT });
    const betaMessage = page.locator("p", { hasText: SESSION_TWO_TEXT });
    await test.step("File > New Session, clicked in the main process, opens a new session in the renderer", async () => {
      await rowAlpha.click();
      await expect(alphaMessage).toBeVisible({ timeout: 15_000 });

      await app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("app.session.new");
        if (!item) throw new Error("app.session.new menu item not found");
        item.click();
      });
      await expect(alphaMessage).toHaveCount(0, { timeout: 10_000 });
    });

    await test.step("Ctrl+Tab and Ctrl+Shift+Tab switch sessions", async () => {
      await rowBeta.click();
      await expect(betaMessage).toBeVisible({ timeout: 15_000 });
      await page.keyboard.press("Control+Tab");
      await expect(alphaMessage).toBeVisible({ timeout: 15_000 });
      await page.keyboard.press("Control+Shift+Tab");
      await expect(betaMessage).toBeVisible({ timeout: 15_000 });
    });

    await test.step("Ctrl+K toggles the session search", async () => {
      const searchInput = page.locator("#session-search-input");
      await expect(searchInput).toHaveCount(0);
      await page.keyboard.press("Control+k");
      await expect(searchInput).toBeVisible({ timeout: 5_000 });
      await page.keyboard.press("Control+k");
      await expect(searchInput).toHaveCount(0, { timeout: 5_000 });
    });

    const sidebarToggle = page.locator('button[aria-controls="session-sidebar"]').first();
    await test.step("Ctrl+B toggles the sidebar", async () => {
      const initialSidebarExpanded = await sidebarToggle.getAttribute("aria-expanded");
      expect(initialSidebarExpanded).toBe("true");
      await page.keyboard.press("Control+b");
      await expect(sidebarToggle).toHaveAttribute("aria-expanded", "false", { timeout: 5_000 });
      await page.keyboard.press("Control+b");
      await expect(sidebarToggle).toHaveAttribute("aria-expanded", "true", { timeout: 5_000 });
    });

    await test.step("Ctrl+Shift+M opens the model picker", async () => {
      const picker = page.getByRole("listbox");
      await expect(picker).toHaveCount(0);
      await page.keyboard.press("Control+Shift+KeyM");
      await expect(picker).toBeVisible({ timeout: 5_000 });
      await expect(picker).toContainText("Fixture Model Alpha");
      await page.keyboard.press("Escape");
      await expect(picker).toHaveCount(0, { timeout: 5_000 });
    });

    await test.step("Ctrl+, opens Settings, as does the same key reported by an IME and the File menu item", async () => {
      const modal = page.locator('[role="dialog"][aria-modal="true"]');
      await page.keyboard.press("Control+,");
      await modal.waitFor({ state: "visible", timeout: 5_000 });
      await expect(modal).not.toContainText("Ctrl + Shift + M");
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 5_000 });

      await page.locator("textarea").first().focus();
      await page.evaluate(() => {
        document.querySelector("textarea")?.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Process", code: "Comma", keyCode: 229, ctrlKey: true, bubbles: true, cancelable: true,
        }));
      });
      await modal.waitFor({ state: "visible", timeout: 5_000 });
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 5_000 });

      await app.evaluate(({ Menu }) => { Menu.getApplicationMenu().getMenuItemById("app.settings.open").click(); });
      await modal.waitFor({ state: "visible", timeout: 5_000 });
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 5_000 });

      await page.keyboard.press("Control+Shift+Comma");
      await modal.waitFor({ state: "visible", timeout: 5_000 });
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 5_000 });
    });

    await test.step("Ctrl+/ opens the shortcuts dialog, menu clicks are blocked while it is open, and Escape unblocks them", async () => {
      const shortcutsDialog = page.locator('[role="dialog"][aria-modal="true"]');
      await expect(shortcutsDialog).toHaveCount(0);
      await expect(betaMessage).toBeVisible();
      await page.keyboard.press("Control+Slash");
      await expect(shortcutsDialog).toBeVisible({ timeout: 5_000 });
      await expect(shortcutsDialog).toContainText("Ctrl + N");
      await expect(shortcutsDialog).toContainText("Ctrl + /");
      await expect(shortcutsDialog).toContainText("Ctrl + Shift + ,");

      await app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("app.session.new");
        if (!item) throw new Error("app.session.new menu item not found");
        item.click();
      });
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      await expect(betaMessage).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(shortcutsDialog).toHaveCount(0, { timeout: 5_000 });

      await app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("app.session.new");
        if (!item) throw new Error("app.session.new menu item not found");
        item.click();
      });
      await expect(betaMessage).toHaveCount(0, { timeout: 10_000 });
    });

    const rightPanel = page.locator("#file-panel");
    const terminalSection = page.locator("section.terminal-panel");
    await test.step("Ctrl+` opens a terminal tab in the right panel", async () => {
      await expect(rightPanel).toHaveClass(/right-panel-closed/);
      await page.keyboard.press("Control+Backquote");
      await expect(rightPanel).toHaveClass(/right-panel-open/, { timeout: 10_000 });
      await expect(terminalSection).toBeVisible({ timeout: 10_000 });
    });

    await test.step("a focused terminal keeps every key that no command overrides", async () => {
      const terminalInput = terminalSection.locator(".xterm .xterm-helper-textarea");
      await expect(terminalInput).toBeFocused({ timeout: 10_000 });
      await page.keyboard.press("Control+b");
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      await expect(sidebarToggle).toHaveAttribute("aria-expanded", "true");
    });

    await test.step("Ctrl+` closes the panel and opens it again while the terminal has focus", async () => {
      await page.keyboard.press("Control+Backquote");
      await expect(rightPanel).toHaveClass(/right-panel-closed/, { timeout: 5_000 });
      await page.keyboard.press("Control+Backquote");
      await expect(rightPanel).toHaveClass(/right-panel-open/, { timeout: 5_000 });
    });

    await test.step("Ctrl+W closes the terminal tab, and the panel with it", async () => {
      await page.keyboard.press("Control+w");
      await expect(terminalSection).toHaveCount(0, { timeout: 10_000 });
      await expect(rightPanel).toHaveClass(/right-panel-closed/, { timeout: 10_000 });
    });

    await test.step("Ctrl+W closes an open panel that has no tab", async () => {
      await page.keyboard.press("Control+Shift+E");
      await expect(rightPanel).toHaveClass(/right-panel-open/, { timeout: 5_000 });
      await page.keyboard.press("Control+w");
      await expect(rightPanel).toHaveClass(/right-panel-closed/, { timeout: 5_000 });
    });

    await test.step("Ctrl+W with the right panel closed leaves it closed and leaves the window open", async () => {
      await expect(rightPanel).toHaveClass(/right-panel-closed/);
      await page.keyboard.press("Control+w");
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      await expect(rightPanel).toHaveClass(/right-panel-closed/);
      expect(page.isClosed()).toBe(false);
      const windowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
      expect(windowCount).toBe(1);
    });

    await test.step("Ctrl+Shift+E toggles the right panel", async () => {
      await page.keyboard.press("Control+Shift+E");
      await expect(rightPanel).toHaveClass(/right-panel-open/, { timeout: 5_000 });
      await page.keyboard.press("Control+Shift+E");
      await expect(rightPanel).toHaveClass(/right-panel-closed/, { timeout: 5_000 });
    });

    await test.step("the window is still open", async () => {
      expect(page.isClosed()).toBe(false);
      const windowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
      expect(windowCount).toBe(1);
    });
  } finally {
    await app.close();
  }
});
