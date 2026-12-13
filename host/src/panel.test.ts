import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { Panel, SOFT_ROWS, layoutPanel, wrap } from "./panel.ts";
import type { HostMsg } from "./proto.ts";
import type { Tablet } from "./tablet.ts";
import { View } from "./view.ts";
import type { Row } from "./layout.ts";

class FakeTablet extends EventEmitter {
  sent: HostMsg[] = [];
  send(m: HostMsg): void {
    this.sent.push(m);
  }
  hello(cols = 48, rows = 29): void {
    this.emit("message", { t: "hello", proto: 1, version: "t", screen_w: 1404, screen_h: 1872, cell_w: 28, cell_h: 60, cols, rows });
  }
  ackLast(): void {
    const last = this.sent.filter((m) => m.t === "page" || m.t === "patch").at(-1) as { id: number };
    this.emit("message", { t: "ack", id: last.id, draw_ms: 1, refresh_ms: 1 });
  }
}
const fake = () => new FakeTablet() as FakeTablet & Tablet;

test("wrap breaks at spaces and splits long words", () => {
  assert.deepEqual(wrap("aa bb cc", 5), ["aa bb", "cc"]);
  assert.deepEqual(wrap("abcdefgh", 3), ["abc", "def", "gh"]);
  assert.deepEqual(wrap("a\nb", 5), ["a", "b"]);
});

test("soft keys fill the bottom rows; a prompt stacks above them", () => {
  const idle = layoutPanel(48, 29, "Mode: default", null);
  assert.equal(idle.top_row, 27);
  assert.deepEqual(idle.keys.map((k) => [k.id, k.col, k.w]), [["esc", 0, 12], ["mode", 12, 24], ["refresh", 36, 12]]);

  const spec = { title: "Allow Bash?", body: "$ ls", layout: "row" as const, choices: [{ id: "1", label: "1 Allow once" }, { id: "3", label: "3 Deny" }] };
  const p = layoutPanel(48, 29, "Mode: default", { spec, seq: 7 });
  // rule + title + 1 body line + 3 key rows above the soft keys
  assert.equal(p.top_row, 27 - 6);
  assert.deepEqual(p.keys.slice(3).map((k) => [k.id, k.col, k.row, k.w, k.h]), [["p7:1", 0, 24, 24, 3], ["p7:3", 24, 24, 24, 3]]);
  for (const k of p.keys) assert.ok(k.col >= 0 && k.col + k.w <= 48 && k.row >= p.top_row && k.row + k.h <= 29);

  const long = layoutPanel(48, 29, "m", { spec: { ...spec, body: "word ".repeat(400) }, seq: 1 });
  assert.ok(long.top_row >= 29 / 3, "a long body must leave room for the transcript");
});

test("taps answer the open prompt; stale taps and dismissals do not", async () => {
  const t = fake();
  const soft: string[] = [];
  const covered: number[] = [];
  const panel = new Panel(t, (k) => soft.push(k), (n) => covered.push(n));
  t.hello();
  const spec = { title: "T", body: "b", layout: "row" as const, choices: [{ id: "1", label: "one" }, { id: "3", label: "three" }] };
  const first = panel.choose(spec);
  t.emit("message", { t: "tap", key: "p99:1" }); // not this prompt
  t.emit("message", { t: "tap", key: "esc" });
  assert.deepEqual(soft, ["esc"]);
  assert.equal(panel.promptOpen, true);
  t.emit("message", { t: "tap", key: "p1:3" });
  assert.equal(await first, "3");
  assert.equal(panel.promptOpen, false);
  assert.deepEqual(covered, [0, 6, 0]);

  const second = panel.choose(spec);
  t.emit("message", { t: "tap", key: "p1:1" }); // the old prompt's key
  panel.dismiss();
  assert.equal(await second, null);
});

test("the view leaves rows under a prompt alone and redraws them afterwards", () => {
  const t = fake();
  let rows: Row[] = Array.from({ length: 10 }, (_, i) => ({ line: [{ s: `row ${i}` }] }));
  const view = new View(t, () => ({ status: "s", rows }), "a2", SOFT_ROWS);
  t.hello(48, 12); // 10 transcript rows
  assert.equal(t.sent.at(-1)!.t, "page");
  t.ackLast();

  view.setCovered(4); // rows 6..9 hidden
  rows = rows.map((r, i) => (i === 2 || i === 8 ? { line: [{ s: `new ${i}` }] } : r));
  view.invalidate();
  const during = t.sent.at(-1)!;
  assert.ok(during.t === "patch");
  assert.deepEqual(during.rows.map((r) => r.row), [2]);
  t.ackLast();

  view.setCovered(0);
  const after = t.sent.at(-1)!;
  assert.ok(after.t === "patch");
  assert.deepEqual(after.rows.map((r) => r.row), [6, 7, 8, 9]);
  assert.deepEqual(after.rows[2]!.line, [{ s: "new 8" }]);
});
