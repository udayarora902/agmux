// tmux.ts — talk to agmux's own tmux server (tmux -L agmux).
//  • tmux(...)      one-shot command (CLI, picker)
//  • Control        one long-lived control-mode client (sidebar): commands without
//                   forking, and push notifications instead of polling.
import { SOCKET, SESSION } from "./paths";

export interface Res { ok: boolean; out: string; err: string }

export function tmux(...args: string[]): Res {
  const env = { ...process.env };
  delete env.TMUX; // never let a parent tmux (e.g. the "chats" session) capture our commands
  const p = Bun.spawnSync(["tmux", "-L", SOCKET, ...args], { env, stdout: "pipe", stderr: "pipe" });
  return { ok: p.exitCode === 0, out: p.stdout.toString().replace(/\n$/, ""), err: p.stderr.toString().trim() };
}

export const hasSession = () => tmux("has-session", "-t", `=${SESSION}`).ok;

/** Quote one argument for a tmux command line (control mode / run-shell). */
export function q(s: string): string {
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}
/** Quote for a POSIX shell. */
export const sh = q;

type Pending = { resolve: (r: Res) => void; lines: string[]; cmd?: string };
const READY = "__agmux_ready__";

export class Control {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private queue: Pending[] = [];
  private cur: Pending | null = null;
  private buf = "";
  onNotify: (line: string) => void = () => {};
  onExit: () => void = () => {};

  start(): void {
    const env = { ...process.env };
    delete env.TMUX;
    this.proc = Bun.spawn(["tmux", "-L", SOCKET, "-C", "attach-session", "-t", `=${SESSION}`], {
      env, stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    // control clients must not resize the window or receive pane output (CPU!)
    this.raw("refresh-client -f no-output,ignore-size");
    // tmux answers the attach + refresh with blocks of its own; skip them until our marker echoes back
    this.raw(`display-message -p ${READY}`);
    this.read();
    this.proc.exited.then(() => this.onExit());
  }

  private async read() {
    const reader = (this.proc!.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      this.buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).replace(/\r$/, "");
        this.buf = this.buf.slice(nl + 1);
        this.line(line);
      }
    }
  }

  private line(line: string) {
    if (line.startsWith("%begin")) {
      this.cur = this.ready ? (this.queue.shift() ?? { resolve: () => {}, lines: [] })
        : { lines: [], resolve: (r) => { if (r.out.trim() === READY) this.becomeReady(); } };
      return;
    }
    if (this.cur && (line.startsWith("%end") || line.startsWith("%error"))) {
      const c = this.cur; this.cur = null;
      const ok = line.startsWith("%end");
      c.resolve({ ok, out: ok ? c.lines.join("\n") : "", err: ok ? "" : c.lines.join("\n") });
      return;
    }
    if (this.cur) { this.cur.lines.push(line); return; }
    if (line.startsWith("%")) this.onNotify(line);
  }

  private raw(cmd: string) {
    const w = this.proc?.stdin as unknown as { write(s: string): void; flush?(): void } | undefined;
    w?.write(cmd + "\n"); w?.flush?.();
  }

  private ready = false;
  private becomeReady() {
    this.ready = true;
    for (const p of this.queue) this.raw(p.cmd!);
  }

  /** Run a tmux command (already quoted with q()) through the control client. */
  cmd(cmd: string): Promise<Res> {
    return new Promise((resolve) => {
      this.queue.push({ resolve, lines: [], cmd });
      if (this.ready) this.raw(cmd);
    });
  }

  stop() { try { this.proc?.kill(); } catch {} }
}
