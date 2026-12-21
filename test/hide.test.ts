// hide.test.ts — hide a chat: off the grid, still running, still ringing; unhide brings it back
// as a card with the same process. Its own tmux servers (agmuxhide / agmuxhideshot).
import { test, expect, beforeAll, afterAll } from "bun:test";
import path from "node:path";
import { makeWorld } from "./fixture";
import { openScreen, capture, click, keys, waitFor, sleep, closeScreen, useShot } from "./screen";

useShot("agmuxhideshot");
const world = makeWorld("hide");
world.env.AGMUX_SOCKET = "agmuxhide";
const BIN = path.join(import.meta.dir, "..", "bin", "agmux");
const env = { ...process.env, ...world.env } as Record<string, string>;
delete env.TMUX;
const run = (...args: string[]) => {
  const p = Bun.spawnSync([BIN, ...args], { env, stdin: "ignore" });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};
const T = (...a: string[]) => Bun.spawnSync(["tmux", "-L", "agmuxhide", ...a], { env }).stdout.toString().trim();
type P = { id: string; role: string; hidden: boolean; win: string; floating: boolean; pid: number; active: boolean };
const panes = (): P[] => T("list-panes", "-s", "-t", "=agmux", "-F", "#{pane_id} #{@agmux_role} #{@agmux_hidden} #{window_id} #{pane_floating_flag} #{pane_pid} #{pane_active}")
  .split("\n").filter(Boolean).map((l) => l.split(" ")).map(([id, role, h, win, fl, pid, act]) => ({ id, role, hidden: h === "1", win, floating: fl === "1", pid: +pid, active: act === "1" }));
const mainWin = () => T("display", "-p", "-t", "=agmux:", "#{window_id}");
const shown = () => panes().filter((p) => p.role === "chat" && !p.hidden);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

beforeAll(() => { T("kill-server"); });
afterAll(() => { closeScreen(); T("kill-server"); });

test("hide: the card leaves the grid, the process keeps running, the sidebar lists it under Hidden", async () => {
  openScreen(BIN, world.env, 160, 44);
  await waitFor((s) => s.includes("Add a chat"));
  expect(run("add", "alpha search").code).toBe(0);
  expect(run("add", "beta notify").code).toBe(0);
  await waitFor((s) => s.includes("1 Alpha search pass") && s.includes("2 Beta notify stage"));
  const a = shown()[0];
  const r = run("hide", "1");
  expect(r.code, r.out).toBe(0);
  const s = await waitFor((s) => s.includes("Hidden · 1 running") && s.includes("◌ Alpha search pass"), 4000);
  expect(s).toContain("1 Beta notify stage"); // the grid renumbers
  const h = panes().find((p) => p.id === a.id)!;
  expect(h.hidden).toBe(true);
  expect(h.win).not.toBe(mainWin()); // in a background window
  expect(h.pid).toBe(a.pid);
  expect(alive(a.pid)).toBe(true);
  expect(shown()).toHaveLength(1);
  expect(panes().filter((p) => p.role === "close" && p.win === mainWin())).toHaveLength(1); // only beta's ×
  // not filed under Recently closed: it's still open
  expect(s).not.toContain("Recently closed");
  // ls lists it apart; numbers stay those of the grid
  const ls = run("ls").out;
  expect(ls).toMatch(/1\s+Beta notify stage/);
  expect(ls).toMatch(/h1\s+Alpha search pass/);
  expect(JSON.parse(run("ls", "--json").out).find((x: { pane: string }) => x.pane === a.id)).toMatchObject({ hidden: true, n: null });
});

test("a hidden chat still rings: the Hidden row says it needs you", async () => {
  const a = panes().find((p) => p.hidden)!;
  expect(run("notify", "--pane", a.id, "--event", "Notification", "--message", "Allow Bash?").code).toBe(0);
  const s = await waitFor((s) => /◌ Alpha search pass\s+● needs you/.test(s), 4000);
  expect(s).toMatch(/◌ Alpha search pass\s+● needs you/);
});

test("one click on the Hidden row brings it back as a card, same process, focused", async () => {
  const a = panes().find((p) => p.hidden)!;
  const rows = capture().split("\n");
  const y = rows.findIndex((l) => l.includes("◌ Alpha search pass"));
  expect(y).toBeGreaterThan(0);
  click(6, y);
  await waitFor(() => { const p = panes().find((p) => p.id === a.id); return !!p && p.floating && p.active; }, 4000);
  const back = panes().find((p) => p.id === a.id)!;
  expect(back).toMatchObject({ hidden: false, floating: true, pid: a.pid, win: mainWin(), active: true });
  const s = await waitFor((s) => !s.includes("Hidden ·"), 3000);
  expect(s).not.toContain("Hidden ·");
  expect(panes().filter((p) => p.role === "close" && p.win === mainWin())).toHaveLength(2); // its × is back
});

test("Ctrl-b h hides the focused chat; agmux unhide with no name brings back the last one hidden", async () => {
  const b = shown()[1];
  T("select-pane", "-t", b.id);
  await sleep(150);
  keys("C-b"); keys("h");
  await waitFor(() => panes().find((p) => p.id === b.id)?.hidden === true, 4000);
  expect(shown()).toHaveLength(1);
  expect(run("unhide").code).toBe(0); // the CLI returns once the card is placed
  expect(shown()).toHaveLength(2);
  expect(panes().find((p) => p.id === b.id)).toMatchObject({ hidden: false, floating: true, pid: b.pid });
  expect(run("unhide").out).toContain("no hidden chats");
});

test("hiding every chat leaves the empty sidebar with the Hidden list; unhide by name", async () => {
  expect(run("hide", "1").code).toBe(0);
  expect(run("hide", "1").code).toBe(0);
  const s = await waitFor((s) => s.includes("Hidden · 2 running") && s.includes("Add a chat"), 4000);
  expect(s).toContain("◌ Beta notify stage");
  expect(shown()).toHaveLength(0);
  expect(run("unhide", "beta").code).toBe(0);
  await waitFor(() => shown().length === 1, 4000);
  expect(run("unhide", "h1").code).toBe(0); // as `agmux ls` numbers them
  await waitFor(() => shown().length === 2, 4000);
});

test("a hidden chat that exits on its own lands in Recently closed", async () => {
  const a = shown()[0];
  expect(run("hide", "1").code).toBe(0);
  await waitFor(() => panes().find((p) => p.id === a.id)?.hidden === true, 4000);
  T("send-keys", "-t", a.id, "C-c"); T("send-keys", "-t", a.id, "C-c"); // the stub exits on a double Ctrl-C
  await waitFor(() => !panes().some((p) => p.id === a.id), 4000);
  const s = await waitFor((s) => s.includes("Recently closed") && !s.includes("Hidden ·"), 4000);
  expect(s).toContain("Recently closed");
}, 15000);

test("bad keys give clear errors", async () => {
  expect(run("hide", "9").code).toBe(1);
  expect(run("unhide", "nope").out).toContain("no hidden chat");
});

test("if macOS cleans the tmux socket out of /tmp, the sidebar has tmux put it back", async () => {
  const sock = T("display", "-p", "#{socket_path}");
  expect(sock).toContain("agmuxhide");
  const fs = await import("node:fs");
  fs.rmSync(sock);
  expect(run("ls").out).toContain("isn't running"); // what the owner saw: the grid is up, commands can't reach it
  await waitFor(() => fs.existsSync(sock), 15000);
  expect(run("ls").code).toBe(0);
}, 20000);
