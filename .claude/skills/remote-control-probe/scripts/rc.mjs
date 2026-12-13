#!/usr/bin/env node
// Look at a Remote Control session from outside, as claude.ai does.
//
//   rc.mjs kinds <id> [count]            the newest stored events: kinds, sources, times. No text.
//   rc.mjs watch <id> [--web] [--ms N] [prompt ...]
//                                        join after the newest event, send the prompts one
//                                        turn at a time, print each event as it arrives.
//                                        --web: send prompts shaped like the web client's.
//                                        Prints the start of each text: test sessions only.
//   rc.mjs archive <id>                  archive the session (a test session being cleaned up)
//
// <id> is the session's id on claude.ai (session_...).
// The Claude Code login is read from the Keychain for this process only.
// It is never printed or written anywhere; keep it that way.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const API = "https://api.anthropic.com";
const [cmd, id, ...rest] = process.argv.slice(2);
if (!["kinds", "watch", "archive"].includes(cmd) || !/^[A-Za-z0-9_-]+$/.test(id ?? "")) {
  console.error("usage: rc.mjs kinds|watch|archive <session id> ...  (see the top of this file)");
  process.exit(2);
}

function headers() {
  const raw = execFileSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const token = JSON.parse(raw).claudeAiOauth?.accessToken;
  if (!token) throw new Error("no Claude Code login in the Keychain");
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "anthropic-version": "2023-06-01", "anthropic-client-platform": "cli" };
}

async function stored(limit) {
  const r = await fetch(`${API}/v1/code/sessions/${id}/events?limit=${limit}`, { headers: headers() });
  if (!r.ok) throw new Error(`events: HTTP ${r.status}`);
  return ((await r.json()).data ?? []).reverse(); // the service answers newest first
}

/** What a message is, without what it says. */
function kind(p) {
  const c = p.message?.content;
  const blocks = Array.isArray(c) ? c.map((b) => b.type + (typeof b.text === "string" ? `(${b.text.length})` : "")).join("+") : c === undefined ? "" : typeof c;
  return [p.type, p.subtype, p.event?.type, p.event?.delta?.type, blocks, p.message?.id ? `msg=${p.message.id.slice(-6)}` : "", p.parent_tool_use_id ? "subagent" : "", p.client_platform ? `from=${p.client_platform}` : ""].filter(Boolean).join(" ");
}

if (cmd === "kinds") {
  for (const e of await stored(Number(rest[0] ?? 40))) console.log(String(e.sequence_num).padStart(6), (e.created_at ?? "").slice(11, 23), (e.source ?? "").padEnd(6), kind(e.payload ?? {}));
}

if (cmd === "archive") {
  const r = await fetch(`${API}/v1/code/sessions/${id}/archive`, { method: "POST", headers: headers(), body: "{}" });
  console.log(r.ok ? "archived" : `archive: HTTP ${r.status}`);
  process.exit(r.ok ? 0 : 1);
}

if (cmd === "watch") {
  const web = rest.includes("--web");
  const msAt = rest.indexOf("--ms");
  const ms = msAt >= 0 ? Number(rest[msAt + 1]) : 60000;
  const prompts = rest.filter((a, i) => a !== "--web" && a !== "--ms" && i !== msAt + 1);
  const host = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../host");
  const sdk = await import(pathToFileURL(resolve(host, "node_modules/@anthropic-ai/claude-agent-sdk/browser-sdk.js")).href).catch(() => {
    console.error(`the host's packages are not installed: run npm ci in ${host}`);
    process.exit(1);
  });
  const last = Number((await stored(1))[0]?.sequence_num ?? 0);
  const t0 = Date.now();
  const log = (...a) => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);
  let turnOver = () => {};
  async function* input() {
    for (const p of prompts) {
      await new Promise((r) => setTimeout(r, 2000));
      log(">> sending:", p);
      const turn = new Promise((r) => (turnOver = r));
      yield { type: "user", message: { role: "user", content: p }, ...(web ? {} : { parent_tool_use_id: null, session_id: id }) };
      await turn;
    }
    await new Promise(() => {}); // stay attached until the time is up
  }
  const base = `${API}/v1/code/sessions/${id}`;
  const q = sdk.query({
    prompt: input(),
    sse: { streamUrl: `${base}/events/stream`, sendUrl: `${base}/events`, sessionId: id, headers: headers(), ...(last > 0 ? { fromSequenceNum: last } : {}) },
    // Never answers: a watcher must not decide for the user. Another client answers.
    canUseTool: (name, _input, o) => {
      log("PERMISSION asked:", name, "(not answered here)");
      return new Promise((_, reject) => o.signal.addEventListener("abort", () => reject(new Error("withdrawn"))));
    },
  });
  setTimeout(() => { log(`done after ${ms} ms`); process.exit(0); }, ms);
  for await (const m of q) {
    const ev = sdk.getCcrEvent(q, m);
    const text = m.type === "stream_event" ? m.event?.delta?.text : Array.isArray(m.message?.content) ? m.message.content.find((b) => b.type === "text")?.text : typeof m.message?.content === "string" ? m.message.content : undefined;
    log(`#${ev?.sequence_num ?? "-"}`.padEnd(6), kind(m), text ? JSON.stringify(text.slice(0, 30)) : "");
    if (m.type === "result") turnOver();
  }
}
