import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const LAZY_PANELS = [
  "FileViewer",
  "SettingsPanel",
  "ProjectTrustDialog",
  "SystemPromptPanel",
  "ToolDefinitionsPanel",
  "TerminalPanel",
];

test("AppShell dynamically loads default-closed heavy panels without static value imports", async () => {
  const shellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

  assert.doesNotMatch(shellSource, /from "next\/dynamic"/);

  for (const name of LAZY_PANELS) {
    const dynamicDecl = new RegExp(
      `const ${name} = lazyPanel\\(\\(\\) => import\\("\\./${name}"\\)\\.then\\(\\(mod\\) => mod\\.${name}\\)\\);`,
    );
    assert.match(shellSource, dynamicDecl, `${name} should be loaded via lazyPanel`);

    const staticValueImport = new RegExp(
      `^import\\s+(?!type\\b)[^;]*?from\\s+["']\\./${name}["'];`,
      "m",
    );
    assert.doesNotMatch(
      shellSource,
      staticValueImport,
      `${name} must not have a static value import in AppShell.tsx`,
    );
  }
});

