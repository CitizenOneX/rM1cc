import { test } from "node:test";
import assert from "node:assert/strict";
import { markdownRows, pageBlocks, paginate, setPictures, transcriptRows } from "./layout.ts";
import type { Row } from "./layout.ts";

const flat = (rows: Row[]) => rows.map((r) => ("rule" in r ? "<rule>" : "strip" in r ? "<picture>" : r.line.map((x) => x.s).join("")));
const width = (rows: Row[]) => Math.max(...flat(rows).map((s) => [...s].length));

test("markdown markers never reach the page", () => {
  const rows = markdownRows("# Title\n\nSome **bold**, *em*, `code` and a [link](http://x.y).", 40);
  const all = flat(rows).join("\n");
  assert.equal(all, "Title\n\nSome bold, em, code and a link.");
  const line = (rows[2] as { line: { s: string; b?: boolean; inv?: boolean; u?: boolean }[] }).line;
  assert.deepEqual(line.find((r) => r.s === "bold"), { s: "bold", b: true });
  assert.deepEqual(line.find((r) => r.s === "code"), { s: "code", inv: true });
  assert.deepEqual(line.find((r) => r.s === "em"), { s: "em", u: true });
});

test("wrapping respects the width, including long words", () => {
  const rows = markdownRows("aaa bbb ccc ddd " + "x".repeat(25) + " end", 10);
  assert.ok(width(rows) <= 10);
  assert.deepEqual(flat(rows).slice(0, 2), ["aaa bbb", "ccc ddd"]);
  assert.equal(flat(rows).join("").replaceAll(" ", ""), "aaabbbcccddd" + "x".repeat(25) + "end");
});

test("lists get bullets and hanging indents", () => {
  const rows = markdownRows("- one two three four\n- five\n  - nested\n\n1. first\n2. second", 12);
  assert.deepEqual(flat(rows), ["• one two", "  three four", "• five", "  • nested", "", "1. first", "2. second"]);
});

test("code blocks keep indentation and never reflow", () => {
  const rows = markdownRows("```js\nif (a) {\n    b();\n}\n```", 20);
  assert.deepEqual(flat(rows), ["┌─ js ──────────────", "│ if (a) {", "│     b();", "│ }", "└───────────────────"]);
  assert.ok(width(markdownRows("```\n" + "y".repeat(50) + "\n```", 20)) <= 20);
});

test("tables align when they fit and fall back when they do not", () => {
  const md = "| A | Bee |\n|---|---|\n| 1 | 2 |\n| long | x |";
  assert.deepEqual(flat(markdownRows(md, 30)), ["A    │ Bee", "─────┼────", "1    │ 2", "long │ x"]);
  assert.deepEqual(flat(markdownRows(md, 8)), ["A: 1", "Bee: 2", "", "A: long", "Bee: x"]);
});

test("pagination and blocks", () => {
  const rows = transcriptRows(
    [
      { role: "user", markdown: "hi" },
      { role: "assistant", markdown: "a\n\n---\n\nb" },
    ],
    20,
  );
  assert.deepEqual(flat(rows), ["❯ hi", "", "a", "", "<rule>", "", "b"]);
  const pages = paginate(rows, 3);
  assert.deepEqual(pages.map(flat), [["❯ hi", "", "a"], ["<rule>", "", "b"]]);
  assert.deepEqual(pageBlocks(pages[1]!), [
    { k: "rule", row: 0 },
    { k: "text", col: 0, row: 1, lines: [[], [{ s: "b" }]] },
  ]);
});

test("prose wraps by the width of its letters; code and list markers stay on the grid", async () => {
  const { Measure } = await import("./glyphs.ts");
  // A toy font: i is 10 wide, m 30, everything else it has 20; cells are 28; bold adds 2.
  const table: number[] = [];
  for (const ch of "abcdefghijklmnopqrstuvwxyz .,") table.push(ch.codePointAt(0)!, ch === "i" ? 10 : ch === "m" ? 30 : 20);
  const m = new Measure(28, table, 2);
  assert.equal(m.text("mi", { p: true }), 40);
  assert.equal(m.text("mi", { p: true, b: true }), 44);
  assert.equal(m.text("mi", {}), 56);
  assert.equal(m.text("ẋ→", { p: true }), 20 + 28); // a mark takes no room; a missing letter takes a cell
  // 10 cells = 280 units: twenty-eight i's fit on a line, but only nine m's.
  const narrow = markdownRows("i".repeat(28) + " " + "m".repeat(9) + " mm", 10, m);
  assert.deepEqual(narrow.map((r) => ("line" in r ? r.line.map((x) => x.s).join("") : "")), ["i".repeat(28), "m".repeat(9), "mm"]);
  assert.ok(narrow.every((r) => "line" in r && r.line.every((x) => x.p)));
  const mixed = markdownRows("- say `ls -l` now", 20, m);
  assert.deepEqual("line" in mixed[0]! && mixed[0].line, [{ s: "• " }, { s: "say ", p: true }, { s: "ls -l", p: false }, { s: " now", p: true }]);
  const code = markdownRows("```\nab\n```", 10, m);
  assert.ok(code.every((r) => "line" in r && r.line.every((x) => !x.p)));
});

test("a prompt with several lines keeps them", () => {
  const rows = transcriptRows([{ role: "user", markdown: "one\n\ntwo three" }], 20);
  assert.deepEqual(rows.map((r) => ("line" in r ? r.line.map((x) => x.s).join("") : "")), ["❯ one", "  two three"]);
});

test("a Markdown image becomes picture rows, kept whole on one page", () => {
  const seen: string[] = [];
  setPictures({
    rowH: 10,
    load: (src, maxW) => (seen.push(`${src}@${maxW}`), src === "plot.png" ? { w: 16, h: 25, px: new Uint8Array(16 * 25).fill(1) } : null),
  });
  try {
    const rows = markdownRows("Here it is:\n\n![a plot](plot.png) and ![gone](missing.png)\n\n- item ![in list](plot.png)", 20);
    assert.deepEqual(flat(rows), ["Here it is:", "", "<picture>", "<picture>", "<picture>", "and [image: gone]", "", "• item", "<picture>", "<picture>", "<picture>"]);
    assert.deepEqual(seen, ["plot.png@20", "missing.png@20", "plot.png@18"]);
    const strip = rows.find((r) => "strip" in r) as { strip: { x: number; w: number; data: string } };
    assert.equal(Buffer.from(strip.strip.data, "base64").length, 2 * 10);
    assert.equal((rows.at(-1) as typeof strip).strip.x, 2);
    // Four rows a page: the picture will not fit after two rows of text, so the page ends early.
    const pages = paginate(rows, 4).map(flat);
    assert.deepEqual(pages[0], ["Here it is:", ""]);
    assert.deepEqual(pages[1], ["<picture>", "<picture>", "<picture>", "and [image: gone]"]);
    assert.deepEqual(pageBlocks(rows.slice(2, 4)).map((b) => `${b.k}:${b.row}`), ["bits:0", "bits:1"]);
  } finally {
    setPictures(null);
  }
  assert.deepEqual(flat(markdownRows("![a plot](plot.png)", 20)), ["[image: a plot]"]);
});
