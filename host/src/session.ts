// One long-lived Claude Agent SDK session, signed in with the Claude Code
// login on this machine (subscription), never an API key.
//
// The front end (console now, tablet later) supplies user messages and
// answers permission requests; this module turns the SDK's message stream
// into a small set of events.

import { query } from "@anthropic-ai/claude-agent-sdk";
import type {
  ApiKeySource,
  CanUseTool,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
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
  onReady(info: { model: string; credential: string; permissionMode: string; cwd: string; sessionId: string; slashCommands: string[] }): void;
  /** A piece of assistant text as it is generated. */
  onText(delta: string): void;
  /** Claude started a tool call (before any permission decision). */
  onToolUse(name: string, input: unknown): void;
  /** The turn finished. */
  onTurnEnd(info: { ok: boolean; detail: string; durationMs: number }): void;
  /** Ask the user about a tool call or an AskUserQuestion. */
  requestPermission(req: PermissionRequest): Promise<PermissionResult>;
};

export class ApiKeyCredentialError extends Error {}

/** What Claude needs to know about where its words end up. */
const SURFACE_NOTE = `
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
  events: SessionEvents;
};

export class Session {
  #queue: SDKUserMessage[] = [];
  #wake: (() => void) | null = null;
  #closed = false;
  #query: Query;
  #events: SessionEvents;
  #announced = false;

  constructor(opts: SessionOptions) {
    this.#events = opts.events;

    const env: Record<string, string | undefined> = { ...process.env };
    for (const name of STRIPPED_ENV) delete env[name];
    // When the daemon is not started from a shell (launchd, `env -i`), SHLVL
    // is unset. bash then takes the Bash tool's socket stdin to mean "started
    // by a remote-shell daemon" and sources ~/.bashrc before every command,
    // so a `cd` in there silently moves each command out of `cwd`. Any
    // SHLVL >= 1 turns that rule off.
    if (!(Number(env.SHLVL) >= 1)) env.SHLVL = "1";

    const canUseTool: CanUseTool = (toolName, input, o) =>
      this.#events.requestPermission({
        toolName,
        input,
        alwaysRules: o.suppressAlwaysAllowRule ? [] : (o.suggestions ?? []),
        signal: o.signal,
      });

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
    this.#queue.push({
      type: "user",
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
    this.#wake?.();
  }

  interrupt(): Promise<unknown> {
    return this.#query.interrupt();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.#query.setPermissionMode(mode);
  }

  /** End the input stream; the session finishes its current turn and exits. */
  close(): void {
    this.#closed = true;
    this.#wake?.();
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

  /** Pump the SDK's message stream until the session ends. */
  async run(): Promise<void> {
    for await (const msg of this.#query) {
      switch (msg.type) {
        case "system":
          if (msg.subtype === "init") {
            if (API_KEY_SOURCES.has(msg.apiKeySource)) {
              this.#query.close();
              throw new ApiKeyCredentialError(
                `Claude Code reports credential source "${msg.apiKeySource}". ` +
                  "rm1cc only runs on the subscription login. Remove the API key " +
                  "configuration (check `claude` /status) and try again.",
              );
            }
            // The SDK sends an init message at the start of every turn.
            if (this.#announced) break;
            this.#announced = true;
            this.#events.onReady({
              model: msg.model,
              credential: msg.apiKeySource,
              permissionMode: msg.permissionMode,
              cwd: msg.cwd,
              sessionId: msg.session_id,
              slashCommands: msg.slash_commands ?? [],
            });
          }
          break;
        case "stream_event": {
          // Top-level assistant text only; subagent output is not shown live.
          if (msg.parent_tool_use_id !== null) break;
          const ev = msg.event;
          if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
            this.#streamed = true;
            this.#events.onText(ev.delta.text);
          }
          break;
        }
        case "assistant":
          if (msg.parent_tool_use_id !== null) break;
          for (const block of msg.message.content) {
            if (block.type === "tool_use") this.#events.onToolUse(block.name, block.input);
            // Text that was never streamed: what a slash command answered
            // with (/context, /cost), which Claude Code writes itself.
            else if (block.type === "text" && !this.#streamed) this.#events.onText(block.text);
          }
          this.#streamed = false;
          break;
        case "result":
          this.#events.onTurnEnd({
            ok: msg.subtype === "success" && !msg.is_error,
            detail: msg.subtype === "success" ? "" : msg.subtype,
            durationMs: msg.duration_ms,
          });
          break;
      }
    }
  }
}
