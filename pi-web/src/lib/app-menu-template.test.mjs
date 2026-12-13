import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { APP_COMMANDS, chordToAccelerator } = await jiti.import("./app-commands.ts");
const { buildAppMenuTemplate } = await jiti.import("./app-menu-template.ts");

function flattenItems(items) {
  const result = [];
  for (const item of items) {
    result.push(item);
    if (Array.isArray(item.submenu)) result.push(...flattenItems(item.submenu));
  }
  return result;
}

const identityT = (key) => key;

test("packaged Windows/Linux template removes stock close, reload, devtools, minimize, and quit accelerators", () => {
  const ran = [];
  const template = buildAppMenuTemplate({
    mac: false,
    packaged: true,
    run: (id) => ran.push(id),
    t: identityT,
  });
  const all = flattenItems(template);
  const roles = new Set(all.map((item) => item.role?.toLowerCase()).filter(Boolean));

  for (const forbidden of ["close", "reload", "forcereload", "toggledevtools", "minimize"]) {
    assert.equal(roles.has(forbidden), false, `packaged template must not contain role ${forbidden}`);
  }

  const quitItem = all.find((item) => item.role?.toLowerCase() === "quit");
  assert.ok(quitItem, "Windows/Linux File menu must include a quit item");
  assert.ok(!quitItem.accelerator, `quit item must not set an accelerator, got ${quitItem.accelerator}`);
});

test("unpackaged template keeps reload and toggleDevTools in View", () => {
  for (const mac of [false, true]) {
    const template = buildAppMenuTemplate({
      mac,
      packaged: false,
      run: () => {},
      t: identityT,
    });
    const all = flattenItems(template);
    const roles = new Set(all.map((item) => item.role?.toLowerCase()).filter(Boolean));
    assert.equal(roles.has("reload"), true, `unpackaged mac=${mac} must include reload`);
    assert.equal(roles.has("toggledevtools"), true, `unpackaged mac=${mac} must include toggleDevTools`);
  }
});

test("app-command menu items set registerAccelerator: false and invoke run(id)", () => {
  const ran = [];
  const template = buildAppMenuTemplate({
    mac: false,
    packaged: true,
    run: (id) => ran.push(id),
    t: identityT,
  });
  const all = flattenItems(template);
  const expectedCommands = APP_COMMANDS.filter((cmd) => cmd.menu !== "none");

  for (const command of expectedCommands) {
    const item = all.find((entry) => entry.id === command.id);
    assert.ok(item, `expected menu item for ${command.id}`);
    assert.equal(item.label, command.label);
    assert.equal(item.accelerator, chordToAccelerator(command.chords[0]));
    assert.equal(item.registerAccelerator, false);
    assert.equal(typeof item.click, "function");
    item.click();
  }

  assert.deepEqual(ran, expectedCommands.map((cmd) => cmd.id));
});

test("macOS template includes appMenu, editMenu, windowMenu, and File > close", () => {
  const template = buildAppMenuTemplate({
    mac: true,
    packaged: true,
    run: () => {},
    t: identityT,
  });
  const topRoles = template.map((item) => item.role?.toLowerCase()).filter(Boolean);
  assert.equal(template[0].role?.toLowerCase(), "appmenu");
  assert.equal(topRoles.includes("editmenu"), true);
  assert.equal(topRoles.includes("windowmenu"), true);

  const fileMenu = template.find((item) => item.label === "desktop.menu.file");
  assert.ok(fileMenu && Array.isArray(fileMenu.submenu), "expected File submenu on macOS");
  const fileRoles = fileMenu.submenu.map((item) => item.role?.toLowerCase()).filter(Boolean);
  assert.equal(fileRoles.includes("close"), true);
  assert.equal(fileRoles.includes("quit"), false);

  const all = flattenItems(template);
  const closeItem = all.find((item) => item.role?.toLowerCase() === "close");
  assert.ok(closeItem, "expected close role item on macOS");
  assert.equal(closeItem.accelerator, "");

  for (const item of all) {
    if (item.id === "app.tab.close") continue;
    const keyPart = item.accelerator?.split("+").at(-1)?.toLowerCase();
    assert.notEqual(keyPart, "w", `unexpected W accelerator on ${item.id ?? item.role ?? item.label}`);
  }
});
