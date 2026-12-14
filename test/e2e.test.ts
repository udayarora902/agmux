// e2e.test.ts — the real thing on an isolated tmux server (tmux -L agmuxtest) with a fake
// `claude`. A second throwaway server (agmuxshot) hosts an attached client so we can read the
// composed screen and click with the mouse. Never touches the owner's sessions.
import { test, expect, beforeAll, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeWorld } from "./fixture";
import { openScreen, capture, click, keys, waitFor, sleep, closeScreen } from "./screen";

const world = makeWorld("e2e");
const BIN = path.join(import.meta.dir, "..", "bin", "agmux");
const env = { ...process.env, ...world.env } as Record<string, string>;
delete env.TMUX;

const run = (...args: string[]) => {
  const p = Bun.spawnSync([BIN, ...args], { env, stdin: "ignore" });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};
const T = (...a: string[]) => Bun.spawnSync(["tmux", "-L", "agmuxtest", ...a], { env }).stdout.toString().trim();
const chatPanes = () => T("list-panes", "-s", "-t", "=agmux", "-F", "#{pane_id} #{@agmux_role} #{@agmux_seq}")
  .split("\n").filter((l) => l.includes(" chat ")).sort((a, b) => +a.split(" ")[2] - +b.split(" ")[2]).map((l) => l.split(" ")[0]);
const hook = (pane: string, event: string, payload: object) => {
  const sock = T("display", "-p", "#{socket_path}");
  Bun.spawnSync([path.join(import.meta.dir, "..", "bin", "agmux-hook"), event],
    { env: { ...env, AGMUX_PANE: "1", TMUX_PANE: pane, TMUX: `${sock},1,0` }, stdin: new TextEncoder().encode(JSON.stringify(payload)) });
};

beforeAll(() => { T("kill-server"); });
afterAll(() => { closeScreen(); T("kill-server"); });

test("open the grid, add chats, layouts re-flow", async () => {
  openScreen(`${BIN}`, world.env, 160, 44);
  let s = await waitFor((s) => s.includes("Add a chat"));
  expect(s).toContain("Claude Code chats, side by side.");

  expect(run("add", "alpha search").out).toContain("opened “Alpha search pass”");
  s = await waitFor((s) => s.includes("1 Alpha search pass"));
  // the chat got its args from AGMUX_CLAUDE_ARGS, resumed the right session, in the right folder
  const [p1] = chatPanes();
  const content = T("capture-pane", "-p", "-J", "-t", p1);
  // …plus the agmux-team mod (team rules + the deploy gate) on every chat agmux starts
  expect(content).toMatch(/fake claude --dangerously-skip-permissions --resume 11111111-aaaa/); // team mode off by default: no agmux-team mod
  expect(content).toContain("work/alpha");
  expect(content).toContain("AGMUX_PANE=1");

  run("add", "alpha deploy");
  run("add", "beta notify");
  const geo = T("list-panes", "-t", "=agmux:", "-F", "#{@agmux_role} #{pane_width} #{pane_height} #{pane_left} #{pane_floating_flag}")
    .split("\n").filter((l) => l.startsWith("chat ")).map((l) => l.split(" ").map(Number));
  expect(geo).toHaveLength(3);
  const big = geo.find((g) => g[2] > 40)!; // 3 chats: one full-height pane on the left
  expect(big[3]).toBeLessThan(geo.find((g) => g !== big)![3]);
  run("add", "22222222"); // already open → focus, no duplicate
  expect(chatPanes()).toHaveLength(3);
});

test("refuses chats running elsewhere and the never-open list", () => {
  const live = run("add", "Beta live elsewhere");
  expect(live.code).toBe(1);
  expect(live.out).toContain("running elsewhere");
  const never = run("add", "Billing");
  expect(never.code).toBe(1);
  expect(never.out).toContain("never-open");
  expect(chatPanes()).toHaveLength(3);
});

test("hook events light rings; focusing clears them", async () => {
  const [p1, p2, p3] = chatPanes();
  T("select-pane", "-t", p1);
  hook(p2, "Notification", { session_id: "22222222-bbbb", message: "Claude needs your permission to use Bash" });
  hook(p3, "UserPromptSubmit", { session_id: "33333333-cccc", prompt: "ship it" });
  let s = await waitFor((s) => s.includes("● needs you") && s.includes("working…"));
  expect(s).toContain("● needs you · Claude needs");
  expect(T("display", "-p", "-t", p2, "#{@agmux_ring} #{@agmux_unread}")).toBe("1 1");
  hook(p3, "Stop", { session_id: "33333333-cccc", last_assistant_message: "Shipped." });
  s = await waitFor((s) => s.includes("✓ done"));
  expect(s).toContain("✓ done · Shipped.");
  // the owner clicks the ringing chat in the sidebar → ring goes out
  const y = s.split("\n").findIndex((l) => l.slice(0, 34).includes("2 Alpha deploy"));
  click(5, y);
  await waitFor(() => T("display", "-p", "-t", p2, "#{@agmux_ring}") === "0");
  expect(T("display", "-p", "-t", p2, "#{@agmux_ring} #{@agmux_unread} #{pane_active}")).toBe("0 0 1");
});

test("× on a pane header closes that chat (mouse), and the grid re-flows", async () => {
  const before = chatPanes();
  const target = before[0];
  const [x, y] = T("list-panes", "-s", "-t", "=agmux", "-F", "#{@agmux_for} #{pane_left} #{pane_top}")
    .split("\n").find((l) => l.startsWith(target + " "))!.split(" ").slice(1).map(Number);
  const pid = +T("display", "-p", "-t", target, "#{pane_pid}");
  click(x + 1, y);
  await waitFor(() => chatPanes().length === 2);
  expect(chatPanes()).toEqual(before.slice(1));
  await sleep(300);
  expect(() => process.kill(pid, 0)).toThrow(); // the claude process is gone
  // 2 chats → side by side, full height
  const hs = T("list-panes", "-t", "=agmux:", "-F", "#{@agmux_role} #{pane_height}").split("\n").filter((l) => l.startsWith("chat ")).map((l) => +l.split(" ")[1]);
  expect(new Set(hs).size).toBe(1);
});

test("closing a chat mid-response asks first", () => {
  const [p] = chatPanes();
  hook(p, "UserPromptSubmit", { prompt: "long task" });
  Bun.spawnSync(["sleep", "0.3"]);
  const r = run("close", "1");
  expect(r.code).toBe(1);
  expect(r.out).toContain("mid-response");
  expect(chatPanes()).toHaveLength(2);
  expect(run("close", "1", "--force").out).toContain("closed");
  expect(chatPanes()).toHaveLength(1);
});

test("picker: type to filter, Enter adds", async () => {
  keys("C-b", "a");
  let s = await waitFor((s) => s.includes("Search all chats"));
  expect(s).toContain("New chat in folder…");
  expect(s).toMatch(/Beta live elsewhere\s+elsewhere/);
  keys("-l", "alpha dep");
  s = await waitFor((s) => s.includes("1 of"));
  keys("Enter");
  await waitFor(() => chatPanes().length === 2, 4000);
  expect(chatPanes()).toHaveLength(2);
  await waitFor((s) => !s.includes("Search all chats") && !s.includes("of 5")); // popup closed
});

test("sidebar keys: number focuses, x closes", async () => {
  T("select-pane", "-t", T("list-panes", "-s", "-t", "=agmux", "-F", "#{pane_id} #{@agmux_role}").split("\n").find((l) => l.endsWith(" sidebar"))!.split(" ")[0]);
  const [a, b] = chatPanes();
  await sleep(150);
  keys("2");
  await waitFor(() => T("display", "-p", "-t", b, "#{pane_active}") === "1");
  expect(T("display", "-p", "-t", b, "#{pane_active}")).toBe("1");
  keys("C-b", "x");
  await waitFor(() => chatPanes().length === 1);
  expect(chatPanes()).toEqual([a]); // "Beta notify stage" stays
});

test("detach + re-attach keeps everything; kill + restore brings the set back", async () => {
  keys("C-b", "d");
  await sleep(300);
  expect(T("list-clients", "-F", "#{client_control_mode}").split("\n").filter((x) => x === "0")).toHaveLength(0);
  expect(chatPanes()).toHaveLength(1);
  const saved = JSON.parse(fs.readFileSync(path.join(world.env.AGMUX_HOME, "state.json"), "utf8"));
  expect(saved.chats.map((c: any) => c.sid)).toEqual(["33333333-cccc"]);
  run("kill", "--force");
  expect(T("has-session", "-t", "=agmux")).toBe("");
  const r = run("restore");
  expect(r.out).toContain("restored 1 chat");
  expect(chatPanes()).toHaveLength(1);
});

test("ls --json and doctor", () => {
  const ls = JSON.parse(run("ls", "--json").out);
  expect(ls[0]).toMatchObject({ n: 1, sid: "33333333-cccc", title: "Beta notify stage" });
  const d = run("doctor").out;
  expect(d).toContain("sidebar pane present");
});
