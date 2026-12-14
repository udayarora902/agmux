// move.test.ts — "Move here": take a chat from another terminal into the grid.
// "Other terminals" are panes of a separate throwaway tmux server (tmux -L agmuxother) running
// the fake claude, which traps SIGINT like Claude Code (exits on the second Ctrl-C).
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeWorld, transcript } from "./fixture";

const world = makeWorld("move");
const BIN = path.join(import.meta.dir, "..", "bin", "agmux");
world.env.AGMUX_SOCKET = "agmuxmove"; // own server: e2e.test.ts uses agmuxtest
const env = { ...process.env, ...world.env, AGMUX_MOVE_TIMING: "300,1500,1000" } as Record<string, string>;
delete env.TMUX;
const STUB = world.env.AGMUX_CLAUDE;
const projB = path.join(world.dir, "claude", "projects", "-work-beta");
for (const [id, title] of [["12121212-pick", "Picker move busy"], ["77777777-bg", "Background job"], ["88888888-twin", "Twin holder"], ["99999999-pane", "In another agmux session"]])
  fs.writeFileSync(path.join(projB, id + ".jsonl"), transcript(world.work.beta, title));

const run = (...a: string[]) => { const p = Bun.spawnSync([BIN, ...a], { env, stdin: "ignore" }); return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }; };
const T = (...a: string[]) => Bun.spawnSync(["tmux", "-L", "agmuxmove", ...a], { env }).stdout.toString().trim();
const O = (...a: string[]) => Bun.spawnSync(["tmux", "-L", "agmuxother", ...a], { env }).stdout.toString().trim();
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gridSids = () => T("list-panes", "-s", "-t", "=agmux", "-F", "#{@agmux_role} #{@agmux_sid}").split("\n").filter((l) => l.startsWith("chat ")).map((l) => l.split(" ")[1]);

/** Start the fake claude "in another terminal"; returns its pid once its lock is written. */
async function elsewhere(args: string[], extra: Record<string, string> = {}): Promise<number> {
  const e = Object.entries({ STUB_LOCKS: world.env.STUB_LOCKS, ...extra }).map(([k, v]) => `${k}='${v}'`).join(" ");
  const pid = +O("new-window", "-d", "-P", "-F", "#{pane_pid}", "-c", world.work.beta, `env ${e} sh ${STUB} ${args.join(" ")}`);
  for (let i = 0; i < 40 && !fs.existsSync(path.join(world.env.STUB_LOCKS, `${pid}.json`)); i++) await sleep(25);
  return pid;
}

beforeAll(() => { T("kill-server"); O("kill-server"); O("-f", "/dev/null", "new-session", "-d", "-s", "other", "sh"); run("add", "--new", world.work.alpha); });
afterAll(() => { T("kill-server"); O("kill-server"); });

describe("Move here", () => {
  test("idle chat in another terminal: Ctrl-C ×2 there, opens here, focused", async () => {
    const pid = await elsewhere(["--resume", "22222222-bbbb"]);
    expect(alive(pid)).toBe(true);
    const plain = run("add", "alpha deploy");
    expect(plain.code).toBe(1);
    expect(plain.out).toContain("--move");
    const r = run("add", "alpha deploy", "--move");
    expect(r.out).toContain("moved “Alpha deploy” here");
    expect(r.out).toContain(`closed pid ${pid}`);
    expect(alive(pid)).toBe(false);
    expect(fs.existsSync(path.join(world.env.STUB_LOCKS, `${pid}.json`))).toBe(false); // it saved + released its lock
    expect(gridSids()).toContain("22222222-bbbb");
    const active = T("display", "-p", "-t", "=agmux:", "#{@agmux_sid}");
    expect(active).toBe("22222222-bbbb");
  });

  test("busy chat: asks first, default no; --force moves", async () => {
    const pid = await elsewhere(["--resume", "33333333-cccc"], { STUB_STATUS: "busy" });
    const no = run("add", "beta notify", "--move");
    expect(no.code).toBe(1);
    expect(no.out).toContain("left it where it is");
    expect(alive(pid)).toBe(true);
    const yes = run("add", "beta notify", "--move", "--force");
    expect(yes.out).toContain("moved");
    expect(alive(pid)).toBe(false);
  });

  test("a process that ignores Ctrl-C and SIGTERM: move aborts, nothing killed", async () => {
    const pid = await elsewhere(["--resume", "11111111-aaaa"], { STUB_MODE: "stubborn" });
    const t0 = Date.now();
    const r = run("add", "alpha search", "--move");
    expect(r.code).toBe(1);
    expect(r.out).toContain("didn't exit");
    expect(r.out).toContain("move aborted");
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(alive(pid)).toBe(true); // never SIGKILL
    expect(gridSids()).not.toContain("11111111-aaaa");
    process.kill(pid, "SIGKILL"); // test cleanup of our own stub
  });

  test("never-open list is refused even with --move", async () => {
    const pid = await elsewhere(["--resume", "55555555-eeee"]);
    const r = run("add", "55555555", "--move");
    expect(r.code).toBe(1);
    expect(r.out).toContain("never-open");
    expect(alive(pid)).toBe(true);
    process.kill(pid, "SIGTERM");
  });

  test("background sessions are refused", async () => {
    const pid = await elsewhere(["bg-pty-host", "--resume", "77777777-bg"]);
    const r = run("add", "77777777", "--move");
    expect(r.code).toBe(1);
    expect(r.out).toContain("background");
    expect(alive(pid)).toBe(true);
    process.kill(pid, "SIGTERM");
  });

  test("two processes holding one chat: ambiguous, refused", async () => {
    const a = await elsewhere(["--resume", "88888888-twin"]);
    const b = await elsewhere(["--resume", "88888888-twin"]);
    const r = run("add", "88888888", "--move");
    expect(r.code).toBe(1);
    expect(r.out).toContain("held by 2 processes");
    expect(alive(a) && alive(b)).toBe(true);
    process.kill(a, "SIGTERM"); process.kill(b, "SIGTERM");
  });

  test("a copy in an agmux pane of another session: its pane closes too", async () => {
    const pane = T("new-session", "-d", "-s", "elsewhere", "-P", "-F", "#{pane_id}",
      `env STUB_LOCKS='${world.env.STUB_LOCKS}' sh ${STUB} --resume 99999999-pane`);
    T("set", "-p", "-t", pane, "remain-on-exit", "on"); // would otherwise linger as a dead pane
    await sleep(300);
    const r = run("add", "99999999", "--move");
    expect(r.out).toContain("moved");
    expect(T("list-panes", "-a", "-F", "#{pane_id}").split("\n")).not.toContain(pane);
    expect(gridSids()).toContain("99999999-pane");
  });
});

test("picker: Enter on an 'elsewhere' chat asks when busy, y moves it here", async () => {
  const { openScreen, capture, keys, waitFor, closeScreen, useShot } = await import("./screen");
  useShot("agmuxmoveshot");
  const pid = await elsewhere(["--resume", "12121212-pick"], { STUB_STATUS: "busy" });
  openScreen(BIN, { ...world.env, AGMUX_MOVE_TIMING: "300,1500,1000" }, 150, 40);
  await waitFor((s) => s.includes("Add chat"));
  keys("C-b", "a");
  await waitFor((s) => s.includes("Search all chats"));
  keys("-l", "picker move");
  let s = await waitFor((s) => s.includes("⏎ move here"));
  expect(s).toContain("“elsewhere” = open in another terminal");
  keys("Enter");
  s = await waitFor((s) => s.includes("busy in another terminal: move anyway? y/N"));
  expect(s).toContain("move anyway? y/N");
  keys("y");
  await waitFor(() => gridSids().includes("12121212-pick"), 5000);
  expect(gridSids()).toContain("12121212-pick");
  expect(alive(pid)).toBe(false);
  closeScreen();
});

describe("classify (pure)", async () => {
  const { classify } = await import("../src/takeover");
  const base = { sid: "S", title: "T", ownPids: new Set<number>(), neverOpen: () => false, now: 100_000 };
  const proc = (pid: number, command: string, extra = {}) => ({ pid, ppid: 1, stat: "S+", tty: "ttys003", command, ...extra });
  const lock = (pid: number, extra = {}) => ({ pid, sessionId: "S", cwd: "/x", kind: "interactive", entrypoint: "cli", ...extra });
  test("nobody holds it → free", () => expect(classify({ ...base, locks: [], procs: [] }).kind).toBe("free"));
  test("one interactive claude in a terminal → movable", () => {
    const v = classify({ ...base, locks: [lock(5)], procs: [proc(5, "claude --dangerously-skip-permissions -r")] });
    expect(v).toMatchObject({ kind: "movable", busy: false });
  });
  test("busy via lock status or a transcript write in the last 5s", () => {
    expect(classify({ ...base, locks: [lock(5, { status: "busy" })], procs: [proc(5, "claude")] })).toMatchObject({ busy: true });
    expect(classify({ ...base, locks: [lock(5)], procs: [proc(5, "claude")], transcriptMtime: 97_000 })).toMatchObject({ busy: true });
    expect(classify({ ...base, locks: [lock(5)], procs: [proc(5, "claude")], transcriptMtime: 90_000 })).toMatchObject({ busy: false });
  });
  test("refusals: no tty, IDE extension, child of a claude daemon, lock pid reused by another program, zombie only", () => {
    expect(classify({ ...base, locks: [lock(5)], procs: [proc(5, "claude", { tty: "??" })] }).kind).toBe("refuse");
    expect(classify({ ...base, locks: [lock(5, { entrypoint: "claude-vscode" })], procs: [proc(5, "/x/native-binary/claude --output-format stream-json")] }).kind).toBe("refuse");
    expect(classify({ ...base, locks: [lock(5)], procs: [proc(5, "claude", { ppid: 4 }), proc(4, "claude daemon")] }).kind).toBe("refuse");
    expect(classify({ ...base, locks: [lock(5)], procs: [proc(5, "vim notes.txt")] }).kind).toBe("refuse");
    expect(classify({ ...base, locks: [lock(5)], procs: [proc(5, "claude", { stat: "Z" })] }).kind).toBe("free");
  });
  test("own grid panes are never 'elsewhere'", () => {
    expect(classify({ ...base, ownPids: new Set([5]), locks: [lock(5)], procs: [proc(5, "claude --resume S")] }).kind).toBe("free");
  });
});
