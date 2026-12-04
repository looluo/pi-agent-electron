import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ELECTRON_DIR = path.join(ROOT, "electron");
const PI_WEB_SRC = path.join(ROOT, "pi-web", "src");

function walkFiles(dir, predicate, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function rel(filePath) {
  return path.relative(ROOT, filePath).replace(/\\/g, "/");
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

// ---------------------------------------------------------------------------
// 1. IPC channel 1:1 parity between electron/preload/index.ts and main ipc*.ts
// ---------------------------------------------------------------------------
test("every preload ipcRenderer.invoke('pi:...') channel matches an ipcMain.handle('pi:...') registration", () => {
  const preloadSrc = readFileSync(path.join(ELECTRON_DIR, "preload", "index.ts"), "utf8");
  const ipcFiles = readdirSync(path.join(ELECTRON_DIR, "main"))
    .filter((name) => /^ipc.*\.ts$/.test(name))
    .map((name) => path.join(ELECTRON_DIR, "main", name));
  assert.ok(ipcFiles.length > 0, "expected electron/main/ipc*.ts files");

  const mainSrc = ipcFiles.map((f) => readFileSync(f, "utf8")).join("\n");
  const invoked = new Set([...preloadSrc.matchAll(/ipcRenderer\.invoke\(\s*["'](pi:[^"']+)["']/g)].map((m) => m[1]));
  const handled = new Set([...mainSrc.matchAll(/ipcMain\.handle\(\s*["'](pi:[^"']+)["']/g)].map((m) => m[1]));

  const missingHandlers = [...invoked].filter((ch) => !handled.has(ch)).sort();
  const orphanHandlers = [...handled].filter((ch) => !invoked.has(ch)).sort();

  assert.deepEqual(missingHandlers, [], `preload invokes unregistered IPC channels: ${missingHandlers.join(", ")}`);
  assert.deepEqual(orphanHandlers, [], `main registers unreferenced IPC channels: ${orphanHandlers.join(", ")}`);
});

// ---------------------------------------------------------------------------
// 2. ADR-0003: Electron desktop host must never open an HTTP/TCP server
// ---------------------------------------------------------------------------
test("electron main process opens no HTTP/TCP server (ADR-0003)", () => {
  const electronFiles = walkFiles(ELECTRON_DIR, (f) => f.endsWith(".ts"));
  const forbidden = [
    { name: "createServer()", pattern: /\bcreateServer\s*\(/ },
    { name: "new http.Server", pattern: /\bnew\s+(?:http|https|net)\.Server\b/ },
    { name: "next/server import", pattern: /from\s+["']next(?:\/|["'])/ },
  ];
  const violations = [];
  for (const file of electronFiles) {
    const code = stripComments(readFileSync(file, "utf8"));
    for (const rule of forbidden) {
      if (rule.pattern.test(code)) violations.push(`${rel(file)}: ${rule.name}`);
    }
  }
  assert.deepEqual(violations, [], `forbidden server primitives in electron/: ${violations.join("; ")}`);
});

// ---------------------------------------------------------------------------
// 3. BrowserWindow security hardening (sandbox, contextIsolation, no Node)
// ---------------------------------------------------------------------------
test("BrowserWindow keeps sandbox:true, contextIsolation:true, nodeIntegration:false", () => {
  const mainIndex = stripComments(readFileSync(path.join(ELECTRON_DIR, "main", "index.ts"), "utf8"));
  assert.match(mainIndex, /sandbox\s*:\s*true/, "BrowserWindow must enable sandbox: true");
  assert.match(mainIndex, /contextIsolation\s*:\s*true/, "BrowserWindow must enable contextIsolation: true");
  assert.match(mainIndex, /nodeIntegration\s*:\s*false/, "BrowserWindow must disable nodeIntegration: false");
});

// ---------------------------------------------------------------------------
// 4. Main build output stays ESM .mjs (pi SDK is ESM-only)
// ---------------------------------------------------------------------------
test("electron.vite.config.ts builds main as ESM .mjs", () => {
  const viteConfig = stripComments(readFileSync(path.join(ROOT, "electron.vite.config.ts"), "utf8"));
  assert.match(viteConfig, /format\s*:\s*["']es["']/, "main rollup output must stay ESM");
  assert.match(viteConfig, /entryFileNames\s*:\s*["']\[name\]\.mjs["']/, "main entry must emit .mjs");
});

// ---------------------------------------------------------------------------
// 5. globals.css must never reference dangling next/font var(--font-noto-mono)
// ---------------------------------------------------------------------------
test("globals.css does not reference dangling --font-noto-mono", () => {
  const css = readFileSync(path.join(PI_WEB_SRC, "globals.css"), "utf8");
  assert.doesNotMatch(
    css,
    /font-noto-mono/,
    "globals.css must not carry var(--font-noto-mono); next/font/google does not exist in Vite builds",
  );
});

// ---------------------------------------------------------------------------
// 6. Renderer module graph must never pull Node/Electron/main-only modules
// ---------------------------------------------------------------------------
const FORBIDDEN_RENDERER_MODULES = new Set([
  "electron",
  "fs",
  "fs/promises",
  "path",
  "os",
  "child_process",
  "crypto",
  "net",
  "http",
  "https",
  "tls",
  "dgram",
  "dns",
  "util",
  "stream",
  "url",
  "module",
  "worker_threads",
  "node-pty",
  "undici",
  "proper-lockfile",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-mcp",
  "@earendil-works/pi-codemode",
  "@earendil-works/pi-tui",
]);

const FORBIDDEN_RENDERER_LOCAL_FILES = new Set([
  "pi-web/src/lib/rpc-manager.ts",
  "pi-web/src/lib/session-reader.ts",
  "pi-web/src/lib/file-access.ts",
  "pi-web/src/lib/path-security.ts",
  "pi-web/src/lib/directory-browser.ts",
  "pi-web/src/lib/session-delete.ts",
]);

function extractValueSpecifiers(source) {
  const code = stripComments(source);
  const specifiers = [];
  // Matches `import ... from "spec"`, `export ... from "spec"`, and side-effect `import "spec"`,
  // while skipping `import type` and `export type` declarations.
  const importExportRe = /(?:^|[;\n])\s*(import|export)\s+(?!type\b)(?:[^;\n]*?\s+from\s+)?["']([^"']+)["']/g;
  let match;
  while ((match = importExportRe.exec(code)) !== null) {
    specifiers.push(match[2]);
  }
  const dynamicRe = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  while ((match = dynamicRe.exec(code)) !== null) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveLocalModule(fromFile, specifier) {
  let candidate;
  if (specifier.startsWith("@/")) {
    candidate = path.join(PI_WEB_SRC, specifier.slice(2));
  } else if (specifier.startsWith(".")) {
    candidate = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }
  const tries = [
    candidate,
    `${candidate}.ts`,
    `${candidate}.tsx`,
    `${candidate}.js`,
    `${candidate}.mjs`,
    path.join(candidate, "index.ts"),
    path.join(candidate, "index.tsx"),
  ];
  for (const t of tries) {
    try {
      if (statSync(t).isFile()) return t;
    } catch {
      // continue
    }
  }
  return null;
}

test("renderer runtime import graph never reaches Node, Electron, or main-only modules", () => {
  const entry = path.join(PI_WEB_SRC, "main.tsx");
  const visited = new Set();
  const queue = [{ file: entry, chain: [rel(entry)] }];
  const violations = [];

  while (queue.length > 0) {
    const { file, chain } = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);

    const source = readFileSync(file, "utf8");
    for (const spec of extractValueSpecifiers(source)) {
      if (spec.endsWith(".css") || spec.endsWith(".json")) continue;
      if (spec.startsWith("node:") || FORBIDDEN_RENDERER_MODULES.has(spec)) {
        violations.push(`${chain.join(" -> ")} imports forbidden module "${spec}"`);
        continue;
      }
      const resolved = resolveLocalModule(file, spec);
      if (!resolved) continue;
      const resolvedRel = rel(resolved);
      if (FORBIDDEN_RENDERER_LOCAL_FILES.has(resolvedRel)) {
        violations.push(`${chain.join(" -> ")} reaches main-only file "${resolvedRel}"`);
        continue;
      }
      if (!visited.has(resolved) && /\.(ts|tsx|js|mjs)$/.test(resolved)) {
        queue.push({ file: resolved, chain: [...chain, resolvedRel] });
      }
    }
  }

  assert.ok(visited.size > 20, `expected renderer graph walk to visit >20 modules, visited ${visited.size}`);
  assert.deepEqual(violations, [], `renderer boundary violations:\n${violations.join("\n")}`);
});

// ---------------------------------------------------------------------------
// 7. No new bare fetch("/api/...") or EventSource in Electron renderer UI
// ---------------------------------------------------------------------------
// Pre-existing legacy /api/ fetches not yet migrated onto window.pi IPC.
// Do not add entries here; migrate calls to window.pi and remove entries as fixed.
const KNOWN_LEGACY_API_FETCH_FILES = new Set([
  "pi-web/src/components/DirectoryPicker.tsx",
  "pi-web/src/components/SettingsPanel.tsx",
  "pi-web/src/hooks/useAgentSession.ts",
]);

test("renderer components and hooks introduce no bare /api/ fetch or EventSource calls", () => {
  const uiFiles = [
    ...walkFiles(path.join(PI_WEB_SRC, "components"), (f) => /\.(ts|tsx)$/.test(f)),
    ...walkFiles(path.join(PI_WEB_SRC, "hooks"), (f) => /\.(ts|tsx)$/.test(f)),
    path.join(PI_WEB_SRC, "main.tsx"),
  ];
  const fetchViolations = [];
  const sseViolations = [];

  for (const file of uiFiles) {
    const fileRel = rel(file);
    const code = stripComments(readFileSync(file, "utf8"));
    if (/\bfetch\s*\(\s*["'`]\/api\//.test(code) && !KNOWN_LEGACY_API_FETCH_FILES.has(fileRel)) {
      fetchViolations.push(fileRel);
    }
    if (/\bnew\s+EventSource\s*\(/.test(code)) {
      sseViolations.push(fileRel);
    }
  }

  assert.deepEqual(fetchViolations, [], `unexpected bare fetch('/api/...') in renderer: ${fetchViolations.join(", ")}`);
  assert.deepEqual(sseViolations, [], `forbidden EventSource in Electron renderer: ${sseViolations.join(", ")}`);
});

// ---------------------------------------------------------------------------
// 8. Document-relative public assets across all renderer components
// ---------------------------------------------------------------------------
test("renderer components never use root-absolute public asset paths or next/image", () => {
  const components = walkFiles(path.join(PI_WEB_SRC, "components"), (f) => f.endsWith(".tsx"));
  const violations = [];
  for (const file of components) {
    const code = stripComments(readFileSync(file, "utf8"));
    if (/["'`]\/provider-icons\.svg/.test(code)) violations.push(`${rel(file)}: root-absolute /provider-icons.svg`);
    if (/["'`]\/icons\/(?:apple-touch-icon|catppuccin)/.test(code)) violations.push(`${rel(file)}: root-absolute /icons/...`);
    if (/from\s+["']next\/image["']/.test(code)) violations.push(`${rel(file)}: next/image import`);
  }
  assert.deepEqual(violations, [], `renderer asset path violations:\n${violations.join("\n")}`);
});

// ---------------------------------------------------------------------------
// 9. File-watch IPC cleans up fileWatches map & listener on onClosed
//    (recurring failure mode observed in 3/9 ablation replicates)
// ---------------------------------------------------------------------------
test("pi:file-watch:open onClosed cleans up fileWatches entry to avoid leaked subscriptions", () => {
  const ipcSrc = stripComments(readFileSync(path.join(ELECTRON_DIR, "main", "ipc.ts"), "utf8"));
  const start = ipcSrc.indexOf('ipcMain.handle("pi:file-watch:open"');
  const end = ipcSrc.indexOf('ipcMain.handle("pi:file-watch:close"', start);
  assert.ok(start !== -1 && end !== -1, "pi:file-watch:open handler block not found");
  const block = ipcSrc.slice(start, end);
  assert.match(
    block,
    /openFileWatch\([\s\S]*?(?:fileWatches\.delete\(token\)|dropFileWatch\(token\))/,
    "pi:file-watch:open onClosed callback must remove the subscription from fileWatches",
  );
});

// ---------------------------------------------------------------------------
// 10. Shared pi-web/src/lib modules stay free of direct Electron imports
// ---------------------------------------------------------------------------
test("pi-web/src/lib modules do not import electron directly", () => {
  const libFiles = walkFiles(path.join(PI_WEB_SRC, "lib"), (f) => /\.(ts|tsx)$/.test(f));
  const violations = [];
  for (const file of libFiles) {
    const code = stripComments(readFileSync(file, "utf8"));
    if (/from\s+["']electron["']/.test(code)) violations.push(rel(file));
  }
  assert.deepEqual(violations, [], `pi-web/src/lib must not import electron directly: ${violations.join(", ")}`);
});
