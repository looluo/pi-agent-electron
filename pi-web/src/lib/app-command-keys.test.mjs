import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { APP_COMMANDS, resolveChord } = await jiti.import("./app-commands.ts");
const { appCommandForKeyEvent } = await jiti.import("./app-command-keys.ts");

function keyEventForChord(chord, mac, overrides = {}) {
  const tokens = resolveChord(chord, mac).split("+");
  const keyToken = tokens[tokens.length - 1];
  const mods = new Set(tokens.slice(0, -1));
  let key = keyToken;
  let code = "";
  if (/^[a-z]$/.test(keyToken)) {
    key = mods.has("shift") ? keyToken.toUpperCase() : keyToken;
    code = `Key${keyToken.toUpperCase()}`;
  } else if (/^[0-9]$/.test(keyToken)) {
    key = keyToken;
    code = `Digit${keyToken}`;
  } else if (keyToken === "tab") {
    key = "Tab";
    code = "Tab";
  } else if (keyToken === "/") {
    key = "/";
    code = "Slash";
  } else if (keyToken === ",") {
    key = ",";
    code = "Comma";
  } else if (keyToken === "`") {
    key = "`";
    code = "Backquote";
  }
  return {
    key,
    code,
    ctrlKey: mods.has("ctrl"),
    metaKey: mods.has("meta"),
    altKey: mods.has("alt"),
    shiftKey: mods.has("shift"),
    isComposing: false,
    keyCode: 0,
    repeat: false,
    ...overrides,
  };
}

test("every chord in APP_COMMANDS matches its keydown event on Windows and macOS", () => {
  for (const mac of [false, true]) {
    for (const cmd of APP_COMMANDS) {
      for (const chord of cmd.chords) {
        const event = keyEventForChord(chord, mac);
        assert.equal(
          appCommandForKeyEvent(event, mac),
          cmd.id,
          `expected ${chord} (mac=${mac}) to match ${cmd.id}`,
        );
      }
    }
  }
});

test("primary modifier is platform-specific and rejects mixed Ctrl+Meta", () => {
  assert.equal(appCommandForKeyEvent(keyEventForChord("mod+n", true), false), null);
  assert.equal(appCommandForKeyEvent(keyEventForChord("mod+n", false), true), null);
  assert.equal(appCommandForKeyEvent(keyEventForChord("mod+n", false, { metaKey: true }), false), null);
  assert.equal(appCommandForKeyEvent(keyEventForChord("mod+n", true, { ctrlKey: true }), true), null);
  assert.equal(appCommandForKeyEvent(keyEventForChord("ctrl+`", true), true), "app.terminal.toggle");
  assert.equal(appCommandForKeyEvent(keyEventForChord("ctrl+`", true, { ctrlKey: false, metaKey: true }), true), null);
});

test("Ctrl+Shift+M matches app.model.select and Ctrl+M does not match anything", () => {
  assert.equal(
    appCommandForKeyEvent({
      key: "M",
      code: "KeyM",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
    }, false),
    "app.model.select",
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "m",
      code: "KeyM",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }, false),
    null,
  );
});

test("Ctrl+Alt+N and AltGr chords never match mod+n", () => {
  assert.equal(
    appCommandForKeyEvent({
      key: "n",
      code: "KeyN",
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false,
    }, false),
    null,
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "n",
      code: "KeyN",
      ctrlKey: false,
      metaKey: true,
      altKey: true,
      shiftKey: false,
    }, true),
    null,
  );
});

test("composition, keyCode 229, and repeat events return null", () => {
  const base = keyEventForChord("mod+n", false);
  assert.equal(appCommandForKeyEvent({ ...base, isComposing: true }, false), null);
  assert.equal(appCommandForKeyEvent({ ...base, keyCode: 229 }, false), null);
  assert.equal(appCommandForKeyEvent({ ...base, repeat: true }, false), null);
});

test("a punctuation key an IME handled still matches through its physical code", () => {
  const handled = { key: "Process", code: "Comma", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, keyCode: 229, isComposing: false };
  assert.equal(appCommandForKeyEvent(handled, false), "app.settings.open");
  assert.equal(appCommandForKeyEvent({ ...handled, key: "，", keyCode: 0 }, false), "app.settings.open");
  assert.equal(appCommandForKeyEvent({ ...handled, key: "、", code: "Slash" }, false), "app.shortcuts.show");
  assert.equal(appCommandForKeyEvent({ ...handled, key: "Process", code: "Backquote" }, true), "app.terminal.toggle");
});

test("an IME-handled key stays guarded without a modifier and during composition", () => {
  const handled = { key: "Process", code: "Comma", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, keyCode: 229, isComposing: false };
  assert.equal(appCommandForKeyEvent(handled, false), null);
  assert.equal(appCommandForKeyEvent({ ...handled, ctrlKey: true, isComposing: true }, false), null);
});

test("shift is ignored for punctuation like mod+/ and exact for letters and Tab", () => {
  assert.equal(
    appCommandForKeyEvent({
      key: "/",
      code: "Slash",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
    }, false),
    "app.shortcuts.show",
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "/",
      code: "Digit7",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
    }, false),
    "app.shortcuts.show",
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "N",
      code: "KeyN",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
    }, false),
    null,
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "Tab",
      code: "Tab",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }, false),
    "app.sessions.next",
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "Tab",
      code: "Tab",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
    }, false),
    "app.sessions.previous",
  );
});

test("letters come from event.code so CapsLock and non-Latin layouts still match", () => {
  assert.equal(
    appCommandForKeyEvent({
      key: "N",
      code: "KeyN",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }, false),
    "app.session.new",
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "т",
      code: "KeyN",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }, false),
    "app.session.new",
  );
});

test("session switching matches literal Ctrl on macOS while mod+n still matches Meta", () => {
  assert.equal(
    appCommandForKeyEvent({
      key: "Tab",
      code: "Tab",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }, true),
    "app.sessions.next",
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "Tab",
      code: "Tab",
      ctrlKey: false,
      metaKey: true,
      altKey: false,
      shiftKey: false,
    }, true),
    null,
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "Tab",
      code: "Tab",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
    }, true),
    "app.sessions.previous",
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "Tab",
      code: "Tab",
      ctrlKey: false,
      metaKey: true,
      altKey: false,
      shiftKey: true,
    }, true),
    null,
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "n",
      code: "KeyN",
      ctrlKey: false,
      metaKey: true,
      altKey: false,
      shiftKey: false,
    }, true),
    "app.session.new",
  );
  assert.equal(
    appCommandForKeyEvent({
      key: "n",
      code: "KeyN",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }, true),
    null,
  );
});
