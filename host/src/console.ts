// M2: a plain console front end for the session, to prove the SDK loop,
// subscription auth and permission callback before the tablet is involved.
//
//   node src/console.ts [working-directory]
//
// Type a prompt and press Enter. During a permission prompt, answer 1/2/3.
// Commands: /mode <default|acceptEdits|plan>, /stop (interrupt), /quit or /exit.
// Ctrl+C interrupts a running turn; when idle, or pressed twice, it quits.

import * as readline from "node:readline";
import { resolve } from "node:path";
import type { PermissionMode, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { ApiKeyCredentialError, Session } from "./session.ts";
import type { PermissionRequest } from "./session.ts";

const cwd = resolve(process.argv[2] ?? process.cwd());
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

/** When set, the next input line answers a question instead of going to Claude. */
let pendingAnswer: ((line: string) => void) | null = null;
const ask = (q: string) =>
  new Promise<string>((res) => {
    process.stdout.write(q);
    pendingAnswer = res;
  });

let midLine = false;
const say = (line: string) => {
  if (midLine) process.stdout.write("\n");
  midLine = false;
  console.log(line);
};

function summarise(toolName: string, input: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  switch (toolName) {
    case "Bash":
      return `$ ${s(input.command)}${input.description ? `\n  (${s(input.description)})` : ""}`;
    case "Write":
    case "Edit":
    case "Read":
      return s(input.file_path);
    case "WebFetch":
      return s(input.url);
    default:
      return JSON.stringify(input, null, 2).slice(0, 600);
  }
}

type Question = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
};

async function answerQuestions(req: PermissionRequest): Promise<PermissionResult> {
  const questions = (req.input.questions ?? []) as Question[];
  const answers: Record<string, string> = {};
  for (const q of questions) {
    say(`\n? ${q.question}`);
    q.options.forEach((o, i) => say(`  ${i + 1}. ${o.label}${o.description ? ` - ${o.description}` : ""}`));
    const line = (await ask(q.multiSelect ? "numbers (comma separated) or text> " : "number or text> ")).trim();
    const picks = line
      .split(",")
      .map((t) => q.options[Number.parseInt(t.trim(), 10) - 1]?.label)
      .filter((l): l is string => l !== undefined);
    answers[q.question] = picks.length > 0 ? picks.join(", ") : line;
  }
  return { behavior: "allow", updatedInput: { questions, answers } };
}

async function requestPermission(req: PermissionRequest): Promise<PermissionResult> {
  if (req.toolName === "AskUserQuestion") return answerQuestions(req);

  say(`\n--- permission: ${req.toolName} ---\n${summarise(req.toolName, req.input)}`);
  const canAlways = req.alwaysRules.length > 0;
  say(`  1. Allow once${canAlways ? "\n  2. Always allow" : ""}\n  3. Deny`);

  const aborted = new Promise<null>((res) => req.signal.addEventListener("abort", () => res(null), { once: true }));
  const line = await Promise.race([ask("1/2/3> "), aborted]);
  if (line === null) {
    pendingAnswer = null;
    say("(request withdrawn)");
    return { behavior: "deny", message: "Request was cancelled." };
  }
  const choice = line.trim();
  if (choice === "1") return { behavior: "allow" };
  if (choice === "2" && canAlways) return { behavior: "allow", updatedPermissions: req.alwaysRules };
  // Anything that is not 1 or 2 denies; extra text becomes the note Claude sees.
  const note = choice.replace(/^3\s*/, "");
  return { behavior: "deny", message: note || "The user denied this action." };
}

let busy = false;
const session = new Session({
  cwd,
  events: {
    onReady: (i) => say(`[ready] model=${i.model} credential=${i.credential} mode=${i.permissionMode} cwd=${i.cwd}`),
    onText: (delta) => {
      process.stdout.write(delta);
      midLine = !delta.endsWith("\n");
    },
    onToolUse: (name, input) => say(`[tool] ${name} ${summarise(name, input as Record<string, unknown>).split("\n")[0]}`),
    onTurnEnd: (i) => {
      busy = false;
      say(`[turn ${i.ok ? "done" : `ended: ${i.detail}`} in ${(i.durationMs / 1000).toFixed(1)}s]`);
    },
    requestPermission,
  },
});

rl.on("line", (line) => {
  if (pendingAnswer) {
    const answer = pendingAnswer;
    pendingAnswer = null;
    answer(line);
    return;
  }
  const text = line.trim();
  if (text === "") return;
  if (text === "/quit" || text === "/exit") return void session.close();
  if (text === "/stop") return void session.interrupt();
  if (text.startsWith("/mode ")) {
    const mode = text.slice(6).trim() as PermissionMode;
    return void session.setPermissionMode(mode).then(
      () => say(`[mode ${mode}]`),
      (e) => say(`[mode change failed: ${e}]`),
    );
  }
  if (text.startsWith("/")) return say(`[unknown command ${text.split(" ")[0]}; commands: /mode /stop /quit]`);
  busy = true;
  session.send(text);
});
// Ctrl+C: interrupt a running turn; when idle (or pressed twice), quit.
let lastSigint = 0;
rl.on("SIGINT", () => {
  const now = Date.now();
  if (!busy || now - lastSigint < 2000) return void session.close();
  lastSigint = now;
  say("[interrupting; Ctrl+C again to quit]");
  void session.interrupt();
});
rl.on("close", () => session.close());

say(`rm1cc console. cwd=${cwd}. Type a prompt; /quit or Ctrl+C to exit.`);
try {
  await session.run();
} catch (e) {
  if (e instanceof ApiKeyCredentialError) {
    say(`\nRefusing to run: ${e.message}`);
    process.exitCode = 2;
  } else {
    throw e;
  }
} finally {
  rl.close();
}
