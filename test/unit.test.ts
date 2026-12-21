// unit.test.ts — layout math, session scanning, hook payloads, settings merge, state.
import { test, expect, describe } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeWorld, transcript, line } from "./fixture";

const world = makeWorld("unit");
process.env.AGMUX_HOME = world.env.AGMUX_HOME;
process.env.AGMUX_CLAUDE_DIR = world.env.AGMUX_CLAUDE_DIR;

const L = await import("../src/layout");
const S = await import("../src/sessions");
const H = await import("../src/hooks");
const ST = await import("../src/state");
const V = await import("../src/view");
const TX = await import("../src/text");

describe("layout", () => {
  test("splitSizes fills exactly, borders included", () => {
    for (const [t, n] of [[100, 2], [101, 3], [45, 4], [7, 3]] as const) {
      const s = L.splitSizes(t, n);
      expect(s.reduce((a, b) => a + b, 0) + n - 1).toBe(t);
    }
  });
  test("column plans: 1 full, 2 side by side, 3 big-left, 4 2×2, 5–6 3×2, more tiled", () => {
    expect(L.columnPlan(1, 200)).toEqual([1]);
    expect(L.columnPlan(2, 200)).toEqual([1, 1]);
    expect(L.columnPlan(3, 200)).toEqual([1, 2]);
    expect(L.columnPlan(4, 200)).toEqual([2, 2]);
    expect(L.columnPlan(5, 200)).toEqual([2, 2, 1]);
    expect(L.columnPlan(6, 200)).toEqual([2, 2, 2]);
    expect(L.columnPlan(7, 200)).toEqual([3, 2, 2]);
    expect(L.columnPlan(9, 200)).toEqual([3, 3, 3]);
  });
  test("narrow windows use fewer columns", () => {
    expect(L.columnPlan(6, 80)).toEqual([3, 3]);
    expect(L.columnPlan(4, 30)).toEqual([4]);
  });
  test("3 chats: left pane is the big one", () => {
    const c = L.windowCell(0, [1, 2, 3], 200, 50);
    const lv = L.leaves(c);
    const left = lv.find((x) => x.id === 1)!, right = lv.find((x) => x.id === 2)!;
    expect(left.h).toBe(50);
    expect(left.w).toBeGreaterThan(right.w);
  });
  test("every layout is valid for 0..12 chats at several sizes", () => {
    for (const [W, H] of [[200, 50], [150, 40], [100, 30], [80, 24]]) for (let n = 0; n <= 12; n++) {
      const ids = Array.from({ length: n }, (_, i) => i + 1);
      const c = L.windowCell(0, ids, W, H);
      expect(L.validate(c)).toBe(true);
      expect(L.leaves(c).map((x) => x.id).sort((a, b) => a - b)).toEqual([0, ...ids]);
    }
  });
  test("sidebar fills the window when there are no chats", () => {
    expect(L.layoutString(0, [], 120, 40)).toMatch(/^[0-9a-f]{4},120x40,0,0,0$/);
  });
  test("checksum matches tmux's for a known layout", () => {
    // the classic example from tmux's own docs: "bb62,159x48,0,0{79x48,0,0,79x48,80,0}"
    expect(L.checksum("159x48,0,0{79x48,0,0,79x48,80,0}")).toBe("bb62");
  });
});

describe("session scanning", () => {
  test("finds chats newest first, hides claude-mem observers", () => {
    const { chats } = S.scan(path.join(world.dir, "claude", "projects"), { useCache: false });
    expect(chats.map((c) => c.title)).toEqual(["Alpha search pass", "Billing dashboard redesign", "Beta live elsewhere", "Alpha deploy", "Beta notify stage"]);
    expect(chats.every((c) => !c.cwd.includes(".claude-mem"))).toBe(true);
    expect(chats[0].lastReply).toBe("reply from Alpha search pass");
  });
  test("warm scan reads nothing; a changed file is re-read alone", () => {
    const dir = path.join(world.dir, "claude", "projects");
    S.scan(dir);
    const warm = S.scan(dir);
    expect(warm.stats.read).toBe(0);
    const f = path.join(dir, "-work-alpha", "22222222-bbbb.jsonl");
    fs.appendFileSync(f, line({ type: "custom-title", customTitle: "Deploy to prod" }));
    const again = S.scan(dir);
    expect(again.stats.read).toBe(1);
    expect(again.chats.find((c) => c.id === "22222222-bbbb")!.title).toBe("Deploy to prod");
  });
  test("big transcripts: only head + tail are read; title from the tail wins", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agmux-big-"));
    const proj = path.join(dir, "p"); fs.mkdirSync(proj);
    const filler = line({ type: "assistant", message: { content: [{ type: "text", text: "x".repeat(2000) }] } }).repeat(3000); // ~6MB
    const f = path.join(proj, "big.jsonl");
    fs.writeFileSync(f, transcript("/tmp", "Old title", filler) + line({ type: "custom-title", customTitle: "Final name" }));
    const t0 = performance.now();
    const { chats } = S.scan(dir, { useCache: false });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(chats[0].title).toBe("Final name");
    expect(chats[0].cwd).toBe("/tmp");
  });
  test("parseTail survives a cut first line", () => {
    const t = S.parseTail('tle":"cut"}\n' + line({ aiTitle: "Whole" }), true);
    expect(t.ai).toBe("Whole");
  });
  test("live locks: alive pid counts, dead pid ignored, own panes excluded", () => {
    const locks = path.join(world.dir, "claude", "sessions");
    const live = S.liveElsewhere(new Set(), locks);
    expect(live.has("44444444-dddd")).toBe(true);
    expect(live.has("33333333-cccc")).toBe(false);
    expect(S.liveElsewhere(new Set([world.livePid]), locks).size).toBe(0);
  });
  test("filter: every word must match title or folder", () => {
    const rows = [{ title: "Search quality", cwd: "/x/Acme" }, { title: "Deploy", cwd: "/x/other" }];
    expect(S.filterChats(rows, "acme search")).toHaveLength(1);
    expect(S.filterChats(rows, "")).toHaveLength(2);
  });
  test("git branch read from .git/HEAD without git", () => {
    expect(S.gitBranch(world.work.alpha)).toBe("feat-search");
    expect(S.gitBranch(path.join(world.work.alpha, "sub", "dir"))).toBe("feat-search");
  });
});

describe("hooks", () => {
  const base: any = { state: "idle", ring: false, unread: 0, msg: "", sid: "s1", title: "T" };
  const ev = (event: string, payload: object) => H.parseEvent(`${event}\t%3\n${JSON.stringify(payload)}`)!;

  test("event file parsing, including truncated payloads", () => {
    expect(ev("Stop", { session_id: "abc" })).toEqual({ event: "Stop", pane: "%3", payload: { session_id: "abc" } });
    const cut = H.parseEvent(`Notification\t%7\n{"session_id":"x1","message":"Allow Bash?","transcript_path":"/t`)!;
    expect(cut.payload.message).toBe("Allow Bash?");
    expect(H.parseEvent("garbage")).toBeNull();
  });
  test("Notification rings when not focused", () => {
    const n = H.applyEvent(base, ev("Notification", { message: "Claude needs your permission to use Bash" }), false);
    expect(n).toMatchObject({ state: "needs", ring: true, unread: 1, msg: "Claude needs your permission to use Bash" });
  });
  test("Notification while focused: state shows, no ring", () => {
    expect(H.applyEvent(base, ev("Notification", { message: "x" }), true)).toMatchObject({ state: "needs", ring: false, unread: 0 });
  });
  test("Stop rings 'done' with the reply; focused Stop goes idle", () => {
    const n = H.applyEvent({ ...base, state: "working" }, ev("Stop", { last_assistant_message: "All tests pass." }), false);
    expect(n).toMatchObject({ state: "done", ring: true, unread: 1, msg: "All tests pass." });
    expect(H.applyEvent({ ...base, state: "working" }, ev("Stop", {}), true).state).toBe("idle");
  });
  test("60s idle nudge doesn't re-ring", () => {
    const n = H.applyEvent(base, ev("Notification", { message: "Claude is waiting for your input", notification_type: "idle_prompt" }), false);
    expect(n).toEqual(base);
  });
  test("prompt → working; tool use after approval → working; session id follows SessionStart", () => {
    expect(H.applyEvent(base, ev("UserPromptSubmit", { prompt: "hi" }), true).state).toBe("working");
    expect(H.applyEvent({ ...base, state: "needs" }, ev("PostToolUse", {}), true).state).toBe("working");
    const fresh = H.applyEvent({ ...base, state: "new", sid: "", title: "" }, ev("SessionStart", { session_id: "new-id" }), true);
    expect(fresh).toMatchObject({ sid: "new-id", state: "idle" });
    expect(H.applyEvent(fresh, ev("UserPromptSubmit", { prompt: "fix the\nlogin bug" }), true).title).toBe("fix the login bug");
  });
  test("focus clears ring and unread", () => {
    expect(H.applyFocus({ ...base, state: "done", ring: true, unread: 3 })).toMatchObject({ state: "idle", ring: false, unread: 0 });
  });
  test("settings merge keeps other hooks, is idempotent, uninstalls cleanly", () => {
    const other = { model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "claude-mem stop" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }] } };
    const once = H.withHooks(other as any, "/x/bin/agmux-hook");
    const twice = H.withHooks(once, "/x/bin/agmux-hook");
    expect(twice).toEqual(once);
    expect(H.hooksInstalled(once)).toBe(true);
    expect(once.hooks!.Stop).toHaveLength(2);
    expect(once.hooks!.Stop[0].hooks[0].command).toBe("claude-mem stop");
    expect(H.withoutHooks(once)).toEqual(other as any);
  });
  test("install/uninstall on a real file backs it up and round-trips", () => {
    const f = path.join(world.dir, "settings-test.json");
    fs.writeFileSync(f, JSON.stringify({ theme: "dark", hooks: { Stop: [{ hooks: [{ type: "command", command: "keep-me" }] }] } }));
    const r = H.install(f, "/x/bin/agmux-hook");
    expect(r.changed).toBe(true);
    expect(fs.existsSync(r.backup!)).toBe(true);
    expect(H.install(f, "/x/bin/agmux-hook").changed).toBe(false);
    H.uninstall(f);
    expect(JSON.parse(fs.readFileSync(f, "utf8"))).toEqual({ theme: "dark", hooks: { Stop: [{ hooks: [{ type: "command", command: "keep-me" }] }] } });
  });
  test("refuses to rewrite invalid JSON", () => {
    const f = path.join(world.dir, "bad.json");
    fs.writeFileSync(f, "{ not json");
    expect(() => H.install(f)).toThrow();
    expect(fs.readFileSync(f, "utf8")).toBe("{ not json");
  });
  test("the hook command is a no-op outside agmux and always exits 0", () => {
    const run = (env: Record<string, string>) => Bun.spawnSync(["sh", "-c", H.hookCommand("Stop", "/nonexistent/agmux-hook")], { env, stdin: "ignore" });
    expect(run({ PATH: process.env.PATH! }).exitCode).toBe(0);
    expect(run({ PATH: process.env.PATH!, AGMUX_PANE: "1" }).exitCode).toBe(0);
  });
  test("agmux-hook writes one event file, fast", () => {
    const hook = (home: string) => Bun.spawnSync([path.join(import.meta.dir, "..", "bin", "agmux-hook"), "Notification"], {
      env: { PATH: process.env.PATH!, AGMUX_PANE: "1", TMUX_PANE: "%9", AGMUX_HOME: home }, stdin: new TextEncoder().encode('{"message":"hi"}'),
    });
    // macOS checks a script the first time it runs from a fresh clone; time the steady-state call
    hook(fs.mkdtempSync(path.join(os.tmpdir(), "agmux-hook-warm-")));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agmux-hook-"));
    const t0 = performance.now();
    const p = hook(home);
    const ms = performance.now() - t0;
    expect(p.exitCode).toBe(0);
    const files = fs.readdirSync(path.join(home, "events"));
    expect(files).toHaveLength(1);
    expect(H.parseEvent(fs.readFileSync(path.join(home, "events", files[0]), "utf8"))).toMatchObject({ event: "Notification", pane: "%9", payload: { message: "hi" } });
    expect(ms).toBeLessThan(100);
  });
});

describe("state", () => {
  test("restore file round-trips and ignores agmux v0.1's format", () => {
    const f = path.join(world.dir, "st.json");
    ST.saveOpenSet([{ sid: "a", cwd: "/x", title: "A" }, { sid: "", cwd: "/y", title: "no id" }], f);
    expect(ST.loadOpenSet(f)).toEqual([{ sid: "a", cwd: "/x", title: "A" }]);
    fs.writeFileSync(f, JSON.stringify({ workspaces: [] }));
    expect(ST.loadOpenSet(f)).toEqual([]);
  });
  test("pane options are one line and escape tmux '#'", () => {
    const o = Object.fromEntries(ST.stateOptions({ title: "fix #12\nnow", msg: "a\tb" }));
    expect(o["@agmux_title"]).toBe("fix ##12 now");
    expect(ST.unhash(o["@agmux_title"])).toBe("fix #12 now");
  });
  test("never-open matches title, lock name or id", () => {
    const cfg = { neverOpen: ["Billing dashboard redesign", "abc-123"] };
    expect(ST.isNeverOpen(cfg, { title: "billing dashboard redesign" })).toBe(true);
    expect(ST.isNeverOpen(cfg, { title: "Billing" }, "Billing dashboard redesign")).toBe(true);
    expect(ST.isNeverOpen(cfg, { id: "abc-123", title: "x" })).toBe(true);
    expect(ST.isNeverOpen(cfg, { title: "other" })).toBe(false);
  });
});

describe("sidebar view", () => {
  const pane = (o: Partial<import("../src/state").Pane>): any => ({ id: "%1", role: "chat", sid: "s", title: "Chat", cwd: "/x", state: "idle", ring: false, unread: 0, msg: "",
    seq: 1, forPane: "", active: false, dead: false, pid: 1, left: 0, top: 0, width: 80, height: 20, floating: false, branch: "main", folder: "~/x", ...o });
  const m = (chats: any[], extra = {}): any => ({ chats, activeId: "", sidebarActive: false, cursor: 0, saved: 0, scroll: 0, ...extra });
  const text = (v: { rows: { spans: any[] }[] }, w: number) => v.rows.map((r) => TX.plain(r.spans, w)).join("\n");

  test("every row is exactly the pane width, even with emoji and CJK titles", () => {
    const v = V.render(m([pane({ title: "修复 login 🐛 bug with a very long title indeed" }), pane({ id: "%2", title: "x", ring: true, state: "needs", unread: 12, msg: "Allow?" })]), 32, 30);
    for (const r of v.rows) expect(TX.width(TX.plain(r.spans, 32))).toBe(32);
  });
  test("ringing chat shows needs-you text, badge and a click target for ×", () => {
    const v = V.render(m([pane({ ring: true, state: "needs", unread: 2, msg: "Allow Bash?" })]), 32, 24);
    const t = text(v, 32);
    expect(t).toContain("● needs you · Allow Bash?");
    expect(t).toContain(" 2 ");
    expect(V.hit(v.regions, 30, 1)).toEqual({ do: "close", pane: "%1" });
    expect(V.hit(v.regions, 5, 1)).toEqual({ do: "focus", pane: "%1" });
  });
  test("Add chat button is clickable", () => {
    const v = V.render(m([pane({})]), 32, 24);
    const y = v.rows.findIndex((r) => TX.plain(r.spans, 32).includes("Add chat"));
    expect(V.hit(v.regions, 3, y)).toEqual({ do: "add" });
  });
  test("empty state offers add / find / new / restore", () => {
    const v = V.render(m([], { saved: 3 }), 100, 30);
    const t = text(v, 100);
    for (const s of ["Add a chat", "Find a chat", "New chat in a folder", "Restore last 3 chats"]) expect(t).toContain(s);
  });
  test("many chats switch to compact rows and scroll", () => {
    const chats = Array.from({ length: 12 }, (_, i) => pane({ id: `%${i + 1}`, title: `Chat ${i + 1}` }));
    const t = text(V.render(m(chats), 32, 30), 32);
    expect(t).toContain("of 12 · scroll");
  });
});

describe("0.4: cards, nicknames, recently closed", () => {
  const pane = (o: any): any => ({ id: "%1", role: "chat", sid: "s", title: "Chat", cwd: "/x", state: "idle", ring: false, unread: 0, msg: "",
    seq: 1, forPane: "", active: false, dead: false, pid: 1, left: 0, top: 0, width: 80, height: 20, floating: true, branch: "", folder: "~/x", nick: "", hidden: false, ...o });
  const m = (chats: any[], extra = {}): any => ({ chats, activeId: "", sidebarActive: false, cursor: 0, saved: 0, scroll: 0, ...extra });
  const text = (v: { rows: { spans: any[] }[] }, w: number) => v.rows.map((r) => TX.plain(r.spans, w)).join("\n");

  test("cards tile the card area with a gap, never overlap, never leave the window", () => {
    for (const [W, H] of [[200, 50], [160, 44], [120, 40], [90, 30]])
      for (let n = 1; n <= 12; n++) {
        const rs = L.cardRects(n, W, H), a = L.cardArea(W, H, n);
        expect(rs).toHaveLength(n);
        for (const r of rs) {
          expect(r.x).toBeGreaterThanOrEqual(a.x); expect(r.y).toBeGreaterThanOrEqual(0);
          expect(r.x + r.w).toBeLessThanOrEqual(W); expect(r.y + r.h).toBeLessThanOrEqual(H);
          if (n <= 6 || W >= 160) { expect(r.w).toBeGreaterThanOrEqual(3); expect(r.h).toBeGreaterThanOrEqual(3); } // room for text
        }
        for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
          const [p, q] = [rs[i], rs[j]];
          const apart = p.x + p.w < q.x || q.x + q.w < p.x || p.y + p.h < q.y || q.y + q.h < p.y; // ≥1 cell between
          expect(apart).toBe(true);
        }
      }
  });
  test("base layout string is valid for tmux (checksum + exact fill)", () => {
    const s = L.baseLayoutString(0, 5, 160, 44, 3);
    const body = s.slice(5);
    expect(s.slice(0, 4)).toBe(L.checksum(body));
    expect(body).toMatch(/^160x44,0,0\{\d+x44,0,0,0,\d+x44,\d+,0,5\}$/);
  });
  test("nicknames: per session id, one clean line, empty clears", () => {
    const f = path.join(world.dir, "nicks.json");
    ST.setNick("a", "  Payments\nrefactor #2 ", f);
    expect(ST.loadNicks(f)).toEqual({ a: "Payments refactor 2" });
    ST.setNick("a", "", f);
    expect(ST.loadNicks(f)).toEqual({});
    expect(ST.label({ nick: "Mine", title: "AI title" })).toBe("Mine");
    expect(ST.label({ nick: "", title: "AI ##title" })).toBe("AI #title");
  });
  test("recently closed: newest first, one per chat, capped, double reports merged", () => {
    const f = path.join(world.dir, "recent.json");
    ST.pushRecent({ sid: "a", cwd: "/a", title: "A", nick: "Alpha" }, f, 1000);
    ST.pushRecent({ sid: "b", cwd: "/b", title: "B" }, f, 2000);
    ST.pushRecent({ sid: "a", cwd: "/a", title: "A" }, f, 5000); // stale second report without the nickname
    const r = ST.loadRecent(f);
    expect(r.map((x) => x.sid)).toEqual(["a", "b"]);
    expect(r[0]).toMatchObject({ nick: "Alpha", closedAt: 1000 });
    for (let i = 0; i < 30; i++) ST.pushRecent({ sid: "s" + i, cwd: "/", title: "t" }, f, 100_000 + i * 20_000);
    expect(ST.loadRecent(f)).toHaveLength(ST.RECENT_MAX);
    ST.dropRecent("s29", f);
    expect(ST.loadRecent(f).some((x) => x.sid === "s29")).toBe(false);
  });
  test("sidebar shows nicknames and a clickable Recently closed list", () => {
    const now = Date.now();
    const v = V.render(m([pane({ nick: "Search v2", title: "Alpha search pass" })], { recent: [{ sid: "z", cwd: "/", title: "Old one", closedAt: now - 5 * 60_000 }] }), 34, 40);
    const t = text(v, 34);
    expect(t).toContain("1 Search v2");
    expect(t).not.toContain("Alpha search pass");
    expect(t).toContain("Recently closed");
    const y = v.rows.findIndex((r) => TX.plain(r.spans, 34).includes("↺ Old one"));
    expect(TX.plain(v.rows[y].spans, 34)).toMatch(/5m  × $/);
    expect(V.hit(v.regions, 10, y)).toEqual({ do: "reopen", sid: "z" });
    expect(V.hit(v.regions, 32, y)).toEqual({ do: "forget", sid: "z" });
    const hy = v.rows.findIndex((r) => TX.plain(r.spans, 34).includes("Recently closed"));
    expect(TX.plain(v.rows[hy].spans, 34)).toMatch(/clear $/);
    expect(V.hit(v.regions, 30, hy)).toEqual({ do: "forgetAll" });
    expect(V.hit(v.regions, 5, hy)).toBeNull();
    for (const r of v.rows) expect(TX.width(TX.plain(r.spans, 34))).toBe(34);
  });
  test("a tall chat list wins: Recently closed only uses leftover space", () => {
    const chats = Array.from({ length: 6 }, (_, i) => pane({ id: "%" + i, seq: i + 1 }));
    const v = V.render(m(chats, { recent: [{ sid: "z", cwd: "/", title: "Old", closedAt: 0 }] }), 34, 30);
    expect(v.rows).toHaveLength(30);
    expect(text(v, 34)).toContain("Add chat");
  });
  test("empty screen offers recently closed chats", () => {
    const v = V.render(m([], { recent: [{ sid: "z", cwd: "/", title: "Old", nick: "Nick", closedAt: Date.now() }] }), 80, 30);
    const y = v.rows.findIndex((r) => TX.plain(r.spans, 80).includes("↺  Nick"));
    expect(y).toBeGreaterThan(0);
    const x = TX.plain(v.rows[y].spans, 80).indexOf("↺");
    expect(V.hit(v.regions, x + 3, y)).toEqual({ do: "reopen", sid: "z" });
    const line = TX.plain(v.rows[y].spans, 80);
    expect(V.hit(v.regions, line.indexOf("×"), y)).toEqual({ do: "forget", sid: "z" });
    const hy = v.rows.findIndex((r) => TX.plain(r.spans, 80).includes("Recently closed"));
    expect(V.hit(v.regions, TX.plain(v.rows[hy].spans, 80).indexOf("clear"), hy)).toEqual({ do: "forgetAll" });
  });
  test("clearRecent empties the list; a long nickname still leaves room for ×", () => {
    const f = path.join(world.dir, "recent2.json");
    ST.pushRecent({ sid: "a", cwd: "/", title: "A" }, f); ST.pushRecent({ sid: "b", cwd: "/", title: "B" }, f);
    ST.clearRecent(f);
    expect(ST.loadRecent(f)).toEqual([]);
    const v = V.render(m([pane({})], { recent: [{ sid: "z", cwd: "/", title: "x".repeat(80), closedAt: 0 }] }), 24, 40);
    const y = v.rows.findIndex((r) => TX.plain(r.spans, 24).includes("↺"));
    expect(TX.plain(v.rows[y].spans, 24)).toMatch(/× $/);
    for (const r of v.rows) expect(TX.width(TX.plain(r.spans, 24))).toBe(24);
  });
  test("a dead chat's reason: the error line from its output, and the sidebar shows it", async () => {
    const G = await import("../src/grid");
    expect(G.pickError("\nError: claude native binary not installed.\n\nEither postinstall did not run\nchat failed to start or crashed (exit 1) — x\n")).toBe("Error: claude native binary not installed.");
    expect(G.pickError("zsh: command not found: claude\nPane is dead (status 127)")).toBe("zsh: command not found: claude");
    expect(G.pickError("just some text\nlast line\n")).toBe("last line");
    expect(G.pickError("")).toBe("");
    const v = V.render(m([pane({ dead: true, msg: "Error: boom" })]), 34, 30);
    expect(text(v, 34)).toContain("✕ stopped · Error: boom");
    expect(text(V.render(m([pane({ dead: true, msg: "" })]), 34, 30), 34)).toContain("exited · click × to close");
  });
  test("narrow sidebar: the Recently closed header keeps “clear” whole and clickable", () => {
    const v = V.render(m([pane({})], { recent: [{ sid: "z", cwd: "/", title: "Old", closedAt: 0 }] }), 20, 40);
    const hy = v.rows.findIndex((r) => TX.plain(r.spans, 20).startsWith(" Recent"));
    const line = TX.plain(v.rows[hy].spans, 20);
    expect(line).toMatch(/clear $/);
    expect(V.hit(v.regions, line.indexOf("clear"), hy)).toEqual({ do: "forgetAll" });
  });
  test("ago() is short", () => {
    expect(V.ago(1000, 1000 + 30_000)).toBe("now");
    expect(V.ago(0, 3 * 3600_000)).toBe("3h");
    expect(V.ago(0, 2 * 86400_000)).toBe("2d");
  });
});

describe("nickname prompt template", () => {
  test("never contains %1…%9 (tmux would put the typed name there instead of the pane id)", async () => {
    const G = await import("../src/grid");
    for (const id of ["%1", "%9", "%12", "%103"]) {
      const t = G.nickTemplate(id, "/bin/agmux");
      expect(t.replace(/%%%/g, "")).not.toMatch(/%[0-9]/);
      expect(t).toContain(`--pane-n ${id.slice(1)} `);
    }
  });
});

describe("drag to reorder", () => {
  const pane = (o: any): any => ({ id: "%1", role: "chat", sid: "s", title: "Chat", cwd: "/x", state: "idle", ring: false, unread: 0, msg: "",
    seq: 1, forPane: "", active: false, dead: false, pid: 1, left: 0, top: 0, width: 80, height: 20, floating: true, branch: "", folder: "~/x", nick: "", hidden: false, ...o });
  test("the chat it would land on gets a ▶ marker while dragging", () => {
    const chats = [pane({ id: "%1", title: "One", seq: 1 }), pane({ id: "%2", title: "Two", seq: 2 })];
    const v = V.render({ chats, activeId: "", sidebarActive: true, cursor: 0, saved: 0, scroll: 0, dragging: "%2", dropOver: "%1" } as any, 34, 30);
    const row = v.rows.map((r) => TX.plain(r.spans, 34)).find((l) => l.includes("1 One"))!;
    expect(row.startsWith("▶")).toBe(true);
    const plain = V.render({ chats, activeId: "", sidebarActive: true, cursor: 0, saved: 0, scroll: 0 } as any, 34, 30);
    expect(plain.rows.map((r) => TX.plain(r.spans, 34)).join("\n")).not.toContain("▶");
  });
});

describe("usage limit bars", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const lim = (p5: number, p7: number, r5 = "2026-12-03T15:00:00Z") => [
    { kind: "five_hour", percentUsed: p5, resetsAt: r5 }, { kind: "seven_day", percentUsed: p7, resetsAt: "2026-12-07T12:00:00Z" }];
  const m = (limits: any) => ({ chats: [], activeId: "", sidebarActive: false, cursor: 0, saved: 0, scroll: 0, limits } as any);
  test("Session + Week rows, exact width at any sidebar width, percent and time to reset", () => {
    for (const w of [14, 20, 27, 28, 34, 60]) {
      const rows = V.limitRows(m(lim(42, 86.5)), w, now);
      expect(rows).toHaveLength(2);
      for (const r of rows) expect(TX.width(TX.plain(r.spans, w))).toBe(w);
    }
    const [s, wk] = V.limitRows(m(lim(42, 86.5)), 34, now).map((r) => TX.plain(r.spans, 34));
    expect(s).toMatch(/^ Session .* 42%   3h $/);
    expect(wk).toMatch(/^ Week .* 87%   4d $/);
  });
  test("amber from 80%, red from 95%; a window past its reset reads empty", () => {
    const fg = (p: number) => (V.limitRows(m(lim(p, 1)), 34, now)[0].spans[1][1] as any).fg;
    expect(fg(50)).toBe(V.limitRows(m(lim(50, 1)), 34, now)[1].spans[1][1]!.fg); // both accent
    expect(fg(85)).toBe("#e0b36a");
    expect(fg(97)).toBe("#e07a7a");
    const reset = TX.plain(V.limitRows(m(lim(99, 1, "2026-12-03T11:00:00Z")), 34, now)[0].spans, 34);
    expect(reset).toContain(" 0%");
  });
  test("no limits (API billing, or before the first reading): no rows", () => {
    expect(V.limitRows(m(undefined), 34, now)).toEqual([]);
    expect(V.limitRows(m([]), 34, now)).toEqual([]);
  });
});

describe("hide", () => {
  const pane = (o: any): any => ({ id: "%1", role: "chat", sid: "s", title: "Chat", cwd: "/x", state: "idle", ring: false, unread: 0, msg: "",
    seq: 1, forPane: "", active: false, dead: false, pid: 1, left: 0, top: 0, width: 80, height: 20, floating: true, branch: "", folder: "~/x", nick: "", hidden: false, ...o });
  const m = (chats: any[], extra = {}): any => ({ chats, activeId: "", sidebarActive: false, cursor: 0, saved: 0, scroll: 0, ...extra });
  const text = (v: { rows: { spans: any[] }[] }, w: number) => v.rows.map((r) => TX.plain(r.spans, w)).join("\n");

  test("the hidden flag is read from tmux; shownOf / hiddenOf split the chats", () => {
    const F = "\x1f";
    const row = (id: string, seq: number, hidden: string) => [id, "chat", "s" + id, "T", "/x", "idle", "", "", "", seq, "", "0", "0", "1", "0", "0", "80", "20", "1", "", "", "", hidden].join(F);
    const ps = ST.parsePanes([row("%1", 1, "1"), row("%2", 2, ""), row("%3", 3, "")].join("\n"));
    expect(ps.map((p) => p.hidden)).toEqual([true, false, false]);
    expect(ST.shownOf(ps).map((p) => p.id)).toEqual(["%2", "%3"]);
    expect(ST.hiddenOf(ps).map((p) => p.id)).toEqual(["%1"]);
    expect(ST.chatsOf(ps)).toHaveLength(3); // still open: counts for limits, restore, "running elsewhere"
  });

  test("the sidebar lists hidden chats with their state; a click unhides", () => {
    const h = [pane({ id: "%7", title: "Deploy run", state: "working" }), pane({ id: "%8", title: "Search", state: "needs", ring: true })];
    const v = V.render(m([pane({ id: "%1", title: "Visible" })], { hidden: h }), 36, 44);
    const t = text(v, 36);
    expect(t).toContain("Hidden · 2 running");
    expect(t).toMatch(/◌ Deploy run\s+working…/);
    expect(t).toMatch(/◌ Search\s+● needs you/);
    const y = v.rows.findIndex((r) => TX.plain(r.spans, 36).includes("◌ Search"));
    expect(V.hit(v.regions, 5, y)).toEqual({ do: "unhide", pane: "%8" });
  });

  test("the action bar has a Hide button for the target chat", () => {
    const v = V.render(m([pane({ id: "%1", title: "Visible" })], { activeId: "%1" }), 36, 44);
    const y = v.rows.findIndex((r) => TX.plain(r.spans, 36).includes("◌ Hide"));
    expect(y).toBeGreaterThan(0);
    const x = TX.plain(v.rows[y].spans, 36).indexOf("◌ Hide");
    expect(V.hit(v.regions, x, y)).toEqual({ do: "hide", pane: "%1" });
  });

  test("with every chat hidden, the empty sidebar still lists them", () => {
    const v = V.render(m([], { hidden: [pane({ id: "%9", title: "Background job" })] }), 40, 40);
    const t = text(v, 40);
    expect(t).toContain("Add a chat");
    expect(t).toContain("◌ Background job");
    const y = v.rows.findIndex((r) => TX.plain(r.spans, 40).includes("◌ Background job"));
    expect(V.hit(v.regions, 12, y)).toEqual({ do: "unhide", pane: "%9" });
  });
});

test("hide: a narrow (20-col) sidebar still shows Hide, with a shorter Keep label", () => {
  const p: any = { id: "%1", role: "chat", sid: "s", title: "Chat", cwd: "/x", state: "idle", ring: false, unread: 0, msg: "",
    seq: 1, forPane: "", active: false, dead: false, pid: 1, left: 0, top: 0, width: 80, height: 20, floating: true, branch: "", folder: "", nick: "", hidden: false };
  const v = V.render({ chats: [p], activeId: "%1", sidebarActive: false, cursor: 0, saved: 0, scroll: 0 } as any, 20, 40);
  const y = v.rows.findIndex((r) => TX.plain(r.spans, 20).includes("◌ Hide"));
  expect(y).toBeGreaterThan(0);
  expect(TX.plain(v.rows[y].spans, 20)).toContain("⚐ Keep ");
  expect(V.hit(v.regions, TX.plain(v.rows[y].spans, 20).indexOf("◌ Hide"), y)).toEqual({ do: "hide", pane: "%1" });
  expect(V.hit(v.regions, 3, y)).toEqual({ do: "keep", pane: "%1" });
});
