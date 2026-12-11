import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import path from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { setDisableModelInvocation } from "@/lib/skill-frontmatter";
import type { SkillInfo, SkillInstallScope, SkillSearchResult, SkillToggleResult } from "@/lib/api-types";
import { loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { errorCode, errorMessage } from "@/lib/errors";
import { readRegularFileText } from "@/lib/regular-file";
import { isExistingPathWithinRoots } from "@/lib/path-security";
import { runNpx } from "@/lib/npx";
import { getProjectTrustStatus } from "@/lib/project-trust";
import { checkSkillUpdates, buildSkillUpdateArgs } from "@/lib/skill-updates";
import { waitForPathRepair } from "./shell-path";

/**
 * Ports of app/api/skills/{route,check,install,search,update}.
 */

type StatusBody = { status: number; body: Record<string, unknown> };

const ANSI_RE = /\x1B\[[0-9;]*m/g;
const DEFAULT_LIMIT = 50;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;
const SEARCH_API_BASE = process.env.SKILLS_API_URL || "https://skills.sh";

interface SkillsApiSkill {
  id?: string;
  name?: string;
  source?: string;
  installs?: number;
}

interface SkillsApiResponse {
  skills?: SkillsApiSkill[];
}

function parseLimit(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.floor(num)));
}

function compactInstalls(count: number, unit: number): string {
  return (count / unit).toFixed(1).replace(/\.0$/, "");
}

function formatInstalls(count?: number): string {
  if (!count || count <= 0) return "";
  // The unit follows the rounding: 999,950 rounds to 1000K, which reads as 1M.
  const thousands = compactInstalls(count, 1_000);
  if (count >= 1_000_000 || thousands === "1000") return `${compactInstalls(count, 1_000_000)}M installs`;
  if (count >= 1_000) return `${thousands}K installs`;
  return `${count} install${count === 1 ? "" : "s"}`;
}

function parseSearchOutput(raw: string): SkillSearchResult[] {
  const clean = raw.replace(ANSI_RE, "");
  const results: SkillSearchResult[] = [];
  const lines = clean.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const pkgMatch = line.match(/^([\w.\-]+\/[\w.\-@:]+)\s+([\d.,]+[KMB]?\s+installs)$/);
    if (pkgMatch) {
      const urlLine = lines[i + 1]?.trim().replace(/^└\s*/, "");
      results.push({
        package: pkgMatch[1],
        installs: pkgMatch[2],
        url: urlLine?.startsWith("https://") ? urlLine : "",
      });
    }
  }
  return results;
}

async function searchSkillsApi(query: string, limit: number): Promise<SkillSearchResult[]> {
  const url = `${SEARCH_API_BASE}/api/search?q=${encodeURIComponent(query)}&limit=${limit}`;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`skills.sh search failed: HTTP ${res.status}`);

  const data = (await res.json()) as SkillsApiResponse;
  return (data.skills ?? [])
    .map((skill) => {
      const name = skill.name?.trim();
      const source = skill.source?.trim();
      const slug = skill.id?.trim();
      if (!name || (!source && !slug)) return null;

      const pkg = `${source || slug}@${name}`;
      return {
        package: pkg,
        installs: formatInstalls(skill.installs),
        url: slug ? `${SEARCH_API_BASE}/${slug}` : "",
      };
    })
    .filter((skill): skill is SkillSearchResult => skill !== null)
    .sort((a, b) => parseInstallCount(b.installs) - parseInstallCount(a.installs));
}

function parseInstallCount(installs: string): number {
  const match = installs.match(/^([\d.]+)([KMB])?\s+installs?$/);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return 0;
  const multiplier = match[2] === "B" ? 1_000_000_000 : match[2] === "M" ? 1_000_000 : match[2] === "K" ? 1_000 : 1;
  return value * multiplier;
}

/** GET /api/skills?cwd= */
/** Port of GET /api/skills/content (upstream ae34240 + f17a73a's document
 * param): the detail pane's instructions, or the Markdown document a relative
 * link names under the skill's folder. The resource loader stays the
 * allow-list — accepting any readable Markdown path would turn the Skills
 * panel into a general filesystem reader. */
export async function skillsContent(cwd: string | null, filePath: string | null, document?: string | null): Promise<StatusBody> {
  // Skill instructions should stay small enough to inspect without a large response.
  const SKILL_CONTENT_MAX_BYTES = 1024 * 1024;
  const MARKDOWN_FILE = /\.(md|markdown)$/i;
  if (!cwd) return { status: 400, body: { error: "cwd required" } };
  if (!filePath) return { status: 400, body: { error: "filePath required" } };
  try {
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return { status: 403, body: { error: "Access denied" } };
    }
    const { skills } = await loadSkillsWithInstallInfo(cwd);
    const skill = skills.find((item) => item.filePath === filePath);
    if (!skill) {
      return { status: 404, body: { error: "Skill not found" } };
    }
    let target = skill.filePath;
    if (document != null) {
      // The client sends a normalized path. A `..` after a link names one file
      // to path.join() and realpath, another to the filesystem (#748).
      if (path.isAbsolute(document) || /[\\:\0]/.test(document) || document.split("/").includes("..")) {
        return { status: 400, body: { error: "Document path must stay inside the skill folder" } };
      }
      if (!MARKDOWN_FILE.test(document)) return { status: 415, body: { error: "Only Markdown documents can be opened" } };
      target = path.join(skill.baseDir, document);
      if (!existsSync(target)) return { status: 404, body: { error: "Skill document not found" } };
      if (!isExistingPathWithinRoots(target, new Set([skill.baseDir]))) return { status: 403, body: { error: "Document is outside the skill folder" } };
      if (!MARKDOWN_FILE.test(realpathSync(target))) return { status: 415, body: { error: "Only Markdown documents can be opened" } };
      const stats = statSync(target);
      if (!stats.isFile()) return { status: 400, body: { error: "Skill document is not a regular file" } };
      if (stats.size > SKILL_CONTENT_MAX_BYTES) return { status: 413, body: { error: "Skill document is larger than 1 MiB" } };
    }
    const content = readRegularFileText(target, SKILL_CONTENT_MAX_BYTES);
    if (content === undefined) {
      return { status: 404, body: { error: "Skill file not found" } };
    }
    return { status: 200, body: { content } };
  } catch (error) {
    // Node's errors name the path; a document's answer stays without one.
    if (document != null) return { status: 500, body: { error: "Skill document could not be read" } };
    return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

export async function skillsList(cwd: string | null): Promise<StatusBody> {
  if (!cwd) return { status: 400, body: { error: "cwd required" } };
  try {
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return { status: 403, body: { error: "Access denied" } };
    }
    return { status: 200, body: await loadSkillsWithInstallInfo(cwd) as unknown as Record<string, unknown> };
  } catch (e) {
    return { status: 500, body: { error: String(e) } };
  }
}

type ToggleRefusal = Omit<SkillToggleResult, "filePath"> & { status: number; error: string };

const READ_ONLY_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

async function checkSkillsCwd(cwd: unknown): Promise<StatusBody | null> {
  if (typeof cwd !== "string" || !cwd) return { status: 400, body: { error: "cwd required" } };
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }
  return null;
}

/** Edits one loaded skill's file, or returns the status and message that refused it. */
function toggleSkillFile(
  filePath: string,
  disableModelInvocation: boolean,
  skills: SkillInfo[],
): ToggleRefusal | null {
  if (!skills.some((item) => item.filePath === filePath) || !existsSync(filePath)) {
    return { status: 404, error: "Skill not found" };
  }
  const content = readFileSync(filePath, "utf8");
  const updated = setDisableModelInvocation(content, disableModelInvocation);
  if (updated === content) return null;
  try {
    writeFileSync(filePath, updated, "utf8");
  } catch (e) {
    const code = errorCode(e);
    if (code && READ_ONLY_CODES.has(code)) return { status: 409, error: "Skill file is read-only", code: "read_only" };
    throw e;
  }
  return null;
}

/** PATCH /api/skills — surgical disable-model-invocation toggle. */
export async function skillsToggle(
  cwd: string | null,
  filePath: string,
  disableModelInvocation: boolean,
): Promise<StatusBody> {
  try {
    if (typeof disableModelInvocation !== "boolean") {
      return { status: 400, body: { error: "disableModelInvocation must be a boolean" } };
    }
    if (typeof filePath !== "string" || !filePath) return { status: 400, body: { error: "filePath required" } };
    const refusedCwd = await checkSkillsCwd(cwd);
    if (refusedCwd) return refusedCwd;
    const { skills } = await loadSkillsWithInstallInfo(cwd!);
    const refused = toggleSkillFile(filePath, disableModelInvocation, skills);
    if (refused) {
      const { status, ...answer } = refused;
      return { status, body: answer };
    }
    return { status: 200, body: { success: true } };
  } catch (e) {
    return { status: 500, body: { error: String(e) } };
  }
}

/** PATCH /api/skills bulk form (upstream eceac13): toggle many SKILL.md files,
 *  one result each, so one refusal does not stop the rest. */
export async function skillsBulkToggle(
  cwd: string | null,
  filePaths: string[],
  disableModelInvocation: boolean,
): Promise<StatusBody> {
  try {
    if (!Array.isArray(filePaths) || !filePaths.every((item) => typeof item === "string" && item)) {
      return { status: 400, body: { error: "filePaths must be a list of paths" } };
    }
    if (typeof disableModelInvocation !== "boolean") {
      return { status: 400, body: { error: "disableModelInvocation must be a boolean" } };
    }
    const refusedCwd = await checkSkillsCwd(cwd);
    if (refusedCwd) return refusedCwd;
    const { skills } = await loadSkillsWithInstallInfo(cwd!);
    const results: SkillToggleResult[] = [];
    for (const target of new Set(filePaths)) {
      try {
        const refused = toggleSkillFile(target, disableModelInvocation, skills);
        if (!refused) results.push({ filePath: target });
        else if (refused.code) results.push({ filePath: target, error: refused.error, code: refused.code });
        else results.push({ filePath: target, error: refused.error });
      } catch (e) {
        results.push({ filePath: target, error: errorMessage(e) });
      }
    }
    return { status: 200, body: { results } };
  } catch (e) {
    return { status: 500, body: { error: String(e) } };
  }
}

/** POST /api/skills/check */
export async function skillsCheck(body: Record<string, unknown>): Promise<StatusBody> {
  try {
    // `npx` below resolves Node from PATH; wait for the startup PATH repair.
    await waitForPathRepair();
    const cwd = typeof body.cwd === "string" ? body.cwd : "";
    if (!cwd) return { status: 400, body: { error: "cwd required" } };
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return { status: 403, body: { error: "Access denied" } };
    }

    const pkg = typeof body.package === "string" ? body.package : undefined;
    const scope = body.scope === "global" || body.scope === "project"
      ? body.scope as SkillInstallScope
      : undefined;
    if ((pkg && !scope) || (!pkg && scope)) {
      return { status: 400, body: { error: "package and scope must be provided together" } };
    }

    const { skills } = await loadSkillsWithInstallInfo(cwd);
    const installs = skills
      .map((skill) => skill.install)
      .filter((install): install is NonNullable<typeof install> => Boolean(install))
      .filter((install) => !pkg || (install.package === pkg && install.scope === scope));

    if (pkg && installs.length === 0) {
      return { status: 404, body: { error: "Installed skill not found" } };
    }

    const updates = await checkSkillUpdates(installs, {
      githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
    });
    return { status: 200, body: { updates } };
  } catch (error) {
    return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

/** POST /api/skills/install */
export async function skillsInstall(body: Record<string, unknown>): Promise<StatusBody> {
  try {
    // `npx` below resolves Node from PATH; wait for the startup PATH repair.
    await waitForPathRepair();
    const pkg = typeof body.package === "string" ? body.package : undefined;
    const scope = typeof body.scope === "string" ? body.scope : undefined;
    const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
    if (!pkg?.trim()) return { status: 400, body: { error: "package required" } };

    const isGlobal = scope !== "project";
    if (!isGlobal) {
      if (!cwd) return { status: 400, body: { error: "cwd required for project install" } };
      const allowedRoots = await getAllowedFileRoots();
      if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
        return { status: 403, body: { error: "Access denied" } };
      }
      if (!getProjectTrusted(cwd)) {
        return {
          status: 403,
          body: { error: "Project resources must be trusted before installing project skills" },
        };
      }
    }
    const args = ["skills", "add", pkg.trim(), "-y", "--agent", "pi"];
    if (isGlobal) args.push("-g");

    const { stdout, stderr } = await runNpx(args, {
      timeout: 60000,
      cwd: !isGlobal && cwd ? cwd : undefined,
    });

    const output = (stdout + stderr).replace(ANSI_RE, "");
    const success = /Installation complete|Installed \d+ skill/.test(output);
    if (!success) {
      return { status: 500, body: { error: output.slice(-300) || "Install failed" } };
    }
    return { status: 200, body: { success: true, output } };
  } catch (e: unknown) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    const output = ((err.stdout ?? "") + (err.stderr ?? "")).replace(ANSI_RE, "");
    return { status: 500, body: { error: output || (err.message ?? String(e)) } };
  }
}

function getProjectTrusted(cwd: string): boolean {
  return getProjectTrustStatus(cwd, getAgentDir()).trusted;
}

/** POST /api/skills/search */
export async function skillsSearch(query: string, rawLimit: unknown): Promise<StatusBody> {
  try {
    if (!query?.trim()) return { status: 400, body: { error: "query required" } };
    const limit = parseLimit(rawLimit);

    try {
      const results = await searchSkillsApi(query.trim(), limit);
      return { status: 200, body: { results } };
    } catch {
      const { stdout, stderr } = await runNpx(["skills", "find", query.trim()], {
        timeout: 20000,
        });

      const results = parseSearchOutput(stdout + stderr).slice(0, limit);
      return { status: 200, body: { results } };
    }
  } catch (e: unknown) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    const raw = (err.stdout ?? "") + (err.stderr ?? "");
    const results = raw ? parseSearchOutput(raw) : [];
    if (results.length > 0) return { status: 200, body: { results } };
    return { status: 500, body: { error: err.message ?? String(e) } };
  }
}

/** POST /api/skills/update */
export async function skillsUpdate(body: Record<string, unknown>): Promise<StatusBody> {
  try {
    const cwd = typeof body.cwd === "string" ? body.cwd : "";
    const pkg = typeof body.package === "string" ? body.package : "";
    const scope = body.scope === "global" || body.scope === "project"
      ? body.scope as SkillInstallScope
      : undefined;
    if (!cwd || !pkg || !scope) {
      return { status: 400, body: { error: "cwd, package, and scope are required" } };
    }
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return { status: 403, body: { error: "Access denied" } };
    }

    const { skills } = await loadSkillsWithInstallInfo(cwd);
    const skill = skills.find(
      (item) => item.install?.package === pkg && item.install.scope === scope,
    );
    if (!skill?.install) {
      return { status: 404, body: { error: "Installed skill not found" } };
    }
    if (!skill.install.canCheckForUpdates) {
      return { status: 400, body: { error: "This skill cannot be updated automatically" } };
    }

    const { stdout, stderr } = await runNpx(buildSkillUpdateArgs(skill.install), {
      timeout: 60_000,
      cwd: scope === "project" ? cwd : undefined,
    });

    const refreshed = await loadSkillsWithInstallInfo(cwd);
    const updatedSkill = refreshed.skills.find(
      (item) => item.install?.package === pkg && item.install.scope === scope,
    );
    return {
      status: 200,
      body: {
        success: true,
        skill: updatedSkill,
        output: `${stdout}${stderr}`.slice(-500),
      },
    };
  } catch (error: unknown) {
    const detail = error as { stdout?: string; stderr?: string; message?: string };
    const output = `${detail.stdout ?? ""}${detail.stderr ?? ""}`;
    return { status: 500, body: { error: output || detail.message || String(error) } };
  }
}
