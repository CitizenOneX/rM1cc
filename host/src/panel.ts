// The panel at the bottom of the tablet screen: a row of soft keys that is
// always there, and above it, while Claude is waiting for a decision, a
// prompt with its own keys. The tablet draws it and reports taps; all the
// layout and meaning live here.

import type { Block, Line, SoftKey, TabletMsg } from "./proto.ts";
import type { Tablet } from "./tablet.ts";

export type SoftKeyId = "esc" | "mode" | "refresh";
export type Choice = { id: string; label: string };
export type Prompt = {
  title: string;
  body: string;
  choices: Choice[];
  /** "row": side by side, tall (permission answers). "stack": one per line (question options). */
  layout: "row" | "stack";
};

/** Grid rows taken by the soft-key row. */
export const SOFT_ROWS = 2;
const ROW_KEY_H = 3;
const STACK_KEY_H = 2;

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

/** What to send to the tablet for a grid of cols x rows. Exported for tests. */
export function layoutPanel(
  cols: number,
  rows: number,
  modeLabel: string,
  prompt: { spec: Prompt; seq: number } | null,
): { top_row: number; blocks: Block[]; keys: SoftKey[] } {
  const softRow = rows - SOFT_ROWS;
  const side = Math.floor(cols / 4);
  const keys: SoftKey[] = [
    { id: "esc", label: "Esc", col: 0, row: softRow, w: side, h: SOFT_ROWS },
    { id: "mode", label: modeLabel, col: side, row: softRow, w: cols - 2 * side, h: SOFT_ROWS },
    { id: "refresh", label: "Refresh", col: cols - side, row: softRow, w: side, h: SOFT_ROWS },
  ];
  if (!prompt) return { top_row: softRow, blocks: [], keys };

  const { spec, seq } = prompt;
  const n = spec.choices.length;
  const keyRows = spec.layout === "row" ? ROW_KEY_H : STACK_KEY_H * n;
  // Rule, title, body, keys. Keep at least a third of the screen for the transcript.
  const maxBody = Math.max(1, Math.floor((rows * 2) / 3) - SOFT_ROWS - 2 - keyRows);
  let body = wrap(spec.body, cols);
  if (body.length > maxBody) {
    body = body.slice(0, maxBody);
    const last = [...body[maxBody - 1]!];
    body[maxBody - 1] = `${last.slice(0, cols - 1).join("")}…`;
  }
  const top = softRow - keyRows - body.length - 2;
  const lines: Line[] = [[{ s: spec.title, b: true }], ...body.map((s) => [{ s }])];
  const blocks: Block[] = [
    { k: "rule", row: top },
    { k: "text", col: 0, row: top + 1, lines },
  ];
  const keysTop = softRow - keyRows;
  spec.choices.forEach((c, i) => {
    // Ids carry the prompt's sequence number so a late tap on an old
    // prompt cannot answer a new one.
    const id = `p${seq}:${c.id}`;
    if (spec.layout === "row") {
      const w = Math.floor(cols / n);
      keys.push({ id, label: c.label, col: i * w, row: keysTop, w: i === n - 1 ? cols - i * w : w, h: ROW_KEY_H });
    } else {
      keys.push({ id, label: c.label, col: 0, row: keysTop + i * STACK_KEY_H, w: cols, h: STACK_KEY_H });
    }
  });
  return { top_row: top, blocks, keys };
}

export class Panel {
  #tablet: Tablet;
  #cols = 0;
  #rows = 0;
  #modeLabel = "Mode";
  #seq = 0;
  #open: { spec: Prompt; seq: number; resolve: (id: string | null) => void } | null = null;
  #onSoftKey: (id: SoftKeyId) => void;
  #onCovered: (rows: number) => void;

  /**
   * `onSoftKey` hears the always-present keys. `onCovered` is told how many
   * transcript rows the prompt currently hides (0 when none is open).
   */
  constructor(tablet: Tablet, onSoftKey: (id: SoftKeyId) => void, onCovered: (rows: number) => void) {
    this.#tablet = tablet;
    this.#onSoftKey = onSoftKey;
    this.#onCovered = onCovered;
    tablet.on("message", (m: TabletMsg) => {
      if (m.t === "hello") {
        this.#cols = m.cols;
        this.#rows = m.rows;
        this.#send();
      } else if (m.t === "tap") {
        if (m.key === "esc" || m.key === "mode" || m.key === "refresh") return this.#onSoftKey(m.key);
        const open = this.#open;
        if (open && m.key.startsWith(`p${open.seq}:`)) this.#settle(m.key.slice(`p${open.seq}:`.length));
      }
    });
  }

  get promptOpen(): boolean {
    return this.#open !== null;
  }

  setModeLabel(label: string): void {
    if (label === this.#modeLabel) return;
    this.#modeLabel = label;
    this.#send();
  }

  /**
   * Show a prompt and wait for a tap. Resolves with the chosen id, or null
   * if it was dismissed (`dismiss()`, or the signal aborting).
   */
  choose(spec: Prompt, signal?: AbortSignal): Promise<string | null> {
    this.dismiss();
    return new Promise((resolve) => {
      this.#open = { spec, seq: ++this.#seq, resolve };
      signal?.addEventListener("abort", () => this.#open?.resolve === resolve && this.dismiss(), { once: true });
      this.#send();
    });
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

  #send(): void {
    if (this.#rows === 0) return; // no hello yet
    const p = layoutPanel(this.#cols, this.#rows, this.#modeLabel, this.#open);
    // Opening: the view must stop drawing under the prompt before it
    // appears. Closing: the tablet clears the area first, then the view
    // fills the rows back in.
    const covered = this.#rows - SOFT_ROWS - p.top_row;
    if (covered > 0) this.#onCovered(covered);
    this.#tablet.send({ t: "panel", ...p });
    if (covered === 0) this.#onCovered(0);
  }
}
