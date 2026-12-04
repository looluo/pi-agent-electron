import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { isPathWithinRoots, hasParentDirectorySegment, isExistingPathWithinRoots } = await jiti.import("./path-security.ts");
const { filePathFromApiSegments, isWindowsAbsolutePath, toSlashPath } = await jiti.import("./paths.ts");

// Seeded deterministic PRNG (mulberry32) for reproducible property checks.
function makeRng(seed) {
  let state = seed >>> 0;
  const rnd = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    rnd,
    pick: (arr) => arr[Math.floor(rnd() * arr.length)],
    maybe: (p) => rnd() < p,
  };
}

// Independent oracle: segment-array prefix comparison with Windows root-kind
// tracking (UNC / drive / bare) matching path-security.ts's platform rules.
function prefixSegments(r, t) {
  if (r.length === 0) return true;
  if (r.length > t.length) return false;
  return r.every((s, i) => s === t[i]);
}

function windowsRootKind(resolved) {
  if (resolved.startsWith("\\\\")) return "unc";
  if (/^[a-zA-Z]:/.test(resolved)) return "drive";
  return "bare";
}

function oracleWithin(target, root) {
  if (typeof target !== "string" || !target.trim()) return false;
  const explicitWin = isWindowsAbsolutePath(target) || isWindowsAbsolutePath(root);
  if (!explicitWin && process.platform !== "win32") {
    const t = path.posix.resolve(target).split("/").filter(Boolean);
    const r = path.posix.resolve(root).split("/").filter(Boolean);
    return prefixSegments(r, t);
  }
  const resolvedTarget = path.win32.resolve(target);
  const resolvedRoot = path.win32.resolve(root);
  if (explicitWin && windowsRootKind(resolvedTarget) !== windowsRootKind(resolvedRoot)) {
    return false;
  }
  const norm = (s) => (explicitWin ? s.toLowerCase() : s);
  const t = resolvedTarget.split("\\").filter(Boolean).map(norm);
  const r = resolvedRoot.split("\\").filter(Boolean).map(norm);
  return prefixSegments(r, t);
}

function oracleHasDotDot(target) {
  const useWinSep = process.platform === "win32" || isWindowsAbsolutePath(target);
  const parts = useWinSep ? target.split(/[\\/]/) : target.split("/");
  return parts.includes("..");
}

const NAME_POOL = ["a", "sub", "src", "lib", "x y", "中文", "a..b", "..hidden", "CON", "nul", "file.txt", "deep", "PI-VERIFY"];
const ROOT_POOL = [
  "/srv/app", "/srv/app/sub", "/srv/application", "/srv/ap", "/home/u/proj", "/home/u/proj2",
  "/home/u/PROJ", "C:\\work\\repo", "C:/work/repo", "c:\\work\\repo", "D:\\data", "\\\\srv\\share",
  "/tmp/x", "repo", "./rel", "/", "//",
];

function genTarget(rng) {
  const base = rng.maybe(0.7) ? rng.pick(ROOT_POOL) : rng.pick(["/srv/app", "/home/u/proj", "C:\\work\\repo", ""]);
  const parts = [];
  const n = Math.floor(rng.rnd() * 5);
  for (let i = 0; i < n; i++) {
    if (rng.maybe(0.15)) parts.push("..");
    else if (rng.maybe(0.08)) parts.push(".");
    else parts.push(rng.pick(NAME_POOL));
  }
  let joined = [base, ...parts].filter((p) => p !== "").join(rng.maybe(0.25) ? "\\" : "/");
  if (rng.maybe(0.1)) joined = joined.toUpperCase();
  if (rng.maybe(0.05)) joined = "/" + joined;
  return joined;
}

function genSegments(rng) {
  const mode = rng.rnd();
  const parts = [];
  const n = 1 + Math.floor(rng.rnd() * 4);
  for (let i = 0; i < n; i++) parts.push(rng.maybe(0.1) ? ".." : rng.pick(NAME_POOL.filter((s) => !s.includes("/"))));
  if (mode < 0.15) return ["C:", ...parts];
  if (mode < 0.3) return ["C:\\" + rng.pick(["repo", "work"]), ...parts];
  return parts;
}

const CASES = 2000;

test("property F1/F2: lexical containment matches independent oracle across 2000 generated pairs", () => {
  const rng = makeRng(20261115);
  for (let i = 0; i < CASES; i++) {
    const target = genTarget(rng);
    const root = rng.pick(ROOT_POOL);
    const got = isPathWithinRoots(target, new Set([root]));
    const want = oracleWithin(target, root);
    assert.equal(
      got,
      want,
      `containment mismatch: target=${JSON.stringify(target)} root=${JSON.stringify(root)} got=${got} want=${want}`,
    );
  }
});

test("property F3: hasParentDirectorySegment matches oracle across 2000 generated targets", () => {
  const rng = makeRng(20261115);
  for (let i = 0; i < CASES; i++) {
    const target = genTarget(rng);
    assert.equal(
      hasParentDirectorySegment(target),
      oracleHasDotDot(target),
      `dotdot mismatch for target=${JSON.stringify(target)}`,
    );
  }
});

test("property F4: realpath containment blocks symlink escapes and sibling prefix tricks on real disk", () => {
  const runDir = mkdtempSync(join(tmpdir(), "pi-path-sec-"));
  try {
    const root = join(runDir, "root");
    const outside = join(runDir, "outside");
    const sibling = join(runDir, "rootX");
    mkdirSync(join(root, "sub"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(root, "sub", "file.txt"), "inside");
    writeFileSync(join(outside, "secret.txt"), "outside");
    symlinkSync(outside, join(root, "link"), process.platform === "win32" ? "junction" : "dir");

    const cases = [
      ["inside plain file", join(root, "sub", "file.txt"), true],
      ["root itself", root, true],
      ["shared-prefix sibling", join(sibling, "f"), false],
      ["symlink inside root pointing outside", join(root, "link"), false],
      ["file through symlink pointing outside", join(root, "link", "secret.txt"), false],
      ["dotdot after link", join(root, "link", "..", "outside", "secret.txt"), false],
      ["nonexistent path inside root", join(root, "nope", "missing.txt"), false],
      ["path outside every root", join(outside, "secret.txt"), false],
    ];
    for (const [label, target, want] of cases) {
      assert.equal(
        isExistingPathWithinRoots(target, new Set([root])),
        want,
        `${label}: target=${JSON.stringify(target)} root=${JSON.stringify(root)}`,
      );
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("empty or whitespace target is never authorized even when cwd or '/' is an allowed root", () => {
  const roots = new Set([process.cwd(), "/", "C:\\"]);
  for (const bad of ["", "   ", "\t\n"]) {
    assert.equal(isPathWithinRoots(bad, roots), false, `expected ${JSON.stringify(bad)} to be denied`);
  }
});

test("property F5: filePathFromApiSegments always produces an absolute path matching spec across 2000 cases", () => {
  const rng = makeRng(20261115);
  for (let i = 0; i < CASES; i++) {
    const segments = genSegments(rng);
    const got = filePathFromApiSegments(segments);
    const slashJoined = toSlashPath(segments.join("/"));
    let want;
    if (/^[a-zA-Z]:$/.test(slashJoined)) want = `${slashJoined}/`;
    else if (isWindowsAbsolutePath(slashJoined)) want = slashJoined;
    else want = "/" + segments.join("/").replace(/^\/+/, "");
    assert.ok(got.startsWith("/") || isWindowsAbsolutePath(got), `not absolute: ${got}`);
    assert.equal(got, want, `segments=${JSON.stringify(segments)}`);
  }
});
