---
name: sdk-messages
description: How Claude Agent SDK messages arrive in this host and what each must turn into - streamed pieces against whole messages, tool calls, permission requests, slash commands, turn ends - with the traps already hit. Use when changing host/src/session.ts or console.ts, when a reply shows twice, not at all or out of order, when adding handling for a new message kind, or after an SDK update.
---

# Agent SDK messages in the host

`host/src/session.ts` turns the SDK's message stream into a few events
(`onText`, `onToolUse`, `onTurnEnd`, `requestPermission`, ...) and
`host/src/console.ts` draws them. Almost every display bug so far came from
a wrong guess about what arrives and in what order. Do not guess: look.

## Look first

- **Types:** `host/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`
  (`SDKMessage` and its members, `Options`, `CanUseTool`, `Query`). Read the
  installed version; do not rely on memory of the SDK.
- **A real stream:** run the host in a terminal, no tablet needed:

  ```sh
  cd host && env -u ANTHROPIC_API_KEY node src/console.ts <scratch folder>
  ```

  To see raw messages, add a temporary `console.error(msg.type, ...)` at
  the top of the loop in `#pump()` and remove it afterwards. Each prompt
  uses the user's plan, so keep them tiny, and say which test sessions were
  left behind.

## What arrives, in order

One turn of a session the host runs itself (`includePartialMessages: true`):

1. `system` / `init`, at the start of **every** turn: model, permission
   mode, `slash_commands`, `apiKeySource`.
2. `stream_event`s for each model reply: `message_start` (carries
   `message.id`), `content_block_delta`s (`text_delta`, thinking deltas),
   `message_stop`.
3. `assistant` messages: **one per content block**, not one per reply. A
   reply with thinking, text and a tool call is three `assistant` messages
   with the same `message.id` and different `uuid`s.
4. `user` messages carrying `tool_result` blocks, after each tool call.
5. `result`: the turn is over (`subtype`, `is_error`, `duration_ms`).

## Traps already hit

- **Text shown twice.** Text arrives as deltas and again inside the
  `assistant` message. Whether it was streamed is tracked **per
  `message.id`**, not with one flag: the thinking `assistant` message can
  arrive after the text deltas and would clear a single flag.
- **Text never shown.** What a slash command prints (`/context`, `/cost`)
  is an `assistant` message with no deltas at all. Text in an `assistant`
  message whose id was never streamed must be shown.
- **`parent_tool_use_id`** is set on a subagent's messages, which are not
  shown live. On top-level messages it is `null` **or missing**: test with
  `!= null`, never `!== null`.
- **Not every `user` message is a prompt.** Tool results are `user`
  messages; so are Claude Code's own notes (`isSynthetic`, or text starting
  `[Request interrupted`).
- **Slash commands.** `slash_commands` in `init` lists what the session
  accepts; `/cost` works but is not listed (`UNLISTED` in `console.ts`).
  They are sent as ordinary prompts and work before the first turn.
- **Permission requests** come through `canUseTool(toolName, input, o)`.
  `o.toolUseID` names the call, `o.signal` aborts when the request is
  withdrawn, `o.suggestions` are the "always allow" rules on offer (none
  when `o.suppressAlwaysAllowRule`). The promise may stay pending as long
  as the user takes.
- **Credentials.** `init.apiKeySource` must say no API key is in use. The
  host strips `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from the
  environment and refuses to go on otherwise; keep both.
- **Started by launchd**, `SHLVL` is unset and bash then sources
  `~/.bashrc` before each Bash tool call, which can move it out of `cwd`.
  The host sets `SHLVL=1`; keep that.
- **`duration_ms` can be 0** in a shared session; the host then times the
  turn itself.

## A shared (Remote Control) session differs

There the host is a client and another process runs the turns
(`host/src/shared.ts`; see the `remote-control-probe` skill):

- Whole messages and deltas travel separately. Whole messages can come
  late and several at once (thinking, text and result together).
- Prompts from other clients arrive as `user` messages; the host's own
  come back too and are skipped by `uuid`.
- The same message can be delivered twice after a reconnect: shown once,
  by `uuid`.
- Nothing announces that another client answered a permission request. The
  tool's result arriving is the sign.
- The system prompt note about the tablet (`SURFACE_NOTE`) is not applied.

## When changing this code

- Add a case to `#pump()` for a new message kind; let unknown kinds fall
  through silently, as the SDK adds kinds between versions.
- Check both kinds of session: a local one from the console, and a shared
  one with `--join=<id>` on a test session.
- `npx tsc --noEmit && node --test` in `host/`. After an SDK update, run a
  prompt that thinks, one that calls a tool needing permission, and
  `/context`.
