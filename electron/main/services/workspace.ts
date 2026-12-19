import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import { homedir } from "os";
import { isAbsolute, resolve } from "path";
import { stat as statAsync } from "fs/promises";
import { statSync, mkdirSync, lstatSync, type Stats } from "fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  allowFileRoot,
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
  isWindowsAbsolutePath,
} from "@/lib/file-access";
import { readProjectMcpServers } from "@/lib/mcp-config-read";
import { projectIdentityKey } from "@/lib/project-identity";
import { resolveProject, addWorktree, findCurrentWorktreePath, isWorktreeRoot, listWorktrees, removeWorktree } from "@/lib/worktree";
import {
  getBrowseStartDirectory,
  getParentDirectory,
  isHomeRelative,
  listDirectories,
  listWindowsDrives,
  resolveDirectory,
  shouldShowWindowsDrivePicker,
} from "@/lib/directory-browser";
import { getProjectTrustStatus, trustProject } from "@/lib/project-trust";
import { destroyRpcSessionsForCwd, hasBusyRpcSessionForCwd } from "@/lib/rpc-manager";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getGitStatus, getGitFileDiff } from "@/lib/git-changes";
import { readOnlyGitEnvironment } from "@/lib/git-environment";
import { errorMessage } from "@/lib/errors";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { hasParentDirectorySegment } from "@/lib/path-security";
import { buildEntriesFromFiles, filterFileEntries, type FileIndexEntry } from "@/lib/file-fuzzy";
import { listAtPath } from "@/lib/path-listing";
import { defaultCwdPath } from "@/lib/default-cwd";
import { ensureStarterProject } from "@/lib/starter-project";
import { runtimeHome } from "@/lib/runtime-home";

/**
 * Ports of app/api/{cwd/validate, cwd/browse, default-cwd, starter-project,
 * home, project-trust, worktrees, git/status, git/diff, file-index}.
 */

const execFileAsync = promisify(execFile);

function normalizeCwd(cwd: string): string {
  if (cwd === "~") return runtimeHome();
  if (isHomeRelative(cwd)) return resolve(runtimeHome(), cwd.slice(2));
  return isAbsolute(cwd) ? cwd : resolve(cwd);
}

/** POST /api/cwd/validate */
export async function cwdValidate(cwd: string) {
  const trimmed = typeof cwd === "string" ? cwd.trim() : "";
  if (!trimmed) return { status: 400, body: { error: "Path is required" } };

  const normalizedCwd = normalizeCwd(trimmed);
  let stat: Stats;
  try {
    stat = statSync(normalizedCwd);
  } catch (error) {
    // Typed only when nothing is there: the page forgets such a folder
    // (#1879), and must not forget one it merely could not read.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: 400, body: cwdMissingBody(cwd) };
    return { status: 400, body: { error: errorMessage(error) } };
  }
  if (!stat.isDirectory()) {
    return { status: 400, body: { error: `Path is not a directory: ${cwd}` } };
  }

  allowFileRoot(normalizedCwd);
  const project = await resolveProject(normalizedCwd);
  return {
    status: 200,
    body: {
      success: true,
      cwd: normalizedCwd,
      projectRoot: project.projectRoot,
      projectKey: projectIdentityKey(project.projectRoot),
    },
  };
}

/** GET /api/cwd/browse */
export async function cwdBrowse(requested: string | undefined) {
  const trimmed = requested?.trim();
  if (shouldShowWindowsDrivePicker(trimmed)) {
    return {
      path: "",
      parentPath: null,
      drives: await listWindowsDrives(),
      directories: [],
    };
  }

  const candidate = getBrowseStartDirectory(trimmed);
  let resolved: string;
  try {
    resolved = await resolveDirectory(candidate);
  } catch {
    return { notFound: true as const };
  }

  const directoryStat = await statAsync(resolved);
  if (!directoryStat.isDirectory()) {
    return { badRequest: true as const };
  }

  const directories = await listDirectories(resolved);
  return { path: resolved, parentPath: getParentDirectory(resolved), directories };
}

/** POST /api/default-cwd — creates ~/pi-cwd/<YYYYMMDD> (local date), the starter project's
 *  parent. The page then selects it through cwdValidate like any other directory. */
export function defaultCwd() {
  try {
    const dir = defaultCwdPath();
    mkdirSync(dir, { recursive: true });
    return { cwd: dir };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/** POST /api/starter-project — creates ~/pi-cwd/starter with its sample files when the
 *  folder is new (lib/starter-project.ts) and returns the path. */
export function starterProject() {
  try {
    return { cwd: ensureStarterProject() };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/** GET /api/home */
export function home() {
  return { home: homedir() };
}

async function validateTrustedCwd(value: unknown): Promise<{ cwd: string } | { error: string; status: number }> {
  if (typeof value !== "string" || !value.trim()) {
    return { error: "cwd required", status: 400 };
  }
  const cwd = resolve(value);
  try {
    if (!(await statAsync(cwd)).isDirectory()) {
      return { error: "cwd must be a directory", status: 400 };
    }
  } catch {
    return { error: "Directory does not exist", status: 400 };
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { error: "Access denied", status: 403 };
  }
  return { cwd };
}

/** GET /api/project-trust?cwd= */
export async function projectTrustGet(cwd: string | null) {
  const result = await validateTrustedCwd(cwd);
  if ("error" in result) return { status: result.status, body: { error: result.error } };
  const agentDir = getAgentDir();
  // The trust dialog lists the project's MCP servers before anyone trusts the
  // folder (ADR 0006). Reads the files only: no server is spawned, no value
  // resolved, no `!command` run.
  let listing: Record<string, unknown> = {};
  try {
    const read = await readProjectMcpServers({ agentDir, cwd: result.cwd, allowedRoots: await getAllowedFileRoots() });
    listing = { mcpFile: read.file, mcpServers: read.servers };
  } catch (error) {
    listing = { mcpServers: [], mcpError: error instanceof Error ? error.message : String(error) };
  }
  try {
    return { status: 200, body: { ...getProjectTrustStatus(result.cwd, agentDir), ...listing } as unknown as Record<string, unknown> };
  } catch (error) {
    // trust.json unreadable or locked past the store's short wait.
    return { status: 500, body: { error: error instanceof Error ? error.message : String(error), reason: "trust-unreadable", ...listing } };
  }
}

/** POST /api/project-trust { cwd } */
export async function projectTrustPost(cwd: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const result = await validateTrustedCwd(cwd);
  if ("error" in result) return { status: result.status, body: { error: result.error } };

  const agentDir = getAgentDir();
  const current = getProjectTrustStatus(result.cwd, agentDir);
  if (!current.requiresTrust) {
    return { status: 409, body: { error: "This project has no resources that require trust" } };
  }
  if (hasBusyRpcSessionForCwd(result.cwd)) {
    return { status: 409, body: { error: "Wait for the active session to finish before trusting this project" } };
  }

  const status = trustProject(result.cwd, agentDir);
  destroyRpcSessionsForCwd(result.cwd);
  invalidateModelsCache();
  return { status: 200, body: status as unknown as Record<string, unknown> };
}

/** Same gate as /api/files (spec: single security boundary). */
async function checkCwdAllowed(cwd: string): Promise<{ error: string; status: number } | null> {
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(cwd, allowedRoots) || !isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { error: "Access denied", status: 403 };
  }
  return null;
}

/**
 * Worktree mutations belong to a repository or worktree root, not a
 * subdirectory inside a repository: otherwise a subdirectory workspace could
 * create (and auto-allow) or delete worktrees of its enclosing repository.
 */
async function checkWorktreeRootAllowed(cwd: string): Promise<{ error: string; status: number } | null> {
  if (await isWorktreeRoot(cwd) === false) {
    return { error: "Worktrees can only be managed from a repository or worktree root", status: 403 };
  }
  return null;
}

/** True when `repoRoot`'s worktree list answers and `cwd` is none of its checkouts. */
async function isRemovedFrom(repoRoot: string, cwd: string): Promise<boolean> {
  try {
    return findCurrentWorktreePath(await listWorktrees(repoRoot), cwd) === null;
  } catch {
    return false;
  }
}

/** GET /api/worktrees?cwd= */
export async function worktreesGet(cwd: string | null) {
  if (!cwd) return { status: 400, body: { error: "cwd is required" } };
  // A removed worktree's folder is gone, so the existing-path check below
  // would refuse it as outside the roots: answer the typed refusal instead,
  // for a path the roots allow by name, so a new session leaves it (#1875).
  if (!fs.existsSync(cwd) && isFilePathAllowed(cwd, await getAllowedFileRoots())) {
    return { status: 400, body: cwdMissingBody(cwd) };
  }
  const denied = await checkCwdAllowed(cwd);
  if (denied) return { status: denied.status, body: { error: denied.error } };

  const project = await resolveProject(cwd);
  let worktrees: Awaited<ReturnType<typeof listWorktrees>> = [];
  let currentWorktreePath: string | null = null;
  let isGit = true;
  let removedWorktree = false;
  try {
    worktrees = await listWorktrees(cwd);
    currentWorktreePath = findCurrentWorktreePath(worktrees, cwd);
  } catch {
    isGit = false;
    removedWorktree = project.isWorktree && await isRemovedFrom(project.projectRoot, cwd);
  }
  if (project.isTopLevel && currentWorktreePath !== null) {
    for (const w of worktrees) allowFileRoot(w.path);
  } else {
    worktrees = [];
    currentWorktreePath = null;
  }
  return {
    status: 200,
    body: {
      projectRoot: project.projectRoot,
      projectKey: projectIdentityKey(project.projectRoot),
      isGit,
      isTopLevel: project.isTopLevel,
      currentWorktreePath,
      worktrees,
      ...(removedWorktree ? { removedWorktree: true } : {}),
    },
  };
}

/** POST /api/worktrees { cwd, branch } */
export async function worktreesPost(body: { cwd?: string; branch?: string }) {
  if (!body.cwd || typeof body.cwd !== "string") return { status: 400, body: { error: "cwd is required" } };
  if (!body.branch || typeof body.branch !== "string") return { status: 400, body: { error: "branch is required" } };
  const denied = await checkCwdAllowed(body.cwd);
  if (denied) return { status: denied.status, body: { error: denied.error } };
  if (!fs.existsSync(body.cwd)) {
    return { status: 400, body: { error: `Directory does not exist: ${body.cwd}` } };
  }
  const rootDenied = await checkWorktreeRootAllowed(body.cwd);
  if (rootDenied) return { status: rootDenied.status, body: { error: rootDenied.error } };
  try {
    const result = await addWorktree(body.cwd, body.branch);
    return { status: 200, body: result as unknown as Record<string, unknown> };
  } catch (error) {
    return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

/** DELETE /api/worktrees { cwd, path, force? } */
export async function worktreesDelete(body: { cwd?: string; path?: string; force?: boolean }) {
  if (!body.cwd || typeof body.cwd !== "string") return { status: 400, body: { error: "cwd is required" } };
  if (!body.path || typeof body.path !== "string") return { status: 400, body: { error: "path is required" } };
  const denied = await checkCwdAllowed(body.cwd);
  if (denied) return { status: denied.status, body: { error: denied.error } };
  const rootDenied = await checkWorktreeRootAllowed(body.cwd);
  if (rootDenied) return { status: rootDenied.status, body: { error: rootDenied.error } };
  try {
    await removeWorktree(body.cwd, body.path, body.force === true);
    return { status: 200, body: { success: true } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const dirty = /contains modified or untracked files|is dirty/i.test(message);
    return { status: dirty ? 409 : 400, body: { error: message, ...(dirty ? { dirty } : {}) } };
  }
}

/** GET /api/git/status?cwd= */
export async function gitStatus(cwd: string | null) {
  // No trim: filesystem paths may carry meaningful trailing spaces (#1667).
  const trimmed = cwd ?? "";
  if (!trimmed || (!trimmed.startsWith("/") && !isWindowsAbsolutePath(trimmed))) {
    return { status: 400, body: { error: "cwd must be an absolute path" } };
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(trimmed, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    return { status: 404, body: { error: "Directory not found" } };
  }
  if (!stat.isDirectory()) {
    return { status: 400, body: { error: "Not a directory" } };
  }
  if (!isExistingFilePathAllowed(trimmed, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }
  return { status: 200, body: await getGitStatus(trimmed) as unknown as Record<string, unknown> };
}

/** GET /api/git/diff?cwd=&path= */
/** A deleted file (or its parent) may be absent: authorize the nearest existing entry, never past a dangling link or an access error. */
function isDiffPathAllowed(filePath: string, allowedRoots: Set<string>): boolean {
  if (hasParentDirectorySegment(filePath)) return false;
  let candidate = filePath;
  while (isFilePathAllowed(candidate, allowedRoots)) {
    try {
      lstatSync(candidate);
      return isExistingFilePathAllowed(candidate, allowedRoots);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return false;
    candidate = parent;
  }
  return false;
}

export async function gitDiff(cwd: string | null, filePath: string | null) {
  // No trim: filesystem paths may carry meaningful trailing spaces (#1667).
  const trimmedCwd = cwd ?? "";
  const trimmedPath = filePath ?? "";
  if (!trimmedCwd || (!trimmedCwd.startsWith("/") && !isWindowsAbsolutePath(trimmedCwd))) {
    return { status: 400, body: { error: "cwd must be an absolute path" } };
  }
  if (!trimmedPath || (!trimmedPath.startsWith("/") && !isWindowsAbsolutePath(trimmedPath))) {
    return { status: 400, body: { error: "path must be an absolute path" } };
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(trimmedCwd, allowedRoots) || !isFilePathAllowed(trimmedPath, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }
  if (!isExistingFilePathAllowed(trimmedCwd, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }
  // Check the target as well as cwd: a directory junction inside a repository
  // can otherwise expose an outside file through an apparently local path.
  if (!isDiffPathAllowed(trimmedPath, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }
  return { status: 200, body: await getGitFileDiff(trimmedCwd, trimmedPath) as unknown as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// file-index
// ---------------------------------------------------------------------------

const IGNORED_NAMES = new Set([
  "node_modules", ".git", ".next", "dist", "build", "__pycache__",
  ".turbo", ".cache", "coverage", ".pytest_cache", ".mypy_cache",
  "target", "vendor", ".DS_Store",
]);
const IGNORED_SUFFIXES = [".pyc"];
const MAX_FILES = 5000;
const GIT_HARD_CAP = 200_000;
const WALK_HARD_CAP = 50_000;
const MAX_WALK_DEPTH = 8;
const MAX_QUERY_LENGTH = 500;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 20;

interface FileListing {
  files: string[];
  hardTruncated: boolean;
}

interface CacheEntry {
  listing: FileListing;
  entries?: FileIndexEntry[];
  expiresAt: number;
}

declare global {
  var __piFileIndexCache: Map<string, CacheEntry> | undefined;
}

function getIndexCache(): Map<string, CacheEntry> {
  if (!globalThis.__piFileIndexCache) globalThis.__piFileIndexCache = new Map();
  return globalThis.__piFileIndexCache;
}

async function listWithGit(cwd: string): Promise<FileListing | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: readOnlyGitEnvironment() },
    );
    // --cached lists a path once per index stage, so a file in a merge conflict
    // would show two or three times.
    const all = [...new Set(stdout.split("\0").filter(Boolean))];
    if (all.length > GIT_HARD_CAP) {
      return { files: all.slice(0, GIT_HARD_CAP), hardTruncated: true };
    }
    return { files: all, hardTruncated: false };
  } catch {
    return null;
  }
}

function listWithWalk(cwd: string): FileListing {
  const files: string[] = [];
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: cwd, rel: "", depth: 0 }];
  while (queue.length > 0) {
    const { abs, rel, depth } = queue.shift()!;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (IGNORED_NAMES.has(d.name) || IGNORED_SUFFIXES.some((s) => d.name.endsWith(s))) continue;
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (depth + 1 <= MAX_WALK_DEPTH) {
          queue.push({ abs: path.join(abs, d.name), rel: childRel, depth: depth + 1 });
        }
      } else if (d.isFile()) {
        if (files.length >= WALK_HARD_CAP) {
          return { files, hardTruncated: true };
        }
        files.push(childRel);
      }
    }
  }
  return { files, hardTruncated: false };
}

/** GET /api/file-index?cwd=&q= */
export async function fileIndex(cwd: string | null, query: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
  // No trim: filesystem paths may carry meaningful trailing spaces (#1667).
  const trimmedCwd = cwd ?? "";
  if (!trimmedCwd || (!trimmedCwd.startsWith("/") && !isWindowsAbsolutePath(trimmedCwd))) {
    return { status: 400, body: { error: "cwd must be an absolute path" } };
  }
  const q = query?.slice(0, MAX_QUERY_LENGTH) ?? "";

  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(trimmedCwd, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(trimmedCwd);
  } catch {
    return { status: 404, body: { error: "Directory not found" } };
  }
  if (!stat.isDirectory()) {
    return { status: 400, body: { error: "Not a directory" } };
  }
  if (!isExistingFilePathAllowed(trimmedCwd, allowedRoots)) {
    return { status: 403, body: { error: "Access denied" } };
  }

  const cache = getIndexCache();
  const now = Date.now();
  let cached = cache.get(trimmedCwd);
  if (!cached || cached.expiresAt <= now) {
    const listing = (await listWithGit(trimmedCwd)) ?? listWithWalk(trimmedCwd);
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(key);
    }
    if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
    cached = { listing, expiresAt: now + CACHE_TTL_MS };
    cache.set(trimmedCwd, cached);
  }

  if (q) {
    cached.entries ??= buildEntriesFromFiles(cached.listing.files);
    return { status: 200, body: { matches: filterFileEntries(cached.entries, q) } };
  }

  const { files, hardTruncated } = cached.listing;
  return {
    status: 200,
    body: {
      files: files.slice(0, MAX_FILES),
      truncated: hardTruncated || files.length > MAX_FILES,
    },
  };
}

/** Mid-typing prefixes name no directory yet; without entries that is not an error. */
const UNLISTABLE_CODE = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"]);

/** GET /api/file-index/browse?cwd=&path= */
export async function fileIndexBrowse(
  cwd: string | null,
  rawPath: string | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const trimmedCwd = cwd ?? "";
  if (!trimmedCwd || (!trimmedCwd.startsWith("/") && !isWindowsAbsolutePath(trimmedCwd))) {
    return { status: 400, body: { error: "cwd must be an absolute path" } };
  }
  const raw = rawPath ?? "";
  if (!raw) {
    return { status: 400, body: { error: "path is required" } };
  }
  if (raw.length > MAX_QUERY_LENGTH) {
    return { status: 400, body: { error: "path is too long" } };
  }

  try {
    return { status: 200, body: await listAtPath(trimmedCwd, raw) as unknown as Record<string, unknown> };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (UNLISTABLE_CODE.has(code)) return { status: 200, body: { entries: [], truncated: false } };
    return { status: 500, body: { error: String(error) } };
  }
}
