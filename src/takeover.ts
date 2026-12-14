// takeover.ts — "Move here": take a chat that's open in another terminal, close it there
// gracefully (like a user pressing Ctrl-C twice), then reopen it in the grid.
// Conservative by design: anything we can't map to exactly one interactive claude process in
// a real terminal is refused. Runs only on demand (picker Enter / `agmux add --move`).
import fs from "node:fs";
import path from "node:path";
import { liveLocks, pidAlive, type Lock } from "./sessions";
import { loadConfig, isNeverOpen } from "./state";
import { LOCKS_DIR, PROJECTS_DIR } from "./paths";

export interface Proc { pid: number; ppid: number; stat: string; tty: string; command: string }

export function psAll(): Proc[] {
  const p = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,stat=,tty=,command="]);
  return p.stdout.toString().split("\n").map((l) => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    return m ? { pid: +m[1], ppid: +m[2], stat: m[3], tty: m[4], command: m[5] } : null;
  }).filter((x): x is Proc => !!x);
}

const isClaude = (cmd: string) => /(^|\/|\s)claude(\.exe)?(\s|$)/.test(cmd);
const isBackground = (cmd: string) => /(^|\/|\s)claude(\.exe)?\s+bg-|bg-pty-host|--daemon(\s|$)/.test(cmd);

export type Verdict =
  | { kind: "free" }                                        // nobody holds it: just open
  | { kind: "movable"; proc: Proc; lock?: Lock; busy: boolean }
  | { kind: "refuse"; reason: string };

/** Pure: decide whether the session can be taken over. */
export function classify(opts: {
  sid: string; title: string; locks: Lock[]; procs: Proc[]; ownPids: Set<number>;
  neverOpen: (lockName?: string) => boolean; transcriptMtime?: number; now?: number; busyHint?: boolean;
}): Verdict {
  const { sid, locks, procs, ownPids } = opts;
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const mine = locks.filter((l) => l.sessionId === sid && !ownPids.has(l.pid));
  if (opts.neverOpen(mine[0]?.name)) return { kind: "refuse", reason: `“${mine[0]?.name || opts.title}” is on your never-open list — agmux won't touch it` };
  // holders: lock files + processes whose arguments name the session
  const pids = new Set<number>(mine.map((l) => l.pid));
  for (const p of procs) if (!ownPids.has(p.pid) && isClaude(p.command) && p.command.includes(sid)) pids.add(p.pid);
  const live = [...pids].filter((pid) => { const p = byPid.get(pid); return p && !p.stat.startsWith("Z"); });
  if (!live.length) return { kind: "free" };
  if (live.length > 1) return { kind: "refuse", reason: `this chat is held by ${live.length} processes (${live.join(", ")}) — can't tell which to close; close it yourself` };
  const proc = byPid.get(live[0])!;
  const lock = mine.find((l) => l.pid === proc.pid);
  const parent = byPid.get(proc.ppid);
  if (!isClaude(proc.command)) return { kind: "refuse", reason: `pid ${proc.pid} holds the lock but isn't claude (${proc.command.slice(0, 40)}) — not touching it` };
  if (isBackground(proc.command) || (parent && isClaude(parent.command)) || (parent && isBackground(parent.command)))
    return { kind: "refuse", reason: `“${lock?.name || opts.title}” runs as a background session — agmux won't stop it` };
  if (lock && lock.kind && lock.kind !== "interactive") return { kind: "refuse", reason: `“${lock.name || opts.title}” is a ${lock.kind} session — not a terminal chat` };
  if (lock && lock.entrypoint && !/^cli$/.test(lock.entrypoint)) return { kind: "refuse", reason: `“${lock.name || opts.title}” is open in ${lock.entrypoint === "claude-vscode" ? "the IDE extension" : lock.entrypoint} — close it there` };
  if (!proc.tty || proc.tty === "??" || proc.tty === "-") return { kind: "refuse", reason: `pid ${proc.pid} has no terminal (background?) — not touching it` };
  const now = opts.now ?? Date.now();
  const busy = !!opts.busyHint || lock?.status === "busy" || (opts.transcriptMtime !== undefined && now - opts.transcriptMtime < 5000);
  return { kind: "movable", proc, lock, busy };
}

export function transcriptMtime(sid: string, dir = PROJECTS_DIR): number | undefined {
  try {
    for (const p of fs.readdirSync(dir)) {
      try { return fs.statSync(path.join(dir, p, sid + ".jsonl")).mtimeMs; } catch {}
    }
  } catch {}
  return undefined;
}

/** Look before you leap: what would "Move here" do for this session? */
export function inspect(sid: string, title: string, ownPids: Set<number>): Verdict {
  const cfg = loadConfig();
  return classify({
    sid, title, ownPids, locks: liveLocks(LOCKS_DIR), procs: psAll(),
    neverOpen: (lockName) => isNeverOpen(cfg, { sid, title }, lockName),
    transcriptMtime: transcriptMtime(sid),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function gone(pid: number): boolean {
  if (!pidAlive(pid)) return true;
  const st = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
  return !st || st.startsWith("Z");
}

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (gone(pid)) return true; await sleep(100); } // bounded, only during a move
  return gone(pid);
}

export interface Timing { interruptGap: number; afterInterrupt: number; afterTerm: number }
export const DEFAULT_TIMING: Timing = { interruptGap: 300, afterInterrupt: 5000, afterTerm: 3000 };

/** Close the other copy like a user would: Ctrl-C twice, then SIGTERM. Never SIGKILL. */
export async function closeElsewhere(pid: number, onStep: (s: string) => void = () => {}, t: Timing = DEFAULT_TIMING): Promise<{ ok: boolean; message: string }> {
  const sig = (s: NodeJS.Signals) => { try { process.kill(pid, s); } catch {} };
  onStep("interrupting it in the other terminal…");
  sig("SIGINT");
  await sleep(t.interruptGap);
  if (!gone(pid)) sig("SIGINT");
  if (await waitGone(pid, t.afterInterrupt)) return { ok: true, message: "closed after Ctrl-C" };
  onStep("asking it to quit…");
  sig("SIGTERM");
  if (await waitGone(pid, t.afterTerm)) return { ok: true, message: "closed after SIGTERM" };
  return { ok: false, message: `pid ${pid} didn't exit after Ctrl-C ×2 and SIGTERM — move aborted, it's still open there` };
}

/** Wait for Claude to drop its lock file (it may linger a beat after exit). */
export async function waitLockReleased(pid: number, ms = 2000, dir = LOCKS_DIR): Promise<void> {
  const f = path.join(dir, `${pid}.json`);
  const end = Date.now() + ms;
  while (fs.existsSync(f) && Date.now() < end && pidAlive(pid)) await sleep(100);
}
