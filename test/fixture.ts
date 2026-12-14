// fixture.ts — an isolated world for tests: fake ~/.claude, fake `claude` stub, own tmux socket.
// Nothing here touches the owner's ~/.claude, ~/.agmux, or tmux sessions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface World { dir: string; env: Record<string, string>; work: Record<string, string>; livePid: number }

/** Fake `claude`: writes a session lock like Claude Code, exits on a double Ctrl-C (SIGINT),
 *  SIGTERM ends it, STUB_MODE=stubborn ignores both, STUB_STATUS=busy marks the lock busy. */
export const STUB = `#!/bin/sh
sid=""; prev=""
for a in "$@"; do [ "$prev" = "--resume" ] && sid="$a"; prev="$a"; done
echo "fake claude $* in $(pwd)"
echo "AGMUX_PANE=$AGMUX_PANE"
echo "TRUECOLOR=$CLAUDE_CODE_TMUX_TRUECOLOR"
echo "PLUGINS=$CLAUDE_CODE_PLUGIN_DIRS"
lock=""
if [ -n "$STUB_LOCKS" ] && [ -n "$sid" ]; then
  lock="$STUB_LOCKS/$$.json"
  printf '{"pid":%s,"sessionId":"%s","cwd":"%s","name":"stub %s","kind":"interactive","entrypoint":"cli","status":"%s"}' $$ "$sid" "$(pwd)" "$sid" "\${STUB_STATUS:-idle}" > "$lock"
fi
cleanup() { [ -n "$lock" ] && rm -f "$lock"; }
n=0
if [ "$STUB_MODE" = stubborn ]; then
  trap '' INT TERM
else
  trap 'if [ $n -ge 1 ]; then echo exiting; cleanup; exit 0; fi; n=1; echo "Press Ctrl-C again to exit"' INT
  trap 'cleanup; exit 143' TERM
fi
trap 'cleanup; exit 129' HUP
while :; do sleep 0.1; done
`;

export function line(o: unknown) { return JSON.stringify(o) + "\n"; }

export function transcript(cwd: string, title: string, extra = "") {
  return line({ type: "user", cwd, gitBranch: "main", message: { role: "user", content: `first prompt for ${title}` } }) +
    extra +
    line({ type: "assistant", cwd, message: { content: [{ type: "text", text: `reply from ${title}` }] } }) +
    line({ type: "ai-title", aiTitle: title });
}

export function makeWorld(name = "w"): World {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agmux-${name}-`));
  const mk = (...p: string[]) => { const d = path.join(dir, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const work = { alpha: mk("work", "alpha"), beta: mk("work", "beta") };
  fs.mkdirSync(path.join(work.alpha, ".git"), { recursive: true });
  fs.writeFileSync(path.join(work.alpha, ".git", "HEAD"), "ref: refs/heads/feat-search\n");
  const proj = (k: string) => mk("claude", "projects", k);
  const pa = proj("-work-alpha"), pb = proj("-work-beta");
  mk("claude", "sessions");
  const write = (d: string, id: string, cwd: string, title: string, ageMin: number) => {
    const f = path.join(d, id + ".jsonl");
    fs.writeFileSync(f, transcript(cwd, title));
    const t = new Date(Date.now() - ageMin * 60_000);
    fs.utimesSync(f, t, t);
  };
  write(pa, "11111111-aaaa", work.alpha, "Alpha search pass", 1);
  write(pa, "22222222-bbbb", work.alpha, "Alpha deploy", 30);
  write(pb, "33333333-cccc", work.beta, "Beta notify stage", 120);
  write(pb, "44444444-dddd", work.beta, "Beta live elsewhere", 5);
  write(pb, "55555555-eeee", work.beta, "Billing dashboard redesign", 2);
  // a claude-mem observer session must be hidden
  write(proj("-x-claude-mem"), "66666666-ffff", path.join(dir, ".claude-mem", "observer-sessions", "1"), "observer", 0);
  // "running elsewhere": a lock whose pid is alive (this test process)
  const livePid = process.pid;
  fs.writeFileSync(path.join(dir, "claude", "sessions", `${livePid}.json`),
    JSON.stringify({ pid: livePid, sessionId: "44444444-dddd", cwd: work.beta, name: "Beta live elsewhere", kind: "interactive" }));
  // and a stale lock (dead pid) that must be ignored
  fs.writeFileSync(path.join(dir, "claude", "sessions", "999999.json"),
    JSON.stringify({ pid: 999999, sessionId: "33333333-cccc", cwd: work.beta }));
  // fake claude: prints what it was asked to do, then waits like a real chat
  const bin = mk("bin");
  fs.writeFileSync(path.join(bin, "claude"), STUB, { mode: 0o755 });
  mk("home");
  fs.writeFileSync(path.join(dir, "home", "config.json"), JSON.stringify({ neverOpen: ["Billing dashboard redesign"] }));
  const env: Record<string, string> = {
    AGMUX_SOCKET: "agmuxtest",
    AGMUX_HOME: path.join(dir, "home"),
    AGMUX_CLAUDE_DIR: path.join(dir, "claude"),
    AGMUX_SETTINGS: path.join(dir, "settings.json"),
    AGMUX_CLAUDE: path.join(bin, "claude"),
    AGMUX_CLAUDE_ARGS: "--dangerously-skip-permissions",
    PATH: `${bin}:${process.env.PATH}`,
    STUB_LOCKS: path.join(dir, "claude", "sessions"),
    HOME: process.env.HOME!,
  };
  return { dir, env, work, livePid };
}
