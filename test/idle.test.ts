// idle.test.ts — which chats close themselves for being idle and the config behind it.
import { test, expect, describe } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { idleToClose, loadConfig, isKept, setKept, IDLE_CLOSE_MIN, type Pane } from "../src/state";

const chat = (id: string, o: Partial<Pane> = {}): Pane => ({
  id, role: "chat", sid: `sid-${id}`, title: id, cwd: "/w", state: "idle", ring: false, unread: 0, msg: "", seq: 1, forPane: "",
  active: false, dead: false, pid: 1, left: 0, top: 0, width: 80, height: 20, floating: true, branch: "", folder: "", nick: "", hidden: false, ...o,
});
const now = 10_000_000;
const old = (ids: string[]) => new Map(ids.map((i) => [i, now - 36 * 60_000]));

describe("idle chats that close", () => {
  test("a seen, idle chat untouched for 35 min closes", () =>
    expect(idleToClose([chat("%1")], old(["%1"]), now, 35, "").map((c) => c.id)).toEqual(["%1"]));
  test("34 minutes is not enough", () =>
    expect(idleToClose([chat("%1")], new Map([["%1", now - 34 * 60_000]]), now, 35, "")).toEqual([]));
  test("never closes: unseen (ring or unread), needs you, working, done, new, dead, the pane you're on, a kept chat", () => {
    const cs = [
      chat("%1", { ring: true }), chat("%2", { unread: 2 }), chat("%3", { state: "needs" }), chat("%4", { state: "working" }),
      chat("%5", { state: "done" }), chat("%6", { state: "new" }), chat("%7", { dead: true }), chat("%8"), chat("%9"),
    ];
    const ids = cs.map((c) => c.id);
    expect(idleToClose(cs, old(ids), now, 35, "%8", (c) => c.id === "%9")).toEqual([]);
  });
  test("a chat with no clock yet starts it now (never closes at once)", () =>
    expect(idleToClose([chat("%1")], new Map(), now, 35, "")).toEqual([]));
  test("0 minutes turns it off", () => expect(idleToClose([chat("%1")], old(["%1"]), now, 0, "")).toEqual([]));
});

describe("config", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agmux-idle-"));
  const f = path.join(dir, "config.json");
  test("defaults: 35 minutes, kanban on", () => {
    expect(loadConfig(path.join(dir, "missing.json"))).toMatchObject({ idleCloseMinutes: IDLE_CLOSE_MIN, kanban: true });
    fs.writeFileSync(f, JSON.stringify({ neverOpen: [] }));
    expect(loadConfig(f)).toMatchObject({ idleCloseMinutes: 35, kanban: true });
  });
  test("can be changed or turned off; bad values fall back", () => {
    fs.writeFileSync(f, JSON.stringify({ idleCloseMinutes: 0, kanban: false }));
    expect(loadConfig(f)).toMatchObject({ idleCloseMinutes: 0, kanban: false });
    fs.writeFileSync(f, JSON.stringify({ idleCloseMinutes: -5 }));
    expect(loadConfig(f).idleCloseMinutes).toBe(35);
  });
  test("team mode is off unless set to exactly true", () => {
    expect(loadConfig(path.join(dir, "missing.json")).team).toBe(false);
    fs.writeFileSync(f, JSON.stringify({ team: "yes" }));
    expect(loadConfig(f).team).toBe(false);
    fs.writeFileSync(f, JSON.stringify({ team: true }));
    expect(loadConfig(f).team).toBe(true);
  });
});

describe("keep open", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agmux-keep-"));
  const f = path.join(dir, "config.json");
  test("matches by session id, title or nickname, any case", () => {
    const cfg = { keepOpen: ["deployment", "sid-x"] };
    expect(isKept(cfg, { title: "Deployment" })).toBe(true);
    expect(isKept(cfg, { sid: "sid-x", title: "Other" })).toBe(true);
    expect(isKept(cfg, { title: "x", nick: "DEPLOYMENT" })).toBe(true);
    expect(isKept(cfg, { sid: "sid-y", title: "Search" })).toBe(false);
  });
  test("setKept turns it on and off and keeps the rest of config.json", () => {
    fs.writeFileSync(f, JSON.stringify({ neverOpen: ["a"], idleCloseMinutes: 20, keepOpen: ["Deployment"] }));
    const c = { sid: "sid-s", title: "Search" };
    setKept(c, true, f);
    expect(loadConfig(f)).toMatchObject({ neverOpen: ["a"], idleCloseMinutes: 20, keepOpen: ["Deployment", "sid-s", "Search"] });
    expect(isKept(loadConfig(f), c)).toBe(true);
    setKept(c, true, f); // twice: still one entry
    expect(loadConfig(f).keepOpen).toEqual(["Deployment", "sid-s", "Search"]);
    setKept({ sid: "sid-d", title: "Deployment" }, false, f); // off by name too
    expect(loadConfig(f).keepOpen).toEqual(["sid-s", "Search"]);
    setKept(c, false, f);
    expect(loadConfig(f).keepOpen).toEqual([]);
  });
});
