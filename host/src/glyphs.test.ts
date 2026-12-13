import assert from "node:assert/strict";
import { test } from "node:test";
import { Coverage, cells, clusters } from "./glyphs.ts";

test("combining marks share a cell with the character before them", () => {
  assert.equal(cells("q̇"), 1);
  assert.equal(cells("ab"), 2);
  assert.deepEqual(clusters("xq̇́y"), ["x", "q̇́", "y"]);
  assert.equal(cells("̇"), 1); // a mark with nothing before it still takes a cell
});

test("characters the font lacks are rewritten into ones it has", () => {
  // Basic Latin, Latin-1, combining marks, subscript digits; no ẋ, no ᵢ, no ℒ.
  const font = new Coverage([0x20, 0x7e, 0xa0, 0xff, 0x300, 0x36f, 0x2080, 0x2089]);
  assert.equal(font.has(0x41), true);
  assert.equal(font.has(0x1e8b), false);
  assert.equal(font.has("│".codePointAt(0)!), true);
  assert.equal(font.tidy("ẋ = v"), "ẋ = v"); // ẋ
  assert.equal(font.tidy("q̇ é x₂"), "q̇ é x₂"); // already fine: left alone
  assert.equal(font.tidy("xᵢ + ℒ"), "x_i + L");
  assert.equal(font.tidy("a ⚙ b"), "a ⚙ b"); // nothing sensible: left for the tablet to box
});
