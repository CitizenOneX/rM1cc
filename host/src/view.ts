// Keeps the tablet showing the right page of a transcript.
//
// At most one page or patch is in flight at a time. While the tablet is
// busy refreshing, further changes just mark the view dirty; when the ack
// arrives the newest state is sent. That paces updates to what the panel
// can actually show, however fast text arrives.

import { pageBlocks, paginate } from "./layout.ts";
import type { Row } from "./layout.ts";
import type { PageWaveform, PatchRow } from "./proto.ts";
import type { Tablet } from "./tablet.ts";

/** Flash the whole screen every this many page turns to clear ghosting. */
const FULL_EVERY = 6;

export type ViewState = { status: string; rows: Row[] };

export class View {
  #tablet: Tablet;
  #source: () => ViewState;
  #gridRows = 0;
  #wf: PageWaveform;

  /**
   * Page the user is looking at. It never advances on its own: text streams
   * far faster than anyone reads, so the reader turns the page.
   */
  #page = 0;
  /** What the tablet currently shows. */
  #shown: { page: number; rows: Row[]; status: string } | null = null;
  #inFlight = false;
  #dirty = false;
  #turns = 0;
  #nextId = 1;
  #stats = { updates: 0, tabletMs: 0, roundTripMs: 0 };
  #sentAt = 0;

  constructor(tablet: Tablet, source: () => ViewState, wf: PageWaveform = "a2") {
    this.#tablet = tablet;
    this.#source = source;
    this.#wf = wf;
    tablet.on("message", (m) => {
      if (m.t === "ack") {
        this.#inFlight = false;
        this.#stats.updates += 1;
        this.#stats.tabletMs += m.draw_ms + m.refresh_ms;
        this.#stats.roundTripMs += performance.now() - this.#sentAt;
        if (this.#dirty) this.#flush();
      } else if (m.t === "hello") {
        // Sent at start-up and after a size change: everything is redrawn.
        this.#gridRows = m.rows;
        this.#shown = null;
        this.invalidate();
      } else if (m.t === "key") {
        if (m.key === "left") this.turn(-1);
        else if (m.key === "right") this.turn(+1);
      }
    });
  }

  /** The transcript or status changed. */
  invalidate(): void {
    this.#dirty = true;
    if (!this.#inFlight) this.#flush();
  }

  /** Jump to what is currently the last page (e.g. a prompt just sent) and stay there. */
  showLatest(): void {
    this.#page = paginate(this.#source().rows, this.#gridRows || 1).length - 1;
    this.invalidate();
  }

  turn(delta: number): void {
    const pages = paginate(this.#source().rows, this.#gridRows).length;
    const next = Math.min(pages - 1, Math.max(0, this.#page + delta));
    if (next === this.#page) return;
    this.#page = next;
    this.invalidate();
  }

  #flush(): void {
    if (this.#gridRows === 0) return; // no hello yet
    this.#dirty = false;
    const { status, rows } = this.#source();
    const pages = paginate(rows, this.#gridRows);
    const page = Math.min(this.#page, pages.length - 1);
    this.#page = page;
    const want = pages[page]!;
    // The arrow says there is more to read after this page.
    const right = `${page + 1}/${pages.length}${page < pages.length - 1 ? " ▶" : ""}`;
    const statusKey = `${status}\n${right}`;

    if (!this.#shown || this.#shown.page !== page) {
      const first = this.#shown === null;
      if (!first) this.#turns += 1;
      this.#shown = { page, rows: want, status: statusKey };
      this.#send({
        t: "page",
        id: this.#nextId++,
        status_left: status,
        status_right: right,
        blocks: pageBlocks(want),
        wf: this.#wf,
        full: first || this.#turns % FULL_EVERY === 0,
      });
      return;
    }

    const patch: PatchRow[] = [];
    const have = this.#shown.rows;
    for (let i = 0; i < Math.max(want.length, have.length); i++) {
      const a = want[i];
      const b = have[i];
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      if (!a) patch.push({ row: i });
      else if ("rule" in a) patch.push({ row: i, rule: true });
      else patch.push({ row: i, line: a.line });
    }
    const statusChanged = statusKey !== this.#shown.status;
    if (patch.length === 0 && !statusChanged) return;
    this.#shown = { page, rows: want, status: statusKey };
    this.#send({
      t: "patch",
      id: this.#nextId++,
      rows: patch,
      ...(statusChanged ? { status: [status, right] as [string, string] } : {}),
      wf: this.#wf,
    });
  }

  /** Update counts and average timings since the last call. */
  takeStats(): { updates: number; avgTabletMs: number; avgRoundTripMs: number } {
    const s = this.#stats;
    this.#stats = { updates: 0, tabletMs: 0, roundTripMs: 0 };
    const n = Math.max(1, s.updates);
    return { updates: s.updates, avgTabletMs: Math.round(s.tabletMs / n), avgRoundTripMs: Math.round(s.roundTripMs / n) };
  }

  #send(msg: Parameters<Tablet["send"]>[0]): void {
    this.#inFlight = true;
    this.#sentAt = performance.now();
    this.#tablet.send(msg);
  }
}
