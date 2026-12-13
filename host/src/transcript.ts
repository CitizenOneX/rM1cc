// The conversation as a list of items, laid out as rows for the page grid.
//
// Finished items are laid out once and cached; only the item still being
// streamed is laid out again as text arrives.

import { Measure } from "./glyphs.ts";
import type { Coverage } from "./glyphs.ts";
import type { Bitmap } from "./image.ts";
import { markdownRows, transcriptRows } from "./layout.ts";
import type { Item, Row } from "./layout.ts";

/**
 * Close Markdown markers that a half-arrived reply has opened but not yet
 * closed, so `**` and backticks never show on screen and then vanish.
 * (An unclosed code fence needs no help: the parser already treats it as
 * running to the end.)
 */
export function closeDangling(markdown: string): string {
  const lines = markdown.split("\n");
  let inFence = false;
  for (const line of lines.slice(0, -1)) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
  }
  const last = lines.at(-1) ?? "";
  if (inFence || /^\s*(```|~~~)/.test(last)) return markdown;

  // A marker being typed right now ("**bold*", "word `") is dropped: if it
  // was a closer, the logic below puts it back; if an opener, nothing shows
  // until its text arrives.
  const body = last.replace(/[*`]+$/, "");
  const text = body.trimEnd();
  const space = body.slice(text.length);

  // Inline code first: emphasis markers inside it are literal.
  const ticks = (body.match(/`/g) ?? []).length;
  if (ticks % 2 === 1) return [...lines.slice(0, -1), body + "`"].join("\n");

  const outsideCode = text.replace(/`[^`]*`/g, "");
  let closers = "";
  // A lone leading "* " is a list bullet, not emphasis.
  const bullet = /^\s*\*\s/.test(last) ? 1 : 0;
  const single = (outsideCode.replace(/\*\*/g, "").match(/\*/g) ?? []).length;
  if ((single - bullet) % 2 === 1) closers += "*";
  const strong = (outsideCode.match(/\*\*/g) ?? []).length;
  if (strong % 2 === 1) closers += "**";
  // Closers go before trailing spaces, or Markdown will not pair them.
  return [...lines.slice(0, -1), text + closers + space].join("\n");
}

type Entry = { item: Item; done: boolean; rows?: Row[] };

export class Transcript {
  #entries: Entry[] = [];
  #width: number;
  #coverage: Coverage | null = null;
  #measure = Measure.cells();

  constructor(width: number) {
    this.#width = width;
  }

  /** Tell the transcript which characters the tablet's font has. */
  setCoverage(coverage: Coverage): void {
    this.#coverage = coverage;
    for (const e of this.#entries) e.rows = undefined;
  }

  /** How wide the tablet draws things (its prose font, if it has one). */
  setMeasure(measure: Measure): void {
    this.#measure = measure;
    for (const e of this.#entries) e.rows = undefined;
  }

  /** Change the grid width; everything is laid out again on demand. */
  setWidth(width: number): void {
    if (width === this.#width) return;
    this.#width = width;
    for (const e of this.#entries) e.rows = undefined;
  }

  /** Forget everything (to show a different conversation). */
  clear(): void {
    this.#entries = [];
  }

  addUser(text: string): void {
    this.#finishOpen();
    this.#entries.push({ item: { role: "user", markdown: text }, done: true });
  }

  /** A drawing sent with the prompt just added; `alt` stands for it where pictures cannot be shown. */
  addPicture(bitmap: Bitmap, alt = "drawing"): void {
    this.#finishOpen();
    this.#entries.push({ item: { role: "picture", markdown: alt, bitmap }, done: true });
  }

  /** A one-line note such as a tool call, shown between pieces of the reply. */
  addNote(text: string): void {
    this.#finishOpen();
    this.#entries.push({ item: { role: "note", markdown: text }, done: true });
  }

  /** Append streamed assistant text to the open reply, starting one if needed. */
  appendAssistant(delta: string): void {
    let open = this.#entries.at(-1);
    if (!open || open.done || open.item.role !== "assistant") {
      open = { item: { role: "assistant", markdown: "" }, done: false };
      this.#entries.push(open);
    }
    open.item.markdown += delta;
    open.rows = undefined;
  }

  /** The current reply is complete. */
  endAssistant(): void {
    this.#finishOpen();
  }

  #finishOpen(): void {
    const open = this.#entries.at(-1);
    if (open && !open.done) {
      open.done = true;
      open.rows = undefined;
    }
  }

  rows(): Row[] {
    const out: Row[] = [];
    let prev: Entry | undefined;
    for (const e of this.#entries) {
      if (!e.rows) {
        const tidy = (s: string) => this.#coverage?.tidy(s) ?? s;
        e.rows =
          e.item.role === "assistant"
            ? markdownRows(tidy(e.done ? e.item.markdown : closeDangling(e.item.markdown)), this.#width, this.#measure)
            : transcriptRows([{ ...e.item, markdown: tidy(e.item.markdown) } as Item], this.#width, this.#measure);
      }
      if (e.rows.length === 0) continue;
      // Consecutive notes stack tightly; everything else gets a blank row.
      const tight = (prev?.item.role === "note" && e.item.role === "note") || e.item.role === "picture";
      if (out.length > 0 && !tight) out.push({ line: [] });
      out.push(...e.rows);
      prev = e;
    }
    return out;
  }
}
