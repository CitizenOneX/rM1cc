// One long-lived Claude Agent SDK session, signed in with the Claude Code
// login on this machine (subscription), never an API key.
//
// The front end (console now, tablet later) supplies user messages and
// answers permission requests; this module turns the SDK's message stream
// into a small set of events.

import { randomUUID } from "node:crypto";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { attach, lastSeen, standing, storedAt } from "./shared.ts";
import { RemoteWorker } from "./worker.ts";
import type {
  ApiKeySource,
  CanUseTool,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKSystemMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

/** Credential sources that mean "billed to an API key", which we refuse. */
const API_KEY_SOURCES: ReadonlySet<string> = new Set<ApiKeySource>([
  "ANTHROPIC_API_KEY",
  "apiKeyHelper",
  "/login managed key",
  "user",
  "project",
  "org",
  "temporary",
]);

/** Environment variables that would switch the SDK away from the subscription login. */
const STRIPPED_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

export type PermissionRequest = {
  toolName: string;
  input: Record<string, unknown>;
  /** Rules that would stop this kind of call prompting again; empty if "always" must not be offered. */
  alwaysRules: PermissionUpdate[];
  signal: AbortSignal;
};

export type SessionEvents = {
  /** Session is up. `credential` is the SDK's reported credential source. */
  onReady(info: { model: string; credential: string; permissionMode: string; cwd: string; sessionId: string; slashCommands: string[]; remoteId?: string }): void;
  /** A piece of assistant text as it is generated. */
  onText(delta: string): void;
  /** Claude started a tool call (before any permission decision). */
  onToolUse(name: string, input: unknown): void;
  /** Shared sessions: another client wrote this prompt, and its turn is starting. */
  onUser?(text: string, images: number): void;
  /** Shared sessions: the permission mode, as each turn reports it (another client may have changed it). */
  onMode?(mode: string): void;
  /** Shared sessions: the link to the session was lost and is being made again, or could not be. */
  onLink?(state: "lost" | "back" | "gone", why: string): void;
  /** Remote Control for a session run here: connected, lost and back, or not available. */
  onRemote?(state: "on" | "lost" | "back" | "off", detail: string): void;
  /** Remote Control: another client renamed the session. */
  onRename?(title: string): void;
  /** The turn finished. */
  onTurnEnd(info: { ok: boolean; detail: string; durationMs: number }): void;
  /** Ask the user about a tool call or an AskUserQuestion. */
  requestPermission(req: PermissionRequest): Promise<PermissionResult>;
};

export class ApiKeyCredentialError extends Error {}

/** What Claude needs to know about where its words end up. */
export const SURFACE_NOTE = `
The user is reading this conversation on a small black-and-white e-ink tablet, usually away from the computer that runs your tools. They cannot see that computer's screen.
- Never open anything in an application on the computer: no \`open\`, \`xdg-open\`, \`qlmanage\`, image viewers, browsers or editors, and no plotting calls that show a window (save to a file instead). Scripts and other commands run as normal.
- To show an image, save it as a PNG or JPEG file and put it in your reply as a Markdown image on a line of its own: \`![what it shows](/absolute/path/to/file.png)\` (put the path in \`<>\` if it has spaces). An image on the web can be shown the same way by its https address. The tablet shows sixteen shades of grey and no colour, at most about 1300 pixels wide and 950 high: photographs and shaded diagrams come out well, but anything told apart only by colour does not, so in figures you make, use line styles, shading and labels, not colour, with thick lines and large labels. Plain black-on-white line work refreshes fastest. Still say in a few words what it shows.
- The user can draw with a pen; a drawing arrives as an image with their message.
- Keep replies compact: lines are short, and wide tables or long code listings are hard to read there.
`;

export type SessionOptions = {
  cwd: string;
  permissionMode?: PermissionMode;
  /** Pick up the most recent conversation in `cwd` instead of starting a new one. */
  continueLast?: boolean;
  /** Pick up this session (its id) instead of starting a new one. */
  resume?: string;
  /**
   * Join this session (its id on claude.ai) as one more client, instead of
   * running it here: another process on this Mac runs its turns.
   */
  shared?: string;
  /**
   * Run here, and connect to Remote Control as the session's worker, so
   * claude.ai and the phone can follow and write to it. `id`: its Remote
   * Control session from an earlier run, to carry on in.
   */
  remote?: { title: string; id?: string };
  events: SessionEvents;
};

export class Session {
  #queue: SDKUserMessage[] = [];
  #wake: (() => void) | null = null;
  #closed = false;
  /** Set from the start for a session run here; for a shared one, once it has been joined. */
  #query!: Query;
  #events: SessionEvents;
  #announced = false;
  /** The claude.ai id of a shared session; null for one this process runs. */
  #shared: string | null;
  #canUseTool: CanUseTool;
  /** Permission requests waiting for an answer, by the tool call they are about. */
  #asking = new Map<string, AbortController>();
  /** Shared: uuids of the prompts sent from here, so their echoes are not shown twice. */
  #mine = new Set<string>();
  /** Shared: events stored before this are history, which is shown from the local transcript. */
  #since = Date.now();
  /** Remote Control, when this session runs here and is connected to it. */
  #remote: RemoteWorker | null = null;
  #remoteOpts: { title: string; id?: string } | null;
  #cwd: string;
  /** Permission requests the other Remote Control clients were asked about, by request id. */
  #remoteAsks = new Map<string, (r: PermissionResult) => void>();

  constructor(opts: SessionOptions) {
    this.#events = opts.events;
    this.#remoteOpts = opts.shared ? null : (opts.remote ?? null);
    this.#cwd = opts.cwd;

    const env: Record<string, string | undefined> = { ...process.env };
    for (const name of STRIPPED_ENV) delete env[name];
    // When the daemon is not started from a shell (launchd, `env -i`), SHLVL
    // is unset. bash then takes the Bash tool's socket stdin to mean "started
    // by a remote-shell daemon" and sources ~/.bashrc before every command,
    // so a `cd` in there silently moves each command out of `cwd`. Any
    // SHLVL >= 1 turns that rule off.
    if (!(Number(env.SHLVL) >= 1)) env.SHLVL = "1";

    const canUseTool: CanUseTool = async (toolName, input, o) => {
      // In a shared session another client may answer first. Nothing says
      // so directly; the call's result arriving (or the turn ending) does.
      const answered = new AbortController();
      this.#asking.set(o.toolUseID, answered);
      const alwaysRules = o.suppressAlwaysAllowRule ? [] : (o.suggestions ?? []);
      // With Remote Control, the other clients are asked too; the first answer counts.
      const remote = this.#remote;
      const requestId = randomUUID();
      const elsewhere = remote
        ? new Promise<PermissionResult>((resolve) => {
            this.#remoteAsks.set(requestId, (r) => {
              answered.abort(); // withdraw it here
              resolve(r.behavior === "allow" && !r.updatedInput ? { ...r, updatedInput: input } : r);
            });
            remote.ask(requestId, toolName, o.toolUseID, input, alwaysRules);
          })
        : null;
      try {
        const here = this.#events.requestPermission({ toolName, input, alwaysRules, signal: AbortSignal.any([o.signal, answered.signal]) });
        return await (elsewhere ? Promise.race([here, elsewhere]) : here);
      } finally {
        this.#asking.delete(o.toolUseID);
        if (remote) {
          // Answered here, or the call was withdrawn: the other clients need not answer.
          if (this.#remoteAsks.delete(requestId)) remote.withdraw(requestId);
          remote.state("running");
        }
      }
    };

    this.#canUseTool = canUseTool;
    this.#shared = opts.shared ?? null;
    if (this.#shared) return; // joined in run()
    this.#query = query({
      prompt: this.#input(),
      options: {
        cwd: opts.cwd,
        env,
        permissionMode: opts.permissionMode ?? "default",
        systemPrompt: { type: "preset", preset: "claude_code", append: SURFACE_NOTE },
        includePartialMessages: true,
        canUseTool,
        ...(opts.continueLast ? { continue: true } : {}),
        ...(opts.resume ? { resume: opts.resume } : {}),
      },
    });
  }

  /** Queue a user message. Starts a turn, or is picked up by the running one. */
  send(text: string, pngImages: Buffer[] = []): void {
    const uuid = randomUUID();
    if (this.#shared) this.#mine.add(uuid);
    this.#began = Date.now();
    this.#queue.push({
      type: "user",
      uuid,
      session_id: this.#shared ?? "",
      message: {
        role: "user",
        content:
          pngImages.length === 0
            ? text
            : [
                ...pngImages.map((png) => ({
                  type: "image" as const,
                  source: { type: "base64" as const, media_type: "image/png" as const, data: png.toString("base64") },
                })),
                ...(text === "" ? [] : [{ type: "text" as const, text }]),
              ],
      },
      parent_tool_use_id: null,
    });
    // The other Remote Control clients see what was written here.
    const sent = this.#queue[this.#queue.length - 1]!;
    this.#remote?.write(sent);
    this.#remote?.state("running");
    this.#wake?.();
  }

  interrupt(): Promise<unknown> {
    return this.#query?.interrupt() ?? Promise.resolve();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (!this.#query) throw new Error("the session is not connected yet");
    await this.#query.setPermissionMode(mode);
  }

  /**
   * End the input stream; the session finishes its current turn and exits.
   * A shared session is only left: it carries on for its other clients.
   */
  close(): void {
    this.#closed = true;
    this.#wake?.();
    if (this.#shared) this.#query?.close();
  }

  async *#input(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      const next = this.#queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => (this.#wake = resolve));
      this.#wake = null;
    }
  }

  /** Whether the text of the assistant message now arriving has been passed on as it streamed. */
  #streamed = false;
  /** The message whose text is arriving piece by piece, and those that did. */
  #streaming: string | null = null;
  /** When the turn under way began, as seen here. */
  #began = 0;
  #streamedIds = new Set<string>();
  /** Assistant messages already shown: a shared session can deliver one twice. */
  #shown = new Set<string>();

  /** Pump the SDK's message stream until the session ends. */
  async run(): Promise<void> {
    if (!this.#shared) {
      await this.#connectRemote();
      try {
        return await this.#pump();
      } finally {
        await this.#remote?.close();
      }
    }
    // Join after the newest event: the history is shown from the local
    // transcript, and the settings come from the latest turn's start.
    const now = await standing(this.#shared);
    if (this.#closed) return;
    if (now.init?.type === "system" && now.init.subtype === "init") this.#init(now.init);
    this.#query = attach(this.#shared, this.#input(), this.#canUseTool, now.last);
    // A shared session's link can drop (the login is renewed every few
    // hours, the network goes away): join again after the last event seen.
    let failures = 0;
    for (;;) {
      let why = "the stream ended";
      const began = Date.now();
      try {
        await this.#pump();
      } catch (e) {
        if (e instanceof ApiKeyCredentialError) throw e;
        why = e instanceof Error ? e.message : String(e);
      }
      if (this.#closed) return;
      failures = Date.now() - began > 60_000 ? 1 : failures + 1;
      if (failures > 5) return void this.#events.onLink?.("gone", why);
      this.#events.onLink?.("lost", why);
      await new Promise((r) => setTimeout(r, 2000 * failures));
      if (this.#closed) return;
      const from = lastSeen(this.#query);
      try {
        this.#query = attach(this.#shared, this.#input(), this.#canUseTool, from);
        this.#events.onLink?.("back", "");
      } catch (e) {
        return void this.#events.onLink?.("gone", e instanceof Error ? e.message : String(e));
      }
    }
  }

  /** Connect this session to Remote Control as its worker, if asked to. Without it, the session still runs. */
  async #connectRemote(): Promise<void> {
    const want = this.#remoteOpts;
    if (!want || this.#closed) return;
    try {
      this.#remote = await RemoteWorker.start(
        want.title,
        this.#cwd,
        {
          onPrompt: (msg) => {
            // Another client, signed in as the user: the user's prompt, run here.
            this.#queue.push(msg);
            this.#began = Date.now();
            const content = msg.message.content;
            const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
            const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
            this.#events.onUser?.(text, blocks.filter((b) => b.type === "image").length);
            this.#remote?.state("running");
            this.#wake?.();
          },
          onAnswer: (requestId, result) => {
            const settle = this.#remoteAsks.get(requestId);
            if (!settle) return;
            this.#remoteAsks.delete(requestId);
            settle(result);
          },
          onInterrupt: () => void this.interrupt(),
          onMode: (mode) => {
            void this.setPermissionMode(mode).catch(() => {});
            this.#events.onMode?.(mode);
          },
          onRename: (title) => this.#events.onRename?.(title),
          onLink: (state, why) => this.#events.onRemote?.(state === "gone" ? "off" : state, why),
        },
        want.id,
      );
      this.#events.onRemote?.("on", this.#remote.id);
    } catch (e) {
      this.#events.onRemote?.("off", e instanceof Error ? e.message : String(e));
    }
  }

  /** The start of a turn: who is signed in, and the session's settings. */
  #init(msg: SDKSystemMessage): void {
    if (API_KEY_SOURCES.has(msg.apiKeySource)) {
      this.#query.close();
      throw new ApiKeyCredentialError(
        `Claude Code reports credential source "${msg.apiKeySource}". ` +
          "rm1cc only runs on the subscription login. Remove the API key " +
          "configuration (check `claude` /status) and try again.",
      );
    }
    this.#events.onMode?.(msg.permissionMode);
    // The SDK sends an init message at the start of every turn.
    if (this.#announced) return;
    this.#announced = true;
    this.#events.onReady({
      model: msg.model,
      credential: msg.apiKeySource,
      permissionMode: msg.permissionMode,
      cwd: msg.cwd,
      sessionId: msg.session_id,
      slashCommands: msg.slash_commands ?? [],
      ...(this.#remote ? { remoteId: this.#remote.id } : {}),
    });
  }

  async #pump(): Promise<void> {
    const q = this.#query;
    for await (const msg of q) {
      // With Remote Control, the other clients see everything the session says.
      if (this.#remote) {
        this.#remote.write(msg);
        if (msg.type === "result") this.#remote.state("idle");
      }
      // Joining a shared session replays what it holds. That is history:
      // only the newest state is taken from it, and nothing is shown.
      if (this.#shared !== null && (storedAt(q, msg) ?? Infinity) < this.#since) {
        if (msg.type === "system" && msg.subtype === "init") this.#init(msg);
        continue;
      }
      switch (msg.type) {
        case "system":
          if (msg.subtype === "init") this.#init(msg);
          break;
        case "user": {
          // Only in a shared session: a prompt from another client. (What
          // this client sent comes back too, and tool results are user messages.)
          if (!this.#shared || msg.parent_tool_use_id != null) break;
          if (msg.uuid && this.#mine.delete(msg.uuid)) break;
          const content = msg.message.content;
          const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
          // A call has its result: whoever was asked about it need not answer.
          for (const b of blocks) if (b.type === "tool_result") this.#asking.get(b.tool_use_id)?.abort();
          if (blocks.some((b) => b.type === "tool_result")) break;
          // Claude Code's own notes in the user's voice ("[Request interrupted by user]") are not prompts.
          const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
          if (msg.isSynthetic || text.startsWith("[Request interrupted")) break;
          const images = blocks.filter((b) => b.type === "image").length;
          if (text !== "" || images > 0) {
            this.#began = Date.now();
            this.#events.onUser?.(text, images);
          }
          break;
        }
        case "stream_event": {
          // Top-level assistant text only; subagent output is not shown live.
          if (msg.parent_tool_use_id != null) break;
          const ev = msg.event;
          if (ev.type === "message_start") this.#streaming = ev.message.id;
          if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
            this.#streamed = true;
            if (this.#streaming !== null) remember(this.#streamedIds, this.#streaming);
            this.#events.onText(ev.delta.text);
          }
          break;
        }
        case "assistant":
          if (msg.parent_tool_use_id != null) break;
          if (msg.uuid) {
            if (this.#shown.has(msg.uuid)) break;
            remember(this.#shown, msg.uuid);
          }
          for (const block of msg.message.content) {
            if (block.type === "tool_use") this.#events.onToolUse(block.name, block.input);
            // Text that was never streamed: what a slash command answered
            // with (/context, /cost), which Claude Code writes itself. A
            // reply comes as several messages (thinking, then text) under
            // one id, and a shared session does not keep them in step with
            // the pieces, so the id says whether the text was streamed.
            else if (block.type === "text" && !this.#streamed && !this.#streamedIds.has(msg.message.id)) this.#events.onText(block.text);
          }
          this.#streamed = false;
          break;
        case "result":
          for (const waiting of this.#asking.values()) waiting.abort();
          this.#events.onTurnEnd({
            ok: msg.subtype === "success" && !msg.is_error,
            detail: msg.subtype === "success" ? "" : msg.subtype,
            // A shared session's worker can report no time at all.
            durationMs: msg.duration_ms || (this.#began > 0 ? Date.now() - this.#began : 0),
          });
          break;
      }
    }
  }
}

/** Add to a set that only needs its newest entries. */
function remember(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > 64) set.delete(set.values().next().value as string);
}
