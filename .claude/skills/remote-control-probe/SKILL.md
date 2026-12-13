---
name: remote-control-probe
description: Investigate or change how the host joins a Remote Control session as a client (host/src/shared.ts, "shared" sessions) - start a throwaway session, watch its live events in order, list what is stored, send prompts as another client would, clean up. Use when a shared session shows something wrong (doubled, missing or misordered output, stale permission prompts, failed joins), when Claude Code updates and joining breaks, or before adding shared-session features.
---

# Probing a Remote Control session

A session with Remote Control connected is a numbered stream of events
kept by Anthropic. A **worker** (a `claude` process on the Mac) runs the
turns; **clients** (claude.ai, the phone, this host) read the stream and
post to it. `host/src/shared.ts` makes the host a client. See "Shared
sessions" in `docs/internals.md`.

**None of this is a documented interface.** What is written here was
learned by looking, and an update can change it. When something stops
working, look again before reasoning from this page.

`RC` below is `.claude/skills/remote-control-probe/scripts/rc.mjs`. It
needs the host's packages (`npm ci` in `host/`).

## Rules

- **The login token.** The script reads the Claude Code login from the
  Keychain, as the host does. Ask the user before the first use in a
  session. Never print it, log it, write it to a file or pass it on a
  command line.
- **The user's own sessions are theirs.** Many are usually live. Send
  prompts, answer permission requests and archive **only in a test session
  you started**. In one of theirs, `rc.mjs kinds` (no text) is the limit
  unless they ask for more, and say afterwards what you read.
- **Do not try to pass as one of Claude's apps.** The service classes each
  event's sender (`sender_class`: `person_app`, `person_relayed`, ...) from
  the app that sent it and, where enforced, a device signature. When the
  host joins as a client, its prompts are not a person's, so the worker
  presents them as "another Claude session". Do not set `client_platform`,
  headers or anything else to values the apps use to change that. Where
  the host is the worker (`host/src/worker.ts`) the user decided that every
  client signed in as them counts as them.

## A test session

```sh
S=<scratchpad dir>
D=/Volumes/Projects/Personal/rM1cc/rc-probe-$(date +%s)   # beside the worktrees: a trusted place
mkdir -p $D && cd $D
(env -u ANTHROPIC_API_KEY nohup claude remote-control > $S/rc.log 2>&1 & echo $! > $S/rc.pid)
sleep 12; ID=$(grep -o 'session_[A-Za-z0-9]*' $S/rc.log | head -1); echo $ID
```

- `claude remote-control` refuses a folder that is not trusted (the
  scratchpad is not) and one already being served. A new folder next to
  the worktrees works.
- **Use a new folder each time.** Starting again in a used folder
  reattaches the old, archived session and fails.
- A session started from inside a Claude session does not show on the
  host's start list. Join it by id: `node src/console.ts --join=$ID`.

Clean up every time, and check the folder is gone:

```sh
kill $(cat $S/rc.pid); sleep 5
node $RC archive $ID
rm -rf $D
```

Its transcript stays under `~/.claude/projects/`; tell the user.

## Looking

```sh
node $RC kinds $ID 40        # stored events, oldest first: number, time, source, kind. No text.
node $RC watch $ID --ms 30000 "Reply with the single word alpha."
node $RC watch $ID --web "..."   # prompt shaped as the web client sends it
```

`watch` joins after the newest event and prints every event as it
arrives, with its sequence number (`#-` for one that is only sent live and
never stored). It never answers a permission request. Run it beside the
host (`node src/console.ts --join=$ID` in `host/`, fed from a fifo as in
the `tablet-check` skill) to play the part of "another client".

To compare what the host did with what arrived: `watch` output for the
order, `kinds` for the stored times, the host's log for what was shown.

## What has been learned

- **Endpoints**, on `api.anthropic.com`, with `Authorization: Bearer`,
  `anthropic-version: 2023-06-01`, `anthropic-client-platform: cli`:
  `GET /v1/code/sessions/{id}`; `GET .../events?limit=N` (**newest
  first**); `GET .../events/stream` and `POST .../events` (used through
  the SDK's `@anthropic-ai/claude-agent-sdk/browser` `query({sse})`);
  `POST .../archive`.
- **Which sessions can be joined:** `~/.claude/sessions/<pid>.json` holds
  `sessionId` (local) and `bridgeSessionId` (the claude.ai id) for each
  running process.
- **Join after the newest event.** From the start, the whole history is
  replayed, and answered permission requests ask again.
- **Two channels.** Stored events (numbered) and live-only ones
  (`stream_event` deltas) are not kept in step. The worker can upload the
  thinking message, the text message and the result in one batch after all
  the deltas. Track streamed text by `message.id`.
- **Shapes differ by client.** The web and phone send `user` events with
  no `parent_tool_use_id` or `session_id` at all. A test client that sets
  them hides bugs: use `--web`.
- **Own prompts come back.** Stamp a `uuid` on each and skip the echo.
- **A permission request answered elsewhere** is not withdrawn by the
  SDK. The tool's `tool_result` arriving, or the turn's `result`, is the
  sign.
- **`init` arrives at the start of every turn** and says the session's
  current permission mode and model. Take the newest on joining.
- **The token lasts a few hours.** Claude Code renews it; read it again
  for each connection rather than keeping it.
- The SDK prints `[BrowserSSETransport] Dropping control_request from
  source=client` when it sees other clients' requests. Harmless.

## Cloud sessions

The same stream, with the worker in a container at Anthropic
(`environment_kind: "anthropic_cloud"`; Remote Control ones are `bridge`).

- `GET /v1/code/sessions?limit=N` lists both kinds, with `status`, `title`,
  `last_event_at`, `environment_id`.
- `GET /v1/environment_providers?limit=100` lists environments; the cloud
  one has `kind: "anthropic_cloud"`.
- `POST /v1/code/sessions` with `{title, environment_id, config: {sources:
  [], outcomes: [], append_system_prompt}}` starts one; the answer holds
  `session.id` (`cse_...`), which `rc.mjs` and `--join=` accept. It is
  ready in a few seconds. `append_system_prompt` does reach Claude.
- **Renaming:** `PATCH /v1/sessions/session_<same suffix as the cse_ id>`
  with `{title}` and the header `anthropic-beta: ccr-byoc-2025-07-29`.
  Without the header it is 405; `/v1/code/sessions/{id}` takes no PATCH.
  The SDK client's `renameSession()` control request is answered "ok" by
  the worker and changes nothing the service shows.
- A session idle for some minutes answers a new prompt without anything
  special.
- It ran a Bash command without asking, whatever `permission_mode` was
  sent. Not looked into.
- A test cloud session is the user's plan usage and shows on their
  claude.ai list: ask first, keep prompts tiny, archive it after.

## The host as worker

`@anthropic-ai/claude-agent-sdk/bridge` (alpha): `createCodeSession(api,
token, title, timeout, tags, git, cwd)` makes a Remote Control session,
`fetchRemoteCredentials(id, ...)` registers as its worker (no trusted-device
token was needed on this account), `attachBridgeSession({...})` connects.
`onInboundMessage` gets prompts with the sender class already stripped.
Test it from the console: start the host in a scratch folder with
`remoteControlAtStartup` on, read the `[remote control: ...]` line, then
`rc.mjs watch <cse id> --web "..."`. `watch` never answers permission
requests; to test a client answering, write a small client whose
`canUseTool` allows. Archive the session afterwards (`rc.mjs archive`).

## Not yet tried

Drawings and images into a shared session; AskUserQuestion; `/rename`;
rejoining after the tablet sleeps or the token is renewed; whether the
missing `client_platform` is why the worker sometimes treats a tablet
prompt as coming "from another session".
