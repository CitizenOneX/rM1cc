// The panel at the bottom of the tablet screen. Normally a row of soft
// keys. "Write" opens the writing panel: a line of text being composed, a
// box for the pen (handwriting that is read stroke by stroke, a page of
// symbol keys, or a free drawing), and its own keys. While Claude waits
// for a decision, a prompt with answer keys takes the panel over.
//
// The tablet draws all this and reports taps and recognised strokes; the
// layout and the meaning live here.

import type { Block, InkArea, Line, SoftKey, TabletMsg } from "./proto.ts";
import type { Tablet } from "./tablet.ts";

/** "esc" is the Stop key, shown only while Claude works; "menu" the `...` key. */
export type SoftKeyId = "esc" | "menu";
/** `left`: a list entry, label at the left. `sub`: a smaller second line under it. `heading`: not a key, a line of text between keys (stack layout). */
/** `heading`: text, not a key, with a blank row above. `gap`: one blank row and nothing else. */
/** `stay`: tapping it does not close the prompt; `Prompt.onStay` is told, and `Panel.select` moves the selection. */
/** `beside`: on the same row as the choice before it, the row shared by label length. `on`: drawn selected (inverted), as the one in a set that is in force. */
export type Choice = { id: string; label: string; left?: boolean; sub?: string; heading?: boolean; gap?: boolean; beside?: boolean; on?: boolean; stay?: boolean };
export type Prompt = {
  title: string;
  body: string;
  choices: Choice[];
  /** "row": side by side, tall (permission answers). "stack": one per line (question options). */
  layout: "row" | "stack";
  /** Keys for the bottom row while the prompt is open (a list's "next page", say). */
  foot?: Choice[];
  /** A whole-screen list: from the top of the page down, with no rule or title above it (stack layout). */
  fill?: boolean;
  /** A choice marked `stay` was tapped; the prompt is still open. */
  onStay?: (id: string) => void;
};
export type PanelLayout = { top_row: number; blocks: Block[]; keys: SoftKey[]; ink?: InkArea; card?: boolean };

/** How many two-line entries a stacked list can show at once on a grid of `rows`. */
export function listRoom(rows: number): number {
  return Math.max(1, Math.floor((rows - SOFT_ROWS) / STACK_KEY_H));
}

/** Grid rows taken by the bottom key row. */
export const SOFT_ROWS = 2;
const ROW_KEY_H = 3;
const STACK_KEY_H = 2;
/** Rows of the writing box for handwriting and symbols, and for drawing. */
const WRITE_ROWS = 7;
const DRAW_ROWS = 11;
const INPUT_ROWS = 2;
const CURSOR = "▌";

const SYMBOLS = [
  ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", ".", ","],
  ["?", "!", "'", '"', ":", ";", "-", "_", "/", "\\", "(", ")"],
  ["[", "]", "{", "}", "<", ">", "=", "+", "*", "&", "@", "#"],
  ["$", "%", "^", "|", "~", "`"],
];
const SYM_ROWS = SYMBOLS.length * 2;
/** The on-screen keyboard. Its labels are capitals, as on a real one; what a key types follows Shift. */
const QWERTY = ["qwertyuiop", "asdfghjkl", "zxcvbnm"].map((row) => [...row]);
/** Above the letters, edge to edge: the digits, minus and plus. */
const DIGITS = [..."1234567890-+"];
const KEY_W = 4;
const QWERTY_ROWS = (QWERTY.length + 1) * 2;

/** Break text into lines of at most `width` cells, at spaces where possible. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter((w) => w !== "")) {
      let w = word;
      if (line !== "" && [...line].length + 1 + [...w].length <= width) {
        line += ` ${w}`;
        continue;
      }
      if (line !== "") out.push(line);
      while ([...w].length > width) {
        out.push([...w].slice(0, width).join(""));
        w = [...w].slice(width).join("");
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}

// --- The text being written ---

/** 0: lower case. 1: the next letter is a capital. 2: capitals until turned off. */
export type Shift = 0 | 1 | 2;
export type Draft = { text: string; shift: Shift };

/** Apply one recognised stroke (see the tablet's `glyph` message) to the draft. */
export function applyGlyph(d: Draft, name: string): Draft {
  switch (name) {
    case "?":
      return d;
    case "space":
      return { ...d, text: `${d.text} ` };
    case "back":
      return { ...d, text: [...d.text].slice(0, -1).join("") };
    case "shift":
      return { ...d, shift: ((d.shift + 1) % 3) as Shift };
    case "tap":
      return { ...d, text: `${d.text}.` };
  }
  const isLetter = /^[a-z]$/.test(name);
  const ch = isLetter && d.shift > 0 ? name.toUpperCase() : name;
  return { text: d.text + ch, shift: isLetter && d.shift === 1 ? 0 : d.shift };
}

/** The draft as it appears in the input rows: the tail, with a cursor. */
export function inputLines(text: string, cols: number, rows = INPUT_ROWS): string[] {
  const width = cols - 2;
  const cells = [...text.replace(/\n/g, " "), CURSOR];
  const lines: string[] = [];
  for (let i = 0; i < cells.length; i += width) lines.push(cells.slice(i, i + width).join(""));
  const shown = lines.slice(-rows);
  const out = shown.map((l, i) => `${i === 0 ? (lines.length > rows ? "…" : ">") : " "} ${l}`);
  while (out.length < rows) out.push("");
  return out;
}

/** "fix": choosing what the last stroke should have been. */
export type WriterMode = "abc" | "keys" | "sym" | "draw" | "fix";
const FIX_KEYS = ["abcdefghijkl", "mnopqrstuvwx", "yz0123456789"].map((row) => [...row]);
export type WriterState = {
  mode: WriterMode;
  draft: Draft;
  strokes: number;
  /** Show the stroke reference card in place of the transcript. */
  help?: boolean;
  /** A short message in the header, until the next stroke. */
  note?: string;
  /** Shown in the header when what is being written is an answer, not a prompt. */
  title?: string;
  /** Commands that fit what has been written so far (it starts with a slash): keys above the text, to tap. */
  offer?: string[];
};

/** How many commands are offered at once. */
const OFFER_MAX = 8;

/**
 * The commands to offer for the text written so far: only while it is a
 * slash and the start of a name. A bare slash offers the `usual` ones;
 * after that, names that start with what was typed, then names that
 * contain it (a skill's name follows its plugin's).
 */
export function offerFor(text: string, usual: string[], all: string[]): string[] {
  const m = /^\/(\S*)$/.exec(text);
  if (!m) return [];
  const q = m[1]!.toLowerCase();
  if (q === "") return usual.slice(0, OFFER_MAX);
  const names = [...new Set([...usual, ...all])];
  const starts = names.filter((n) => n.toLowerCase().startsWith(q));
  const holds = names.filter((n) => !n.toLowerCase().startsWith(q) && n.toLowerCase().includes(q));
  return [...starts, ...holds].slice(0, OFFER_MAX);
}

/** The drawing and symbol panels have a header row only to say what an answer is for. */
function hasHeader(w: WriterState): boolean {
  return (w.mode !== "draw" && w.mode !== "sym") || w.title !== undefined;
}

function writerHeader(cols: number, w: WriterState): Line {
  if (w.mode === "fix") return [{ s: "Which character was that stroke?", b: true }];
  const cells = Array<string>(cols).fill(" ");
  const put = (col: number, s: string) => [...s].forEach((c, i) => col + i < cols && (cells[col + i] = c));
  const digitsCol = Math.floor((cols * 2) / 3) + 1;
  const strokes = w.mode === "abc";
  // Over the two halves of the stroke box: what is written in each.
  if (strokes) {
    put(0, "abc");
    put(digitsCol, "123");
  }
  const middle = w.note ?? w.title ?? (w.strokes > 0 && w.mode !== "draw" ? "+ drawing" : "");
  const from = strokes ? 5 : 0;
  put(from, [...middle].slice(0, digitsCol - from - 1).join(""));
  // Says what the next letter will be only when that is not the usual lower case.
  const caps = w.mode === "abc" || w.mode === "keys" ? ["", "Shift", "CAPS"][w.draft.shift]! : "";
  put(cols - caps.length, caps);
  return [{ s: cells.join(""), b: true }];
}

function inputBlockLines(cols: number, text: string): Line[] {
  return inputLines(text, cols).map((s) => [{ s }]);
}

/** Layout of the writing panel. Exported for tests. */
export function layoutWriter(cols: number, rows: number, w: WriterState): PanelLayout & { headerRow: number; inputRow: number } {
  const keyRow = rows - SOFT_ROWS;
  const boxRows = w.mode === "draw" ? DRAW_ROWS : w.mode === "sym" ? SYM_ROWS : w.mode === "keys" ? QWERTY_ROWS : WRITE_ROWS;
  const boxTop = keyRow - boxRows;
  const inputRow = boxTop - INPUT_ROWS;
  const header = hasHeader(w);
  /** -1: no header row. */
  const headerRow = header ? inputRow - 1 : -1;
  const ruleRow = (header ? headerRow : inputRow) - 1;
  // Commands on offer stand above the rule, as many as there is room for.
  const offer = w.help ? [] : (w.offer ?? []).slice(0, Math.floor(ruleRow / STACK_KEY_H));
  const top = ruleRow - offer.length * STACK_KEY_H;
  const blocks: Block[] = [
    { k: "rule", row: ruleRow },
    { k: "text", col: 0, row: header ? headerRow : inputRow, lines: [...(header ? [writerHeader(cols, w)] : []), ...inputBlockLines(cols, w.draft.text)] },
  ];
  // Each key: id, label, width in cells (the last takes what is left), icon.
  type Key = [id: string, label: string, w: number, icon?: string];
  // The ways to write, always in this order, without the one that is open:
  // keyboard, symbols, drawing, one-character strokes.
  const kbd = (kw: number): Key => ["keys", "ABC", kw];
  const sym = (kw: number): Key => ["sym", "?123", kw];
  const draw = (kw: number): Key => ["draw", "Draw", kw, "pen"];
  const abc = (kw: number): Key => ["abc", "abc", kw, "strokes"];
  const back = (kw: number): Key => ["back", "Bksp", kw, "backspace"];
  const names: Key[] =
    w.mode === "draw"
      ? [["close", "Close", 7], kbd(5), sym(6), abc(5), ["undo", "Undo", 7], ["clear", "Clear", 7], ["send", "Send", 0]]
      : w.mode === "abc"
        ? [["close", "Close", 6], kbd(5), sym(6), draw(4), ["help", "Help", 5], ["fix", "Fix", 5], back(4), ["space", "Space", 6], ["send", "Send", 0]]
        : w.mode === "keys"
          ? [["close", "Close", 7], sym(7), draw(4), abc(5), ["space", "Space", 16], ["send", "Send", 0]]
          : [["close", "Close", 7], kbd(5), draw(4), abc(5), back(5), ["space", "Space", 9], ["send", "Send", 0]];
  let col = 0;
  const keys: SoftKey[] = names.map(([id, label, kw, icon], i) => {
    const key = {
      id: id.length === 1 ? `s:${id}` : `w:${id}`,
      label,
      ...(icon ? { icon } : {}),
      col,
      row: keyRow,
      w: i === names.length - 1 ? cols - col : kw,
      h: SOFT_ROWS,
    };
    col += kw;
    return key;
  });
  offer.forEach((name, i) => keys.push({ id: `c:${name}`, label: `/${name}`, col: 0, row: top + i * STACK_KEY_H, w: cols, h: STACK_KEY_H, left: true }));
  if (w.mode === "keys") {
    // Backspace ends the top row, as on a real keyboard and well away
    // from Send; each row starts half a key further in; Shift starts the last.
    const SIDE = 6;
    const left = Math.max(0, Math.floor((cols - QWERTY[0]!.length * KEY_W - SIDE) / 2));
    DIGITS.forEach((ch, c) => keys.push({ id: `s:${ch}`, label: ch, col: Math.floor((c * cols) / DIGITS.length), row: boxTop, w: Math.floor(((c + 1) * cols) / DIGITS.length) - Math.floor((c * cols) / DIGITS.length), h: 2 }));
    QWERTY.forEach((line, r) => {
      const start = left + r * (KEY_W / 2) + (r === 2 ? KEY_W / 2 : 0);
      const row = boxTop + (r + 1) * 2;
      line.forEach((ch, c) => keys.push({ id: `q:${ch}`, label: ch.toUpperCase(), col: start + c * KEY_W, row, w: KEY_W, h: 2 }));
      if (r === 0) keys.push({ id: "w:back", label: "Bksp", icon: "backspace", col: start + line.length * KEY_W, row, w: SIDE, h: 2 });
      if (r === 2) {
        keys.push({ id: "w:shift", label: "Shift", icon: "shift", col: left, row, w: SIDE, h: 2 });
        // After M, as on a real keyboard: the slash is at hand for commands.
        [...",./"].forEach((ch, c) => keys.push({ id: `s:${ch}`, label: ch, col: start + (line.length + c) * KEY_W, row, w: KEY_W, h: 2 }));
      }
    });
    return { top_row: top, blocks, keys, headerRow, inputRow };
  }
  if (w.mode === "sym" || w.mode === "fix") {
    const grid = w.mode === "sym" ? SYMBOLS : FIX_KEYS;
    const prefix = w.mode === "sym" ? "s" : "f";
    const sw = Math.floor(cols / grid[0]!.length);
    grid.forEach((line, r) =>
      line.forEach((ch, c) => keys.push({ id: `${prefix}:${ch}`, label: ch, col: c * sw, row: boxTop + r * 2, w: sw, h: 2 })),
    );
    return { top_row: top, blocks, keys, headerRow, inputRow };
  }
  const ink: InkArea = { row: boxTop, h: boxRows, mode: w.mode === "draw" ? "draw" : "graffiti" };
  return { top_row: top, blocks, keys, ink, ...(w.help && w.mode === "abc" ? { card: true } : {}), headerRow, inputRow };
}

/** The bottom key row: empty until there is a session to write to; with Stop while Claude works. */
export type SoftRow = "none" | "idle" | "busy";

/** What to send to the tablet for a grid of cols x rows. Exported for tests. */
export function layoutPanel(
  cols: number,
  rows: number,
  soft: SoftRow,
  prompt: { spec: Prompt; seq: number } | null,
  /** Keys to show in the bottom row in place of the usual ones (ids already final). */
  own?: { id: string; label: string }[],
): PanelLayout {
  const softRow = rows - SOFT_ROWS;
  // Input is wide and in the middle, in reach of either hand, and never
  // moves: Stop's place on the left is simply empty unless Claude is working.
  const side = Math.floor(cols / 7);
  const keys: SoftKey[] = own
    ? own.map((k, i) => {
        const w = Math.floor(cols / own.length);
        return { id: k.id, label: k.label, col: i * w, row: softRow, w: i === own.length - 1 ? cols - i * w : w, h: SOFT_ROWS };
      })
    : soft === "none"
      ? []
      : [
          ...(soft === "busy" ? [{ id: "esc", label: "Stop", col: 0, row: softRow, w: side, h: SOFT_ROWS }] : []),
          { id: "write", label: "Input", col: side, row: softRow, w: cols - 2 * side, h: SOFT_ROWS },
          { id: "menu", label: "...", col: cols - side, row: softRow, w: side, h: SOFT_ROWS },
        ];
  if (!prompt) return { top_row: softRow, blocks: [], keys };

  const { spec, seq } = prompt;
  if (spec.foot) {
    const n = spec.foot.length;
    const w = Math.floor(cols / n);
    keys.length = 0;
    spec.foot.forEach((c, i) => keys.push({ id: `p${seq}:${c.id}`, label: c.label, col: i * w, row: softRow, w: i === n - 1 ? cols - i * w : w, h: SOFT_ROWS }));
  }
  const n = spec.choices.length;
  // A heading has a blank row above it, so what follows reads as a separate block.
  const stackH = (c: Choice) => (c.beside ? 0 : c.gap ? 1 : c.heading ? 2 : STACK_KEY_H);
  const keyRows = spec.layout === "row" ? ROW_KEY_H : spec.choices.reduce((sum, c) => sum + stackH(c), 0);
  // Rule, title, body, keys. Keep at least a third of the screen for the transcript.
  const maxBody = Math.max(1, Math.floor((rows * 2) / 3) - SOFT_ROWS - 2 - keyRows);
  let body = spec.body === "" ? [] : wrap(spec.body, cols);
  if (body.length > maxBody) {
    body = body.slice(0, maxBody);
    const last = [...body[maxBody - 1]!];
    body[maxBody - 1] = `${last.slice(0, cols - 1).join("")}…`;
  }
  const top = spec.fill ? 0 : softRow - keyRows - body.length - 2;
  // A list of two-line entries is set in the prose font, so its headings are too.
  const prose = spec.choices.some((c) => c.sub !== undefined) ? { p: true } : {};
  const lines: Line[] = [[{ s: spec.title, b: true, ...prose }], ...body.map((s) => [{ s }])];
  const blocks: Block[] = spec.fill
    ? []
    : [
        { k: "rule", row: top },
        { k: "text", col: 0, row: top + 1, lines },
      ];
  const keysTop = spec.fill ? 0 : softRow - keyRows;
  spec.choices.forEach((c, i) => {
    // Ids carry the prompt's sequence number so a late tap on an old
    // prompt cannot answer a new one.
    const id = `p${seq}:${c.id}`;
    if (spec.layout === "row") {
      const w = Math.floor(cols / n);
      keys.push({ id, label: c.label, col: i * w, row: keysTop, w: i === n - 1 ? cols - i * w : w, h: ROW_KEY_H });
    } else {
      const row = keysTop + spec.choices.slice(0, i).reduce((sum, p) => sum + stackH(p), 0);
      if (c.gap) return;
      if (c.heading) blocks.push({ k: "text", col: 0, row: row + 1, lines: [[{ s: c.label, b: true, ...prose }]] });
      else {
        // The choices sharing this row: each gets its label's width, and the rest of the row is shared out.
        let a = i;
        while (spec.choices[a]!.beside && a > 0) a--;
        let b = i + 1;
        while (spec.choices[b]?.beside) b++;
        const group = spec.choices.slice(a, b);
        const spare = cols - group.reduce((sum, g) => sum + [...g.label].length, 0);
        const edge = (k: number) => group.slice(0, k).reduce((sum, g) => sum + [...g.label].length, 0) + Math.floor((spare * k) / group.length);
        const [col, end] = [edge(i - a), edge(i - a + 1)];
        keys.push({ id, label: c.label, col, row: row - (c.beside ? STACK_KEY_H : 0), w: end - col, h: STACK_KEY_H, ...(c.left ? { left: true } : {}), ...(c.sub !== undefined ? { sub: c.sub } : {}), ...(c.on ? { on: true } : {}) });
      }
    }
  });
  return { top_row: top, blocks, keys };
}

export type PanelHandlers = {
  /** One of the always-present keys was tapped. */
  onSoftKey(id: SoftKeyId): void;
  /** How many transcript rows the panel hides now (0 when it is just the key row). */
  onCovered(rows: number): void;
  /** Something written on the tablet was sent: text, and a drawing's strokes if there was one. */
  onSubmit(text: string, strokes: number[][] | null): void;
};

export class Panel {
  #tablet: Tablet;
  #cols = 0;
  #rows = 0;
  #busy = false;
  #live = false;
  /** Choices standing in the bottom key row (see `chooseSoft`). */
  #soft: { choices: Choice[]; seq: number; resolve: (id: string | null) => void } | null = null;
  #seq = 0;
  #open: { spec: Prompt; seq: number; resolve: (id: string | null) => void } | null = null;
  #writer: WriterState | null = null;
  /** Kept while the writing panel is closed, so nothing written is lost. */
  #draft: Draft = { text: "", shift: 0 };
  #strokes = 0;
  #awaitingStrokes = false;
  #covered = 0;
  /** Set while the writing panel is collecting an answer for `compose`. */
  #answer: { resolve: (text: string | null) => void; saved: Draft } | null = null;
  /** The last handwritten stroke: what it was read as, and the draft before it. */
  #last: { before: Draft } | null = null;
  /** The way of entering text used last: strokes or the keyboard. */
  #textMode: "abc" | "keys" = "abc";
  /** Slash commands: the few offered for a bare slash, and every one that can be typed. */
  #usual: string[] = [];
  #commands: string[] = [];
  #h: PanelHandlers;

  constructor(tablet: Tablet, handlers: PanelHandlers) {
    this.#tablet = tablet;
    this.#h = handlers;
    tablet.on("message", (m: TabletMsg) => {
      if (m.t === "hello") {
        // A fresh renderer (first start, a reconnect, a new text size):
        // it holds no drawing and shows no panel yet.
        this.#cols = m.cols;
        this.#rows = m.rows;
        this.#covered = 0;
        this.#strokes = 0;
        this.#awaitingStrokes = false;
        if (this.#writer) this.#writer.strokes = 0;
        this.#last = null; // the new renderer does not hold that stroke
        this.#send();
      } else if (m.t === "tap") this.#tap(m.key);
      else if (m.t === "key" && m.key === "home") this.#live && this.toggleWriter();
      else if (m.t === "glyph") this.#glyph(m.name, true);
      else if (m.t === "learned" && !m.ok) this.#note("could not learn that");
      else if (m.t === "ink") {
        this.#strokes = m.strokes;
        if (this.#writer) {
          this.#writer.strokes = m.strokes;
          this.#sendRows(true);
        }
      } else if (m.t === "strokes" && this.#awaitingStrokes) {
        this.#awaitingStrokes = false;
        this.#finishSubmit(m.strokes.length > 0 ? m.strokes : null);
      }
    });
  }

  get promptOpen(): boolean {
    return this.#open !== null;
  }

  get writing(): boolean {
    return this.#writer !== null;
  }

  /** The slash commands to offer while one is being written: `usual` for a bare slash, `all` once letters follow. */
  setCommands(usual: string[], all: string[]): void {
    this.#usual = usual;
    this.#commands = all;
  }

  /** What to offer for the text in the writing panel. Not for an answer, which is not a command. */
  #offer(): string[] {
    const w = this.#writer;
    return !w || this.#answer ? [] : offerFor(w.draft.text, this.#usual, this.#commands);
  }

  /** There is now a session to write to (or no longer): the bottom keys are shown only then. */
  setLive(live: boolean): void {
    if (live === this.#live) return;
    this.#live = live;
    // Leaving a session closes its writing panel; what was written is kept.
    if (!live && this.#writer && !this.#answer) this.#writer = null;
    if (this.#open || !this.#writer) this.#send();
  }

  /** Claude is working (so there is something to stop), or not. */
  setBusy(busy: boolean): void {
    if (busy === this.#busy) return;
    this.#busy = busy;
    // The writing panel has its own keys and may hold a stroke in progress: leave it be.
    if (this.#open || !this.#writer) this.#send();
  }

  /** Open the writing panel with this text in it, to change or send. Replaces what was being written. */
  write(text: string): void {
    if (this.#open || this.#answer) return;
    this.#last = null;
    this.#draft.text = text;
    this.#draft.shift = 0;
    this.#writer = { mode: this.#textMode, draft: this.#draft, strokes: this.#strokes };
    this.#send();
  }

  /** Open or close the writing panel. What was written is kept. */
  toggleWriter(): void {
    // Not under a question: the change would only show, unasked, once it was answered.
    if (this.#open) return;
    if (this.#writer && this.#answer) return this.#endAnswer(null);
    this.#last = null;
    // Opens for drawing (handwriting a prompt as a picture is the usual way
    // in), unless there is typed text waiting and no drawing.
    const mode: WriterMode = this.#draft.text !== "" && this.#strokes === 0 ? this.#textMode : "draw";
    this.#writer = this.#writer ? null : { mode, draft: this.#draft, strokes: this.#strokes };
    if (!this.#open) this.#send();
  }

  /**
   * Open the writing panel for a written answer (to a question's "Other",
   * say). Resolves with the text on Send, or null if the panel is closed
   * or the signal aborts. A prompt being drafted is put aside and comes
   * back afterwards.
   */
  compose(title: string, signal?: AbortSignal, initial = ""): Promise<string | null> {
    if (this.#answer) this.#endAnswer(null);
    if (signal?.aborted) return Promise.resolve(null);
    this.#last = null;
    return new Promise((resolve) => {
      this.#answer = { resolve, saved: this.#draft };
      this.#draft = { text: initial, shift: 0 };
      this.#writer = { mode: this.#textMode, draft: this.#draft, strokes: this.#strokes, title };
      signal?.addEventListener("abort", () => this.#answer?.resolve === resolve && this.#endAnswer(null), { once: true });
      if (!this.#open) this.#send();
    });
  }

  #endAnswer(text: string | null): void {
    const answer = this.#answer;
    if (!answer) return;
    this.#answer = null;
    this.#draft = answer.saved;
    this.#writer = null;
    this.#last = null;
    if (!this.#open) this.#send();
    answer.resolve(text);
  }

  /**
   * Show a prompt and wait for a tap. Resolves with the chosen id, or null
   * if it was dismissed (`dismiss()`, or the signal aborting).
   */
  choose(spec: Prompt, signal?: AbortSignal): Promise<string | null> {
    this.dismiss();
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.#open = { spec, seq: ++this.#seq, resolve };
      signal?.addEventListener("abort", () => this.#open?.resolve === resolve && this.dismiss(), { once: true });
      this.#send();
    });
  }

  /**
   * Offer choices as the bottom row of keys, where they hide nothing of
   * the page, and wait for a tap. Resolves null if the signal aborts.
   */
  chooseSoft(choices: Choice[], signal?: AbortSignal): Promise<string | null> {
    this.#soft?.resolve(null);
    this.#soft = null;
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const mine = { choices, seq: ++this.#seq, resolve };
      this.#soft = mine;
      signal?.addEventListener("abort", () => this.#soft === mine && this.#settleSoft(null), { once: true });
      if (this.#open || !this.#writer) this.#send();
    });
  }

  #settleSoft(id: string | null): void {
    const soft = this.#soft;
    if (!soft) return;
    this.#soft = null;
    if (this.#open || !this.#writer) this.#send();
    soft.resolve(id);
  }

  /**
   * In the open prompt, make `id` the selected one of the choices that
   * stay. Only the keys that change are drawn again, not the panel.
   */
  select(id: string): void {
    const open = this.#open;
    if (!open || !open.spec.choices.some((c) => c.id === id && c.stay)) return;
    const changed = new Set<string>();
    for (const c of open.spec.choices) {
      if (!c.stay || !!c.on === (c.id === id)) continue;
      c.on = c.id === id;
      changed.add(`p${open.seq}:${c.id}`);
    }
    if (changed.size === 0 || this.#rows === 0) return;
    const keys = layoutPanel(this.#cols, this.#rows, "idle", open).keys.filter((k) => changed.has(k.id));
    this.#tablet.send({ t: "panel_keys", keys });
  }

  /** Close the open prompt, if any, without an answer. */
  dismiss(): boolean {
    if (!this.#open) return false;
    this.#settle(null);
    return true;
  }

  #settle(id: string | null): void {
    const open = this.#open;
    if (!open) return;
    this.#open = null;
    this.#send();
    open.resolve(id);
  }

  #tap(key: string): void {
    const open = this.#open;
    if (key === "esc" || key === "menu") return this.#h.onSoftKey(key);
    if (key === "write") return this.#live ? this.toggleWriter() : undefined;
    // Not while a question is open above them: that is answered first.
    if (this.#soft && key.startsWith(`k${this.#soft.seq}:`)) return open ? undefined : this.#settleSoft(key.slice(`k${this.#soft.seq}:`.length));
    if (open) {
      if (!key.startsWith(`p${open.seq}:`)) return;
      const id = key.slice(`p${open.seq}:`.length);
      if (open.spec.choices.some((c) => c.id === id && c.stay)) return open.spec.onStay?.(id);
      this.#settle(id);
      return;
    }
    const w = this.#writer;
    if (!w) return;
    if (key.startsWith("c:")) {
      // A command on offer: written out, ready for what follows it or for Send.
      w.draft.text = `/${key.slice(2)} `;
      w.draft.shift = 0;
      this.#last = null;
      return this.#send();
    }
    if (key.startsWith("s:")) {
      w.draft.text += key.slice(2);
      this.#last = null;
      return this.#sendRows(false);
    }
    if (key.startsWith("q:")) return this.#glyph(key.slice(2));
    if (key.startsWith("f:") && this.#last) {
      // The last stroke should have been this character: put the text
      // right, and have the tablet remember the stroke.
      const ch = key.slice(2);
      const fixed = applyGlyph(this.#last.before, ch);
      w.draft.text = fixed.text;
      w.draft.shift = fixed.shift;
      this.#last = null;
      this.#tablet.send({ t: "learn", name: ch });
      w.mode = "abc";
      w.note = `learned ${ch}`;
      return this.#send();
    }
    switch (key) {
      case "w:close":
        return this.toggleWriter();
      case "w:abc":
      case "w:keys":
      case "w:sym":
      case "w:draw":
        w.mode = key.slice(2) as WriterMode;
        if (w.mode === "abc" || w.mode === "keys") this.#textMode = w.mode;
        w.help = false;
        return this.#send();
      case "w:help":
        w.help = !w.help;
        return this.#send();
      case "w:fix":
        if (!this.#last) return this.#note("write a stroke first");
        w.mode = "fix";
        w.help = false;
        return this.#send();
      case "w:back":
      case "w:space":
      case "w:shift":
        return this.#glyph(key.slice(2));
      case "w:undo":
      case "w:clear":
        return this.#tablet.send({ t: "ink", op: key === "w:undo" ? "undo" : "clear" });
      case "w:send":
        return this.#submit();
    }
  }

  /** `stroke`: it was handwritten (and so can be corrected with Fix), not a key. */
  #glyph(name: string, stroke = false): void {
    const w = this.#writer;
    if (!w || this.#open) return;
    // Fix puts back the text from before the last stroke, so it is only
    // offered while that stroke is the last thing that changed the text.
    this.#last = stroke ? { before: { ...w.draft } } : null;
    const header = w.draft.shift;
    const hadNote = w.note !== undefined;
    const next = applyGlyph(w.draft, name);
    w.draft.text = next.text;
    w.draft.shift = next.shift;
    w.note = name === "?" ? "not read: retry or Fix" : undefined;
    this.#sendRows(header !== next.shift || hadNote || w.note !== undefined);
  }

  #note(text: string): void {
    const w = this.#writer;
    if (!w) return;
    w.note = text;
    this.#sendRows(true);
  }

  #submit(): void {
    const w = this.#writer;
    if (!w || this.#awaitingStrokes) return;
    if (this.#answer) {
      // An answer is text only; a drawing stays on the tablet for later.
      const text = w.draft.text.trim();
      return text === "" ? undefined : this.#endAnswer(text);
    }
    if (w.draft.text.trim() === "" && this.#strokes === 0) return;
    if (this.#strokes === 0) return this.#finishSubmit(null);
    this.#awaitingStrokes = true;
    this.#tablet.send({ t: "ink", op: "fetch" });
  }

  #finishSubmit(strokes: number[][] | null): void {
    const text = this.#draft.text.trim();
    this.#draft = { text: "", shift: 0 };
    this.#strokes = 0;
    this.#writer = null;
    this.#last = null;
    if (strokes) this.#tablet.send({ t: "ink", op: "clear" });
    this.#send();
    this.#h.onSubmit(text, strokes);
  }

  /** Redraw just the text rows of the writing panel: the pen may be mid-stroke. */
  #sendRows(header: boolean): void {
    const w = this.#writer;
    if (!w || this.#open || this.#rows === 0) return;
    // The commands on offer changed with the text: the panel changes height.
    if (this.#offer().join("\n") !== (w.offer ?? []).join("\n")) return this.#send();
    const l = layoutWriter(this.#cols, this.#rows, w);
    const rows = inputLines(w.draft.text, this.#cols).map((s, i) => ({ row: l.inputRow + i, line: [{ s }] }));
    if (header && l.headerRow >= 0) rows.unshift({ row: l.headerRow, line: writerHeader(this.#cols, w) });
    this.#tablet.send({ t: "panel_rows", rows });
  }

  #send(): void {
    if (this.#rows === 0) return; // no hello yet
    if (this.#writer) this.#writer.offer = this.#offer();
    const p: PanelLayout =
      this.#open || !this.#writer
        ? layoutPanel(
            this.#cols,
            this.#rows,
            !this.#live ? "none" : this.#busy ? "busy" : "idle",
            this.#open,
            this.#soft?.choices.map((c) => ({ id: `k${this.#soft!.seq}:${c.id}`, label: c.label })),
          )
        : (({ headerRow: _h, inputRow: _i, ...rest }) => rest)(layoutWriter(this.#cols, this.#rows, this.#writer));
    // Growing: the view must stop drawing under the panel before it
    // appears. Shrinking: the tablet clears the area first, then the view
    // fills the rows back in. The reference card hides the whole page.
    const covered = p.card ? this.#rows - SOFT_ROWS : this.#rows - SOFT_ROWS - p.top_row;
    const growing = covered >= this.#covered;
    if (growing) this.#h.onCovered(covered);
    this.#tablet.send({ t: "panel", ...p });
    if (!growing) this.#h.onCovered(covered);
    this.#covered = covered;
  }
}
