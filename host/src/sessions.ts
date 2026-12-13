// What the start screen offers: recent Claude Code sessions on this Mac
// to pick up, and folders to start a new one in.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getSessionMessages, listSessions } from "@anthropic-ai/claude-agent-sdk";

/** `label` is for the tablet's list; `plain` for a terminal line. */
export type Start = { label: string; plain: string; cwd: string; resume?: string };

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

/**
 * The name a folder goes by. With one worktree per branch, every default
 * branch lives in a folder called "main", so that name alone says nothing:
 * the project above it does.
 */
export function place(cwd: string): string {
  const parts = cwd.split("/").filter((p) => p !== "");
  const last = parts.at(-1) ?? "/";
  return ["main", "master", "trunk"].includes(last) && parts.length > 1 ? parts.at(-2)! : last;
}

/** One line for a session: its title at the left; project and age in a column at the right. */
export function sessionLabel(s: { summary: string; cwd: string; lastModified: number }, width: number, now = Date.now()): string {
  const name = [...place(s.cwd)];
  const where = `${name.length > 14 ? `${name.slice(0, 13).join("")}…` : name.join("")} ${ago(s.lastModified, now).padStart(3)}`;
  const title = [...s.summary.replace(/\s+/g, " ").trim()];
  const room = Math.max(4, width - [...where].length - 2);
  const shown = title.length > room ? `${title.slice(0, room - 1).join("")}…` : title.join("");
  return `${shown}${" ".repeat(room - [...shown].length + 2)}${where}`;
}

/**
 * Recent sessions first, then folders: the ones in FOLDERS_FILE, then the
 * folders of the recent sessions. `width` is the room for a label.
 */
export async function starts(width: number, maxSessions = 5, maxFolders = 5): Promise<Start[]> {
  const all = await listSessions({ limit: 40 });
  const sessions = all.filter((s) => s.cwd && existsSync(s.cwd) && !s.archived);
  const out: Start[] = sessions
    .slice(0, maxSessions)
    .map((s) => ({
      label: sessionLabel({ summary: s.summary, cwd: s.cwd!, lastModified: s.lastModified }, width),
      plain: `${s.summary.replace(/\s+/g, " ").trim().slice(0, 60)}  (${tilde(s.cwd!)}, ${ago(s.lastModified)} ago)`,
      cwd: s.cwd!,
      resume: s.sessionId,
    }));
  const folders: string[] = [];
  const add = (p: string) => {
    const full = resolve(home(p));
    if (existsSync(full) && !folders.includes(full)) folders.push(full);
  };
  if (existsSync(FOLDERS_FILE)) {
    for (const line of readFileSync(FOLDERS_FILE, "utf8").split("\n")) {
      if (line.trim() !== "" && !line.trim().startsWith("#")) add(line.trim());
    }
  }
  for (const s of sessions) add(s.cwd!);
  for (const f of folders.slice(0, maxFolders)) out.push({ label: tail(tilde(f), width), plain: tilde(f), cwd: f });
  return out;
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

/** The last few exchanges of a session, oldest first, for showing where it left off. */
export async function history(sessionId: string, dir: string, last = 12): Promise<{ role: "user" | "assistant"; text: string }[]> {
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const m of await getSessionMessages(sessionId, { dir })) {
    if (m.type === "system" || m.parent_tool_use_id) continue;
    const text = textOf(m.message).trim();
    // Reminders and command wrappers the harness adds are not conversation.
    if (text === "" || (m.type === "user" && text.startsWith("<"))) continue;
    const prev = out.at(-1);
    if (prev && prev.role === m.type && m.type === "assistant") prev.text += `\n\n${text}`;
    else out.push({ role: m.type, text });
  }
  return out.slice(-last);
}
