import { test, expect } from "@playwright/test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentHomeFixture, launchApp } from "./helpers";

const SESSION_ONE_TEXT = "shortcuts fixture alpha";
const SESSION_TWO_TEXT = "shortcuts fixture beta";

// A `mod` chord is Ctrl on Windows and Linux and Cmd on macOS (lib/app-commands.ts),
// and the shortcuts dialog writes it each platform's own way. A `ctrl+…` chord
// (session stepping, the terminal) is the literal Ctrl on both.
const mac = process.platform === "darwin";
const mod = (key: string) => `${mac ? "Meta" : "Control"}+${key}`;
const CHORD_TEXT: Record<string, string> = mac
  ? { "mod+n": "⌘N", "mod+/": "⌘/", "mod+shift+,": "⌘⇧,", "mod+shift+m": "⌘⇧M" }
  : { "mod+n": "Ctrl + N", "mod+/": "Ctrl + /", "mod+shift+,": "Ctrl + Shift + ,", "mod+shift+m": "Ctrl + Shift + M" };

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

      const closeItems = menuInfo.items.filter((item) => item.role?.toLowerCase() === "close");
      if (process.platform === "darwin") {
        // File > Close keeps its macOS role but not Cmd+W, which the app's own
        // tab-close command owns (lib/app-menu-template.ts). Quit is the app
        // menu's standard item there.
        expect(closeItems.length).toBeGreaterThan(0);
        expect(closeItems.every((item) => !item.accelerator)).toBe(true);
      } else {
        expect(closeItems).toEqual([]);
        const exitItem = menuInfo.items.find((item) => item.role?.toLowerCase() === "quit");
        expect(exitItem).toBeDefined();
        expect(exitItem?.accelerator || "").toBe("");
      }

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

    await test.step("Mod+K toggles the session search", async () => {
      const searchInput = page.locator("#session-search-input");
      await expect(searchInput).toHaveCount(0);
      await page.keyboard.press(mod("k"));
      await expect(searchInput).toBeVisible({ timeout: 5_000 });
      await page.keyboard.press(mod("k"));
      await expect(searchInput).toHaveCount(0, { timeout: 5_000 });
    });

    const sidebarToggle = page.locator('button[aria-controls="session-sidebar"]').first();
    await test.step("Mod+B toggles the sidebar", async () => {
      const initialSidebarExpanded = await sidebarToggle.getAttribute("aria-expanded");
      expect(initialSidebarExpanded).toBe("true");
      await page.keyboard.press(mod("b"));
      await expect(sidebarToggle).toHaveAttribute("aria-expanded", "false", { timeout: 5_000 });
      await page.keyboard.press(mod("b"));
      await expect(sidebarToggle).toHaveAttribute("aria-expanded", "true", { timeout: 5_000 });
    });

    await test.step("Mod+Shift+M opens the model picker", async () => {
      const picker = page.getByRole("listbox");
      await expect(picker).toHaveCount(0);
      await page.keyboard.press(mod("Shift+KeyM"));
      await expect(picker).toBeVisible({ timeout: 5_000 });
      await expect(picker).toContainText("Fixture Model Alpha");
      await page.keyboard.press("Escape");
      await expect(picker).toHaveCount(0, { timeout: 5_000 });
    });

    await test.step("Mod+, opens Settings, as does the same key reported by an IME and the File menu item", async () => {
      const modal = page.locator('[role="dialog"][aria-modal="true"]');
      await page.keyboard.press(mod(","));
      await modal.waitFor({ state: "visible", timeout: 5_000 });
      await expect(modal).not.toContainText(CHORD_TEXT["mod+shift+m"]);
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 5_000 });

      await page.locator("textarea").first().focus();
      // The chord's modifier as a mac keyboard reports it: Cmd there, Ctrl elsewhere.
      await page.evaluate((modifier: { metaKey: true } | { ctrlKey: true }) => {
        document.querySelector("textarea")?.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Process", code: "Comma", keyCode: 229, ...modifier, bubbles: true, cancelable: true,
        }));
      }, mac ? { metaKey: true } : { ctrlKey: true });
      await modal.waitFor({ state: "visible", timeout: 5_000 });
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 5_000 });

      await app.evaluate(({ Menu }) => { Menu.getApplicationMenu().getMenuItemById("app.settings.open").click(); });
      await modal.waitFor({ state: "visible", timeout: 5_000 });
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 5_000 });

      await page.keyboard.press(mod("Shift+Comma"));
      await modal.waitFor({ state: "visible", timeout: 5_000 });
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 5_000 });
    });

    await test.step("Mod+/ opens the shortcuts dialog, menu clicks are blocked while it is open, and Escape unblocks them", async () => {
      const shortcutsDialog = page.locator('[role="dialog"][aria-modal="true"]');
      await expect(shortcutsDialog).toHaveCount(0);
      await expect(betaMessage).toBeVisible();
      await page.keyboard.press(mod("/"));
      await expect(shortcutsDialog).toBeVisible({ timeout: 5_000 });
      await expect(shortcutsDialog).toContainText(CHORD_TEXT["mod+n"]);
      await expect(shortcutsDialog).toContainText(CHORD_TEXT["mod+/"]);
      await expect(shortcutsDialog).toContainText(CHORD_TEXT["mod+shift+,"]);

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
      await page.keyboard.press(mod("b"));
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

    await test.step("Mod+W closes the terminal tab, and the panel with it", async () => {
      await page.keyboard.press(mod("w"));
      await expect(terminalSection).toHaveCount(0, { timeout: 10_000 });
      await expect(rightPanel).toHaveClass(/right-panel-closed/, { timeout: 10_000 });
    });

    await test.step("Mod+W closes an open panel that has no tab", async () => {
      await page.keyboard.press(mod("Shift+KeyE"));
      await expect(rightPanel).toHaveClass(/right-panel-open/, { timeout: 5_000 });
      await page.keyboard.press(mod("w"));
      await expect(rightPanel).toHaveClass(/right-panel-closed/, { timeout: 5_000 });
    });

    await test.step("Mod+W with the right panel closed leaves it closed and leaves the window open", async () => {
      await expect(rightPanel).toHaveClass(/right-panel-closed/);
      await page.keyboard.press(mod("w"));
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      await expect(rightPanel).toHaveClass(/right-panel-closed/);
      expect(page.isClosed()).toBe(false);
      const windowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
      expect(windowCount).toBe(1);
    });

    await test.step("Mod+Shift+E toggles the right panel", async () => {
      await page.keyboard.press(mod("Shift+KeyE"));
      await expect(rightPanel).toHaveClass(/right-panel-open/, { timeout: 5_000 });
      await page.keyboard.press(mod("Shift+KeyE"));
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
