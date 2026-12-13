import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { ago, place, repoPlace, tail, tilde } from "./sessions.ts";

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
