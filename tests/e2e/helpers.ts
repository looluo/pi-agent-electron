import { _electron, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const ROOT = resolve(__dirname, "..", "..");
export const MAIN_JS = resolve(ROOT, "out", "main", "main.mjs");

function testDirectory(): string {
  const directory = process.env.PI_E2E_TEST_DIR;
  if (!directory) throw new Error("E2E isolation was not initialized by globalSetup");
  return directory;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** How many providers a credentials file holds. Zero when it is missing or empty (pi keeps
 *  auth.json as `{}` once the last login is removed). Null when it is there but cannot be
 *  read as one, which does not say there are no credentials: the spec then runs, and the
 *  app reports what is wrong. */
function providersIn(file: string, providersOf: (data: Record<string, unknown>) => unknown): number | null {
  if (!existsSync(file)) return 0;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;
  const providers = providersOf(data);
  return providers === undefined ? 0 : isRecord(providers) ? Object.keys(providers).length : null;
}

/** Why the specs that send a real prompt are skipped in this run, or null when they can run.
 *  The agent home holds a login (auth.json, one entry per provider) or a provider configured
 *  by hand (models.json); setup.ts copies both there, and only those. A key pi finds in the
 *  environment gives the app a model too, but is not looked for: a prompt costs money, so
 *  the specs stay skipped unless a file says there is something to send it to. */
export function missingCredentialsReason(): string | null {
  // A run always has the variable from setup.ts. Without it nothing can be said (a `--list`
  // runs no global setup), and a file that throws while it loads cannot even be listed.
  const agentHome = process.env.PI_CODING_AGENT_DIR;
  if (!agentHome) return null;
  const logins = providersIn(join(agentHome, "auth.json"), (data) => data);
  const configured = providersIn(join(agentHome, "models.json"), (data) => data.providers);
  if (logins === null || configured === null) return null;
  if (logins + configured > 0) return null;
  return "needs a model that answers real prompts: no login in auth.json and no provider in models.json "
    + "in the agent directory (PI_CODING_AGENT_DIR, else ~/.pi/agent)";
}

/** Skip every test in the calling file when this run has no credentials for a real prompt.
 *  It must run while the file loads, so that the tests are reported as skipped, not as run
 *  and skipped midway. */
export function skipWithoutCredentials(): void {
  const reason = missingCredentialsReason();
  test.skip(reason !== null, reason ?? undefined);
}

/** Create an isolated agent home (sessions root) containing exactly one
 *  session file for a workspace under it. `entries` are the JSONL entries
 *  after the session header (which the helper writes with cwd=workspace). */
export async function createAgentHomeFixture(entries: string[]): Promise<string> {
  const agentHome = join(testDirectory(), "fixture-agent");
  rmSync(agentHome, { recursive: true, force: true });
  const workspace = join(agentHome, "workspace");
  mkdirSync(workspace, { recursive: true });
  // Pass the session directory explicitly: the test runner's agent home is
  // different from the fixture agent home passed to the Electron child.
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const sessionDir = dirname(SessionManager.create(workspace, join(agentHome, "sessions", "fixture")).getSessionFile());
  mkdirSync(sessionDir, { recursive: true });
  const header = JSON.stringify({
    type: "session", version: 3, id: "01e2e000-0000-7000-8000-00000000f1a7",
    timestamp: "2026-09-08T00:00:00.000Z", cwd: workspace,
  });
  writeFileSync(
    join(sessionDir, "2026-09-08T00-00-00-000Z_01e2e000-0000-7000-8000-00000000f1a7.jsonl"),
    [header, ...entries].join("\n") + "\n",
  );
  return agentHome;
}

/** Launch the built app (run `npm run build` first) with a clean userData dir.
 *  `extraEnv` overrides the main-process environment (e.g. an isolated
 *  PI_CODING_AGENT_DIR for session fixtures). */
export async function launchApp(extraEnv?: Record<string, string>): Promise<{ app: ElectronApplication; page: Page }> {
  const userData = join(testDirectory(), "user-data");
  const app = await _electron.launch({
    args: [MAIN_JS, "--user-data-dir", userData, "--remote-allow-origins=*"],
    // Electron goes by the variable, not by --user-data-dir, for where it keeps its profile.
    // Without it the app uses ~/Library/Application Support/Electron, which `npm run dev`
    // shares: the run would start from that state and leave its own behind in the home folder.
    env: { ...process.env, NODE_ENV: "production", PI_WEB_USER_DATA_DIR: userData, ...extraEnv },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  return { app, page };
}

/** Evaluate inside the renderer (window context). */
export async function evalPi<T>(page: Page, expression: string): Promise<T> {
  return page.evaluate(expression);
}
