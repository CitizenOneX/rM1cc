import { test } from "node:test";
import assert from "node:assert/strict";
import { markdownRows, pageBlocks, paginate, transcriptRows } from "./layout.ts";
import type { Row } from "./layout.ts";

const flat = (rows: Row[]) => rows.map((r) => ("rule" in r ? "<rule>" : r.line.map((x) => x.s).join("")));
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
