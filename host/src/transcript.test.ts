import { test } from "node:test";
import assert from "node:assert/strict";
import { Transcript, closeDangling } from "./transcript.ts";
import type { Row } from "./layout.ts";

const flat = (rows: Row[]) => rows.map((r) => ("rule" in r ? "<rule>" : "strip" in r ? "<picture>" : r.line.map((x) => x.s).join("")));

test("dangling markers are closed or hidden", () => {
  assert.equal(closeDangling("some **bold te"), "some **bold te**");
  assert.equal(closeDangling("an *emph"), "an *emph*");
  assert.equal(closeDangling("call `foo("), "call `foo(`");
  assert.equal(closeDangling("done **b** and `c`"), "done **b** and `c`");
  assert.equal(closeDangling("word **"), "word ");
  assert.equal(closeDangling("**bold "), "**bold** ");
  assert.equal(closeDangling("**bold text*"), "**bold text**");
  assert.equal(closeDangling("**bold text**"), "**bold text**");
  assert.equal(closeDangling("some `"), "some ");
  assert.equal(closeDangling("* item with *emph"), "* item with *emph*");
  assert.equal(closeDangling("* plain item"), "* plain item");
  assert.equal(closeDangling("```js\nlet a = `x"), "```js\nlet a = `x");
  assert.equal(closeDangling("a `b*c"), "a `b*c`");
});

test("no marker characters appear at any point while streaming", () => {
  const full = "Here is **bold text**, some `inline code` and *emphasis* done.\n\n- item **one**\n- item `two`";
  const t = new Transcript(40);
  t.addUser("q");
  for (const ch of full) {
    t.appendAssistant(ch);
    const shown = flat(t.rows()).join("\n");
    assert.ok(!/[*`]/.test(shown), `marker visible after ${JSON.stringify(ch)}: ${shown}`);
  }
  t.endAssistant();
  assert.deepEqual(flat(t.rows()), [
    "❯ q",
    "",
    "Here is bold text, some inline code and",
    "emphasis done.",
    "",
    "• item one",
    "• item two",
  ]);
});

test("notes sit between pieces of a reply", () => {
  const t = new Transcript(30);
  t.addUser("do it");
  t.appendAssistant("Looking.");
  t.addNote("Bash: ls -la /a/very/long/path/that/does/not/fit");
  t.addNote("Read: file.txt");
  t.appendAssistant("Done.");
  assert.deepEqual(flat(t.rows()), [
    "❯ do it",
    "",
    "Looking.",
    "",
    "▸ Bash: ls -la /a/very/long/p…",
    "▸ Read: file.txt",
    "",
    "Done.",
  ]);
});
