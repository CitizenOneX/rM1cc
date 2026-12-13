// Connection to the tablet renderer: runs it over ssh and speaks the wire
// protocol on that channel's stdin/stdout. If the link drops (cable
// pulled, tablet rebooted) it keeps trying to get it back; the renderer
// starts afresh each time and says hello, at which point everything is
// drawn again.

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
  /** The link dropped and is being retried; `reason` is for the log. */
  down: [string];
  /** The connection ended for good (asked to, or given up); `reason` is for the log. */
  close: [string];
};

/** ssh's own exit status for "could not connect". */
const SSH_UNREACHABLE = 255;
/** A renderer that ends without ever saying hello, this many times running, is not retried. */
const MAX_QUICK_FAILURES = 3;

export class Tablet extends EventEmitter<Events> {
  #host: string;
  #child: ChildProcess | null = null;
  #wanted = true;
  #retry: NodeJS.Timeout | null = null;
  #delay = 3000;
  #quickFailures = 0;
  #announcedDown = false;

  /** `sshHost` is an ssh config alias; key auth must already work for it. */
  constructor(sshHost = process.env.RM1CC_HOST ?? "rm1") {
    super();
    this.#host = sshHost;
    this.connect();
  }

  get connected(): boolean {
    return this.#child !== null;
  }

  /** Start the renderer (no-op if it is running). Also restarts retrying after a `close`. */
  connect(): void {
    if (this.#child) return;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
    this.#wanted = true;
    // RM1CC_HOSTNAME: the same tablet at another address (Wi-Fi, Tailscale).
    // Everything else, and the host key it must show, come from the alias.
    const at = process.env.RM1CC_HOSTNAME;
    const elsewhere = at ? ["-o", `HostName=${at}`, "-o", `HostKeyAlias=${process.env.RM1CC_HOSTKEY ?? "10.11.99.1"}`] : [];
    const child = spawn(
      "ssh",
      // ServerAlive*: notice a link that died silently (Wi-Fi, a pulled cable) within about 15 s.
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3", ...elsewhere, this.#host, "/home/root/rm1cc/launch", "rm1cc"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    this.#child = child;
    let saidHello = false;
    let ended = false;
    let stderr = "";
    let bye: string | null = null;
    const decoder = new FrameDecoder();
    child.stdout!.on("data", (chunk: Buffer) => {
      try {
        for (const msg of decoder.push(chunk)) {
          if (trace) console.error(`[tablet >] ${JSON.stringify(msg).slice(0, 200)}`);
          if (msg.t === "bye") bye = msg.reason;
          if (msg.t === "hello") {
            saidHello = true;
            this.#delay = 3000;
            this.#announcedDown = false;
          }
          this.emit("message", msg);
        }
      } catch (e) {
        stderr += `${e}\n`;
        child.kill();
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin!.on("error", () => {}); // a dead link is reported by "exit"
    const onEnd = (code: number | string | null) => {
      if (ended) return;
      ended = true;
      if (this.#child === child) this.#child = null;
      // systemd prints a harmless "changed on disk" warning for xochitl.
      const notes = stderr
        .split("\n")
        .filter((l) => l.trim() !== "" && !l.startsWith("Warning: The unit file"))
        .join("; ");
      const reason = `ssh exited with ${code}${notes ? `: ${notes}` : ""}`;
      // The renderer saying goodbye (the button chord, a protocol it does
      // not speak) is a decision, not a fault: trying again would not help.
      if (!this.#wanted || bye !== null) return void this.emit("close", reason);
      if (code !== SSH_UNREACHABLE && !saidHello) {
        if (++this.#quickFailures >= MAX_QUICK_FAILURES) {
          this.#quickFailures = 0;
          return void this.emit("close", `giving up after repeated failures; last: ${reason}`);
        }
      } else {
        this.#quickFailures = 0;
      }
      if (!this.#announcedDown) this.emit("down", reason);
      this.#announcedDown = true;
      this.#retry = setTimeout(() => this.connect(), this.#delay);
      // Not long between tries: a tablet that slept is back as soon as its network is.
      this.#delay = Math.min(this.#delay * 2, 6_000);
    };
    child.on("exit", onEnd);
    child.on("error", (e) => {
      stderr += `${e.message}\n`;
      onEnd("an error");
    });
    this.send({ t: "hello", proto: PROTO_VERSION });
  }

  send(msg: HostMsg): void {
    if (trace) console.error(`[tablet <] ${JSON.stringify(msg).slice(0, 200)}`);
    const stdin = this.#child?.stdin;
    if (stdin?.writable) stdin.write(encodeFrame(msg));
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

  /** Ask the renderer to exit and stop reconnecting; xochitl comes back on the tablet. */
  close(): void {
    this.#wanted = false;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
    this.send({ t: "bye" });
    this.#child?.stdin?.end();
  }
}
