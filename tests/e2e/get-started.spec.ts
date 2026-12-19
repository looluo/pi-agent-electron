import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { launchApp } from "./helpers";

/**
 * Upstream 0.23.0 replaces the no-project placeholder with a "Get started"
 * page: a starter project, today's default folder, or one the user picks
 * (pi-web #2131). There the page calls POST /api/starter-project and
 * /api/default-cwd; here each is an IPC twin, and the folder it names is then
 * selected through cwdValidate like any other. The app's home is this test's
 * own directory, so nothing is written into the real one.
 */

function localDateStamp(now = new Date()): string {
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
}

/** An agent home with no session and no model, under a home folder of its own. */
function emptyAgentHome(): { home: string; agentDir: string } {
  const home = join(process.env.PI_E2E_TEST_DIR!, "get-started-home");
  const agentDir = join(home, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  return { home, agentDir };
}

/** The folder the composer in use starts its session in, as its project button names it. */
function composerFolder(page: import("@playwright/test").Page) {
  return page.locator(".project-picker-button").first();
}

test("the no-project page offers a starter project and today's default folder", async () => {
  const { home, agentDir } = emptyAgentHome();
  const { app, page } = await launchApp({
    PI_CODING_AGENT_DIR: agentDir,
    PI_WEB_USER_DATA_DIR: join(process.env.PI_E2E_TEST_DIR!, "user-data-get-started"),
    HOME: home,
    USERPROFILE: home,
  });

  try {
    await test.step("before a project is picked, the page names where each choice goes", async () => {
      const started = page.locator("section.get-started");
      await expect(started).toBeVisible({ timeout: 20_000 });
      const choices = started.locator(".project-onboarding-option");
      await expect(choices).toHaveCount(3);
      // Where a click writes, so the user knows before choosing: the page builds
      // both from the names the main process creates the folders under.
      await expect(choices.nth(0).locator(".project-onboarding-path")).toHaveText(`~/pi-cwd/starter`);
      await expect(choices.nth(1).locator(".project-onboarding-path")).toHaveText(`~/pi-cwd/${localDateStamp()}`);
      await expect(choices.nth(2).locator(".project-onboarding-path")).toHaveCount(0);
      expect(existsSync(join(home, "pi-cwd"))).toBe(false);
    });

    await test.step("the starter project is created with its sample files and becomes the session's folder", async () => {
      await page.locator("section.get-started .project-onboarding-option").nth(0).click();
      const starter = join(home, "pi-cwd", "starter");
      await expect
        .poll(() => (existsSync(starter) ? readdirSync(starter).sort() : []), { timeout: 10_000 })
        .toEqual(["AGENTS.md", "notes.md", "sales.csv"]);
      // A new composer in that folder, as any other pick gives.
      await expect(composerFolder(page)).toBeVisible({ timeout: 20_000 });
      await expect(composerFolder(page)).toHaveAttribute("title", starter);
      // "Get started" goes on in the composer: the project step is done and its choices are gone.
      await expect(page.locator(".project-onboarding-grid")).toHaveCount(0);
      await expect(page.locator(".get-started-step.is-done")).toHaveCount(1);
    });

    await test.step("today's default folder sits beside it, and is selected like any other folder", async () => {
      const created = await page.evaluate(() => window.pi.defaultCwd());
      const today = join(home, "pi-cwd", localDateStamp());
      expect(created).toEqual({ cwd: today });
      expect(existsSync(today)).toBe(true);
      // The page passes the folder through cwdValidate (useCustomProjectPath),
      // which is what adds it to the file allow-list.
      const validated = await page.evaluate((cwd: string) => window.pi.cwdValidate(cwd), today);
      expect(validated.status).toBe(200);
      const listed = await page.evaluate(
        (cwd: string) => fetch(`pifile://local/${cwd.split("/").filter(Boolean).map(encodeURIComponent).join("/")}?type=list`).then((r) => r.status),
        today,
      );
      expect(listed).toBe(200);
    });

    await test.step("with no model, the composer's page offers the common providers", async () => {
      const enabled = await page.evaluate(() => window.pi.modelsEnabledGet(null));
      const available = (enabled.body as { availableTotal?: number } | null)?.availableTotal;
      test.info().annotations.push({ type: "availableTotal", description: String(available) });
      // A machine whose environment hands pi a key has a model: the step is left out there.
      if (available !== 0) return;
      // ModelOnboarding reads the provider lists through the same bridge Settings › Models does.
      await expect(page.locator(".model-onboarding-more")).toBeVisible({ timeout: 20_000 });
      const listed = await page.evaluate(() => window.pi.authProviders());
      expect(Array.isArray(listed.oauthProviders) || Array.isArray(listed.apiKeyProviders)).toBe(true);
    });
  } finally {
    await app.close();
  }
});
