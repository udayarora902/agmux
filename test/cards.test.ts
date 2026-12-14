// cards.test.ts — 0.4: chats are floating cards (full box, the active one outlined all round),
// nicknames, recently closed + one-click reopen, zoom, truecolor for Claude. Isolated tmux servers.
import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeWorld, transcript } from "./fixture";
import { openScreen, capture, captureColor, fgAt, click, keys, waitFor, sleep, closeScreen, useShot, drag } from "./screen";

// own tmux servers: e2e.test.ts uses agmuxtest/agmuxshot
useShot("agmuxcardsshot");
const world = makeWorld("cards");
world.env.AGMUX_SOCKET = "agmuxcards";
const BIN = path.join(import.meta.dir, "..", "bin", "agmux");
const env = { ...process.env, ...world.env } as Record<string, string>;
delete env.TMUX;
const run = (...args: string[]) => {
  const p = Bun.spawnSync([BIN, ...args], { env, stdin: "ignore" });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};
const T = (...a: string[]) => Bun.spawnSync(["tmux", "-L", "agmuxcards", ...a], { env }).stdout.toString().trim();
const panes = () => T("list-panes", "-s", "-t", "=agmux", "-F", "#{pane_id} #{@agmux_role} #{@agmux_seq} #{pane_left} #{pane_top} #{pane_width} #{pane_height} #{pane_active} #{pane_floating_flag}")
  .split("\n").map((l) => l.split(" ")).map(([id, role, seq, x, y, w, h, act, fl]) => ({ id, role, seq: +seq, x: +x, y: +y, w: +w, h: +h, active: act === "1", floating: fl === "1" }));
const cards = () => panes().filter((p) => p.role === "chat").sort((a, b) => a.seq - b.seq);
const ACCENT = "181;173;230";
const home = world.env.AGMUX_HOME;

beforeAll(() => { T("kill-server"); });
afterAll(() => { closeScreen(); T("kill-server"); });

test("chats are floating cards with a gap between them; nothing overlaps", async () => {
  openScreen(`${BIN}`, world.env, 160, 44);
  await waitFor((s) => s.includes("Add a chat"));
  expect(run("add", "alpha search").code).toBe(0);
  expect(run("add", "beta notify").code).toBe(0);
  const s = await waitFor((s) => s.includes("1 Alpha search pass") && s.includes("2 Beta notify stage"));
  const cs = cards();
  expect(cs).toHaveLength(2);
  expect(cs.every((c) => c.floating)).toBe(true);
  const [a, b] = cs;
  expect(b.x - (a.x + a.w)).toBeGreaterThanOrEqual(3); // a's right edge, a gap, b's left edge
  expect(a.h).toBe(b.h);
  // every card has all four corners drawn
  const rows = s.split("\n");
  for (const c of cs) {
    expect(rows[c.y - 1][c.x - 1]).toBe("┌");
    expect(rows[c.y - 1][c.x + c.w]).toBe("┐");
    expect(rows[c.y + c.h][c.x - 1]).toBe("└");
    expect(rows[c.y + c.h][c.x + c.w]).toBe("┘");
  }
});

test("rename works on pane %1 (in a prompt template %1 means the answer)", async () => {
  const c = cards().find((x) => x.id === "%1");
  expect(c).toBeDefined(); // the first chat in a fresh server is %1 — the id tmux would swap for the answer
  T("select-pane", "-t", c!.id);
  await sleep(150);
  keys("M-e");
  await waitFor((s) => s.includes("Nickname for"), 4000);
  keys("C-u"); keys("-l", "Single digit"); keys("Enter");
  await waitFor(() => T("display", "-p", "-t", c!.id, "#{@agmux_nick}") === "Single digit", 3000);
  expect(T("display", "-p", "-t", c!.id, "#{@agmux_nick}")).toBe("Single digit");
  await waitFor((s) => s.includes("named “Single digit”"), 3000); // the message covers the bottom line…
  await waitFor((s) => !s.includes("named “Single digit”"), 4000); // …until it times out
}, 12000);

test("the active card is outlined all the way round in the accent; others aren't", async () => {
  const [a, b] = cards();
  T("select-pane", "-t", b.id);
  await sleep(200);
  const s = captureColor();
  const edges = (c: typeof a) => [
    [c.x - 1, c.y - 1], [c.x + c.w, c.y - 1], [c.x - 1, c.y + c.h], [c.x + c.w, c.y + c.h], // corners
    [c.x + 2, c.y + c.h], [c.x - 1, c.y + 3], [c.x + c.w, c.y + 3],                          // bottom, left, right
  ];
  for (const [x, y] of edges(b)) expect(fgAt(s, x, y)).toBe(ACCENT);
  for (const [x, y] of edges(a)) expect(fgAt(s, x, y)).not.toBe(ACCENT);
});

test("× stays on top of the card it closes, even after that card is focused", async () => {
  const [, b] = cards();
  T("select-pane", "-t", b.id);
  await sleep(250);
  const rows = capture().split("\n");
  expect(rows[b.y - 1].slice(b.x + b.w - 4, b.x + b.w)).toContain("×");
});

test("Claude gets truecolor inside agmux, and inactive chats aren't dimmed", () => {
  expect(T("show-environment", "-g", "CLAUDE_CODE_TMUX_TRUECOLOR")).toBe("CLAUDE_CODE_TMUX_TRUECOLOR=1");
  expect(capture()).toContain("TRUECOLOR=1");
  expect(T("show", "-gv", "window-style")).toBe("default");
});

test("nickname: shown on the card and in the sidebar, kept by session id", async () => {
  expect(run("nick", "1", "Search v2").out).toContain("named “Search v2”");
  const s = await waitFor((s) => s.split("\n").some((l) => l.slice(0, 34).includes("Search v2")));
  expect(s).toContain("1 Search v2");
  expect(JSON.parse(fs.readFileSync(path.join(home, "nicknames.json"), "utf8"))).toEqual({ "11111111-aaaa": "Search v2" });
  const ls = JSON.parse(run("ls", "--json").out);
  expect(ls[0]).toMatchObject({ nick: "Search v2", title: "Alpha search pass" });
});

test("closing puts the chat under Recently closed; one click brings it back with its nickname", async () => {
  expect(run("close", "1").code).toBe(0);
  let s = await waitFor((s) => s.includes("Recently closed"));
  const recent = JSON.parse(fs.readFileSync(path.join(home, "recent.json"), "utf8"));
  expect(recent[0]).toMatchObject({ sid: "11111111-aaaa", nick: "Search v2" });
  const y = s.split("\n").findIndex((l) => l.slice(0, 34).includes("↺ Search v2"));
  expect(y).toBeGreaterThan(0);
  click(6, y);
  await waitFor(() => cards().length === 2, 4000);
  s = await waitFor((s) => s.includes("2 Search v2"));
  expect(s).toContain("2 Search v2");
  expect(JSON.parse(fs.readFileSync(path.join(home, "recent.json"), "utf8"))).toEqual([]);
});

test("u in the sidebar / agmux reopen brings back the last closed chat", async () => {
  expect(run("close", "1").code).toBe(0); // Beta notify stage
  await waitFor(() => cards().length === 1);
  expect(run("reopen").out).toContain("opened “Beta notify stage”");
  await waitFor(() => cards().length === 2);
  expect(run("reopen").out).toContain("nothing recently closed");
});

test("a chat that exits on its own also lands in Recently closed", async () => {
  const c = cards().find((x) => T("display", "-p", "-t", x.id, "#{@agmux_sid}") === "33333333-cccc")!;
  T("send-keys", "-t", c.id, "C-c"); T("send-keys", "-t", c.id, "C-c"); // the stub exits on a double Ctrl-C
  await waitFor(() => cards().length === 1, 4000);
  await waitFor(() => fs.existsSync(path.join(home, "recent.json")) && fs.readFileSync(path.join(home, "recent.json"), "utf8").includes("33333333-cccc"), 3000);
  expect(fs.readFileSync(path.join(home, "recent.json"), "utf8")).toContain("33333333-cccc");
}, 12000);

test("Recently closed: × forgets one chat, clear forgets them all; nothing reopens", async () => {
  const rf = path.join(home, "recent.json");
  const title = JSON.parse(fs.readFileSync(rf, "utf8"))[0].title as string;
  // the row is drawn in steps (name first, then age and ×): wait for the whole row, not just the name
  const row = (l: string) => l.slice(0, 34).includes("↺ " + title.slice(0, 10)) && /× $/.test(l.slice(0, 34));
  let s = await waitFor((s) => s.split("\n").some(row));
  let y = s.split("\n").findIndex(row);
  expect(s.split("\n")[y].slice(0, 34)).toMatch(/× $/);
  click(32, y);
  await waitFor(() => !fs.readFileSync(rf, "utf8").includes("33333333-cccc"), 3000);
  await waitFor((s) => !s.includes("Recently closed"));
  expect(cards()).toHaveLength(1);
  run("add", "beta notify");
  await waitFor(() => cards().length === 2);
  run("close", "2");
  s = await waitFor((s) => s.includes("Recently closed"));
  y = s.split("\n").findIndex((l) => l.includes("Recently closed"));
  const x = s.split("\n")[y].indexOf("clear");
  expect(x).toBeGreaterThan(20);
  click(x + 1, y);
  await waitFor(() => JSON.parse(fs.readFileSync(rf, "utf8")).length === 0, 3000);
  await waitFor((s) => !s.includes("Recently closed"));
  expect(cards()).toHaveLength(1);
}, 15000);

test("zoom: one card over the whole grid, again to go back", async () => {
  run("add", "beta notify");
  await waitFor(() => cards().length === 2);
  const before = cards();
  run("zoom", "1");
  await sleep(200);
  const z = cards()[0];
  expect(z.w).toBeGreaterThan(before[0].w + 20);
  expect(z.h).toBe(before[0].h);
  run("zoom", "1");
  await sleep(200);
  expect(cards()[0].w).toBe(before[0].w);
  keys("q"); // nothing: just make sure the sidebar is still alive
  await sleep(100);
});

test("drag a chat in the sidebar to reorder the grid; Shift+J/K do the same from the keyboard", async () => {
  while (cards().length < 3) { run("add", ["alpha search", "beta notify", "alpha deploy"][cards().length]); await sleep(300); }
  const before = cards();
  const sideRow = (s: string, i: number) => s.split("\n").findIndex((l) => new RegExp(`^.{1,3}${i} `).test(l.slice(0, 34)));
  let s = await waitFor((s) => sideRow(s, 3) > 0);
  // drag chat 3 up onto chat 1's row
  await drag(6, sideRow(s, 3), sideRow(s, 1));
  await waitFor(() => cards()[0].id === before[2].id, 4000);
  expect(cards().map((c) => c.id)).toEqual([before[2].id, before[0].id, before[1].id]);
  // the grid follows: the moved chat now sits in the first (top-left) slot
  await waitFor(() => cards()[0].x === Math.min(...cards().map((c) => c.x)) && cards()[0].y === Math.min(...cards().map((c) => c.y)), 3000);
  const [first] = cards();
  expect(first.x).toBe(Math.min(...cards().map((c) => c.x)));
  expect(first.y).toBe(Math.min(...cards().map((c) => c.y)));
  // keyboard: focus the sidebar, cursor on 1, Shift+J moves it down one
  T("select-pane", "-t", panes().find((p) => p.role === "sidebar")!.id);
  await sleep(200);
  keys("1"); await sleep(150);
  T("select-pane", "-t", panes().find((p) => p.role === "sidebar")!.id);
  await sleep(150);
  keys("J");
  await waitFor(() => cards()[1].id === before[2].id, 3000);
  expect(cards().map((c) => c.id)).toEqual([before[0].id, before[2].id, before[1].id]);
  // a plain click (no drag) still just focuses
  s = capture();
  click(6, sideRow(s, 3));
  await waitFor(() => T("display", "-p", "-t", cards()[2].id, "#{pane_active}") === "1", 3000);
  expect(cards().map((c) => c.id)).toEqual([before[0].id, before[2].id, before[1].id]);
}, 20000);

test("dragging the sidebar narrower gives the cards the space, and the width sticks", async () => {
  const side = panes().find((p) => p.role === "sidebar")!;
  const before = cards();
  const left0 = Math.min(...before.map((c) => c.x)), w0 = before[0].w;
  T("resize-pane", "-t", side.id, "-x", "12"); // what dragging the divider does
  await waitFor(() => Math.min(...cards().map((c) => c.x)) < left0 - 10, 4000);
  expect(Math.min(...cards().map((c) => c.x))).toBe(12 + 1 + 2); // sidebar, divider, gap, card border
  expect(cards()[0].w).toBeGreaterThan(w0);
  expect(T("show", "-gv", "@agmux_sidew")).toBe("12");
  run("reflow"); // a later re-flow (new chat, resize…) keeps the owner's width
  await sleep(200);
  expect(panes().find((p) => p.role === "sidebar")!.w).toBe(12);
  T("set", "-gu", "@agmux_sidew"); T("set", "-gu", "@agmux_sidew_applied"); run("reflow"); // back to the default for later tests
  await waitFor(() => panes().find((p) => p.role === "sidebar")!.w > 20, 3000);
}, 12000);

test("upgrade: chats opened by agmux 0.3 (tiled panes) become cards, process untouched", async () => {
  const side = panes().find((p) => p.role === "sidebar")!;
  const id = T("split-window", "-d", "-h", "-t", side.id, "-P", "-F", "#{pane_id}", "sleep 300");
  T("set", "-p", "-t", id, "@agmux_role", "chat"); T("set", "-p", "-t", id, "@agmux_seq", "99");
  const pid = T("display", "-p", "-t", id, "#{pane_pid}");
  expect(T("display", "-p", "-t", id, "#{pane_floating_flag}")).toBe("0");
  run("reflow");
  await sleep(200);
  expect(T("display", "-p", "-t", id, "#{pane_floating_flag} #{pane_pid}")).toBe(`1 ${pid}`);
  const tiled = panes().filter((p) => !p.floating).map((p) => p.role).sort();
  expect(tiled).toEqual(["backdrop", "sidebar"]);
  T("kill-pane", "-t", id);
});

describe("rename from anywhere (plain e would type into Claude)", () => {
  const nickOf = (id: string) => T("display", "-p", "-t", id, "#{@agmux_nick}");
  const answer = async (name: string) => {
    await waitFor((s) => s.includes("Nickname for"), 4000);
    expect(capture()).toContain("Nickname for");
    keys("C-u"); keys("-l", name); keys("Enter");
  };
  test("Alt-e inside a chat", async () => {
    const c = cards()[0];
    T("select-pane", "-t", c.id);
    await sleep(150);
    keys("M-e");
    await answer("Via alt");
    await waitFor(() => nickOf(c.id) === "Via alt", 3000);
    expect(nickOf(c.id)).toBe("Via alt");
    await waitFor((s) => s.includes("1 Via alt"));
  });
  test("Ctrl-b , inside a chat", async () => {
    const c = cards()[0];
    keys("C-b", ",");
    await answer("Via prefix");
    await waitFor(() => nickOf(c.id) === "Via prefix", 3000);
    expect(nickOf(c.id)).toBe("Via prefix");
  });
  test("double-click a card's title bar", async () => {
    const c = cards()[0];
    click(c.x + 8, c.y - 1); click(c.x + 8, c.y - 1);
    await answer("Via title bar");
    await waitFor(() => nickOf(c.id) === "Via title bar", 3000);
    expect(nickOf(c.id)).toBe("Via title bar");
  });
  test("the sidebar's ✎ Rename button, and an empty name clears it", async () => {
    const c = cards()[0];
    T("select-pane", "-t", c.id);
    const bar = (s: string) => s.split("\n").findIndex((l) => l.includes("✎ Rename") && l.includes("× Close"));
    const s = await waitFor((s) => bar(s) > 0 && s.split("\n")[bar(s) - 1].includes("Via title bar"), 3000);
    const y = bar(s);
    expect(s.split("\n").filter((l) => l.slice(0, 34).includes("✎")).length).toBe(1); // only the action bar, not the chat rows
    click(s.split("\n")[y].indexOf("✎") + 1, y);
    await answer("");
    await waitFor(() => nickOf(c.id) === "", 3000);
    expect(nickOf(c.id)).toBe("");
  }, 12000);
});

test("Mac Option+e (arrives as ´ when Option isn't Meta) also renames", async () => {
  const c = cards()[0];
  T("select-pane", "-t", c.id);
  await sleep(150);
  keys("-l", "´");
  await waitFor((s) => s.includes("Nickname for"), 4000);
  keys("C-u"); keys("-l", "Via option"); keys("Enter");
  await waitFor(() => T("display", "-p", "-t", c.id, "#{@agmux_nick}") === "Via option", 3000);
  expect(T("display", "-p", "-t", c.id, "#{@agmux_nick}")).toBe("Via option");
  expect(T("list-keys", "-T", "root")).toMatch(/-T root å /);
});

describe("sidebar action bar: Rename · Zoom · Close for the chat you were last in", () => {
  const barRow = (s: string) => s.split("\n").findIndex((l) => l.includes("✎ Rename") && l.includes("× Close"));
  test("acts on the last-focused chat even though clicking the sidebar focuses it", async () => {
    run("add", "alpha deploy");
    await waitFor(() => cards().length >= 2);
    const [a, b] = cards();
    T("select-pane", "-t", b.id);
    await sleep(300);
    const title = T("display", "-p", "-t", b.id, "#{?@agmux_nick,#{@agmux_nick},#{@agmux_title}}");
    let s = await waitFor((s) => barRow(s) > 0 && s.split("\n")[barRow(s) - 1].includes(title.slice(0, 15)), 3000);
    const y = barRow(s);
    expect(s.split("\n")[y - 1]).toContain(title.slice(0, 15));
    // ⤢ Zoom
    click(s.split("\n")[y].indexOf("⤢") + 1, y);
    await waitFor(() => cards().find((c) => c.id === b.id)!.w > a.w + 20, 3000);
    click(s.split("\n")[y].indexOf("⤢") + 1, y);
    await waitFor(() => cards().find((c) => c.id === b.id)!.w <= a.w + 2, 3000);
    // ✎ Rename opens the prompt
    s = capture();
    click(s.split("\n")[barRow(s)].indexOf("✎") + 1, barRow(s));
    await waitFor((s) => s.includes("Nickname for"), 4000);
    keys("C-u"); keys("-l", "Bar named"); keys("Enter");
    await waitFor(() => T("display", "-p", "-t", b.id, "#{@agmux_nick}") === "Bar named", 3000);
    // × Close closes that chat, not the sidebar or another one
    s = await waitFor((s) => s.includes("1 Bar named") || s.includes("2 Bar named"));
    const n = cards().length;
    click(s.split("\n")[barRow(s)].indexOf("× Close") + 1, barRow(s));
    await waitFor(() => cards().length === n - 1, 4000);
    expect(cards().some((c) => c.id === b.id)).toBe(false);
    expect(cards().some((c) => c.id === a.id)).toBe(true);
  }, 20000);
});

test("crash recovery: if agmux's server dies, the next `agmux` brings back the same chats, order, names and sidebar width", async () => {
  while (cards().length < 2) { run("add", ["alpha search", "beta notify"][cards().length]); await sleep(300); }
  const sid = (id: string) => T("display", "-p", "-t", id, "#{@agmux_sid}");
  run("nick", "2", "Second one");
  T("resize-pane", "-t", panes().find((p) => p.role === "sidebar")!.id, "-x", "20"); // owner drags the edge
  await waitFor(() => T("show", "-gqv", "@agmux_sidew") === "20", 3000);
  await sleep(300);
  const order = cards().map((c) => sid(c.id)).filter(Boolean); // a chat with no session yet has nothing to resume
  T("kill-server"); // a crash: nothing gets a chance to save on the way out
  closeScreen();
  await sleep(300);
  openScreen(`${BIN}`, world.env, 160, 44);
  await waitFor(() => cards().filter((c) => sid(c.id)).length === order.length, 8000);
  expect(cards().map((c) => sid(c.id)).filter(Boolean)).toEqual(order);
  expect(T("display", "-p", "-t", cards()[1].id, "#{@agmux_nick}")).toBe("Second one");
  await waitFor(() => panes().find((p) => p.role === "sidebar")?.w === 20, 4000);
  expect(panes().find((p) => p.role === "sidebar")!.w).toBe(20);
}, 25000);

test("usage bars: the sidebar shows Session and Week from ~/.agmux/limits.json; chats load the agmux-limits mod", async () => {
  if (!cards().length) { run("add", "alpha search"); await waitFor(() => cards().length === 1); }
  const soon = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(path.join(home, "limits.json"), JSON.stringify({ at: Date.now(), limits: [
    { kind: "five_hour", percentUsed: 42, resetsAt: soon(3) }, { kind: "seven_day", percentUsed: 86.5, resetsAt: soon(96) }] }));
  // wide sidebar: "Session … 42%  3h"; narrow (the crash test left it at 20): "5h … 42%"
  const s = await waitFor((s) => /^ (Session|5h) /m.test(s) && /^ (Week|Wk) /m.test(s), 4000);
  const rows = s.split("\n");
  expect(rows.find((l) => /^ (Session|5h) /.test(l))).toMatch(/━+\s+42%/);
  expect(rows.find((l) => /^ (Week|Wk) /.test(l))).toMatch(/━+\s+87%/);
  expect(T("capture-pane", "-p", "-J", "-t", cards()[0].id)).toMatch(/PLUGINS=\S*\/mod\/agmux-limits/); // -J: unwrap
}, 12000);

test("team: with team mode on, a team chat starts under its role name with the agmux-team mod; chats opened while it was off have neither", async () => {
  // a chat no other test opens, so it starts fresh here, after team.json exists
  const work = path.join(path.dirname(home), "work", "beta");
  fs.writeFileSync(path.join(world.env.AGMUX_CLAUDE_DIR, "projects", "-work-beta", "77777777-team.jsonl"), transcript(work, "Team lead chat"));
  fs.writeFileSync(path.join(home, "team.json"), JSON.stringify({ version: 1, members: [
    { name: "PM-Acme", sid: "77777777-team", project: "x", role: "pm", reportsTo: "user" }] }));
  const cfgFile = path.join(home, "config.json");
  const cfgBefore = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, "utf8") : null;
  fs.writeFileSync(cfgFile, JSON.stringify({ ...(cfgBefore ? JSON.parse(cfgBefore) : {}), team: true }));
  const added = run("add", "Team lead chat");
  expect(added.code, JSON.stringify(added)).toBe(0);
  const sidOf = (id: string) => T("display", "-p", "-t", id, "#{@agmux_sid}");
  await waitFor(() => cards().some((c) => sidOf(c.id) === "77777777-team"), 4000);
  const card = () => cards().find((c) => sidOf(c.id) === "77777777-team")!;
  // -S -: include scrollback. Adding a card re-flows the grid and shrinks the panes, so the start of
  // a long wrapped line can scroll off the visible screen into history.
  const out = () => T("capture-pane", "-p", "-J", "-S", "-", "-t", card().id);
  await waitFor(() => /fake claude/.test(out()), 4000);
  expect(out()).toMatch(/fake claude .*--plugin-dir \S*\/mod\/agmux-team -n PM-Acme --resume 77777777-team/);
  const other = cards().find((c) => sidOf(c.id) && sidOf(c.id) !== "77777777-team")!; // opened with team mode off: no mod, no name
  expect(T("capture-pane", "-p", "-J", "-S", "-", "-t", other.id)).toMatch(/fake claude .*--resume /);
  expect(T("capture-pane", "-p", "-J", "-S", "-", "-t", other.id)).not.toMatch(/agmux-team/);
  expect(T("capture-pane", "-p", "-J", "-S", "-", "-t", other.id)).not.toMatch(/ -n /);
  if (cfgBefore === null) fs.rmSync(cfgFile); else fs.writeFileSync(cfgFile, cfgBefore);
  expect(run("close", String(card().seq), "--force").code).toBe(0); // leave the grid as the next test expects
  await waitFor(() => !cards().some((c) => sidOf(c.id) === "77777777-team"), 4000);
  fs.rmSync(path.join(home, "team.json"));
}, 15000);

test("team start opens a member with no chat as a fresh named session; rotate replaces it and keeps the old id", async () => {
  const work = path.join(path.dirname(home), "work", "beta");
  const tf = path.join(home, "team.json");
  fs.writeFileSync(tf, JSON.stringify({ version: 1, projects: { x: { name: "X", dir: work } }, members: [
    { name: "Reviewer", sid: null, project: "x", role: "reviewer", reportsTo: "user" }] }));
  const cfgFile = path.join(home, "config.json"); // team mode on for this test
  const cfgBefore = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, "utf8") : null;
  fs.writeFileSync(cfgFile, JSON.stringify({ ...(cfgBefore ? JSON.parse(cfgBefore) : {}), team: true }));
  const sidOf = (id: string) => T("display", "-p", "-t", id, "#{@agmux_sid}");
  const member = () => JSON.parse(fs.readFileSync(tf, "utf8")).members[0];
  const before = cards().length;
  const started = run("team", "start", "Reviewer");
  expect(started.code, JSON.stringify(started)).toBe(0);
  const sid1 = member().sid;
  expect(sid1).toMatch(/^[0-9a-f-]{36}$/);
  await waitFor(() => cards().some((c) => sidOf(c.id) === sid1), 4000);
  const out = (sid: string) => T("capture-pane", "-p", "-J", "-t", cards().find((c) => sidOf(c.id) === sid)!.id);
  await waitFor(() => /fake claude/.test(out(sid1)), 4000);
  expect(out(sid1)).toMatch(new RegExp(`-n Reviewer --session-id ${sid1}`));
  expect(run("team", "start", "Reviewer").out).toContain("already open");
  // rotate refuses without a handoff, then replaces the chat
  expect(run("team", "rotate", "Reviewer").code).toBe(1);
  fs.mkdirSync(path.join(home, "handoffs"), { recursive: true });
  fs.writeFileSync(path.join(home, "handoffs", "Reviewer.md"), "# handoff\n- open: none\n");
  const rotated = run("team", "rotate", "Reviewer");
  expect(rotated.code, JSON.stringify(rotated)).toBe(0);
  const sid2 = member().sid;
  expect(sid2).not.toBe(sid1);
  expect(member().previous).toEqual([sid1]);
  await waitFor(() => cards().some((c) => sidOf(c.id) === sid2) && !cards().some((c) => sidOf(c.id) === sid1), 4000);
  expect(cards().length).toBe(before + 1);
  const c = cards().find((c) => sidOf(c.id) === sid2)!;
  expect(run("close", String(c.seq), "--force").code).toBe(0);
  await waitFor(() => cards().length === before, 4000);
  fs.rmSync(tf); fs.rmSync(path.join(home, "handoffs"), { recursive: true });
  if (cfgBefore === null) fs.rmSync(cfgFile); else fs.writeFileSync(cfgFile, cfgBefore);
}, 20000);

test("a chat whose claude dies instantly stays on screen with its error, instead of vanishing", async () => {
  const before = cards().length;
  const stub = path.join(home, "broken-claude");
  fs.writeFileSync(stub, "#!/bin/sh\necho 'Error: claude native binary not installed.'\nexit 1\n", { mode: 0o755 });
  const dir = fs.mkdtempSync(path.join(home, "newchat-"));
  T("set-environment", "-g", "AGMUX_CLAUDE", stub);
  try {
    expect(run("add", "--new", dir).code).toBe(0);
    await waitFor(() => cards().length === before + 1, 4000);
    await sleep(500); // long after the stub exited
    const c = cards()[cards().length - 1];
    expect(T("display", "-p", "-t", c.id, "#{pane_dead}")).toBe("1");
    expect(T("capture-pane", "-p", "-J", "-S", "-200", "-t", c.id)).toContain("native binary not installed");
    const s = await waitFor((s) => s.includes("stopped"), 3000); // the sidebar says why, not just "exited"
    expect(s).toContain("native binary");
    expect(T("display", "-p", "-t", c.id, "#{@agmux_msg}")).toContain("native binary not installed");
    expect(run("close", String(cards().length)).code).toBe(0);
    await waitFor(() => cards().length === before, 3000);
  } finally {
    T("set-environment", "-g", "AGMUX_CLAUDE", world.env.AGMUX_CLAUDE);
  }
}, 15000);
