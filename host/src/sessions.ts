// What the start screen offers: recent Claude Code sessions on this Mac
// to pick up, and folders to start a new one in.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { cloudSessions, sharedSessions, storedMessages } from "./shared.ts";
import { getSessionInfo, getSessionMessages, listSessions, renameSession } from "@anthropic-ai/claude-agent-sdk";

/** `label` and `sub` are the two lines of the tablet's list entry; `plain` is a terminal line. */
export type Start = {
  label: string;
  sub: string;
  plain: string;
  cwd: string;
  resume?: string;
  /** The session was started by rm1cc, so nothing else should be writing to it. */
  ours?: boolean;
  /** Its id on claude.ai, when Remote Control has it connected: it can be joined as one more client. */
  shared?: string;
  /** Start a new session at Anthropic instead of on this Mac. */
  cloud?: boolean;
};

/** Extra folders to offer, one path per line (`~` allowed, `#` comments). */
export const FOLDERS_FILE = join(homedir(), ".config", "rm1cc", "folders");

const home = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);
/** A path as a person would write it. */
export const tilde = (p: string) => (p === homedir() || p.startsWith(`${homedir()}/`) ? `~${p.slice(homedir().length)}` : p);

export function ago(then: number, now = Date.now()): string {
  const min = Math.max(0, Math.round((now - then) / 60_000));
  if (min < 60) return `${min}m`;
  if (min < 48 * 60) return `${Math.round(min / 60)}h`;
  return `${Math.round(min / 1440)}d`;
}

/** The end of a path, as much as fits: the part that tells folders apart. */
export function tail(path: string, width: number): string {
  const chars = [...path];
  return chars.length <= width ? path : `…${chars.slice(chars.length - width + 1).join("")}`;
}

const repoNames = new Map<string, string>();

/**
 * What to call a folder: its repository, and the worktree if it is not the
 * main one ("webapp", "webapp / fix-login"). Outside a repository, the
 * folder's own name.
 */
export function place(cwd: string): string {
  const known = repoNames.get(cwd);
  if (known !== undefined) return known;
  let name = basename(cwd) || "/";
  try {
    const out = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\n");
    name = repoPlace(out[0]!, out[1]!);
  } catch {
    // Not a repository (or no git): the folder name will do.
  }
  repoNames.set(cwd, name);
  return name;
}

/** `place` for a repository, from git's common directory and the worktree's top folder. */
export function repoPlace(commonDir: string, top: string): string {
  // The common directory is REPO/.git, a bare REPO/.bare, or a bare REPO.git.
  const base = basename(commonDir);
  const MAIN = ["main", "master", "trunk"];
  let repo = base.startsWith(".") ? basename(dirname(commonDir)) : base.replace(/\.git$/, "");
  // A project kept as PROJECT/main with its worktrees beside it: the
  // repository's folder is called "main", and the project is the one above.
  if (MAIN.includes(repo) && base.startsWith(".")) repo = basename(dirname(dirname(commonDir)));
  const tree = basename(top);
  return tree === repo || MAIN.includes(tree) ? repo : `${repo} / ${tree}`;
}

/** Sessions rm1cc itself started: one id per line. */
const OWN_FILE = join(homedir(), ".config", "rm1cc", "own-sessions");

export function rememberOwn(sessionId: string): void {
  if (ownSessions().has(sessionId)) return;
  mkdirSync(dirname(OWN_FILE), { recursive: true });
  appendFileSync(OWN_FILE, `${sessionId}\n`);
}

function ownSessions(): Set<string> {
  return new Set(existsSync(OWN_FILE) ? readFileSync(OWN_FILE, "utf8").split("\n").filter((l) => l !== "") : []);
}

/** The file a session's conversation is kept in, if it can be found. */
export function sessionFile(sessionId: string): string | null {
  const root = join(homedir(), ".claude", "projects");
  if (!existsSync(root)) return null;
  for (const dir of readdirSync(root)) {
    const file = join(root, dir, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Changes whenever the session's file does. */
export function sessionStamp(file: string): string {
  try {
    const st = statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "gone";
  }
}

/** Claude Code's own worktrees for its agents: not places to work from the tablet. */
export function internal(cwd: string): boolean {
  return /\/\.claude\/worktrees(\/|$)/.test(cwd);
}

/** The folders that Remote Control servers (`claude rc`) are running in: the projects in use on this Mac. */
export function remoteControlFolders(): string[] {
  try {
    const pids = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .map((l) => /^\s*(\d+)\s+claude\s+(rc|remote-control)(\s|$)/.exec(l)?.[1])
      .filter((pid): pid is string => pid !== undefined);
    if (pids.length === 0) return [];
    // lsof prints "n<path>" for each process's working directory.
    return execFileSync("lsof", ["-a", "-d", "cwd", "-Fn", "-p", pids.join(",")], { encoding: "utf8" })
      .split("\n")
      .filter((l) => l.startsWith("n/"))
      .map((l) => l.slice(1));
  } catch {
    return [];
  }
}

/** Folders to offer for a new session, in order, from these sources. Exported for tests. */
export function folderList(pinned: string[], servers: string[], recent: string[], exists: (p: string) => boolean = existsSync): string[] {
  const out: string[] = [];
  for (const p of [...pinned, ...servers.slice().sort((a, b) => place(a).toLowerCase().localeCompare(place(b).toLowerCase())), ...recent]) {
    const full = resolve(home(p));
    if (!internal(full) && exists(full) && !out.includes(full)) out.push(full);
  }
  return out;
}

/**
 * What the start screen offers. Sessions: recent ones, newest first.
 * Folders for a new session: the ones in FOLDERS_FILE, then those with a
 * Remote Control server running, then the folders of the recent sessions.
 */
/** Sessions untouched for longer than this are not offered. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export async function starts(): Promise<{ sessions: Start[]; folders: Start[] }> {
  const all = await listSessions({ limit: 80 });
  const own = ownSessions();
  const shared = sharedSessions();
  // What the entry says about writing to it: nothing (it is ours), shared with the other clients, or look only.
  const access = (id: string) => (shared.has(id) ? "  -  shared" : own.has(id) ? "" : "  -  read-only");
  const recent = all.filter((s) => s.cwd && existsSync(s.cwd) && !s.archived && !internal(s.cwd) && Date.now() - s.lastModified < MAX_AGE_MS);
  const local: (Start & { when: number })[] = recent.map((s) => ({
    when: s.lastModified,
    label: s.summary.replace(/\s+/g, " ").trim().slice(0, 120),
    sub: `${place(s.cwd!)}  -  ${Date.now() - s.lastModified < 90_000 ? "just now" : `${ago(s.lastModified)} ago`}${access(s.sessionId)}`,
    ours: own.has(s.sessionId) && !shared.has(s.sessionId),
    ...(shared.has(s.sessionId) ? { shared: shared.get(s.sessionId)! } : {}),
    plain: `${s.summary.replace(/\s+/g, " ").trim().slice(0, 60)}  (${tilde(s.cwd!)}, ${ago(s.lastModified)} ago)`,
    cwd: s.cwd!,
    resume: s.sessionId,
  }));
  // Sessions running at Anthropic: nothing on this Mac records them, so the
  // service is asked. Without an answer (offline, signed out) they are left out.
  const cloud: (Start & { when: number })[] = (await cloudSessions().catch(() => []))
    .filter((s) => Date.now() - s.last < MAX_AGE_MS)
    .map((s) => ({
      when: s.last,
      label: s.title.replace(/\s+/g, " ").slice(0, 120),
      sub: `cloud  -  ${Date.now() - s.last < 90_000 ? "just now" : `${ago(s.last)} ago`}`,
      plain: `${s.title.replace(/\s+/g, " ").slice(0, 60)}  (cloud, ${ago(s.last)} ago)`,
      cwd: homedir(),
      shared: s.id,
    }));
  const sessions: Start[] = [...local, ...cloud].sort((a, b) => b.when - a.when).map(({ when: _when, ...s }) => s);
  const pinned = existsSync(FOLDERS_FILE)
    ? readFileSync(FOLDERS_FILE, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"))
    : [];
  const folders: Start[] = [
    { label: "Cloud", sub: "runs at Anthropic, not on this Mac: no local files", plain: "Cloud (runs at Anthropic, not on this Mac)", cwd: homedir(), cloud: true },
    ...folderList(pinned, remoteControlFolders(), recent.map((s) => s.cwd!)).map((f) => ({ label: place(f), sub: tilde(f), plain: tilde(f), cwd: f })),
  ];
  return { sessions, folders };
}

/** The text of a stored message, leaving out tool calls and their results. */
function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n\n");
}

/** Lower-case words joined by hyphens: "Sine and cosine plot" -> "sine-and-cosine-plot". */
export function kebab(text: string, maxWords = Infinity): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, maxWords)
    .join("-");
}

const SMALL_WORDS = new Set("a an and are as at be by for from in into is it of on or that the this to was with".split(" "));

/** A few telling words of a title, hyphenated: "Why the sky is blue" -> "why-sky-blue". */
export function topicWords(title: string, maxWords = 4): string {
  const words = kebab(title).split("-").filter(Boolean);
  const telling = words.filter((w) => !SMALL_WORDS.has(w));
  return (telling.length > 0 ? telling : words).slice(0, maxWords).join("-");
}

/**
 * How this computer is named at the start of session names
 * ("mini-rm1cc-..."): the one line of ~/.config/rm1cc/machine if there is
 * one, or else the host name.
 */
export function machineName(): string {
  const file = join(homedir(), ".config", "rm1cc", "machine");
  const set = existsSync(file) ? kebab(readFileSync(file, "utf8")) : "";
  return set || kebab(hostname().split(".")[0] ?? "") || "mac";
}

/** The start of a session name for work in `cwd`: machine and repository, "mini-rm1cc-". */
export function namePrefix(cwd: string): string {
  return `${machineName()}-${kebab(place(cwd).split(" / ")[0]!)}-`;
}

/**
 * What a session is called now: its title as the list shows it. "" if it is
 * not stored yet. (The SDK reports Claude's own title and a name given with
 * /rename in the same field, so the two cannot be told apart here.)
 */
export async function sessionTitle(sessionId: string, dir: string): Promise<string> {
  const info = await getSessionInfo(sessionId, { dir }).catch(() => undefined);
  return (info?.customTitle ?? info?.summary ?? "").replace(/\s+/g, " ").trim();
}

/** Give a session a name, as /rename does. */
export function nameSession(sessionId: string, title: string, dir: string): Promise<void> {
  return renameSession(sessionId, title, { dir });
}

/** PNG pictures attached to a stored message (drawings sent from the tablet, pasted screenshots). */
function imagesOf(message: unknown): Buffer[] {
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b?.type === "image" && b.source?.type === "base64" && b.source.media_type === "image/png" && typeof b.source.data === "string")
    .map((b) => Buffer.from(b.source.data as string, "base64"));
}

export type Past = { role: "user" | "assistant"; text: string; images: Buffer[] };

/** The last few exchanges of a session, oldest first, for showing where it left off. */
export async function history(sessionId: string, dir: string, last = 30): Promise<Past[]> {
  return pastOf(await getSessionMessages(sessionId, { dir }), last);
}

/** The last few exchanges of a cloud session, from what the service stores of it. */
export async function remoteHistory(id: string, last = 30): Promise<Past[]> {
  return pastOf(await storedMessages(id), last);
}

type Stored = { type: string; message?: unknown; parent_tool_use_id?: string | null; isSynthetic?: boolean };

/** The conversation in stored messages, oldest first: prompts and replies, without tool calls and their results. */
export function pastOf(messages: readonly Stored[], last = 30): Past[] {
  const out: Past[] = [];
  for (const m of messages) {
    if ((m.type !== "user" && m.type !== "assistant") || m.parent_tool_use_id || m.isSynthetic) continue;
    const text = textOf(m.message).trim();
    const images = m.type === "user" ? imagesOf(m.message) : [];
    // Reminders and command wrappers the harness adds are not conversation.
    if ((text === "" && images.length === 0) || (m.type === "user" && text.startsWith("<"))) continue;
    const prev = out.at(-1);
    if (prev && prev.role === m.type && m.type === "assistant") prev.text += `\n\n${text}`;
    else out.push({ role: m.type as Past["role"], text, images });
  }
  return out.slice(-last);
}
