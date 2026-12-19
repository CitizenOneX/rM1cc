import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { ago, kebab, namePrefix, pastOf, place, topicWords, repoPlace, tail, tilde } from "./sessions.ts";

test("ages, folder tails and project names", () => {
  const now = 1_000_000_000_000;
  assert.equal(ago(now - 5 * 60_000, now), "5m");
  assert.equal(ago(now - 3 * 3_600_000, now), "3h");
  assert.equal(ago(now - 4 * 86_400_000, now), "4d");
  assert.equal(tail("/a/b/c", 10), "/a/b/c");
  assert.equal(tail("/Volumes/Projects/webapp/main", 12), "…webapp/main");
  assert.equal(tilde(`${homedir()}/code`), "~/code");
  assert.equal(repoPlace("/p/webapp/.bare", "/p/webapp/main"), "webapp");
  assert.equal(repoPlace("/p/webapp/.bare", "/p/webapp/fix-thing"), "webapp / fix-thing");
  assert.equal(repoPlace("/p/webapp/.bare", "/p/webapp/.bare/.claude/worktrees/bridge-x"), "webapp / bridge-x");
  assert.equal(repoPlace("/p/tool/.git", "/p/tool"), "tool");
  assert.equal(repoPlace("/p/rM1cc/main/.git", "/p/rM1cc/main"), "rM1cc");
  assert.equal(repoPlace("/p/rM1cc/main/.git", "/p/rM1cc/m12-remote"), "rM1cc / m12-remote");
  assert.equal(repoPlace("/srv/thing.git", "/work/thing-wt"), "thing / thing-wt");
  assert.equal(place("/nonexistent/folder/name"), "name");
});

test("session names: hyphenated lower case, with a machine and repository prefix", () => {
  assert.equal(kebab("Sine and cosine plot!"), "sine-and-cosine-plot");
  assert.equal(kebab("  Fix the  Login_flow (again) ", 3), "fix-the-login");
  assert.equal(kebab("mini-rm1cc-new feature"), "mini-rm1cc-new-feature");
  assert.equal(kebab("—"), "");
  assert.equal(topicWords("Why the sky is blue"), "why-sky-blue");
  assert.equal(topicWords("To be or not to be, that is it"), "not");
  assert.equal(topicWords("The"), "the");
  assert.match(namePrefix("/nonexistent/some-repo"), /^[a-z0-9-]+-some-repo-$/);
});

test("folders for a new session: pinned, then Remote Control servers, then recent; no internal worktrees", async () => {
  const { folderList, internal } = await import("./sessions.ts");
  assert.equal(internal("/p/webapp/.bare/.claude/worktrees/agent-1"), true);
  assert.equal(internal("/p/webapp/main"), false);
  const got = folderList(
    ["/p/pinned"],
    ["/p/rc-b", "/p/rc-a"],
    ["/p/recent", "/p/rc-a", "/p/x/.claude/worktrees/w", "/p/gone"],
    (p) => p !== "/p/gone",
  );
  assert.deepEqual(got, ["/p/pinned", "/p/rc-a", "/p/rc-b", "/p/recent"]);
});

test("stored messages become the conversation: prompts and replies, no tool traffic", () => {
  const past = pastOf([
    { type: "system" },
    { type: "user", message: { role: "user", content: "first question" } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "part one" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "part two" }] } },
    { type: "assistant", parent_tool_use_id: "t", message: { content: [{ type: "text", text: "a subagent" }] } },
    { type: "user", isSynthetic: true, message: { content: "a note from the harness" } },
    { type: "user", message: { content: "<system-reminder>x</system-reminder>" } },
    { type: "result" },
    { type: "user", message: { role: "user", content: "second question" } },
  ]);
  assert.deepEqual(
    past.map((p) => [p.role, p.text]),
    [
      ["user", "first question"],
      ["assistant", "part one\n\npart two"],
      ["user", "second question"],
    ],
  );
  assert.equal(pastOf(Array.from({ length: 50 }, (_, i) => ({ type: "user", message: { content: `q${i}` } })), 30).length, 30);
});
