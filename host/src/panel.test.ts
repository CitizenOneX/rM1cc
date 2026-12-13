import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { Panel, SOFT_ROWS, applyGlyph, inputLines, layoutPanel, layoutWriter, offerFor, wrap } from "./panel.ts";
import { strokesToPng } from "./png.ts";
import { inflateSync } from "node:zlib";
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
  const idle = layoutPanel(48, 29, "idle", null);
  assert.equal(idle.top_row, 27);
  assert.deepEqual(idle.keys.map((k) => [k.id, k.col, k.w]), [["write", 6, 36], ["menu", 42, 6]]);
  // A gap in a stack is one blank row; a heading is a blank row and a line of text.
  const menu = { title: "Display", body: "", layout: "stack" as const, choices: [{ id: "a", label: "A" }, { id: "", label: "Modes", heading: true }, { id: "b", label: "B" }, { id: "", label: "", gap: true }, { id: "c", label: "Close" }] };
  assert.deepEqual(layoutPanel(48, 29, "idle", { spec: menu, seq: 1 }).keys.slice(2).map((k) => [k.id, k.row]), [["p1:a", 18], ["p1:b", 22], ["p1:c", 25]]);
  // Choices marked `beside` share one row, split by label length, and take no rows of their own.
  const radio = { title: "", body: "", layout: "stack" as const, choices: [{ id: "a", label: "Auto", on: true }, { id: "m", label: "Manual", beside: true }, { id: "e", label: "Accept edits", beside: true }, { id: "p", label: "Plan", beside: true }, { id: "c", label: "Close" }] };
  assert.deepEqual(layoutPanel(48, 29, "idle", { spec: radio, seq: 1 }).keys.slice(2).map((k) => [k.id, k.row, k.col, k.w, k.on ?? false]), [["p1:a", 23, 0, 9, true], ["p1:m", 23, 9, 12, false], ["p1:e", 23, 21, 17, false], ["p1:p", 23, 38, 10, false], ["p1:c", 25, 0, 48, false]]);
  // Before there is a session (the start list), there are no keys to tap.
  assert.deepEqual(layoutPanel(48, 29, "none", null).keys, []);
  // Stop appears while Claude works, and Input stays where it was.
  assert.deepEqual(layoutPanel(48, 29, "busy", null).keys.map((k) => [k.id, k.label, k.col, k.w]), [["esc", "Stop", 0, 6], ["write", "Input", 6, 36], ["menu", "...", 42, 6]]);

  const spec = { title: "Allow Bash?", body: "$ ls", layout: "row" as const, choices: [{ id: "1", label: "1 Allow once" }, { id: "3", label: "3 Deny" }] };
  const p = layoutPanel(48, 29, "idle", { spec, seq: 7 });
  // rule + title + 1 body line + 3 key rows above the soft keys
  assert.equal(p.top_row, 27 - 6);
  assert.deepEqual(p.keys.slice(2).map((k) => [k.id, k.col, k.row, k.w, k.h]), [["p7:1", 0, 24, 24, 3], ["p7:3", 24, 24, 24, 3]]);
  for (const k of p.keys) assert.ok(k.col >= 0 && k.col + k.w <= 48 && k.row >= p.top_row && k.row + k.h <= 29);

  const long = layoutPanel(48, 29, "idle", { spec: { ...spec, body: "word ".repeat(400) }, seq: 1 });
  assert.ok(long.top_row >= 29 / 3, "a long body must leave room for the transcript");
});

test("taps answer the open prompt; stale taps and dismissals do not", async () => {
  const t = fake();
  const soft: string[] = [];
  const covered: number[] = [];
  const panel = new Panel(t, { onSoftKey: (k) => soft.push(k), onCovered: (n) => covered.push(n), onSubmit: () => {} });
  panel.setLive(true);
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
  // The reference card hides the whole page; closing it uncovers only after the tablet is told.
  t.emit("message", { t: "tap", key: "write" });
  t.emit("message", { t: "tap", key: "w:abc" });
  t.emit("message", { t: "tap", key: "w:help" });
  assert.equal((t.sent.at(-1) as { card?: boolean }).card, true);
  t.emit("message", { t: "tap", key: "w:help" });
  t.emit("message", { t: "tap", key: "w:close" });
  assert.deepEqual(covered, [0, 6, 0, 14, 11, 27, 11, 0]);

  const second = panel.choose(spec);
  t.emit("message", { t: "tap", key: "p1:1" }); // the old prompt's key
  panel.dismiss();
  assert.equal(await second, null);
});

test("under a panel the view shows the end of the page, and the whole page again afterwards", () => {
  const t = fake();
  const text = (r: { line?: { s: string }[] }) => r.line?.map((x) => x.s).join("") ?? "";
  let rows: Row[] = Array.from({ length: 10 }, (_, i) => ({ line: [{ s: `row ${i}` }] }));
  const view = new View(t, () => ({ status: "s", rows }), "a2", SOFT_ROWS);
  t.hello(48, 14); // 12 transcript rows, 10 of them used
  assert.equal(t.sent.at(-1)!.t, "page");
  t.ackLast();

  view.setCovered(6); // six rows left in view: they show rows 4..9, the newest
  const during = t.sent.at(-1)!;
  assert.ok(during.t === "patch");
  assert.deepEqual(during.rows.map((r) => [r.row, text(r)]), [0, 1, 2, 3, 4, 5].map((i) => [i, `row ${i + 4}`]));
  t.ackLast();

  // One more row arrives: the window moves by half its height, not by a line.
  rows = [...rows, { line: [{ s: "row 10" }] }];
  view.invalidate();
  const grown = t.sent.at(-1)!;
  assert.ok(grown.t === "patch");
  assert.deepEqual(grown.rows.map((r) => [r.row, text(r)]), [[0, "row 7"], [1, "row 8"], [2, "row 9"], [3, "row 10"], [4, ""], [5, ""]]);
  t.ackLast();

  // A page that fits above the panel does not move at all.
  view.setCovered(1);
  t.ackLast();
  view.setCovered(0);
  const after = t.sent.at(-1)!;
  assert.ok(after.t === "patch");
  assert.deepEqual(after.rows.map((r) => [r.row, text(r)]).slice(0, 2), [[0, "row 0"], [1, "row 1"]]);
  assert.equal(after.rows.length, 11);
});

test("choices in the bottom key row hide nothing and wait for a tap", async () => {
  const t = fake();
  const covered: number[] = [];
  const p = new Panel(t, { onSoftKey: () => {}, onCovered: (n) => covered.push(n), onSubmit: () => {} });
  t.hello();
  const chosen = p.chooseSoft([{ id: "b", label: "Back to list" }, { id: "t", label: "Take over" }]);
  const shown = t.sent.at(-1) as Extract<HostMsg, { t: "panel" }>;
  assert.deepEqual(shown.keys.map((k) => [k.label, k.col, k.w, k.row]), [["Back to list", 0, 24, 27], ["Take over", 24, 24, 27]]);
  assert.equal(shown.top_row, 27);
  t.emit("message", { t: "tap", key: shown.keys[1]!.id });
  assert.equal(await chosen, "t");
  assert.deepEqual((t.sent.at(-1) as typeof shown).keys, []);
  assert.deepEqual(covered, [0, 0, 0]);
  const gone = new AbortController();
  const withdrawn = p.chooseSoft([{ id: "x", label: "X" }], gone.signal);
  gone.abort();
  assert.equal(await withdrawn, null);
});

test("strokes become text: shift, caps lock, backspace, tap for a full stop", () => {
  let d = { text: "", shift: 0 as 0 | 1 | 2 };
  const feed = (...names: string[]) => names.forEach((n) => (d = applyGlyph(d, n)));
  feed("shift", "h", "i", "space", "?", "x", "back", "shift", "shift", "a", "b", "shift", "c", "tap", "7");
  assert.equal(d.text, "Hi ABc.7");
  assert.equal(applyGlyph({ text: "é", shift: 0 }, "back").text, "");
});

test("the input rows show the tail of a long draft, with a cursor", () => {
  assert.deepEqual(inputLines("hi", 10), ["> hi▌", ""]);
  assert.deepEqual(inputLines("abcdefghijklmnopqrst", 10), ["… ijklmnop", "  qrst▌"]);
});

test("the writing panel: keys under the box, symbols replace the box", () => {
  const abc = layoutWriter(48, 29, { mode: "abc", draft: { text: "", shift: 1 }, strokes: 0 });
  assert.deepEqual(abc.ink, { row: 20, h: 7, mode: "graffiti" });
  assert.equal(abc.top_row, 16);
  assert.deepEqual(abc.keys.map((k) => k.id), ["w:close", "w:keys", "w:sym", "w:draw", "w:help", "w:fix", "w:back", "w:space", "w:send"]);
  const header = abc.blocks[1]!;
  assert.ok(header.k === "text" && header.lines[0]![0]!.s.endsWith("Shift") && header.lines[0]![0]!.s.startsWith("abc"));

  const sym = layoutWriter(48, 29, { mode: "sym", draft: { text: "", shift: 0 }, strokes: 0 });
  assert.equal(sym.ink, undefined);
  assert.equal(sym.keys.filter((k) => k.id.startsWith("s:")).length, 42);
  assert.deepEqual(sym.keys.filter((k) => k.id.startsWith("s:")).slice(0, 10).map((k) => k.label).join(""), "1234567890");
  const draw = layoutWriter(48, 29, { mode: "draw", draft: { text: "", shift: 0 }, strokes: 2 });
  assert.deepEqual(draw.ink, { row: 16, h: 11, mode: "draw" });
  // No header row over the drawing box or the symbols, unless an answer needs its title.
  assert.equal(draw.top_row, 13);
  assert.equal(draw.headerRow, -1);
  assert.equal(layoutWriter(48, 29, { mode: "draw", draft: { text: "", shift: 0 }, strokes: 0, title: "Name" }).top_row, 12);
  const kbd = layoutWriter(48, 29, { mode: "keys", draft: { text: "", shift: 0 }, strokes: 0 });
  assert.equal(kbd.ink, undefined);
  assert.equal(kbd.keys.filter((k) => k.id.startsWith("q:")).map((k) => k.label).join(""), "QWERTYUIOPASDFGHJKLZXCVBNM");
  // Digits, minus and plus fill a row above the letters.
  const digits = kbd.keys.filter((k) => k.row === kbd.keys.find((q) => q.id === "q:q")!.row - 2);
  assert.equal(digits.map((k) => k.label).join(""), "1234567890-+");
  assert.equal(digits.reduce((n, k) => n + k.w, 0), 48);
  // Comma, full stop and slash follow M on the last row of letters.
  assert.deepEqual(kbd.keys.filter((k) => ",./".includes(k.label)).map((k) => [k.label, k.row === kbd.keys.find((q) => q.id === "q:m")!.row]), [[",", true], [".", true], ["/", true]]);
  for (const l of [abc, sym, draw, kbd]) {
    for (const k of l.keys) assert.ok(k.col >= 0 && k.col + k.w <= 48 && k.row >= l.top_row && k.row + k.h <= 29, k.id);
    // No two keys overlap, and each bottom row is filled edge to edge.
    for (const a of l.keys) for (const b of l.keys) assert.ok(a === b || a.row !== b.row || a.col + a.w <= b.col || b.col + b.w <= a.col, `${a.id} ${b.id}`);
    assert.equal(l.keys.filter((k) => k.row === 27).reduce((n, k) => n + k.w, 0), 48);
  }
});

test("the keyboard types, follows Shift, and is remembered as the way to write", () => {
  const t = new FakeTablet();
  const sent: string[] = [];
  const p = new Panel(t as never, { onSoftKey() {}, onSubmit: (text) => sent.push(text), onCovered() {} });
  t.emit("message", { t: "hello", proto: 2, cols: 48, rows: 29, cell_w: 28, cell_h: 60 });
  p.setLive(true);
  const tap = (key: string) => t.emit("message", { t: "tap", key });
  tap("write");
  tap("w:keys");
  for (const k of ["w:shift", "q:h", "q:i", "s:,", "w:space", "q:y", "q:o", "q:x", "w:back", "q:u", "s:."]) tap(k);
  tap("w:send");
  assert.deepEqual(sent, ["Hi, you."]);
  // With text waiting, the panel opens on the keyboard again.
  tap("write");
  tap("w:keys");
  tap("q:a");
  tap("w:close");
  tap("write");
  const last = t.sent.filter((m) => m.t === "panel").at(-1) as { keys: { id: string }[] };
  assert.ok(last.keys.some((k) => k.id === "q:q"));
});

test("writing on the tablet: strokes, a symbol key, then Send", () => {
  const t = fake();
  const sent: [string, number[][] | null][] = [];
  new Panel(t, { onSoftKey: () => {}, onCovered: () => {}, onSubmit: (text, strokes) => sent.push([text, strokes]) }).setLive(true);
  t.hello();
  const say = (m: object) => t.emit("message", m);
  say({ t: "glyph", name: "h" }); // panel closed: ignored
  say({ t: "key", key: "home" });
  say({ t: "tap", key: "w:abc" });
  for (const name of ["shift", "h", "i"]) say({ t: "glyph", name });
  const rows = t.sent.at(-1)!;
  assert.ok(rows.t === "panel_rows");
  assert.deepEqual(rows.rows[0], { row: 18, line: [{ s: "> Hi▌" }] });
  say({ t: "tap", key: "w:sym" });
  say({ t: "tap", key: "s:?" });
  say({ t: "tap", key: "w:send" });
  assert.deepEqual(sent, [["Hi?", null]]);
  assert.equal(t.sent.at(-1)!.t, "panel");

  // With a drawing, Send first asks the tablet for the strokes.
  say({ t: "tap", key: "write" }); // opens ready for drawing
  assert.equal((t.sent.at(-1) as Extract<HostMsg, { t: "panel" }>).ink?.mode, "draw");
  say({ t: "ink", strokes: 1 });
  say({ t: "tap", key: "w:send" });
  assert.deepEqual(t.sent.at(-1), { t: "ink", op: "fetch" });
  say({ t: "strokes", w: 100, h: 100, strokes: [[1, 2, 30, 40]] });
  assert.deepEqual(sent[1], ["", [[1, 2, 30, 40]]]);
});

test("strokes become a cropped PNG", () => {
  assert.equal(strokesToPng([]), null);
  const png = strokesToPng([[100, 100, 200, 100], [150, 50, 150, 150]])!;
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  assert.deepEqual([w, h], [149, 149]);
  const idat = png.subarray(png.indexOf("IDAT") + 4, png.indexOf("IEND") - 8);
  const raw = inflateSync(idat);
  assert.equal(raw.length, (w + 1) * h);
  const at = (x: number, y: number) => raw[y * (w + 1) + 1 + x];
  assert.equal(at(74, 74), 0); // where the strokes cross
  assert.equal(at(5, 5), 255);
});

test("Fix: the last stroke is corrected and taught", () => {
  const t = fake();
  new Panel(t, { onSoftKey: () => {}, onCovered: () => {}, onSubmit: () => {} }).setLive(true);
  t.hello();
  const say = (m: object) => t.emit("message", m);
  const lastPanel = () => t.sent.filter((m) => m.t === "panel").at(-1) as Extract<HostMsg, { t: "panel" }>;
  say({ t: "tap", key: "write" });
  say({ t: "tap", key: "w:fix" }); // nothing to fix yet
  assert.equal(lastPanel().keys.some((k) => k.id === "f:a"), false);
  for (const name of ["shift", "h", "u"]) say({ t: "glyph", name }); // "u" was meant to be "v"
  say({ t: "tap", key: "w:fix" });
  assert.equal(lastPanel().keys.filter((k) => k.id.startsWith("f:")).length, 36);
  say({ t: "tap", key: "f:v" });
  assert.deepEqual(t.sent.at(-2), { t: "learn", name: "v" });
  const header = lastPanel().blocks[1]!;
  assert.ok(header.k === "text");
  assert.match(header.lines[0]![0]!.s, /learned v/);
  assert.equal(header.lines[1]![0]!.s, "> Hv▌");
  // An unread stroke types nothing, says so, and can be fixed too.
  say({ t: "glyph", name: "?" });
  const rows = t.sent.at(-1)!;
  assert.ok(rows.t === "panel_rows");
  assert.match(rows.rows[0]!.line![0]!.s, /not read/);
  say({ t: "tap", key: "w:fix" });
  say({ t: "tap", key: "f:7" });
  const after = lastPanel().blocks[1]!;
  assert.ok(after.k === "text" && after.lines[1]![0]!.s === "> Hv7▌");
});

test("compose: a written answer, with the prompt being drafted put aside", async () => {
  const t = fake();
  const sent: string[] = [];
  const panel = new Panel(t, { onSoftKey: () => {}, onCovered: () => {}, onSubmit: (text) => sent.push(text) });
  panel.setLive(true);
  t.hello();
  const say = (m: object) => t.emit("message", m);
  say({ t: "tap", key: "write" });
  say({ t: "glyph", name: "x" }); // a prompt in progress
  say({ t: "tap", key: "w:close" });

  const answer = panel.compose("your answer");
  say({ t: "tap", key: "w:send" }); // nothing written: ignored
  for (const name of ["o", "k"]) say({ t: "glyph", name });
  say({ t: "tap", key: "w:send" });
  assert.equal(await answer, "ok");
  assert.deepEqual(sent, []); // it was an answer, not a prompt

  const closed = panel.compose("your answer");
  say({ t: "tap", key: "w:close" });
  assert.equal(await closed, null);

  say({ t: "tap", key: "write" }); // the draft is still there
  say({ t: "tap", key: "w:send" });
  assert.deepEqual(sent, ["x"]);
});

test("Fix is only offered for the stroke that last changed the text", async () => {
  const t = fake();
  const p = new Panel(t, { onSoftKey: () => {}, onCovered: () => {}, onSubmit: () => {} });
  p.setLive(true);
  t.hello();
  const say = (m: object) => t.emit("message", m);
  const lastPanel = () => t.sent.filter((m) => m.t === "panel").at(-1) as Extract<HostMsg, { t: "panel" }>;
  const offered = () => lastPanel().keys.some((k) => k.id === "f:a");
  say({ t: "tap", key: "write" });
  say({ t: "glyph", name: "h" });
  say({ t: "tap", key: "w:space" }); // a key edit after the stroke
  say({ t: "tap", key: "w:fix" });
  assert.equal(offered(), false);
  // A stroke in the draft is not "the last stroke" of an answer being composed.
  say({ t: "glyph", name: "i" });
  const answer = p.compose("your answer");
  say({ t: "tap", key: "w:fix" });
  assert.equal(offered(), false);
  say({ t: "tap", key: "w:close" });
  assert.equal(await answer, null);
});

test("a prompt: Write and Home wait, and a withdrawn request is not shown", async () => {
  const t = fake();
  const p = new Panel(t, { onSoftKey: () => {}, onCovered: () => {}, onSubmit: () => {} });
  p.setLive(true);
  t.hello();
  const spec = { title: "Allow Bash?", body: "$ ls", layout: "row" as const, choices: [{ id: "1", label: "Allow" }] };
  const gone = new AbortController();
  gone.abort();
  const before = t.sent.length;
  assert.equal(await p.choose(spec, gone.signal), null);
  assert.equal(await p.compose("why not", gone.signal), null);
  assert.equal(t.sent.length, before);
  assert.equal(p.promptOpen, false);
  const pick = p.choose(spec);
  t.emit("message", { t: "tap", key: "write" });
  t.emit("message", { t: "key", key: "home" });
  assert.equal(p.writing, false);
  p.dismiss();
  assert.equal(await pick, null);
});

test("a list prompt: its own keys in the bottom row, and as many entries as fit from the top", async () => {
  const { listRoom } = await import("./panel.ts");
  const room = listRoom(29);
  assert.equal(room, 13);
  const foot = [{ id: "prev", label: "<" }, { id: "new", label: "New session" }, { id: "next", label: ">" }];
  const list = (n: number) => layoutPanel(48, 29, "none", { spec: { title: "", body: "", choices: Array.from({ length: n }, (_, i) => ({ id: String(i + 1), label: `s${i}`, sub: "x", left: true })), layout: "stack", foot, fill: true }, seq: 7 });
  const full = list(room);
  assert.equal(full.top_row, 0);
  assert.deepEqual(full.blocks, []);
  assert.deepEqual(full.keys.filter((k) => k.row === 27).map((k) => k.id), ["p7:prev", "p7:new", "p7:next"]);
  assert.deepEqual(full.keys.filter((k) => k.row < 27).map((k) => k.row), Array.from({ length: room }, (_, i) => i * 2));
  // A short last page starts at the top too.
  assert.deepEqual(list(2).keys.filter((k) => k.row < 27).map((k) => k.row), [0, 2]);
});

test("a choice that stays keeps the prompt open, and moving the selection redraws only two keys", async () => {
  const t = fake();
  const panel = new Panel(t, { onSoftKey() {}, onCovered() {}, onSubmit() {} });
  panel.setLive(true);
  t.hello();
  const stayed: string[] = [];
  const answer = panel.choose({
    title: "Mode",
    body: "",
    layout: "stack",
    onStay: (id) => stayed.push(id),
    choices: [{ id: "a", label: "Auto", on: true, stay: true }, { id: "m", label: "Manual", beside: true, stay: true }, { id: "c", label: "Close" }],
  });
  const before = t.sent.length;
  t.emit("message", { t: "tap", key: "p1:m" });
  assert.deepEqual(stayed, ["m"]);
  assert.equal(panel.promptOpen, true);
  assert.equal(t.sent.length, before, "nothing is redrawn until the selection moves");
  panel.select("m");
  const last = t.sent.at(-1) as { t: string; keys: { id: string; on?: boolean }[] };
  assert.equal(last.t, "panel_keys");
  assert.deepEqual(last.keys.map((k) => [k.id, k.on ?? false]), [["p1:a", false], ["p1:m", true]]);
  panel.select("m"); // already selected: nothing to send
  assert.equal(t.sent.length, before + 1);
  t.emit("message", { t: "tap", key: "p1:c" });
  assert.equal(await answer, "c");
});

test("a slash offers commands above the text, and a tap writes one out", () => {
  const usual = ["context", "usage"];
  const all = ["compact", "code-review", "engineering:code-review", "usage"];
  assert.deepEqual(offerFor("/", usual, all), ["context", "usage"]);
  assert.deepEqual(offerFor("/co", usual, all), ["context", "compact", "code-review", "engineering:code-review"]);
  assert.deepEqual(offerFor("/context ", usual, all), []);
  assert.deepEqual(offerFor("say /co", usual, all), []);

  const plain = layoutWriter(48, 29, { mode: "keys", draft: { text: "/", shift: 0 }, strokes: 0 });
  const offered = layoutWriter(48, 29, { mode: "keys", draft: { text: "/", shift: 0 }, strokes: 0, offer: usual });
  assert.equal(offered.top_row, plain.top_row - 4);
  assert.deepEqual(offered.keys.filter((k) => k.id.startsWith("c:")).map((k) => [k.label, k.row]), [["/context", plain.top_row - 4], ["/usage", plain.top_row - 2]]);

  const t = fake();
  const sent: string[] = [];
  const covered: number[] = [];
  const p = new Panel(t, { onSoftKey() {}, onCovered: (n) => covered.push(n), onSubmit: (text) => sent.push(text) });
  p.setLive(true);
  p.setCommands(usual, all);
  t.hello();
  p.write("");
  const keys = () => (t.sent.at(-1) as { keys: { id: string }[] }).keys.filter((k) => k.id.startsWith("c:")).map((k) => k.id);
  t.emit("message", { t: "tap", key: "s:/" });
  assert.deepEqual(keys(), ["c:context", "c:usage"]);
  t.emit("message", { t: "tap", key: "q:u" });
  assert.deepEqual(keys(), ["c:usage"]);
  t.emit("message", { t: "tap", key: "c:usage" });
  assert.deepEqual(keys(), []);
  t.emit("message", { t: "tap", key: "w:send" });
  assert.deepEqual(sent, ["/usage"]);
});
