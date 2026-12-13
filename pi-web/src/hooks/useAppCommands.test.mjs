import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  appCommandBlocked,
  dispatchAppCommand,
  handleAppCommandKeyDown,
  handleMenuAppCommand,
  isMacPlatform,
  registerAppCommand,
} = await jiti.import("./useAppCommands.ts");

function keydown(overrides = {}) {
  return {
    key: "b",
    code: "KeyB",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    repeat: false,
    defaultPrevented: false,
    propagationStopped: false,
    target: { closest: () => null },
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    ...overrides,
  };
}

test("registerAppCommand dispatches commands and restores previous handler on unregister", (t) => {
  const calls = [];
  const offA = registerAppCommand("app.sidebar.toggle", () => {
    calls.push("A");
  });
  t.after(offA);

  assert.equal(dispatchAppCommand("app.sidebar.toggle"), true);
  assert.deepEqual(calls, ["A"]);

  const offB = registerAppCommand("app.sidebar.toggle", () => {
    calls.push("B");
    return true;
  });
  assert.equal(dispatchAppCommand("app.sidebar.toggle"), true);
  assert.deepEqual(calls, ["A", "B"]);

  offB();
  assert.equal(dispatchAppCommand("app.sidebar.toggle"), true);
  assert.deepEqual(calls, ["A", "B", "A"]);
});

test("unregistering an underlying handler keeps the newer handler active", (t) => {
  const calls = [];
  const offA = registerAppCommand("app.model.select", () => { calls.push("A"); });
  const offB = registerAppCommand("app.model.select", () => { calls.push("B"); });
  t.after(() => {
    offA();
    offB();
  });

  offA();
  assert.equal(dispatchAppCommand("app.model.select"), true);
  assert.deepEqual(calls, ["B"]);
});

test("dispatchAppCommand returns false for missing, unknown, or declining handlers", (t) => {
  assert.equal(dispatchAppCommand("app.tab.close"), false);
  assert.equal(dispatchAppCommand("app.does.not.exist"), false);

  const off = registerAppCommand("app.tab.close", () => false);
  t.after(off);
  assert.equal(dispatchAppCommand("app.tab.close"), false);
});

test("handleAppCommandKeyDown runs the command and prevents default only when handled", (t) => {
  let handled = 0;
  let allow = true;
  const off = registerAppCommand("app.sidebar.toggle", () => {
    if (!allow) return false;
    handled += 1;
  });
  t.after(off);

  const okEvent = keydown();
  assert.equal(handleAppCommandKeyDown(okEvent, false), true);
  assert.equal(handled, 1);
  assert.equal(okEvent.defaultPrevented, true);
  assert.equal(okEvent.propagationStopped, true);

  allow = false;
  const declinedEvent = keydown();
  assert.equal(handleAppCommandKeyDown(declinedEvent, false), false);
  assert.equal(handled, 1);
  assert.equal(declinedEvent.defaultPrevented, false);
  assert.equal(declinedEvent.propagationStopped, false);

  const unregistered = keydown({ key: "k", code: "KeyK" });
  assert.equal(handleAppCommandKeyDown(unregistered, false), false);
  assert.equal(unregistered.defaultPrevented, false);
  assert.equal(unregistered.propagationStopped, false);
});

test("handleAppCommandKeyDown skips defaultPrevented events and targets inside [aria-modal='true']", (t) => {
  let count = 0;
  const off = registerAppCommand("app.sidebar.toggle", () => { count += 1; });
  t.after(off);

  assert.equal(handleAppCommandKeyDown(keydown({ defaultPrevented: true }), false), false);
  assert.equal(
    handleAppCommandKeyDown(
      keydown({ target: { closest: (sel) => (sel === "[aria-modal='true']" ? {} : null) } }),
      false,
    ),
    false,
  );
  assert.equal(
    handleAppCommandKeyDown(
      keydown({ target: { parentElement: { closest: (sel) => (sel === "[aria-modal='true']" ? {} : null) } } }),
      false,
    ),
    false,
  );
  assert.equal(count, 0);
});

test("handleAppCommandKeyDown respects platform modifier", (t) => {
  let count = 0;
  const off = registerAppCommand("app.sidebar.toggle", () => { count += 1; });
  t.after(off);

  assert.equal(handleAppCommandKeyDown(keydown({ ctrlKey: false, metaKey: true }), true), true);
  assert.equal(handleAppCommandKeyDown(keydown({ ctrlKey: true, metaKey: false }), true), false);
  assert.equal(count, 1);
});

test("isMacPlatform checks userAgentData.platform then platform", (t) => {
  assert.equal(isMacPlatform({ userAgentData: { platform: "macOS" }, platform: "Win32" }), true);
  assert.equal(isMacPlatform({ userAgentData: { platform: "Windows" }, platform: "MacIntel" }), false);
  assert.equal(isMacPlatform({ platform: "MacIntel" }), true);
  assert.equal(isMacPlatform({ platform: "Win32" }), false);
  // `undefined` selects the default parameter, which falls back to the global
  // navigator that Node >= 21 ships ("MacIntel" on macOS); remove it to model
  // an environment without one.
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  delete globalThis.navigator;
  t.after(() => {
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
  });
  assert.equal(isMacPlatform(undefined), false);
});

function targetMatching(matchedSelector) {
  return {
    closest(selector) {
      const parts = selector.split(",").map((part) => part.trim());
      return parts.includes(matchedSelector) ? {} : null;
    },
  };
}

const OVER_TERMINAL_CASES = [
  ["app.terminal.toggle", { key: "`", code: "Backquote", ctrlKey: true }],
  ["app.tab.close", { key: "w", code: "KeyW", ctrlKey: true }],
  ["app.sessions.next", { key: "Tab", code: "Tab", ctrlKey: true }],
  ["app.sessions.previous", { key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }],
];

const NON_TERMINAL_CASES = [
  ["app.session.new", { key: "n", code: "KeyN", ctrlKey: true }],
  ["app.sidebar.toggle", { key: "b", code: "KeyB", ctrlKey: true }],
  ["app.sessions.search", { key: "k", code: "KeyK", ctrlKey: true }],
  ["app.model.select", { key: "M", code: "KeyM", ctrlKey: true, shiftKey: true }],
  ["app.shortcuts.show", { key: "/", code: "Slash", ctrlKey: true }],
  ["app.panel.toggle", { key: "E", code: "KeyE", ctrlKey: true, shiftKey: true }],
  ["app.settings.open", { key: ",", code: "Comma", ctrlKey: true }],
];

test("handleAppCommandKeyDown restricts .xterm and [data-terminal-input] targets to overTerminal commands", (t) => {
  const calls = [];
  for (const [id] of [...OVER_TERMINAL_CASES, ...NON_TERMINAL_CASES]) {
    t.after(registerAppCommand(id, () => { calls.push(id); }));
  }

  for (const selector of [".xterm", "[data-terminal-input]"]) {
    for (const [id, keyInit] of OVER_TERMINAL_CASES) {
      calls.length = 0;
      const event = keydown({ ...keyInit, target: targetMatching(selector) });
      assert.equal(handleAppCommandKeyDown(event, false), true, `${id} should run inside ${selector}`);
      assert.deepEqual(calls, [id]);
      assert.equal(event.defaultPrevented, true);
      assert.equal(event.propagationStopped, true);
    }

    for (const [id, keyInit] of NON_TERMINAL_CASES) {
      calls.length = 0;
      const event = keydown({ ...keyInit, target: targetMatching(selector) });
      assert.equal(handleAppCommandKeyDown(event, false), false, `${id} should pass through inside ${selector}`);
      assert.deepEqual(calls, []);
      assert.equal(event.defaultPrevented, false);
      assert.equal(event.propagationStopped, false);
    }
  }

  calls.length = 0;
  const textNodeEvent = keydown({
    key: "b",
    code: "KeyB",
    ctrlKey: true,
    target: { parentElement: targetMatching(".xterm") },
  });
  assert.equal(handleAppCommandKeyDown(textNodeEvent, false), false);
  assert.deepEqual(calls, []);
  assert.equal(textNodeEvent.defaultPrevented, false);
  assert.equal(textNodeEvent.propagationStopped, false);

  for (const [id, keyInit] of [...OVER_TERMINAL_CASES, ...NON_TERMINAL_CASES]) {
    calls.length = 0;
    const event = keydown({ ...keyInit, target: { closest: () => null } });
    assert.equal(handleAppCommandKeyDown(event, false), true, `${id} should run outside terminals`);
    assert.deepEqual(calls, [id]);
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.propagationStopped, true);
  }
});

test("appCommandBlocked and handleMenuAppCommand apply modal and terminal gates", (t) => {
  const calls = [];
  for (const [id] of [...OVER_TERMINAL_CASES, ...NON_TERMINAL_CASES]) {
    t.after(registerAppCommand(id, () => { calls.push(id); }));
  }

  const modalTarget = targetMatching("[aria-modal='true']");
  for (const [id] of [...OVER_TERMINAL_CASES, ...NON_TERMINAL_CASES]) {
    calls.length = 0;
    assert.equal(appCommandBlocked(id, modalTarget), true, `${id} should be blocked inside modal`);
    assert.equal(handleMenuAppCommand(id, modalTarget), false, `${id} menu click should be blocked inside modal`);
    assert.deepEqual(calls, []);
  }

  for (const selector of [".xterm", "[data-terminal-input]"]) {
    const termTarget = targetMatching(selector);
    for (const [id] of OVER_TERMINAL_CASES) {
      calls.length = 0;
      assert.equal(appCommandBlocked(id, termTarget), false, `${id} should be allowed inside ${selector}`);
      assert.equal(handleMenuAppCommand(id, termTarget), true, `${id} menu click should run inside ${selector}`);
      assert.deepEqual(calls, [id]);
    }
    for (const [id] of NON_TERMINAL_CASES) {
      calls.length = 0;
      assert.equal(appCommandBlocked(id, termTarget), true, `${id} should be blocked inside ${selector}`);
      assert.equal(handleMenuAppCommand(id, termTarget), false, `${id} menu click should be blocked inside ${selector}`);
      assert.deepEqual(calls, []);
    }
  }

  const plainTarget = { closest: () => null };
  for (const [id] of [...OVER_TERMINAL_CASES, ...NON_TERMINAL_CASES]) {
    calls.length = 0;
    assert.equal(appCommandBlocked(id, plainTarget), false, `${id} should be allowed on plain target`);
    assert.equal(handleMenuAppCommand(id, plainTarget), true, `${id} menu click should run on plain target`);
    assert.deepEqual(calls, [id]);
  }
});
