// M3 demo: lay out a canned transcript and page through it on the tablet
// with the hardware buttons.
//
//   node src/demo-pages.ts [--wf du|a2|gc16] [--text] [transcript.md]
//
// --text prints the pages to the terminal instead of using the tablet.
// On the tablet: Left/Right turn pages, Home cycles the waveform,
// Left+Right held for 2 s exits.
// In this terminal: type a size and Enter to change the text size
// (1 = small, 2 = medium, 3 = large, 4 = extra large, or a cell width in
// pixels from 10 to 60); q and Enter quits.

import { readFileSync } from "node:fs";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { pageBlocks, paginate, transcriptRows } from "./layout.ts";
import type { Item, Row } from "./layout.ts";
import type { PageWaveform } from "./proto.ts";
import { Tablet } from "./tablet.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
let wf = (flag("--wf") ?? "a2") as PageWaveform;
const textOnly = args.includes("--text") && args.splice(args.indexOf("--text"), 1).length > 0;
const file = args[0] ?? fileURLToPath(new URL("../demo/transcript.md", import.meta.url));

/** The demo file marks turns with <!-- user --> and <!-- assistant --> lines. */
function parseTranscript(src: string): Item[] {
  const items: Item[] = [];
  for (const part of src.split(/^<!-- (user|assistant) -->$/m).slice(1).reduce<string[][]>((acc, p, i) => {
    if (i % 2 === 0) acc.push([p]);
    else acc.at(-1)!.push(p);
    return acc;
  }, [])) {
    items.push({ role: part[0] as "user" | "assistant" | "note", markdown: (part[1] ?? "").trim() });
  }
  return items;
}

const items = parseTranscript(readFileSync(file, "utf8"));

function rowText(row: Row): string {
  return "rule" in row ? "─".repeat(96) : "strip" in row ? "[picture]" : row.line.map((r) => r.s).join("");
}

if (textOnly) {
  const pages = paginate(transcriptRows(items, 96), 60);
  pages.forEach((p, i) => {
    console.log(`\n===== page ${i + 1}/${pages.length} =====`);
    for (const row of p) console.log(rowText(row));
  });
  process.exit(0);
}

const tablet = new Tablet();
tablet.on("close", (why) => {
  console.log(`[link closed] ${why}`);
  process.exit(0);
});
process.on("SIGINT", () => tablet.close());

let pages: Row[][] = [];
const WAVEFORMS: PageWaveform[] = ["a2", "du", "gc16"];
/** Flash the whole screen every this many page turns to clear ghosting. */
const FULL_EVERY = 6;
let current = 0;
let turns = 0;
let nextId = 1;
const sentAt = new Map<number, number>();

function show(full = false): void {
  const id = nextId++;
  sentAt.set(id, performance.now());
  tablet.send({
    t: "page",
    id,
    status_left: "rm1cc demo",
    status_right: `${wf.toUpperCase()}  page ${current + 1}/${pages.length}`,
    blocks: pageBlocks(pages[current]!),
    wf,
    full,
  });
}

tablet.on("message", (m) => {
  switch (m.t) {
    case "hello":
      // Sent at start-up and again after every size change.
      console.log(`[tablet] v${m.version}, cell ${m.cell_w}x${m.cell_h} px, grid ${m.cols}x${m.rows}`);
      pages = paginate(transcriptRows(items, m.cols), m.rows);
      current = Math.min(current, pages.length - 1);
      show(true);
      break;
    case "key":
      if (m.key === "home") {
        wf = WAVEFORMS[(WAVEFORMS.indexOf(wf) + 1) % WAVEFORMS.length]!;
        console.log(`[waveform] ${wf}`);
        show();
        break;
      }
      {
        const next = Math.min(pages.length - 1, Math.max(0, current + (m.key === "right" ? 1 : -1)));
        if (next === current) break;
        current = next;
        turns += 1;
        show(turns % FULL_EVERY === 0);
      }
      break;
    case "ack": {
      const total = performance.now() - (sentAt.get(m.id) ?? performance.now());
      sentAt.delete(m.id);
      console.log(
        `[page ${current + 1}] draw ${m.draw_ms} ms, refresh ${m.refresh_ms} ms, round trip ${total.toFixed(0)} ms`,
      );
      break;
    }
    case "log":
      console.log(`[tablet log] ${m.msg}`);
      break;
    case "bye":
      console.log(`[tablet bye] ${m.reason}`);
      break;
  }
});

const SIZES: Record<string, number> = { "1": 14, "2": 21, "3": 28, "4": 42 };
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const word = line.trim();
  if (word === "q") return tablet.close();
  const cell = SIZES[word] ?? Number.parseInt(word, 10);
  if (Number.isInteger(cell) && cell >= 10 && cell <= 60) tablet.send({ t: "config", cell_w: cell });
  else console.log("sizes: 1 small, 2 medium, 3 large, 4 extra large, or a cell width 10-60; q quits");
});

console.log("Tablet: Left/Right turn pages, Home cycles waveform, hold Left+Right 2 s to exit.");
console.log("Here: 1/2/3/4 + Enter changes text size (starts at 3), q + Enter quits.");
