// The prompts sent from rm1cc, kept across sessions so one can be found
// again and sent, as it was or changed. Text only: a drawing is not kept.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type Sent = { at: number; text: string };

const FILE = join(homedir(), ".config", "rm1cc", "prompts");
/** The file is cut back to this many when it has grown to twice that. */
const KEEP = 200;

function read(file: string): Sent[] {
  if (!existsSync(file)) return [];
  const out: Sent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      const e = JSON.parse(line) as Sent;
      if (typeof e.at === "number" && typeof e.text === "string") out.push(e);
    } catch {
      // a line cut short: skip it
    }
  }
  return out;
}

/** Keep a prompt that was sent. Commands (`/...`) and empty prompts are not kept. */
export function remember(text: string, file = FILE, now = Date.now()): void {
  const t = text.trim();
  if (t === "" || t.startsWith("/")) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ at: now, text: t })}\n`);
    const all = read(file);
    if (all.length >= KEEP * 2) writeFileSync(file, all.slice(-KEEP).map((e) => `${JSON.stringify(e)}\n`).join(""));
  } catch {
    // history is a convenience: never in the way of sending
  }
}

/** Newest first, each text once (at its latest use). */
export function recent(max = 60, file = FILE): Sent[] {
  const seen = new Set<string>();
  const out: Sent[] = [];
  for (const e of read(file).reverse()) {
    if (seen.has(e.text)) continue;
    seen.add(e.text);
    out.push(e);
    if (out.length === max) break;
  }
  return out;
}
