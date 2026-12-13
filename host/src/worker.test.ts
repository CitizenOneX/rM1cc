import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { asPrompt, rememberRemoteId, remoteControlWanted, remoteIdOf } from "./worker.ts";

test("a prompt from another client is the user's; a relayed one says so", () => {
  const typed = { type: "user", uuid: "u1", session_id: "x", parent_tool_use_id: null, message: { role: "user", content: "hello" } } as unknown as SDKMessage;
  assert.deepEqual(asPrompt(typed)?.message.content, "hello");
  assert.equal(asPrompt(typed)?.uuid, "u1");
  const relayed = { ...typed, isSynthetic: true, inbound_origin: "mcp_send_message" } as unknown as SDKMessage;
  assert.match(String(asPrompt(relayed)?.message.content), /^\[Relayed by another Claude session\. The user did not type this\.\]\nhello$/);
  const blocks = { ...typed, inbound_origin: "mcp_send_message", message: { role: "user", content: [{ type: "text", text: "hi" }] } } as unknown as SDKMessage;
  const c = asPrompt(blocks)?.message.content as { type: string; text?: string }[];
  assert.equal(c.length, 2);
  assert.match(c[0]!.text!, /Relayed/);
  assert.equal(asPrompt({ type: "assistant" } as unknown as SDKMessage), null);
});

test("remote ids are remembered per local session, newest kept", () => {
  const f = join(mkdtempSync(join(tmpdir(), "rm1cc-")), "remote-ids");
  assert.equal(remoteIdOf("a", f), undefined);
  rememberRemoteId("a", "cse_1", f);
  rememberRemoteId("b", "cse_2", f);
  rememberRemoteId("a", "cse_3", f);
  assert.equal(remoteIdOf("a", f), "cse_3");
  assert.equal(remoteIdOf("b", f), "cse_2");
  writeFileSync(f, "c bad/id\n");
  assert.equal(remoteIdOf("c", f), undefined);
});

test("Remote Control follows Claude Code's own setting", () => {
  const dir = mkdtempSync(join(tmpdir(), "rm1cc-"));
  const f = join(dir, "settings.json");
  assert.equal(remoteControlWanted(f), false); // no file
  writeFileSync(f, JSON.stringify({ remoteControlAtStartup: true }));
  assert.equal(remoteControlWanted(f), true);
  writeFileSync(f, JSON.stringify({ remoteControlAtStartup: true, disableRemoteControl: true }));
  assert.equal(remoteControlWanted(f), false);
  writeFileSync(f, "{ not json");
  assert.equal(remoteControlWanted(f), false);
});
