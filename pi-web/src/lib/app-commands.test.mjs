import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  APP_COMMANDS,
  chordToAccelerator,
  formatChord,
  resolveChord,
} = await jiti.import("./app-commands.ts");

test("APP_COMMANDS lists all 11 commands in order with expected menu slots", () => {
  assert.deepEqual(
    APP_COMMANDS.map((cmd) => cmd.id),
    [
      "app.session.new",
      "app.sessions.search",
      "app.sessions.next",
      "app.sessions.previous",
      "app.sidebar.toggle",
      "app.panel.toggle",
      "app.terminal.toggle",
      "app.tab.close",
      "app.model.select",
      "app.settings.open",
      "app.shortcuts.show",
    ],
  );
  const byId = Object.fromEntries(APP_COMMANDS.map((cmd) => [cmd.id, cmd]));
  assert.equal(byId["app.session.new"].menu, "file");
  assert.equal(byId["app.settings.open"].menu, "file");
  assert.equal(byId["app.tab.close"].menu, "file");
  assert.equal(byId["app.shortcuts.show"].menu, "help");
  for (const id of [
    "app.sessions.search",
    "app.sessions.next",
    "app.sessions.previous",
    "app.sidebar.toggle",
    "app.panel.toggle",
    "app.terminal.toggle",
    "app.model.select",
  ]) {
    assert.equal(byId[id].menu, "none", `${id} should have menu="none"`);
  }
});

test("resolveChord maps mod per platform and keeps explicit ctrl", () => {
  assert.equal(resolveChord("mod+shift+m", false), "ctrl+shift+m");
  assert.equal(resolveChord("mod+shift+m", true), "meta+shift+m");
  assert.equal(resolveChord("mod+/", false), "ctrl+/");
  assert.equal(resolveChord("mod+/", true), "meta+/");
  assert.equal(resolveChord("ctrl+`", false), "ctrl+`");
  assert.equal(resolveChord("ctrl+`", true), "ctrl+`");
});

test("chordToAccelerator converts chords to Electron accelerator strings", () => {
  assert.equal(chordToAccelerator("mod+n"), "CmdOrCtrl+N");
  assert.equal(chordToAccelerator("mod+/"), "CmdOrCtrl+/");
  assert.equal(chordToAccelerator("mod+,"), "CmdOrCtrl+,");
  assert.equal(chordToAccelerator("ctrl+`"), "Ctrl+`");
  assert.equal(chordToAccelerator("mod+shift+m"), "CmdOrCtrl+Shift+M");
  assert.equal(chordToAccelerator("mod+tab"), "CmdOrCtrl+Tab");
  assert.equal(chordToAccelerator("mod+shift+tab"), "CmdOrCtrl+Shift+Tab");
});

test("formatChord formats chords for Windows/Linux and macOS", () => {
  assert.equal(formatChord("mod+shift+m", false), "Ctrl + Shift + M");
  assert.equal(formatChord("mod+shift+m", true), "⌘⇧M");
  assert.equal(formatChord("mod+n", false), "Ctrl + N");
  assert.equal(formatChord("mod+n", true), "⌘N");
  assert.equal(formatChord("mod+/", false), "Ctrl + /");
  assert.equal(formatChord("mod+/", true), "⌘/");
  assert.equal(formatChord("ctrl+`", false), "Ctrl + `");
  assert.equal(formatChord("ctrl+`", true), "⌃`");
  assert.equal(formatChord("ctrl+alt+n", false), "Ctrl + Alt + N");
  assert.equal(formatChord("ctrl+alt+n", true), "⌃⌥N");
  assert.equal(formatChord("alt+enter", false), "Alt + Enter");
  assert.equal(formatChord("alt+enter", true), "⌥↩");
  assert.equal(formatChord("escape", false), "Esc");
  assert.equal(formatChord("escape", true), "Esc");
});

test("no two commands share a resolved chord on either platform", () => {
  for (const mac of [false, true]) {
    const seen = new Map();
    for (const cmd of APP_COMMANDS) {
      assert.ok(cmd.chords.length > 0, `${cmd.id} must define at least one chord`);
      for (const chord of cmd.chords) {
        const resolved = resolveChord(chord, mac);
        assert.equal(
          seen.has(resolved),
          false,
          `duplicate chord ${resolved} (mac=${mac}): ${seen.get(resolved)} and ${cmd.id}`,
        );
        seen.set(resolved, cmd.id);
      }
    }
  }
});

test("session switching uses literal ctrl on macOS while new session keeps meta", () => {
  const byId = Object.fromEntries(APP_COMMANDS.map((cmd) => [cmd.id, cmd]));
  assert.equal(resolveChord(byId["app.sessions.next"].chords[0], true), "ctrl+tab");
  assert.equal(resolveChord(byId["app.sessions.next"].chords[0], false), "ctrl+tab");
  assert.equal(resolveChord(byId["app.sessions.previous"].chords[0], true), "ctrl+shift+tab");
  assert.equal(resolveChord(byId["app.sessions.previous"].chords[0], false), "ctrl+shift+tab");
  assert.equal(resolveChord(byId["app.session.new"].chords[0], true), "meta+n");
  assert.equal(formatChord(byId["app.sessions.next"].chords[0], true), "⌃⇥");
  assert.equal(formatChord(byId["app.sessions.previous"].chords[0], true), "⌃⇧⇥");
  assert.equal(formatChord(byId["app.sessions.next"].chords[0], false), "Ctrl + Tab");
  assert.equal(formatChord(byId["app.sessions.previous"].chords[0], false), "Ctrl + Shift + Tab");
});

test("Settings also opens on Ctrl+Shift+Comma, for machines where another program consumes Ctrl+Comma", () => {
  const settings = APP_COMMANDS.find((cmd) => cmd.id === "app.settings.open");
  assert.deepEqual([...settings.chords], ["mod+,", "mod+shift+,"]);
  assert.equal(chordToAccelerator(settings.chords[0]), "CmdOrCtrl+,");
  assert.equal(formatChord(settings.chords[1], false), "Ctrl + Shift + ,");
  assert.equal(formatChord(settings.chords[1], true), "⌘⇧,");
  for (const mac of [false, true]) {
    const resolved = APP_COMMANDS.flatMap((cmd) => [...cmd.chords].map((chord) => `${cmd.id === "app.settings.open" ? "" : cmd.id}|${resolveChord(chord, mac)}`));
    assert.equal(new Set(resolved).size, resolved.length, `chords stay distinct per command (mac=${mac})`);
  }
});
