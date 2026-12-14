// kanban.test.ts — agmux boards mirrored as claude-code-kanban task lists.
import { test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agmux-kanban-"));
process.env.AGMUX_HOME = tmp;
process.env.AGMUX_CLAUDE_DIR = path.join(tmp, "claude");
const T = await import("../src/team");
// paths.ts is read once per test run: whichever test file loads it first fixes CLAUDE_DIR, so use its value
const claude = (await import("../src/paths")).CLAUDE_DIR;
if (!claude.startsWith(os.tmpdir()) && !claude.includes("agmux-")) throw new Error(`refusing to test against ${claude}`);
const team = { version: 1, rules: {}, projects: { shop: { name: "Shop", pm: "PM-Shop" } }, members: [
  { name: "PM-Shop", sid: "sid-pm", project: "shop", role: "pm", reportsTo: "user" },
  { name: "Builder", sid: "sid-b", project: "shop", role: "builder", reportsTo: "PM-Shop" },
  { name: "Other", sid: "sid-o", project: "else", role: "builder", reportsTo: "user" },
] } as any;
const dir = path.join(tmp, "board");
const list = path.join(claude, "tasks", "agmux-shop");
const read = (n: string) => JSON.parse(fs.readFileSync(path.join(list, `${n}.json`), "utf8"));

test("every board change is mirrored as a kanban task list, mapped to the project's chats", () => {
  expect(T.taskAdd("shop", "Fix cart", "PM-Shop", "Builder", team, dir).ok).toBe(true);
  expect(T.taskAdd("shop", "Ask about prices", "PM-Shop", undefined, team, dir).ok).toBe(true);
  expect(read("1")).toMatchObject({ id: "1", subject: "Fix cart", status: "pending", owner: "Builder" });
  const map = JSON.parse(fs.readFileSync(path.join(claude, ".cck", "agent-activity", "_task-maps", "agmux-shop.json"), "utf8"));
  expect(Object.keys(map).sort()).toEqual(["sid-b", "sid-pm"]);
  expect(map["sid-pm"].project).toBe("Shop");
});

test("statuses fold into the kanban's three columns; blocked says it needs you; dropped leaves", () => {
  T.taskSet("shop-1", "doing", "Builder", "", team, dir);
  expect(read("1").status).toBe("in_progress");
  T.taskSet("shop-2", "blocked", "PM-Shop", "which currency?", team, dir);
  expect(read("2")).toMatchObject({ status: "pending", subject: "⛔ needs you: Ask about prices" });
  expect(read("2").description).toContain("which currency?");
  expect(T.taskSet("shop-1", "done", "Builder", "a1b2c3, tests 3/3 pass", team, dir).ok).toBe(true);
  expect(read("1").status).toBe("completed");
  T.taskSet("shop-2", "dropped", "PM-Shop", "", team, dir);
  expect(fs.existsSync(path.join(list, "2.json"))).toBe(false);
});

test("mirrorAll rebuilds every board", () => {
  fs.rmSync(path.join(claude, "tasks"), { recursive: true, force: true });
  expect(T.mirrorAll(dir, team, claude)).toEqual(["shop"]);
  expect(read("1").status).toBe("completed");
});
