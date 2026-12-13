// Remote Control for a session this host runs: the host is the session's
// worker, so claude.ai and the phone can follow it and write to it.
//
// What is written on the tablet goes into the session as the user's own
// input, as typed in a terminal would. Prompts from other clients signed in
// with the same login (claude.ai, the phone, another program) are the
// user's too: they are the user, in another window. A message another Claude
// session relays is not, and is marked as relayed.
//
// This uses the Agent SDK's worker interface (`/bridge`), which is marked
// alpha: it can change with any SDK release. If it fails, the session goes
// on without Remote Control.

import { attachBridgeSession, createCodeSession, fetchRemoteCredentials } from "@anthropic-ai/claude-agent-sdk/bridge";
import type { BridgeSessionHandle, SessionState } from "@anthropic-ai/claude-agent-sdk/bridge";
import type { PermissionMode, PermissionResult, PermissionUpdate, SDKControlResponse, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { accessToken, standing } from "./shared.ts";

const API = "https://api.anthropic.com";
const TIMEOUT_MS = 20_000;

/** Remote Control's id for each session this host has run with it: local session id -> cse_ id. */
const IDS_FILE = join(homedir(), ".config", "rm1cc", "remote-ids");

export function remoteIdOf(localId: string, file = IDS_FILE): string | undefined {
  if (!existsSync(file)) return undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [local, remote] = line.trim().split(/\s+/);
    if (local === localId && remote && /^[A-Za-z0-9_-]+$/.test(remote)) return remote;
  }
  return undefined;
}

export function rememberRemoteId(localId: string, remoteId: string, file = IDS_FILE): void {
  const kept = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "" && l.split(/\s+/)[0] !== localId) : [];
  mkdirSync(dirname(file), { recursive: true });
  // The newest few hundred are enough.
  writeFileSync(file, [...kept.slice(-299), `${localId} ${remoteId}`].join("\n") + "\n");
}

/** Whether Claude Code's own settings ask for Remote Control in every session. */
export function remoteControlWanted(file = join(homedir(), ".claude", "settings.json")): boolean {
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as { remoteControlAtStartup?: unknown; disableRemoteControl?: unknown };
    return s.remoteControlAtStartup === true && s.disableRemoteControl !== true;
  } catch {
    return false;
  }
}

/**
 * A prompt from another client, as the session takes it: the user's, unless
 * another Claude session relayed it, which is then said in so many words.
 */
export function asPrompt(m: SDKMessage): SDKUserMessage | null {
  if (m.type !== "user") return null;
  const origin = (m as { inbound_origin?: unknown }).inbound_origin;
  const relayed = m.isSynthetic === true || (typeof origin === "string" && origin !== "");
  const content = m.message.content;
  const note = "[Relayed by another Claude session. The user did not type this.]\n";
  return {
    type: "user",
    uuid: m.uuid ?? randomUUID(),
    session_id: "",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: !relayed ? content : typeof content === "string" ? note + content : [{ type: "text", text: note }, ...content],
    },
  };
}

export type WorkerEvents = {
  /** A prompt from another client, to run as the user's. */
  onPrompt(msg: SDKUserMessage): void;
  /** Another client answered a permission request. */
  onAnswer(requestId: string, result: PermissionResult): void;
  onInterrupt(): void;
  onMode(mode: PermissionMode): void;
  onRename(title: string): void;
  onLink(state: "lost" | "back" | "gone", why: string): void;
};

function refusal(r: unknown): string {
  const o = r as { reason?: string; status?: number } | null;
  return o?.reason ? `${o.reason}${o.status ? ` (HTTP ${o.status})` : ""}` : "no answer from the service";
}

export class RemoteWorker {
  readonly id: string;
  #h!: BridgeSessionHandle;
  #events: WorkerEvents;
  #closed = false;

  private constructor(id: string, events: WorkerEvents) {
    this.id = id;
    this.#events = events;
  }

  /**
   * Connect the session to Remote Control as its worker: the existing
   * Remote Control session `id` when it is still there, else a new one.
   */
  static async start(title: string, cwd: string, events: WorkerEvents, id?: string): Promise<RemoteWorker> {
    let sid = id;
    let creds = sid ? await fetchRemoteCredentials(sid, API, accessToken(), TIMEOUT_MS) : null;
    let from = 0;
    if (sid && creds && !("terminal" in creds)) from = (await standing(sid).catch(() => ({ last: 0 }))).last;
    else {
      const made = await createCodeSession(API, accessToken(), title, TIMEOUT_MS, undefined, undefined, cwd);
      if (typeof made !== "string") throw new Error(`Remote Control would not start a session: ${refusal(made)}`);
      sid = made;
      creds = await fetchRemoteCredentials(sid, API, accessToken(), TIMEOUT_MS);
    }
    if (!creds || "terminal" in creds) throw new Error(`Remote Control would not take this host as the worker: ${refusal(creds)}`);
    const w = new RemoteWorker(sid, events);
    w.#h = await attachBridgeSession({
      sessionId: sid,
      ingressToken: creds.worker_jwt,
      apiBaseUrl: creds.api_base_url,
      epoch: creds.worker_epoch,
      ...(from > 0 ? { initialSequenceNum: from } : {}),
      onInboundMessage: (m) => {
        const p = asPrompt(m);
        if (p) events.onPrompt(p);
      },
      onPermissionResponse: (r) => w.#answer(r),
      onInterrupt: () => events.onInterrupt(),
      onSetPermissionMode: (mode) => (events.onMode(mode), { ok: true }),
      onRenameSession: (t) => (events.onRename(t), { ok: true }),
      onClose: (code) => void w.#reconnect(code),
    });
    return w;
  }

  /** Pass on what the session said, so the other clients see it. */
  write(msg: SDKMessage): void {
    if (!this.#closed) this.#h.write(msg);
  }

  state(s: SessionState): void {
    if (!this.#closed) this.#h.reportState(s);
  }

  /** Ask the other clients too; the first answer counts. */
  ask(requestId: string, toolName: string, toolUseId: string, input: Record<string, unknown>, suggestions: PermissionUpdate[]): void {
    if (this.#closed) return;
    this.#h.sendControlRequest({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "can_use_tool", tool_name: toolName, tool_use_id: toolUseId, input, permission_suggestions: suggestions },
    });
    this.#h.reportState("requires_action");
  }

  /** The request was answered here, or withdrawn: the other clients need not answer. */
  withdraw(requestId: string): void {
    if (!this.#closed) this.#h.sendControlCancelRequest(requestId);
  }

  #answer(r: SDKControlResponse): boolean | void {
    if (r.response.subtype !== "success") return;
    const a = r.response.response as Partial<PermissionResult> | undefined;
    if (a?.behavior !== "allow" && a?.behavior !== "deny") return false;
    this.#events.onAnswer(r.response.request_id, a as PermissionResult);
  }

  async #reconnect(code?: number): Promise<void> {
    if (this.#closed) return;
    // 4090: another worker has taken the session over. Nothing to do here.
    if (code === 4090) return void this.#events.onLink("gone", "another worker took the session over");
    this.#events.onLink("lost", `code ${code ?? "?"}`);
    for (let attempt = 1; attempt <= 5 && !this.#closed; attempt++) {
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      try {
        const c = await fetchRemoteCredentials(this.id, API, accessToken(), TIMEOUT_MS);
        if (!c || "terminal" in c) throw new Error(refusal(c));
        await this.#h.reconnectTransport({ ingressToken: c.worker_jwt, apiBaseUrl: c.api_base_url, epoch: c.worker_epoch });
        return void this.#events.onLink("back", "");
      } catch (e) {
        if (attempt === 5) this.#events.onLink("gone", e instanceof Error ? e.message : String(e));
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    try {
      this.#h.reportState("idle");
      await Promise.race([this.#h.flush(), new Promise((r) => setTimeout(r, 3000))]);
    } finally {
      this.#closed = true;
      this.#h.close();
    }
  }
}
