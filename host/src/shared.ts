// A session shared through Remote Control: this host is one more client of
// it, beside claude.ai and the phone. Another process on this Mac (the
// worker) runs the turns; every client sees the same events in the same
// order and any of them can write.
//
// This uses the client library the Agent SDK ships and the endpoints
// Claude's own apps use. They are not documented for other programs, so
// an update can break this; the host then falls back to read-only.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getCcrEvent, getSseLastSequenceNum, query } from "@anthropic-ai/claude-agent-sdk/browser";
import type { CanUseTool, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

const API = "https://api.anthropic.com";
/** Where Claude Code records each running session on this machine, one file per process. */
const RUNNING = join(homedir(), ".claude", "sessions");

/**
 * The Claude Code login's access token, read from the Keychain where Claude
 * Code keeps it. Held in memory for the request only: never logged or stored.
 */
function accessToken(): string {
  const raw = execFileSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const token = (JSON.parse(raw) as { claudeAiOauth?: { accessToken?: string } }).claudeAiOauth?.accessToken;
  if (!token) throw new Error("no Claude Code login in the Keychain");
  return token;
}

function headers(): Record<string, string> {
  return { Authorization: `Bearer ${accessToken()}`, "Content-Type": "application/json", "anthropic-version": "2023-06-01", "anthropic-client-platform": "cli" };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sessions running on this Mac with Remote Control connected: Claude Code's
 * session id -> the id the session has on claude.ai. Only these can be shared.
 */
export function sharedSessions(dir = RUNNING, running: (pid: number) => boolean = alive): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(dir, name), "utf8")) as { pid?: number; sessionId?: string; bridgeSessionId?: string };
      if (r.sessionId && r.bridgeSessionId && /^[A-Za-z0-9_-]+$/.test(r.bridgeSessionId) && typeof r.pid === "number" && running(r.pid)) out.set(r.sessionId, r.bridgeSessionId);
    } catch {
      // A record being written, or one from another version: not offered.
    }
  }
  return out;
}

/**
 * Where a shared session stands now: the number of its newest event, and
 * the settings its latest turn started with (none if it has not had one
 * lately). Joining after `last` skips the stored history, which would
 * otherwise be replayed, old permission requests included.
 */
export async function standing(id: string): Promise<{ last: number; init?: SDKMessage }> {
  const r = await fetch(`${API}/v1/code/sessions/${id}/events?limit=200`, { headers: headers() });
  if (!r.ok) throw new Error(`the session's events could not be read (HTTP ${r.status})`);
  // Newest first.
  const events = ((await r.json()) as { data?: { sequence_num: string | number; payload?: { type?: string; subtype?: string } }[] }).data ?? [];
  const init = events.find((e) => e.payload?.type === "system" && e.payload.subtype === "init")?.payload as SDKMessage | undefined;
  return { last: events.length > 0 ? Number(events[0]!.sequence_num) : 0, ...(init ? { init } : {}) };
}

/** Attach to the shared session `id` as a client. `from`: the last event already seen, to continue after it. */
export function attach(id: string, prompt: AsyncIterable<SDKUserMessage>, canUseTool: CanUseTool, from = 0): Query {
  const base = `${API}/v1/code/sessions/${id}`;
  return query({
    prompt,
    canUseTool,
    sse: { streamUrl: `${base}/events/stream`, sendUrl: `${base}/events`, sessionId: id, headers: headers(), ...(from > 0 ? { fromSequenceNum: from } : {}) },
  });
}

/** When the event that carried `msg` was stored, in ms; undefined for one that is only ever sent live. */
export function storedAt(q: Query, msg: SDKMessage): number | undefined {
  const at = getCcrEvent(q, msg)?.created_at;
  return at ? Date.parse(at) : undefined;
}

export const lastSeen = (q: Query): number => getSseLastSequenceNum(q) ?? 0;
