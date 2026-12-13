// Connection to the tablet renderer: runs it over ssh and speaks the wire
// protocol on that channel's stdin/stdout.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { FrameDecoder, PROTO_VERSION, encodeFrame } from "./proto.ts";
import type { HostMsg, TabletMsg } from "./proto.ts";

/** RM1CC_TRACE=1 prints every message in both directions. */
const trace = process.env.RM1CC_TRACE === "1";

export type TabletHello = Extract<TabletMsg, { t: "hello" }>;

type Events = {
  message: [TabletMsg];
  /** The connection ended; `reason` is for the log. */
  close: [string];
};

export class Tablet extends EventEmitter<Events> {
  #child: ChildProcess;
  #stderr = "";

  /** `sshHost` is an ssh config alias; key auth must already work for it. */
  constructor(sshHost = process.env.RM1CC_HOST ?? "rm1") {
    super();
    this.#child = spawn("ssh", ["-o", "BatchMode=yes", sshHost, "/home/root/rm1cc/launch", "rm1cc"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const decoder = new FrameDecoder();
    this.#child.stdout!.on("data", (chunk: Buffer) => {
      try {
        for (const msg of decoder.push(chunk)) {
          if (trace) console.error(`[tablet >] ${JSON.stringify(msg).slice(0, 200)}`);
          this.emit("message", msg);
        }
      } catch (e) {
        this.#child.kill();
        this.emit("close", String(e));
      }
    });
    this.#child.stderr!.on("data", (chunk: Buffer) => {
      this.#stderr += chunk.toString("utf8");
    });
    this.#child.on("exit", (code) => {
      // systemd prints a harmless "changed on disk" warning for xochitl.
      const notes = this.#stderr
        .split("\n")
        .filter((l) => l.trim() !== "" && !l.startsWith("Warning: The unit file"))
        .join("; ");
      this.emit("close", `ssh exited with ${code}${notes ? `: ${notes}` : ""}`);
    });
    this.send({ t: "hello", proto: PROTO_VERSION });
  }

  send(msg: HostMsg): void {
    if (trace) console.error(`[tablet <] ${JSON.stringify(msg).slice(0, 200)}`);
    if (this.#child.stdin!.writable) this.#child.stdin!.write(encodeFrame(msg));
  }

  /** Resolve with the tablet's hello, or reject if the link dies first. */
  hello(): Promise<TabletHello> {
    return new Promise((resolve, reject) => {
      const onMsg = (m: TabletMsg) => {
        if (m.t !== "hello") return;
        this.off("message", onMsg);
        this.off("close", onClose);
        if (m.proto !== PROTO_VERSION) reject(new Error(`tablet speaks protocol ${m.proto}, host ${PROTO_VERSION}`));
        else resolve(m);
      };
      const onClose = (why: string) => reject(new Error(why));
      this.on("message", onMsg);
      this.once("close", onClose);
    });
  }

  /** Ask the renderer to exit; xochitl comes back on the tablet. */
  close(): void {
    this.send({ t: "bye" });
    this.#child.stdin!.end();
  }
}
