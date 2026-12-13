import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { ago, place, sessionLabel, tail, tilde } from "./sessions.ts";

test("session labels fit the key and keep the end of the folder", () => {
  const now = 1_000_000_000_000;
  assert.equal(ago(now - 5 * 60_000, now), "5m");
  assert.equal(ago(now - 3 * 3_600_000, now), "3h");
  assert.equal(ago(now - 4 * 86_400_000, now), "4d");
  assert.equal(tail("/a/b/c", 10), "/a/b/c");
  assert.equal(tail("/Volumes/Projects/webapp/main", 12), "…webapp/main");
  assert.equal(tilde(`${homedir()}/code`), "~/code");
  const label = sessionLabel({ summary: "Fix the  flaky\nreconnect test in the tablet link", cwd: "/Volumes/Projects/webapp/main", lastModified: now - 7_200_000 }, 46, now);
  assert.equal(label, "Fix the flaky reconnect test in t…  webapp  2h");
  assert.equal([...label].length, 46);
  assert.equal(place("/Volumes/Projects/webapp/fix-thing"), "fix-thing");
  assert.equal(sessionLabel({ summary: "Hi", cwd: "/a/scratchpad", lastModified: now - 60_000 }, 30, now), "Hi              scratchpad  1m");
});
