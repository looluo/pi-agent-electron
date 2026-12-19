import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createAgentHomeFixture, launchApp } from "./helpers";

/**
 * Regression: plugin install must work when the app is launched with a
 * GUI-like environment. macOS Finder/Dock launches inherit launchd's minimal
 * PATH (/usr/bin:/bin:/usr/sbin:/sbin), so DefaultPackageManager's
 * spawn("npm", …) failed with ENOENT ("spawn npm ENOENT" in the install
 * dialog). The main process now repairs PATH at startup (static tool dirs
 * + login-shell capture). This spec scrubs PATH to the launchd shape to
 * reproduce the GUI launch and installs a real npm package over IPC.
 *
 * macOS-only: Windows GUI launches inherit the full registry PATH (system +
 * user), the minimal-PATH environment does not exist there, and the PATH
 * repair is deliberately a no-op on win32.
 */

const isWindows = process.platform === "win32";

test.skip(isWindows, "launchd minimal-PATH launches are macOS-only; win32 GUI launches inherit the full registry PATH");

/** A home folder of the test's own for the app to launch with, so that the default folder it
 *  creates (~/pi-cwd/<date>) and what npm writes, its cache included, land in the test
 *  directory instead of the developer's home. Returned as the environment that carries it. */
function appHome(): { home: string; env: Record<string, string> } {
  const home = join(process.env.PI_E2E_TEST_DIR!, "plugin-install-home");
  mkdirSync(home, { recursive: true });
  // A developer's home gives the app two things this one lacks:
  //  - Shell init files. The repair's second layer asks the login shell (`$SHELL -ilc env`),
  //    which is where a machine keeps the path to node when it is in none of the static tool
  //    dirs (nvm, volta, CI's setup-node). Write into them the PATH this suite runs with.
  //  - .npmrc, which names the registry the developer's network reaches (a mirror,
  //    commonly). npm looks for it under HOME, so name the real one.
  const env: Record<string, string> = { HOME: home };
  const path = `export PATH='${(process.env.PATH ?? "").replaceAll("'", "'\\''")}'\n`;
  for (const name of [".zprofile", ".bash_profile"]) writeFileSync(join(home, name), path);
  const npmrc = join(homedir(), ".npmrc");
  if (existsSync(npmrc)) env.npm_config_userconfig = npmrc;
  return { home, env };
}

test("plugin install survives a launchd-like minimal PATH", async () => {
  const agentHome = await createAgentHomeFixture([
    JSON.stringify({
      type: "message", id: "path-u1", parentId: null, timestamp: "2026-09-08T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "path fixture e2e" }] },
    }),
  ]);
  const { home, env: homeEnv } = appHome();
  const { app, page } = await launchApp({
    ...homeEnv,
    PI_CODING_AGENT_DIR: agentHome,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", // launchd default, no /opt/homebrew/bin
  });

  const cwd = (await page.evaluate("window.pi.defaultCwd()")) as { cwd: string };
  // Today's ~/pi-cwd/<YYYYMMDD> (local date), the starter project's parent, under the
  // home the app was given.
  expect(cwd.cwd).toMatch(/pi-cwd[\\/]\d{8}$/);
  expect(cwd.cwd.startsWith(home + "/")).toBe(true);

  // The default folder is selected like any other (upstream 433d09ea): the page
  // passes it through cwdValidate, which is what adds it to the file allow-list.
  const validated = await page.evaluate(`window.pi.cwdValidate(${JSON.stringify(cwd.cwd)})`);
  expect(validated.status).toBe(200);

  const install = await page.evaluate(
    `window.pi.pluginsAction({ action: "install", source: "npm:is-odd@3.0.1", scope: "global", cwd: ${JSON.stringify(cwd.cwd)} })`,
  ) as { status: number; body?: { error?: string; packages?: { source: string; status: string }[] } };

  // The dead symptom must not appear; the package must be installed.
  expect(install.body?.error).toBeUndefined();
  expect(install.status).toBe(200);
  const pkg = install.body?.packages?.find((p) => p.source === "npm:is-odd@3.0.1");
  expect(pkg?.status).toMatch(/^(installed|loaded)$/);

  await app.close();
});
