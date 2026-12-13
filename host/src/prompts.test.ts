import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recent, remember } from "./prompts.ts";

test("sent prompts are kept: newest first, each once, no commands, cut back when long", () => {
  const file = join(mkdtempSync(join(tmpdir(), "rm1cc-")), "prompts");
  assert.deepEqual(recent(10, file), []);
  remember("first", file, 1);
  remember("  second\nline  ", file, 2);
  remember("/rename x", file, 3);
  remember("", file, 4);
  remember("first", file, 5);
  assert.deepEqual(recent(10, file), [{ at: 5, text: "first" }, { at: 2, text: "second\nline" }]);
  assert.deepEqual(recent(1, file).map((e) => e.text), ["first"]);
  for (let i = 0; i < 400; i++) remember(`p${i}`, file, 10 + i);
  assert.ok(readFileSync(file, "utf8").split("\n").length <= 401);
  assert.equal(recent(1, file)[0]!.text, "p399");
});
