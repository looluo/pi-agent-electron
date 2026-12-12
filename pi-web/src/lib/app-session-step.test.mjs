import assert from "node:assert/strict";
import test from "node:test";
import { adjacentSessionRow } from "./app-session-step.ts";

function row(id, tag = id) {
  return { family: { root: { id } }, tag };
}

test("returns null when fewer than two unique rows exist", () => {
  assert.equal(adjacentSessionRow([], null, 1), null);
  assert.equal(adjacentSessionRow([], "a", -1), null);
  assert.equal(adjacentSessionRow([row("a")], "a", 1), null);
  assert.equal(adjacentSessionRow([row("a")], "a", -1), null);
  assert.equal(adjacentSessionRow([row("a", "first"), row("a", "second")], "a", 1), null);
});

test("steps forward and backward with wrap-around", () => {
  const rows = [row("a"), row("b"), row("c")];

  assert.equal(adjacentSessionRow(rows, "a", 1), rows[1]);
  assert.equal(adjacentSessionRow(rows, "b", 1), rows[2]);
  assert.equal(adjacentSessionRow(rows, "c", 1), rows[0]);

  assert.equal(adjacentSessionRow(rows, "c", -1), rows[1]);
  assert.equal(adjacentSessionRow(rows, "b", -1), rows[0]);
  assert.equal(adjacentSessionRow(rows, "a", -1), rows[2]);
});

test("starts at first or last row when selectedRootId is unknown or absent", () => {
  const rows = [row("a"), row("b"), row("c")];

  assert.equal(adjacentSessionRow(rows, "missing", 1), rows[0]);
  assert.equal(adjacentSessionRow(rows, "missing", -1), rows[2]);
  assert.equal(adjacentSessionRow(rows, null, 1), rows[0]);
  assert.equal(adjacentSessionRow(rows, undefined, -1), rows[2]);
});

test("deduplicates repeated root ids and keeps the first occurrence", () => {
  const firstA = row("a", "first-a");
  const dupA = row("a", "dup-a");
  const firstB = row("b", "first-b");
  const dupB = row("b", "dup-b");
  const rows = [firstA, dupA, firstB, dupB];

  assert.equal(adjacentSessionRow(rows, "a", 1), firstB);
  assert.equal(adjacentSessionRow(rows, "b", 1), firstA);
  assert.equal(adjacentSessionRow(rows, "b", -1), firstA);
  assert.equal(adjacentSessionRow(rows, "a", -1), firstB);
});
