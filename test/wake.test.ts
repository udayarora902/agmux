// wake.test.ts — on-demand team members (the CEO) start when a teammate's message is waiting for them.
import { test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGMUX_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "agmux-wake-"));
const T = await import("../src/team");

const team = { version: 1, rules: {}, members: [
  { name: "CEO", sid: null, project: null, role: "ceo", reportsTo: "user", wake: "on-demand" },
  { name: "Reviewer", sid: null, project: null, role: "reviewer", reportsTo: "CEO", optional: true },
  { name: "Lead", sid: "sid-lead", project: "p", role: "lead", reportsTo: "CEO", wake: "on-demand" },
] } as any;
const mail: Record<string, number> = { CEO: 2, Reviewer: 3, Lead: 1 };
const count = (n: string) => mail[n] ?? 0;

test("an on-demand member with mail that isn't open wakes; others don't", () => {
  const w = T.membersToWake(team, new Set(), count);
  expect(w.map((x) => [x.member.name, x.waiting])).toEqual([["CEO", 2], ["Lead", 1]]);
});
test("an open member isn't woken again", () =>
  expect(T.membersToWake(team, new Set(["sid-lead"]), count).map((x) => x.member.name)).toEqual(["CEO"]));
test("no mail, no wake", () => expect(T.membersToWake(team, new Set(), () => 0)).toEqual([]));
test("no team, no wake", () => expect(T.membersToWake(null, new Set(), count)).toEqual([]));
test("the first prompt has it read its inbox, and is not an approval", async () => {
  const p = T.wakePrompt("CEO", 2);
  expect(p).toContain("agmux inbox CEO --read");
  const C = await import("../mod/agmux-team/hooks/core");
  expect(C.isApproved({ text: p, at: 0 }, 1)).toBe(false);
  expect(C.prodApproved({ text: p, at: 0 }, 1, "deploy")).toBe(false);
});
