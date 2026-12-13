// A terminal front end for the session. With --tablet, the conversation is
// also shown live on the reMarkable. Prompts are still typed here;
// permission prompts and questions can be answered here or by tapping the
// tablet, whichever comes first.
//
//   node src/console.ts [--tablet] [--continue] [--pick] [working-directory]
//
// --continue picks up the most recent conversation in that directory.
// --headless: no terminal; the tablet is the only front end, and the
// program ends when the tablet leaves (used when the tablet starts it).
// --pick starts with a list, here and on the tablet: recent sessions on
// this Mac to pick up, and folders to start a new one in (theirs, plus any
// listed one per line in ~/.config/rm1cc/folders).
//
// Type a prompt and press Enter. During a permission prompt, answer 1/2/3.
// Commands: /mode <default|acceptEdits|plan>, /stop (interrupt), /tablet
// (connect or reconnect the tablet), /quit or /exit.
// Ctrl+C interrupts a running turn; when idle, or pressed twice, it quits.
// On the tablet: Left/Right turn pages, Left+Right held for 2 s closes the
// tablet view. Soft keys: Esc (dismiss a prompt, else interrupt), Mode
// (cycle the permission mode), Refresh (clean redraw), Write (or the Home
// button): write a prompt by hand, or draw something for Claude to see.
// Set RM1CC_KEEP_DRAWINGS=<folder> to keep a copy of each drawing sent.

import * as readline from "node:readline";
import { writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import type { PermissionMode, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { ApiKeyCredentialError, Session, SURFACE_NOTE } from "./session.ts";
import { createCloud, retitle } from "./shared.ts";
import { rememberRemoteId, remoteControlWanted, remoteIdOf } from "./worker.ts";
import type { PermissionRequest } from "./session.ts";
import { Panel, SOFT_ROWS, listRoom } from "./panel.ts";
import type { Choice, Prompt } from "./panel.ts";
import type { TabletMsg } from "./proto.ts";
import { recent, remember } from "./prompts.ts";
import { Coverage, Measure } from "./glyphs.ts";
import { ago, history, remoteHistory, kebab, namePrefix, topicWords, nameSession, place, rememberOwn, sessionFile, sessionStamp, sessionTitle, starts, tilde } from "./sessions.ts";
import { loadImage, pngBitmap } from "./image.ts";
import { setPictures } from "./layout.ts";
import { strokesToPng } from "./png.ts";
import { Tablet } from "./tablet.ts";
import { Transcript } from "./transcript.ts";
import { View } from "./view.ts";

const argv = process.argv.slice(2);
const useTablet = argv.includes("--tablet");
const headless = argv.includes("--headless");
/** `--join=<id>`: join the Remote Control session with this claude.ai id (the end of its address there). */
const joinId = argv.find((a) => a.startsWith("--join="))?.slice(7);
let cwd = resolve(argv.find((a) => !a.startsWith("--")) ?? process.cwd());
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

/** When set, the next input line answers a question instead of going to Claude. */
let pendingAnswer: ((line: string) => void) | null = null;
const ask = (q: string) =>
  new Promise<string>((res) => {
    process.stdout.write(q);
    pendingAnswer = res;
  });

let midLine = false;
const say = (line: string) => {
  if (midLine) process.stdout.write("\n");
  midLine = false;
  console.log(line);
};

function summarise(toolName: string, input: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  /** The first few lines of a piece of text, each marked with `sign`. */
  const excerpt = (v: unknown, sign: string, max = 3) => {
    const lines = s(v ?? "").replace(/\n+$/, "").split("\n");
    const shown = lines.slice(0, max).map((l) => `${sign} ${l}`);
    if (lines.length > max) shown.push(`${sign} … (${lines.length - max} more lines)`);
    return shown.join("\n");
  };
  /** Paths inside the working folder are shown relative to it. */
  const path = (v: unknown) => {
    const rel = relative(cwd, s(v));
    return rel !== "" && !rel.startsWith("..") ? rel : s(v);
  };
  switch (toolName) {
    case "Bash":
      return `$ ${s(input.command)}${input.description ? `\n  (${s(input.description)})` : ""}`;
    case "Edit":
      return `${path(input.file_path)}\n${excerpt(input.old_string, "-")}\n${excerpt(input.new_string, "+")}`;
    case "Write":
      return `${path(input.file_path)}\n${excerpt(input.content, "+", 5)}`;
    case "Read":
      return path(input.file_path);
    case "Glob":
    case "Grep":
      return s(input.pattern);
    case "AskUserQuestion":
      return ((input.questions ?? []) as { question: string }[]).map((q) => q.question).join(" / ");
    case "WebFetch":
      return s(input.url);
    default:
      // One line (the first line is used as the note), and never half a character.
      return JSON.stringify(input).slice(0, 600).replace(/[\uD800-\uDBFF]$/, "");
  }
}

type Question = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
};

/**
 * Ask on the Mac and (if there is one) on the tablet at once. Resolves with
 * whichever answers first: a typed line, a tapped choice id, or null if the
 * request was withdrawn or the prompt dismissed on the tablet.
 */
async function askBoth(
  macPrompt: string,
  tabletPrompt: Prompt,
  signal: AbortSignal,
  /** Show the choices as the bottom row of keys (nothing of the page is hidden), not as a prompt. */
  soft = false,
): Promise<{ line: string } | { tap: string } | null> {
  if (signal.aborted) return null;
  const mine = new AbortController();
  const stop = () => mine.abort();
  signal.addEventListener("abort", stop, { once: true });
  const typed = ask(macPrompt).then((line) => ({ line }));
  const tapped = panel
    ? (soft ? panel.chooseSoft(tabletPrompt.choices, mine.signal) : panel.choose(tabletPrompt, mine.signal)).then((id) => (id === null ? null : { tap: id }))
    : new Promise<null>((res) => mine.signal.addEventListener("abort", () => res(null), { once: true }));
  const answer = await Promise.race([typed, tapped]);
  signal.removeEventListener("abort", stop);
  mine.abort(); // closes the tablet prompt if the Mac answered
  if (answer === null || "tap" in answer) {
    pendingAnswer = null;
    const label = answer && [...tabletPrompt.choices, ...(tabletPrompt.foot ?? [])].find((c) => !c.heading && c.id === answer.tap)?.label.replace(/\s+/g, " ");
    // A list that is only turning its page has nothing to report.
    if (answer || !tabletPrompt.foot) say(answer ? `(tablet: ${label})` : signal.aborted ? "(request withdrawn)" : "(dismissed on the tablet)");
  }
  return answer;
}

async function answerQuestions(req: PermissionRequest): Promise<PermissionResult> {
  const questions = (req.input.questions ?? []) as Question[];
  const answers: Record<string, string> = {};
  for (const q of questions) {
    say(`\n? ${q.question}`);
    q.options.forEach((o, i) => say(`  ${i + 1}. ${o.label}${o.description ? ` - ${o.description}` : ""}`));
    const picked = new Set<number>();
    for (;;) {
      const choices: Choice[] = q.options.map((o, i) => ({
        id: String(i),
        label: `${q.multiSelect ? (picked.has(i) ? "[x] " : "[ ] ") : `${i + 1} `}${o.label}`,
      }));
      if (panel) choices.push({ id: "other", label: "Other: write an answer" });
      if (q.multiSelect) choices.push({ id: "done", label: "Done" });
      const answer = await askBoth(
        q.multiSelect ? "numbers (comma separated) or text> " : "number or text> ",
        { title: q.header ?? "Question", body: q.question, choices, layout: "stack" },
        req.signal,
      );
      if (answer === null) return { behavior: "deny", message: "The user dismissed the question without answering." };
      if ("line" in answer) {
        const line = answer.line.trim();
        const picks = line
          .split(",")
          .map((t) => q.options[Number.parseInt(t.trim(), 10) - 1]?.label)
          .filter((l): l is string => l !== undefined);
        answers[q.question] = picks.length > 0 ? picks.join(", ") : line;
        break;
      }
      if (answer.tap === "other") {
        const written = (await panel?.compose("your answer", req.signal)) ?? null;
        if (written === null) {
          if (req.signal.aborted) return { behavior: "deny", message: "Request was cancelled." };
          continue; // closed without answering: show the question again
        }
        say(`(tablet: ${written})`);
        answers[q.question] = written;
        break;
      }
      if (answer.tap !== "done") {
        const i = Number(answer.tap);
        if (!q.multiSelect) {
          answers[q.question] = q.options[i]!.label;
          break;
        }
        if (picked.has(i)) picked.delete(i);
        else picked.add(i);
        continue;
      }
      answers[q.question] = [...picked].sort((a, b) => a - b).map((i) => q.options[i]!.label).join(", ");
      break;
    }
  }
  return { behavior: "allow", updatedInput: { questions, answers } };
}

async function requestPermission(req: PermissionRequest): Promise<PermissionResult> {
  if (req.toolName === "AskUserQuestion") return answerQuestions(req);

  const summary = summarise(req.toolName, req.input);
  say(`\n--- permission: ${req.toolName} ---\n${summary}`);
  const canAlways = req.alwaysRules.length > 0;
  say(`  1. Allow once${canAlways ? "\n  2. Always allow" : ""}\n  3. Deny`);
  // Short labels: four keys share the 48-column row on the tablet.
  const choices: Choice[] = [
    { id: "1", label: "Allow" },
    ...(canAlways ? [{ id: "2", label: "Always" }] : []),
    { id: "3", label: "Deny" },
    ...(panel ? [{ id: "why", label: "Deny+note" }] : []),
  ];
  for (;;) {
    const answer = await askBoth("1/2/3> ", { title: `Allow ${req.toolName}?`, body: summary, choices, layout: "row" }, req.signal);
    if (answer === null) {
      return { behavior: "deny", message: req.signal.aborted ? "Request was cancelled." : "The user denied this action." };
    }
    const choice = "tap" in answer ? answer.tap : answer.line.trim();
    if (choice === "1") return { behavior: "allow" };
    if (choice === "2" && canAlways) return { behavior: "allow", updatedPermissions: req.alwaysRules };
    if ("tap" in answer && choice === "why") {
      const written = (await panel?.compose("why not", req.signal)) ?? null;
      if (written === null) {
        if (req.signal.aborted) return { behavior: "deny", message: "Request was cancelled." };
        continue; // closed without writing: ask again
      }
      say(`(tablet: ${written})`);
      return { behavior: "deny", message: written || "The user denied this action." };
    }
    // Anything that is not 1 or 2 denies; extra text becomes the note Claude sees.
    const note = choice.replace(/^3\s*/, "");
    return { behavior: "deny", message: note || "The user denied this action." };
  }
}

// --- Optional mirror of the conversation on the tablet ---
const transcript = new Transcript(48);
let tabletStatus = "ready";
let view: View | null = null;
/** The tablet has said hello at least once, so its size is known. */
let tabletSeen = false;
let tablet: Tablet | null = null;
let panel: Panel | null = null;
const MODES: PermissionMode[] = ["auto", "default", "acceptEdits", "plan"];
const MODE_NAMES: Partial<Record<PermissionMode, string>> = { auto: "Auto", default: "Manual", acceptEdits: "Accept edits", plan: "Plan" };
const modeName = (m: PermissionMode = mode) => MODE_NAMES[m] ?? m;
/** Sessions start in Auto, as Claude Code does elsewhere here; RM1CC_MODE=default (or another mode) overrides. */
const START_MODE = (process.env.RM1CC_MODE as PermissionMode | undefined) ?? "auto";
let mode: PermissionMode = START_MODE;
/** Offered on the tablet when a bare slash is written; the rest are reached by writing more. */
const USUAL_COMMANDS = ["context", "usage", "compact", "rename", "sessions"];
const OWN_COMMANDS = ["rename", "sessions", "mode", "stop", "quit"];
function setMode(next: PermissionMode): Promise<void> {
  if (!live) return Promise.resolve();
  return session.setPermissionMode(next).then(
    () => {
      mode = next;
      view?.invalidate();
      say(`[mode ${mode}]`);
    },
    (e) => say(`[mode change failed: ${e}]`),
  );
}
/** OS releases the renderer has been run on. The display driver's interface is not stable across releases. */
const TESTED_OS = ["3.29.1.0"];
let battery = "";
function startTablet(): void {
  if (tablet) return tablet.connect();
  tablet = new Tablet();
  view = new View(tablet, () => ({ status: statusLine(), rows: transcript.rows(), right: [live ? modeName() : "", battery].filter(Boolean).join("  "), ...(listPages ? { pages: listPages } : {}) }), "a2", SOFT_ROWS);
  panel = new Panel(tablet, {
    onSoftKey: (key) => {
      if (key === "menu") void menu();
      else if (!panel?.dismiss() && busy) void interrupt();
    },
    onCovered: (rows) => view?.setCovered(rows),
    onSubmit: (text, strokes) => {
      const png = strokes && strokesToPng(strokes);
      if (png && process.env.RM1CC_KEEP_DRAWINGS) {
        const file = join(process.env.RM1CC_KEEP_DRAWINGS, `drawing-${Date.now()}.png`);
        writeFileSync(file, png);
        say(`[drawing saved to ${file}]`);
      }
      say(`[tablet] > ${text}${png ? " [+ drawing]" : ""}`);
      handleLine(text, png ? [png] : []);
    },
  });
  // Until the session lists its commands, the usual ones and rm1cc's own.
  panel.setCommands(USUAL_COMMANDS, OWN_COMMANDS);
  tablet.on("message", (m) => {
    if (m.t === "hello") {
      tabletSeen = true;
      say(`[tablet] connected: cell ${m.cell_w}x${m.cell_h} px, grid ${m.cols}x${m.rows}`);
      if (m.os && !TESTED_OS.includes(m.os)) {
        say(`[tablet] WARNING: the tablet runs OS ${m.os}; this has only been tested on ${TESTED_OS.join(", ")}. If the screen misbehaves, hold Left+Right for 2 s to leave.`);
      }
      if (m.glyphs) transcript.setCoverage(new Coverage(m.glyphs));
      transcript.setMeasure(process.env.RM1CC_MONO ? Measure.cells() : new Measure(m.cell_w, m.prose, m.prose_bold));
      transcript.setWidth(m.cols);
      cell = { w: m.cell_w, h: m.cell_h, cols: m.cols };
      gridRows = m.rows;
      const grey = (m.grey ?? 1) >= 4 && !process.env.RM1CC_NO_GREY;
      setPictures({ rowH: m.cell_h, load: (src, maxW) => loadImage(imagePath(src), maxW, PICTURE_ROWS * m.cell_h, grey) });
      view?.invalidate();
    } else if (m.t === "status") {
      // Shown only when it matters: the bar is short.
      const next = m.battery <= 20 && !m.charging ? `batt ${m.battery}%` : "";
      if (next !== battery) {
        battery = next;
        view?.invalidate();
      }
    } else if (m.t === "log") say(`[tablet log] ${m.msg}`);
    else if (m.t === "awake") tablet?.send({ t: "ack" });
  });
  tablet.on("down", (why) => say(`[tablet] link lost (${why}); retrying. The conversation carries on here.`));
  tablet.on("close", (why) => {
    say(`[tablet closed] ${why}.${headless ? "" : " Type /tablet to connect again."}`);
    // With no terminal there is nobody left to talk to.
    if (headless) live ? session.close() : process.exit(0);
  });
}
if (useTablet) startTablet();
const setStatus = (text: string) => {
  tabletStatus = text;
  view?.invalidate();
};

let busy = false;
/** Claude started or stopped working: the Stop key comes and goes with it. */
function setBusy(next: boolean): void {
  busy = next;
  panel?.setBusy(next);
}

/** What the open session is called ("" until known), whether it was named here (so Claude's summary must not replace it), and its id. */
let title = "";
let named = false;
let sessionId = "";
/** Slash commands the session itself understands (skills, /compact and so on). */
let slashCommands = new Set<string>();
/** Commands Claude Code answers without listing them: other names for listed ones. */
const UNLISTED = new Set(["/cost"]);
/** The session is being left for the list, not ended. */
let toList = false;

/** The status bar's left side: the session's name and what is happening. (The mode is on the right, by the page count.) */
function statusLine(): string {
  if (listHeading) return listHeading;
  if (!live) return tabletStatus;
  const rest = tabletStatus;
  // The name gives way first: the mode, the page count and the state must stay readable.
  const room = (cell?.cols ?? 48) - (modeName().length + 2 + (battery ? battery.length + 2 : 0) + 9) - rest.length - 4;
  const name = title || place(cwd);
  const shown = [...name].length <= room ? name : room >= 6 ? `${[...name].slice(0, room - 1).join("")}…` : "";
  return shown ? `${shown} · ${rest}` : rest;
}

/** The session runs at Anthropic: its id says so, and nothing on this Mac records it. */
const inCloud = (): boolean => sharedId?.startsWith("cse_") ?? false;
/** The name a cloud session is started with (cloud-14dec-0312): a placeholder, not one somebody chose. */
const CLOUD_DEFAULT = /^cloud-\d+[a-z]{3}-\d{4}$/;

/** Look the session's name up again (Claude names it after the first exchange). */
async function refreshTitle(): Promise<void> {
  if (!sessionId || named || inCloud()) return;
  const now = await sessionTitle(sessionId, cwd);
  if (now && now !== title) {
    title = now;
    view?.invalidate();
    // Remote Control shows the same name.
    if (remoteId) void retitle(remoteId, now).catch(() => {});
  }
}

/** Give the session `name` (tidied to lower-case-with-hyphens). */
async function rename(name: string): Promise<void> {
  const tidy = kebab(name);
  if (!tidy) return;
  if (!sessionId) return note("A new session can be named after its first message.");
  try {
    if (inCloud()) await retitle(sharedId!, tidy);
    else {
      await nameSession(sessionId, tidy, cwd);
      if (remoteId) await retitle(remoteId, tidy).catch(() => {});
    }
    title = tidy;
    named = true;
    note(`Session named ${tidy}`);
  } catch (e) {
    note(`Could not name the session: ${e instanceof Error ? e.message : e}`);
  }
}

/** Offer a name (machine-repository-topic) or a box to write one in. */
async function renameFlow(): Promise<void> {
  if (!panel) return;
  if (!sessionId) return note("A new session can be named after its first message.");
  const prefix = inCloud() ? "cloud-" : namePrefix(cwd);
  await refreshTitle();
  // A title already in lower-case-with-hyphens is a name someone gave it;
  // anything else is Claude's summary, offered as a few words after the prefix.
  const isName = title !== "" && kebab(title) === title && title.includes("-") && !CLOUD_DEFAULT.test(title);
  const topic = isName || CLOUD_DEFAULT.test(title) ? "" : topicWords(title);
  const suggestion = topic ? prefix + topic : "";
  const choice = await panel.choose({
    title: "Name this session",
    body: title ? `Now: ${title}` : "",
    layout: "stack",
    choices: [
      ...(suggestion ? [{ id: "use", label: `Use ${suggestion}` }] : []),
      { id: "write", label: isName && title.startsWith(prefix) ? "Change it" : `Write one: ${prefix}...` },
      { id: "", label: "", gap: true },
      { id: "cancel", label: "Cancel" },
    ],
  });
  if (choice === "use") return rename(suggestion);
  if (choice !== "write") return;
  const written = await panel.compose("session name", undefined, isName && title.startsWith(prefix) ? title : prefix);
  if (written && kebab(written) !== kebab(prefix)) await rename(written);
}

/** Leave this session (it stays as it is, to pick up later) and show the list again. */
async function backToList(): Promise<void> {
  if (!live || toList) return;
  toList = true;
  if (busy) await interrupt();
  session.close();
}

/** A line in the conversation from rm1cc itself, also printed here. */
function note(text: string): void {
  say(`[${text}]`);
  transcript.addNote(text);
  view?.invalidate();
}

/**
 * Show the prompts sent before (from any session), a page at a time; a tap
 * puts one in the writing panel, to change or send.
 */
async function earlierPrompts(): Promise<void> {
  if (!panel || !view) return;
  const all = recent();
  if (all.length === 0) return note("No earlier prompts yet (drawings are not kept).");
  const room = listRoom(gridRows);
  const pages = Math.ceil(all.length / room);
  let page = 0;
  let picked: string | null = null;
  menuOpen = true; // the `...` key closes this too
  view.keysElsewhere = true;
  for (;;) {
    listHeading = "Earlier prompts";
    listPages = `${page + 1}/${pages}`;
    view.invalidate();
    const turned = new AbortController();
    const onKey = (m: TabletMsg) => {
      if (m.t !== "key" || (m.key !== "left" && m.key !== "right")) return;
      const next = page + (m.key === "left" ? -1 : 1);
      if (next < 0 || next >= pages) return;
      page = next;
      turned.abort();
    };
    tablet?.on("message", onKey);
    const choice = await panel.choose(
      {
        title: "",
        body: "",
        layout: "stack",
        fill: true,
        choices: all.slice(page * room, (page + 1) * room).map((e, i) => ({
          id: String(page * room + i),
          label: e.text.replace(/\s+/g, " "),
          sub: Date.now() - e.at < 90_000 ? "just now" : `${ago(e.at)} ago`,
          left: true,
        })),
        foot: [...(pages > 1 ? [{ id: "prev", label: page > 0 ? "<" : "" }] : []), { id: "close", label: "Close" }, ...(pages > 1 ? [{ id: "next", label: page < pages - 1 ? ">" : "" }] : [])],
      },
      turned.signal,
    );
    tablet?.off("message", onKey);
    if (turned.signal.aborted) continue;
    if (choice === "prev" || choice === "next") {
      page = Math.min(pages - 1, Math.max(0, page + (choice === "prev" ? -1 : 1)));
      continue;
    }
    if (choice !== null && /^\d+$/.test(choice)) picked = all[Number(choice)]?.text ?? null;
    break;
  }
  menuOpen = false;
  view.keysElsewhere = false;
  listHeading = null;
  listPages = null;
  view.invalidate();
  if (picked !== null) panel.write(picked);
}

let menuOpen = false;
/** The `...` key: the things that are rarely wanted. */
async function menu(): Promise<void> {
  // Not over a question that is waiting: opening the menu would dismiss it.
  if (menuOpen) return void panel?.dismiss(); // a second tap closes it
  if (!panel || panel.promptOpen || panel.writing) return;
  menuOpen = true;
  const choice = await panel.choose({
    title: "Display",
    layout: "stack",
    body: "",
    // Only the two keys that change are drawn again, and the status bar.
    onStay: (id) => void setMode(id.slice(5) as PermissionMode).then(() => panel?.select(`mode:${mode}`)),
    choices: [
      { id: "refresh", label: "Refresh the screen" },
      ...(live
        ? [
            { id: "", label: "Session", heading: true },
            { id: "prompts", label: "Earlier prompts" },
            { id: "rename", label: "Name this session" },
            { id: "list", label: "Back to the session list" },
            { id: "", label: "Permission mode", heading: true },
            // One row, the mode in force shown selected. Choosing another leaves the menu open.
            ...MODES.map((m, i) => ({ id: `mode:${m}`, label: modeName(m), beside: i > 0, on: m === mode, stay: true })),
          ]
        : []),
      { id: "", label: "", gap: true },
      { id: "close", label: "Close" },
    ],
  });
  menuOpen = false;
  if (choice === "refresh") view?.redraw();
  else if (choice === "prompts") await earlierPrompts();
  else if (choice === "rename") await renameFlow();
  else if (choice === "list") await backToList();
}
/** Prompts sent whose turns have not ended: one sent mid-turn runs as a turn of its own. */
let outstanding = 0;
/** The permission request or question being answered; the next one waits for it. */
let asking: Promise<unknown> = Promise.resolve();
/** Set when the user asked for the running turn to stop, so its ending is not reported as an error. */
let interrupting = false;
function interrupt(): Promise<unknown> {
  if (!live) return Promise.resolve();
  interrupting = busy;
  return session.interrupt();
}

rl.on("line", (line) => {
  // One of rm1cc's own commands is a command even while a question waits:
  // as an answer, "/mode auto" would be sent to Claude as the reason for a refusal.
  if (pendingAnswer && !/^\/(mode|stop|quit|exit|tablet)(\s|$)/.test(line.trim())) {
    const answer = pendingAnswer;
    pendingAnswer = null;
    answer(line);
    return;
  }
  handleLine(line.trim());
});

/** False until a session has been chosen and started. */
let live = false;
// Ctrl+C: interrupt a running turn; when idle (or pressed twice), quit.
let lastSigint = 0;
rl.on("SIGINT", () => {
  const now = Date.now();
  if (!live) process.exit(0);
  if (!busy || now - lastSigint < 2000) return void session.close();
  lastSigint = now;
  say("[interrupting; Ctrl+C again to quit]");
  void interrupt();
});
if (!headless) rl.on("close", () => (live ? session.close() : process.exit(0)));

let resume: string | undefined;

/** The tallest a picture from Claude is shown, and a drawing of the user's, in rows. */
const PICTURE_ROWS = 16;
const DRAWING_ROWS = 6;
/** The tablet's text cell and grid width, once it has said hello. */
let cell: { w: number; h: number; cols: number } | null = null;
/** While a list covers a session's page: its heading, for the status bar. */
let listHeading: string | null = null;
/** While the start list is showing: its page count, for the status bar. */
let listPages: string | null = null;
/** The tablet's grid height, for how long a list fits; a guess until it says. */
let gridRows = 29;

/** Where an image named in a reply is: a file on this computer, or its web address as it is. */
function imagePath(src: string): string {
  if (/^https?:/i.test(src)) return src;
  let path = src.replace(/^file:\/\//, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not percent-encoded after all.
  }
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path);
}

/** A prompt in the transcript, with any drawings sent with it shown beneath. */
function addUser(text: string, drawings: Buffer[]): void {
  const c = cell;
  const shown = c ? drawings.map((png) => pngBitmap(png, (c.cols - 2) * c.w, DRAWING_ROWS * c.h, true)) : [];
  const missing = drawings.length - shown.filter(Boolean).length;
  transcript.addUser(missing > 0 ? `${text}${text ? " " : ""}[drawing]` : text);
  for (const bm of shown) if (bm) transcript.addPicture(bm);
}

/** Put the end of a stored conversation on the page. */
async function showHistory(id: string, dir: string, fromService = false): Promise<void> {
  const messages = await (fromService ? remoteHistory(id) : history(id, dir)).catch(() => []);
  transcript.clear();
  for (const m of messages) {
    if (m.role === "user") addUser(m.text, m.images);
    else {
      transcript.appendAssistant(m.text);
      transcript.endAssistant();
    }
  }
}

/**
 * Show a session that something else may be writing to, keeping up with it
 * as it grows, without touching it. Resolves when the user takes it over
 * (true) or goes back to the list (false).
 */
async function follow(id: string, dir: string): Promise<boolean> {
  tabletStatus = "following (read-only)";
  await showHistory(id, dir);
  (view as View | null)?.showLatest();
  const file = sessionFile(id);
  let stamp = file ? sessionStamp(file) : "";
  let busyReading = false;
  const timer = setInterval(() => {
    if (!file || busyReading || sessionStamp(file) === stamp) return;
    stamp = sessionStamp(file);
    busyReading = true;
    void showHistory(id, dir).finally(() => {
      busyReading = false;
      (view as View | null)?.invalidate();
    });
  }, 1500);
  say("\nFollowing this session read-only. It updates as the other client works.");
  const never = new AbortController().signal;
  const read = (a: { line: string } | { tap: string } | null, none: string) => (a === null ? none : "tap" in a ? a.tap : a.line.trim().toLowerCase());
  let take = false;
  for (;;) {
    // The two keys sit in the bottom row, so the whole page stays readable.
    const first = await askBoth(
      "t = take over (only if nothing else is using it), b = back to the list> ",
      { title: "", body: "", choices: [{ id: "b", label: "Back to list" }, { id: "t", label: "Take over" }], layout: "row" },
      never,
      true,
    );
    if (read(first, "b") !== "t") break;
    const sure = await askBoth(
      "Take over? Two clients writing to one session can corrupt it. y/n> ",
      {
        title: "Take over this session?",
        body: "Only if no other client is using it.",
        choices: [{ id: "n", label: "Cancel" }, { id: "y", label: "Take over" }],
        layout: "row",
      },
      never,
    );
    if (read(sure, "n").startsWith("y")) {
      take = true;
      break;
    }
  }
  clearInterval(timer);
  return take;
}

/** Show the list until a session is chosen to pick up, taken over, or started. */
async function chooseSession(): Promise<void> {
  for (;;) {
    const chosen = await pickStart();
    cwd = chosen.cwd;
    resume = chosen.resume;
    title = chosen.title ?? "";
    sharedId = chosen.shared;
    if (chosen.cloud) {
      // A new session at Anthropic: made there first, then joined like any shared one.
      tabletStatus = "starting a cloud session…";
      (view as View | null)?.invalidate();
      try {
        // Named for where it runs, not for this Mac, with the time to tell them apart: cloud-14dec-0312.
        const now = new Date();
        title = `cloud-${now.getDate()}${now.toLocaleString("en", { month: "short" }).toLowerCase()}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
        sharedId = await createCloud(title, SURFACE_NOTE);
      } catch (e) {
        say(`[no cloud session: ${e instanceof Error ? e.message : String(e)}]`);
        continue;
      }
      break;
    }
    // A cloud session: nothing on this Mac has its conversation, the service does.
    if (sharedId && !resume) {
      await showHistory(sharedId, cwd, true);
      break;
    }
    if (!resume) break;
    if (chosen.ours || sharedId) {
      await showHistory(resume, cwd); // show where it left off
      break;
    }
    if (await follow(resume, cwd)) {
      rememberOwn(resume);
      break;
    }
    transcript.clear();
  }
  tabletStatus = "ready";
  (view as View | null)?.showLatest();
}

/**
 * Ask, here and on the tablet, which session to resume or where to start
 * one. The tablet shows a page of sessions at a time (Left and Right turn
 * the page); "New session" there leads to the folders, paged the same way.
 */
async function pickStart(): Promise<{ cwd: string; resume?: string; ours?: boolean; shared?: string; cloud?: boolean; title?: string }> {
  tabletStatus = "Resume a session";
  // The tablet's list needs its size; do not wait for ever for a tablet that is not there.
  if (tablet && !tabletSeen) await Promise.race([tablet.hello().catch(() => {}), new Promise((r) => setTimeout(r, 20_000))]);
  let showing: "sessions" | "folders" = "sessions";
  let page = 0;
  let listed = false;
  for (;;) {
    const { sessions, folders } = await starts();
    const list = [...sessions, ...folders];
    if (!listed) {
      // The terminal has room for everything at once, numbered straight through.
      if (sessions.length > 0) say("\nResume a session:");
      sessions.forEach((e, i) => say(`  ${i + 1}. ${e.plain}`));
      say("Start a new session in:");
      folders.forEach((e, i) => say(`  ${sessions.length + i + 1}. ${e.plain}`));
      listed = true;
    }
    if (sessions.length === 0) showing = "folders";
    const from = showing === "sessions" ? 0 : sessions.length;
    const shown = showing === "sessions" ? sessions : folders;
    const room = listRoom(gridRows);
    const pages = Math.max(1, Math.ceil(shown.length / room));
    page = Math.min(Math.max(page, 0), pages - 1);
    const choices: Choice[] = shown
      .slice(page * room, (page + 1) * room)
      .map((e, i) => ({ id: String(from + page * room + i + 1), label: e.label, sub: e.sub, left: true }));
    const foot: Choice[] = [
      ...(pages > 1 ? [{ id: "prev", label: page > 0 ? "<" : "" }] : []),
      showing === "sessions" ? { id: "new", label: "New session" } : sessions.length > 0 ? { id: "back", label: "Back" } : { id: "", label: "" },
      ...(pages > 1 ? [{ id: "next", label: page < pages - 1 ? ">" : "" }] : []),
    ];
    // The status bar is the list's heading, with its page count.
    tabletStatus = showing === "sessions" ? "Resume a session" : "Start a new session in";
    listPages = `${page + 1}/${pages}`;
    (view as View | null)?.invalidate();
    // Left and Right on the tablet turn the page: the list is asked afresh.
    const turned = new AbortController();
    const onKey = (m: TabletMsg) => {
      if (m.t !== "key" || (m.key !== "left" && m.key !== "right")) return;
      const next = page + (m.key === "left" ? -1 : 1);
      if (next < 0 || next >= pages) return;
      page = next;
      turned.abort();
    };
    tablet?.on("message", onKey);
    const answer = await askBoth(
      "number, or a folder for a new session> ",
      { title: "", body: "", choices, layout: "stack", foot, fill: true },
      turned.signal,
    );
    tablet?.off("message", onKey);
    listPages = null;
    if (answer === null) continue; // a page turned, or dismissed on the tablet: ask again
    const text = "tap" in answer ? answer.tap : answer.line.trim();
    if ("tap" in answer && ["new", "back", "prev", "next", ""].includes(text)) {
      if (text === "new" || text === "back") [showing, page] = [text === "new" ? "folders" : "sessions", 0];
      else page += text === "prev" ? -1 : text === "next" ? 1 : 0;
      continue;
    }
    const entry = /^\d+$/.test(text) ? list[Number(text) - 1] : undefined;
    if (entry) return { cwd: entry.cwd, resume: entry.resume, ours: entry.ours, ...(entry.shared ? { shared: entry.shared } : {}), ...(entry.cloud ? { cloud: true } : {}), ...(entry.resume || entry.shared ? { title: entry.label } : {}) };
    const folder = resolve(text.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
    if (text !== "" && existsSync(folder)) return { cwd: folder };
    say(`[not a number on the list or a folder that exists: ${text}]`);
  }
}
let session!: Session;
/** Set when the session is one joined through Remote Control: its id on claude.ai. */
let sharedId: string | undefined = joinId;
/** Set when a session run here is connected to Remote Control as its worker: its id there. */
let remoteId: string | undefined;
let first = true;
const newSession = (): Session => new Session({
  cwd,
  continueLast: first && argv.includes("--continue"),
  permissionMode: START_MODE,
  resume,
  ...(sharedId ? { shared: sharedId } : {}),
  // Claude Code's own setting decides whether sessions run here get Remote Control.
  ...(!sharedId && remoteControlWanted() ? { remote: { title: title || `${namePrefix(cwd)}session`, ...(resume && remoteIdOf(resume) ? { id: remoteIdOf(resume)! } : {}) } } : {}),
  events: {
    onUser: (text, images) => {
      // Another client's prompt: its turn is running now.
      transcript.endAssistant();
      transcript.addUser(images > 0 ? `${text}${text ? " " : ""}[${images === 1 ? "picture" : `${images} pictures`}]` : text);
      outstanding++;
      setBusy(true);
      setStatus("working…");
      view?.invalidate();
      say(`\n[another client] > ${text}`);
    },
    onMode: (m) => {
      if (m === mode) return;
      mode = m as PermissionMode;
      view?.invalidate();
    },
    onLink: (state, why) => {
      if (state === "back") return setStatus(busy ? "working…" : "ready");
      setStatus(state === "lost" ? "reconnecting…" : "disconnected");
      say(`[shared session: ${state === "lost" ? "link lost, joining again" : "could not rejoin"}${why ? ` (${why})` : ""}]`);
      if (state === "gone") note("The shared session could not be reached. Go back to the list to open it again.");
    },
    onRemote: (state, detail) => {
      if (state === "on") {
        remoteId = detail;
        say(`[remote control: https://claude.ai/code/${detail.replace(/^cse_/, "session_")}]`);
      } else if (state === "off") {
        remoteId = undefined;
        say(`[remote control off: ${detail}]`);
      } else say(`[remote control: ${state === "lost" ? "link lost, connecting again" : "back"}${detail ? ` (${detail})` : ""}]`);
    },
    onRename: (t) => {
      const tidy = kebab(t);
      if (!tidy) return;
      title = tidy;
      named = true;
      if (sessionId) void nameSession(sessionId, tidy, cwd).catch(() => {});
      view?.invalidate();
    },
    onReady: (i) => {
      if (i.remoteId) rememberRemoteId(i.sessionId, i.remoteId);
      mode = i.permissionMode as PermissionMode;
      view?.invalidate();
      // A shared session is not ours: its own process runs it.
      if (!sharedId) rememberOwn(i.sessionId);
      sessionId = i.sessionId;
      slashCommands = new Set(i.slashCommands);
      panel?.setCommands(USUAL_COMMANDS, [...OWN_COMMANDS, ...i.slashCommands]);
      void refreshTitle();
      say(`[ready] model=${i.model} credential=${i.credential} mode=${i.permissionMode} cwd=${i.cwd}`);
    },
    onText: (delta) => {
      transcript.appendAssistant(delta);
      view?.invalidate();
      process.stdout.write(delta);
      midLine = !delta.endsWith("\n");
    },
    onToolUse: (name, input) => {
      const what = summarise(name, input as Record<string, unknown>).split("\n")[0]!;
      transcript.addNote(`${name}: ${what.replace(/^\$ /, "")}`);
      view?.invalidate();
      say(`[tool] ${name} ${what}`);
    },
    onTurnEnd: (i) => {
      outstanding = Math.max(0, outstanding - 1);
      setBusy(outstanding > 0);
      transcript.endAssistant();
      const how = i.ok ? "ready" : interrupting ? "interrupted" : `stopped: ${i.detail}`;
      interrupting = false;
      setStatus(busy ? "working…" : how);
      void refreshTitle();
      if (view) {
        // Let the last update land before reading the numbers.
        const v = view;
        setTimeout(() => {
          const st = v.takeStats();
          say(`[tablet] ${st.updates} screen updates, avg ${st.avgTabletMs} ms on the tablet, ${st.avgRoundTripMs} ms round trip`);
        }, 1500);
      }
      say(`[turn ${i.ok ? "done" : how === "interrupted" ? "interrupted" : `ended: ${i.detail}`} in ${(i.durationMs / 1000).toFixed(1)}s]`);
    },
    requestPermission: async (req) => {
      // One question at a time: there is one input line and one panel.
      const mine = asking.then(async () => {
        setStatus(req.toolName === "AskUserQuestion" ? "waiting for your answer" : `waiting: allow ${req.toolName}?`);
        try {
          return await requestPermission(req);
        } finally {
          setStatus("working…");
        }
      });
      asking = mine.catch(() => {});
      return mine;
    },
  },
});

/** A prompt or command, typed on the Mac or written on the tablet. */
function handleLine(text: string, images: Buffer[] = []): void {
  if (text === "" && images.length === 0) return;
  if (!live) return text === "/quit" || text === "/exit" ? process.exit(0) : say("[choose a session first]");
  if (text === "/quit" || text === "/exit") return void session.close();
  if (text === "/stop") return void interrupt();
  if (text === "/tablet") return startTablet();
  if (text.startsWith("/mode ")) {
    return void setMode(text.slice(6).trim() as PermissionMode);
  }
  if (text === "/sessions" || text === "/list") return void backToList();
  if (text === "/rename") return void renameFlow();
  if (text.startsWith("/rename ")) return void rename(text.slice(8));
  // Anything else with a slash goes to the session if it knows the command (a skill, /compact, ...).
  // Before the first turn the session has not said what it knows, so the command is let through.
  if (text.startsWith("/") && slashCommands.size > 0 && !slashCommands.has(text.slice(1).split(/\s/)[0]!) && !UNLISTED.has(text.split(/\s/)[0]!)) {
    return note(`Unknown command ${text.split(/\s/)[0]}. rm1cc's own: /rename /sessions /mode /stop /quit`);
  }
  remember(text);
  outstanding++;
  setBusy(true);
  addUser(text, images);
  tabletStatus = "working…";
  view?.showLatest();
  session.send(text, images);
}
let picking = argv.includes("--pick");
try {
  for (;;) {
    if (picking) {
      await chooseSession();
      tabletStatus = "ready";
      (view as View | null)?.showLatest();
    }
    // A session being picked up has its id already; a new one gets it with its first reply.
    sessionId = resume ?? "";
    named = false;
    session = newSession();
    first = false;
    live = true;
    const p = panel as Panel | null;
    p?.setLive(true);
    // A new conversation starts with something to say: open the writing panel.
    if (!resume && !p?.writing) p?.toggleWriter();
    say(`rm1cc console. cwd=${cwd}. Type a prompt; /sessions for the list, /quit or Ctrl+C to exit.`);
    try {
      await session.run();
    } catch (e) {
      // A shared session that cannot be joined (signed out, no network, the
      // service changed): say so and return to the list. Anything else is a fault.
      if (!sharedId || e instanceof ApiKeyCredentialError) throw e;
      say(`[could not join the shared session: ${e instanceof Error ? e.message : String(e)}]`);
      if (!picking && !argv.includes("--pick")) break;
      toList = true;
    }
    if (!toList) break;
    // Back to the list: the session stays stored, to pick up again from there.
    toList = false;
    picking = true;
    live = false;
    p?.dismiss();
    p?.setLive(false);
    outstanding = 0;
    setBusy(false);
    interrupting = false;
    sessionId = "";
    title = "";
    named = false;
    resume = undefined;
    remoteId = undefined;
    sharedId = undefined;
    transcript.clear();
    (view as View | null)?.invalidate();
  }
} catch (e) {
  if (e instanceof ApiKeyCredentialError) {
    say(`\nRefusing to run: ${e.message}`);
    process.exitCode = 2;
  } else {
    throw e;
  }
} finally {
  rl.close();
  (tablet as Tablet | null)?.close();
}
