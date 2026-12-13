import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sharedSessions } from "./shared.ts";

test("only sessions that are running with Remote Control connected can be shared", () => {
  const dir = mkdtempSync(join(tmpdir(), "rm1cc-shared-"));
  const record = (name: string, r: unknown) => writeFileSync(join(dir, name), typeof r === "string" ? r : JSON.stringify(r));
  record("1.json", { pid: 1, sessionId: "a", bridgeSessionId: "session_01A" });
  record("2.json", { pid: 2, sessionId: "b", bridgeSessionId: "session_01B" }); // its process has gone
  record("3.json", { pid: 3, sessionId: "c" }); // Remote Control is off
  record("4.json", { pid: 4, sessionId: "d", bridgeSessionId: "../../etc" }); // not an id
  record("5.json", "{ half written");
  record("1.key", "not a record");
  const found = sharedSessions(dir, (pid) => pid !== 2);
  assert.deepEqual([...found], [["a", "session_01A"]]);
  assert.equal(sharedSessions(join(dir, "missing")).size, 0);
});
