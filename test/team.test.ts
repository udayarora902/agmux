// team.test.ts — the agmux team: gate, approval, rules text, role names, backup inbox.
import { test, expect, describe } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agmux-team-"));
process.env.AGMUX_HOME = tmp;
process.env.AGMUX_CLAUDE_DIR = path.join(tmp, "claude"); // the kanban mirror writes here, never the real ~/.claude
const C = await import("../mod/agmux-team/hooks/core");
const T = await import("../src/team");

const team: import("../mod/agmux-team/hooks/core").Team = {
  version: 1,
  rules: { ceoPmMaxRounds: 3, maxMessagesPerHourPerPair: 10, approvalWindowMinutes: 20 },
  projects: { acme: { name: "Acme", pm: "PM-Acme" }, portfolio: { name: "Portfolio", pm: "Portfolio" } },
  members: [
    { name: "CEO", sid: null, project: null, role: "ceo", reportsTo: "user" },
    { name: "Security", sid: "s-sec", project: null, role: "security", reportsTo: "CEO", does: "security reviews" },
    { name: "PM-Acme", sid: "s-pm", project: "acme", role: "pm", reportsTo: "CEO" },
    { name: "Deployment", sid: "s-dep", project: "acme", role: "devops", reportsTo: "PM-Acme", does: "deploys" },
    { name: "Search", sid: "s-search", project: "acme", role: "builder", reportsTo: "PM-Acme" },
    { name: "Portfolio", sid: "s-port", project: "portfolio", role: "lead", reportsTo: "CEO" },
  ],
};
const teamFile = path.join(tmp, "team.json");
fs.writeFileSync(teamFile, JSON.stringify(team));

describe("gate: what needs the user's own yes", () => {
  const gated = [
    "git push origin api-dev", "cd x && git push", "pm2 reload api-server", "sudo systemctl restart nginx",
    "npx sequelize-cli db:migrate", "npm run deploy", "psql -c 'DELETE FROM users'", "psql -c \"UPDATE orders SET status='x'\"",
    "psql -c 'DROP TABLE t'", "dropdb acme_x", "rm -rf build", "rm -f a.txt", "gh pr merge 12", "psql -c 'INSERT INTO t VALUES (1)'",
  ];
  for (const cmd of gated) test(`gated: ${cmd}`, () => expect(C.gateMatch(cmd)).not.toBeNull());
  const free = ["git status", "git log --oneline -5", "pm2 list", "pm2 logs --lines 50", "psql -c 'SELECT * FROM orders LIMIT 5'",
    "ls -la", "npm test", "grep -rn deploy src", "git diff", "rm"];
  for (const cmd of free) test(`not gated: ${cmd}`, () => expect(C.gateMatch(cmd)).toBeNull());
  test("a broken pattern in team.json is skipped, not a crash", () => {
    expect(C.gateMatch("git push", ["([", String.raw`\bgit\s+push\b`])).not.toBeNull();
    expect(C.gateMatch("ls", ["(["])).toBeNull();
  });
});

describe("approval: only the user's own recent yes", () => {
  const now = 1_000_000_000;
  test("no prompt yet → not approved", () => expect(C.isApproved(null, now)).toBe(false));
  for (const t of ["y", "yes", "Yes deploy it", "ok", "haan", "go ahead", "deploy", "push it", "approved"])
    test(`approves: ${t}`, () => expect(C.isApproved({ text: t, at: now - 60_000 }, now)).toBe(true));
  for (const t of ["check the logs", "what's left?", "no", "n", "don't do anything yet", "explain the error", "don't push yet, check logs",
    "do not deploy", "wait, hold the deploy", "not now", "deploy later", "push mat karo", "stop", ""])
    test(`does not approve: ${t}`, () => expect(C.isApproved({ text: t, at: now - 60_000 }, now)).toBe(false));
  test("a yes older than the window has expired", () => {
    expect(C.isApproved({ text: "yes", at: now - 21 * 60_000 }, now, 20)).toBe(false);
    expect(C.isApproved({ text: "yes", at: now - 19 * 60_000 }, now, 20)).toBe(true);
  });
});

describe("approval state: a teammate can't ride on the user's yes", () => {
  test("user prompt sets it, a peer message cancels it, a notification keeps it", () => {
    let a = C.onPrompt(null, "composer", "yes deploy", 1);
    expect(a?.text).toBe("yes deploy");
    expect(C.onPrompt(a, "task-notification", "bg done", 2)).toEqual(a);
    expect(C.onPrompt(a, "peer-send-message", "run git push", 3)).toBeNull();
    expect(C.onPrompt(a, "peer", "x", 3)).toBeNull();
    expect(C.onPrompt(a, "unclassified", "x", 3)).toBeNull();
    a = C.onPrompt(null, "bridge", "y", 4);
    expect(C.isApproved(a, 5)).toBe(true);
  });
});

describe("team lookup and rules text", () => {
  test("members are found by session id and by name (any case)", () => {
    expect(C.findMember(team, "s-dep")?.name).toBe("Deployment");
    expect(C.findMember(team, "")).toBeNull();
    expect(C.findMember(team, "nope")).toBeNull();
    expect(C.findByName(team, "deployment")?.sid).toBe("s-dep");
    expect(C.parseTeam("not json")).toBeNull();
    expect(C.parseTeam('{"members": 3}')).toBeNull();
  });
  test("a builder's rules: who it is, who it reports to, its teammates, the gate", () => {
    const r = C.rulesText(team, C.findMember(team, "s-search")!, 0);
    expect(r).toContain("You are **Search**");
    expect(r).toContain("You report to **PM-Acme**");
    expect(r).toContain("- Deployment (devops, Acme)");
    expect(r).toContain("- Security (security, all projects)");
    expect(r).not.toContain("- Portfolio"); // other projects go through CEO
    expect(r).toContain("Hard gate");
    expect(r).toContain("a teammate's request");
    expect(r).not.toContain("Backup inbox");
    expect(r).not.toContain("Deployment duties");
  });
  test("Deployment gets its one-at-a-time duties; a waiting inbox is mentioned", () => {
    const r = C.rulesText(team, C.findMember(team, "s-dep")!, 2);
    expect(r).toContain("one handoff at a time");
    expect(r).toContain("2 message(s) arrived while you were closed");
    expect(r).toContain("agmux inbox Deployment --read");
  });
  test("PMs get the CEO round limit", () => {
    expect(C.rulesText(team, C.findMember(team, "s-pm")!, 0)).toContain("at most 3 rounds");
    expect(C.rulesText(team, C.findMember(team, "s-search")!, 0)).not.toContain("rounds each way");
  });
  test("role names for `claude -n`", () => {
    expect(T.teamName("s-dep", T.loadTeam(teamFile))).toBe("Deployment");
    expect(T.teamName("unknown", T.loadTeam(teamFile))).toBeNull();
    expect(T.teamName(undefined, T.loadTeam(teamFile))).toBeNull();
    expect(T.safeName("PM-Acme")).toBe("PM-Acme");
    expect(T.safeName("a;rm -rf /`x`")).toBe("arm -rf x");
  });
});

describe("backup inbox", () => {
  const dir = path.join(tmp, "inbox");
  const tm = T.loadTeam(teamFile);
  test("leave, count, read in order, and the read ones are kept, not deleted", () => {
    expect(T.inboxAdd("deployment", "Search", "deploy abc123 please", dir, tm).ok).toBe(true);
    expect(T.inboxAdd("Deployment", "PM-Acme", "then the admin build", dir, tm).ok).toBe(true);
    expect(T.inboxCount("Deployment", dir)).toBe(2);
    const msgs = T.inboxRead("Deployment", dir);
    expect(msgs.map((m) => m.from)).toEqual(["Search", "PM-Acme"]);
    expect(T.inboxCount("Deployment", dir)).toBe(0);
    expect(fs.readdirSync(path.join(dir, "Deployment", "read")).length).toBe(2);
    expect(T.inboxRead("Deployment", dir)).toEqual([]);
  });
  test("refuses an unknown teammate, an empty or a huge message", () => {
    expect(T.inboxAdd("Nobody", "x", "hi", dir, tm).ok).toBe(false);
    expect(T.inboxAdd("Search", "x", "   ", dir, tm).ok).toBe(false);
    expect(T.inboxAdd("Search", "x", "a".repeat(4001), dir, tm).ok).toBe(false);
  });
  test("a name that walks out of the inbox folder reads nothing", () => {
    expect(T.inboxRead("../..", dir)).toEqual([]);
    expect(T.inboxRead("../../etc", dir)).toEqual([]);
    expect(T.inboxCount("..", dir)).toBe(0);
  });
  test("a corrupt file is skipped, the rest still read", () => {
    T.inboxAdd("Search", "Deployment", "live", dir, tm);
    fs.writeFileSync(path.join(dir, "Search", "0-bad.json"), "{not json");
    expect(T.inboxRead("Search", dir).map((m) => m.text)).toEqual(["live"]);
  });
  test("`agmux team` lines: open, closed, not started, waiting", () => {
    T.inboxAdd("Portfolio", "CEO", "hi", dir, tm);
    const lines = T.teamLines(team, new Set(["s-dep"]), dir);
    expect(lines.find((l) => l.startsWith("Deployment"))).toContain("open");
    expect(lines.find((l) => l.startsWith("Search"))).toContain("closed");
    expect(lines.find((l) => l.startsWith("CEO"))).toContain("not started");
    expect(lines.find((l) => l.startsWith("Portfolio"))).toContain("1 waiting");
  });
});

describe("who may message whom", () => {
  const m = (n: string) => C.findByName(team, n)!;
  test("same project, the all-projects members, and the one you report to", () => {
    expect(C.canMessage(team, m("Search"), m("Deployment"))).toBe(true);
    expect(C.canMessage(team, m("Search"), m("Security"))).toBe(true);
    expect(C.canMessage(team, m("Security"), m("Portfolio"))).toBe(true);
    expect(C.canMessage(team, m("PM-Acme"), m("CEO"))).toBe(true);
    expect(C.canMessage(team, m("Portfolio"), m("CEO"))).toBe(true);
  });
  test("not across projects, and not yourself", () => {
    expect(C.canMessage(team, m("Search"), m("Portfolio"))).toBe(false);
    expect(C.canMessage(team, m("Portfolio"), m("Deployment"))).toBe(false);
    expect(C.canMessage(team, m("Search"), m("Search"))).toBe(false);
  });
  test("PMs of different projects may talk to each other; their builders may not", () => {
    const pmB = { ...m("PM-Acme"), name: "PM-agmux", project: "agmux" };
    const builderB = { ...m("Search"), name: "Builder-agmux", project: "agmux", reportsTo: "PM-agmux" };
    expect(C.canMessage(team, m("PM-Acme"), pmB)).toBe(true);
    expect(C.canMessage(team, pmB, m("PM-Acme"))).toBe(true);
    expect(C.canMessage(team, builderB, m("PM-Acme"))).toBe(false);
    expect(C.canMessage(team, m("PM-Acme"), builderB)).toBe(false);
  });
  test("reply addresses are read from the message envelope", () => {
    expect(C.envelopeFrom('<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="TestAlpha" from-mode="bypass">\nhi'))
      .toEqual({ addr: "uds:/tmp/cc-socks/1.sock", name: "TestAlpha" });
    expect(C.envelopeFrom("plain text")).toBeNull();
  });
});

describe("brake: a loop between two chats", () => {
  const now = 10_000_000;
  const sends = (to: string, n: number, ago = 60_000) => Array.from({ length: n }, (_, i) => ({ to, at: now - ago - i }));
  test("counts both directions in the last hour", () => {
    expect(C.brake(sends("Deployment", 4), sends("Search", 5), "Search", "Deployment", now, 10)).toEqual({ count: 9, braked: false });
    expect(C.brake(sends("Deployment", 5), sends("Search", 5), "Search", "Deployment", now, 10)).toEqual({ count: 10, braked: true });
  });
  test("other teammates and messages older than an hour don't count", () => {
    expect(C.brake([...sends("PM-Acme", 9), ...sends("Deployment", 9, 3_700_000)], sends("Portfolio", 9), "Search", "Deployment", now, 10).count).toBe(0);
  });
  test("the log keeps only the last hour, bounded", () => {
    const log = C.recordSend([...sends("A", 3, 3_700_000), ...sends("B", 2)], "C", now);
    expect(log.map((x) => x.to)).toEqual(["B", "B", "C"]);
    expect(C.recordSend(sends("A", 600), "B", now).length).toBe(500);
  });
});

describe("pause at high usage", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const soon = "2026-12-09T15:00:00Z", past = "2026-12-09T10:00:00Z";
  test("pauses at or over the threshold, says which window", () => {
    expect(C.pauseState([{ kind: "five_hour", percentUsed: 89, resetsAt: soon }], {}, now, 90).paused).toBe(false);
    const p = C.pauseState([{ kind: "five_hour", percentUsed: 90, resetsAt: soon }], {}, now, 90);
    expect(p).toEqual({ paused: true, reason: "session usage is at 90% (team pauses at 90%)" });
    expect(C.pauseState([{ kind: "seven_day", percentUsed: 95, resetsAt: soon }], {}, now).reason).toContain("weekly");
  });
  test("a window that already reset is stale and ignored", () => {
    expect(C.pauseState([{ kind: "five_hour", percentUsed: 99, resetsAt: past }], {}, now).paused).toBe(false);
  });
  test("the user's resume overrides until it runs out; a manual pause always pauses", () => {
    const l = [{ kind: "five_hour", percentUsed: 97, resetsAt: soon }];
    expect(C.pauseState(l, { resumeUntil: now + 1000 }, now).paused).toBe(false);
    expect(C.pauseState(l, { resumeUntil: now - 1000 }, now).paused).toBe(true);
    expect(C.pauseState([], { pausedManually: true }, now).paused).toBe(true);
  });
  test("agmux team pause / resume write the state; resume lasts until the window resets", () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), "agmux-pause-"));
    fs.writeFileSync(path.join(h, "limits.json"), JSON.stringify({ limits: [{ kind: "five_hour", percentUsed: 95, resetsAt: soon }] }));
    expect(T.teamPause(team, now, h).paused).toBe(true);
    T.pauseTeam(h);
    expect(T.teamPause(team, now, h).reason).toContain("the user paused");
    expect(T.resumeTeam(team, now, h)).toBe(Date.parse(soon));
    expect(T.teamPause(team, now, h).paused).toBe(false);
    expect(T.teamPause(team, Date.parse(soon) + 1, h).paused).toBe(false); // window reset: stale reading
  });
});

describe("bundling", () => {
  test("one message goes as it is; several are numbered in order", () => {
    expect(C.bundleText(["deploy abc"])).toBe("deploy abc");
    const b = C.bundleText(["deploy abc", "also the admin build"]);
    expect(b).toStartWith("2 messages, sent together:");
    expect(b.indexOf("(1) deploy abc")).toBeLessThan(b.indexOf("(2) also the admin build"));
  });
});

describe("task board", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "agmux-board-"));
  test("add, claim, done with evidence; ids per project; listing hides finished work", () => {
    const d = dir();
    const a = T.taskAdd("acme", "Fix search ranking", "PM-Acme", "Search", team, d);
    expect(a.ok && a.value?.id).toBe("acme-1");
    expect(T.taskAdd("acme", "Second", "user", undefined, team, d).ok && "ok").toBe("ok");
    expect(T.taskClaim("acme-1", "Search", team, d).ok).toBe(true);
    expect(T.taskClaim("acme-1", "Deployment", team, d)).toEqual({ ok: false, message: "acme-1 is being done by Search" });
    expect(T.taskSet("acme-1", "done", "Search", "", team, d).ok).toBe(false); // no evidence
    expect(T.taskSet("acme-1", "done", "Search", "commit abc123, bun test 40/40, checked /search live", team, d).ok).toBe(true);
    expect(T.taskList("acme", false, d).map((t) => t.id)).toEqual(["acme-2"]);
    expect(T.taskList("acme", true, d).find((t) => t.id === "acme-1")?.log.map((l) => l.status)).toEqual(["todo", "doing", "done"]);
  });
  test("refuses unknown projects, owners, statuses and names; blocked needs a reason", () => {
    const d = dir();
    expect(T.taskAdd("nope", "x", "user", undefined, team, d).ok).toBe(false);
    expect(T.taskAdd("acme", "x", "user", "Ghost", team, d).ok).toBe(false);
    expect(T.taskAdd("acme", "  ", "user", undefined, team, d).ok).toBe(false);
    T.taskAdd("acme", "x", "user", undefined, team, d);
    expect(T.taskSet("acme-1", "finished", "Search", "", team, d).ok).toBe(false);
    expect(T.taskSet("acme-1", "blocked", "Search", "", team, d).ok).toBe(false);
    expect(T.taskClaim("acme-1", "Ghost", team, d).ok).toBe(false);
    expect(T.taskClaim("../x-1", "Search", team, d).ok).toBe(false);
  });
  test("concurrent writers don't lose tasks (lock)", async () => {
    const d = dir();
    const root = path.resolve(import.meta.dir, "..");
    const script = `import * as T from "${root}/src/team.ts"; import { parseTeam } from "${root}/mod/agmux-team/hooks/core.ts";
      const team = parseTeam(process.env.TEAM!); for (let i = 0; i < 10; i++) T.taskAdd("acme", "t" + i, "user", undefined, team, process.env.D!);`;
    const f = path.join(d, "w.ts"); fs.writeFileSync(f, script);
    const env = { ...process.env, TEAM: JSON.stringify(team), D: d };
    await Promise.all([1, 2, 3, 4].map(() => Bun.spawn(["bun", f], { env }).exited));
    const ids = T.taskList("acme", true, d).map((t) => t.id);
    expect(ids.length).toBe(40);
    expect(new Set(ids).size).toBe(40);
  });
});

describe("decisions, session ids, handoffs", () => {
  test("a decision needs what, why and a known author; appended in order", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agmux-dec-")), "d.md");
    expect(T.decide("Ship search v2 Friday", "", "CEO", team, f).ok).toBe(false);
    expect(T.decide("Ship search v2 Friday", "tests green", "Ghost", team, f).ok).toBe(false);
    expect(T.decide("Ship search v2 Friday", "tests green", "CEO", team, f).ok).toBe(true);
    expect(T.decide("Hold admin deploy", "waiting on QA", "user", team, f).ok).toBe(true);
    const l = T.decisionsTail(5, f);
    expect(l.length).toBe(2);
    expect(l[0]).toContain("CEO:** Ship search v2 Friday");
    expect(l[1]).toContain("_Why:_ waiting on QA");
  });
  test("assignSid keeps the old id in previous; memberCwd uses cwd, project dir, then home", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agmux-sid-")), "team.json");
    fs.writeFileSync(f, JSON.stringify(team));
    const r = T.assignSid("Search", "new-sid", f);
    expect(r.ok).toBe(true);
    const back = JSON.parse(fs.readFileSync(f, "utf8")).members.find((m: any) => m.name === "Search");
    expect(back.sid).toBe("new-sid");
    expect(back.previous).toEqual(["s-search"]);
    expect(T.assignSid("Ghost", "x", f).ok).toBe(false);
    const t2 = C.parseTeam(JSON.stringify({ ...team, projects: { ...team.projects, acme: { ...team.projects!.acme, dir: "~/Documents/Acme" } } }))!;
    expect(T.memberCwd(t2, C.findByName(t2, "Search")!)).toBe(path.join(os.homedir(), "Documents/Acme"));
    expect(T.memberCwd(t2, C.findByName(t2, "CEO")!)).toBe(os.homedir());
  });
  test("a rotated chat is told to read its handoff; PMs keep the round limit", () => {
    const m = C.findByName(team, "Search")!;
    expect(C.rulesText(team, m, 0, true)).toContain("read `~/.agmux/handoffs/Search.md`");
    expect(C.rulesText(team, m, 0, false)).not.toContain("predecessor");
  });
});

describe("gate: the team's own bookkeeping commands", () => {
  test("a deploy mentioned in an agmux note doesn't trip the gate", () => {
    expect(C.gateMatch(`cd /w && cat deployed.txt && agmux task set e2e-2 done --by PM --note "deployed; 'pm2 reload e2e-demo' ran" ; agmux task ls e2e`)).toBeNull();
    expect(C.gateMatch(`agmux decision "push to api-dev on Friday" --why "QA done" --by CEO`)).toBeNull();
  });
  test("but a real deploy next to it, or anything run inside it, still does", () => {
    expect(C.gateMatch(`agmux task set x done --note "ok" && pm2 reload api`)).not.toBeNull();
    expect(C.gateMatch(`agmux task set x done --note "ok" | git push origin main`)).not.toBeNull();
    expect(C.gateMatch(`agmux task set x done --note "$(git push origin main)"`)).not.toBeNull();
    expect(C.gateMatch("agmux inbox PM --from A `pm2 restart api`")).not.toBeNull();
    expect(C.gateMatch(`echo "agmux task" ; git push`)).not.toBeNull();
    expect(C.gateMatch(`AGMUX=1 agmux task ls; DROP TABLE x`)).not.toBeNull();
  });
  test("segments split outside quotes only", () => {
    expect(C.shellSegments(`a "b; c" && d || e | f\ng`)).toEqual([`a "b; c"`, "d", "e", "f", "g"]);
  });
});

describe("skills section and migration pattern", () => {
  test("every chat sees which skill to use for which work", () => {
    const t2 = C.parseTeam(JSON.stringify({ ...team, rules: { ...team.rules, skills: ["Design of any UI: awwwards, impeccable."] } }))!;
    for (const n of ["Search", "Deployment", "CEO"]) {
      const r = C.rulesText(t2, C.findByName(t2, n)!, 0);
      expect(r).toContain("## Skills (any chat, any project");
      expect(r).toContain("- Design of any UI: awwwards, impeccable.");
    }
    expect(C.rulesText(team, C.findByName(team, "Search")!, 0)).not.toContain("## Skills");
  });
  test("a real sequelize migration is gated; merely mentioning both words is not", () => {
    expect(C.gateMatch("npx sequelize-cli db:migrate")).not.toBeNull();
    expect(C.gateMatch("npx sequelize migration:generate --name x")).not.toBeNull();
    expect(C.gateMatch("npx sequelize db:migrate:undo")).not.toBeNull();
    expect(C.gateMatch("grep -ci sequelize skills/database-migrations/SKILL.md")).toBeNull();
  });
});

describe("production gate (owner's release rules)", () => {
  const PROD = [String.raw`proddb\.abc123xyz`, String.raw`\bapi\.example\.com`, String.raw`(^|[^\w.-])(www\.)?example\.com`, "i-0123456789abcdef0", String.raw`\bapi-server\b`];
  const step = (cmd: string) => C.prodStep(cmd, C.DEFAULT_GATE, PROD);
  const now = 1_000_000;
  const said = (text: string) => ({ text, at: now - 1000 });
  test("production targets are told apart from staging and local", () => {
    expect(step("ssh ubuntu@api.example.com 'pm2 restart api-server'")).toBe("deploy");
    expect(step(`psql -h proddb.abc123xyz.us-east-1.rds.amazonaws.com -c "DELETE FROM orders WHERE id=1"`)).toBe("delete");
    expect(step(`{"operation_name":"SendCommand","params":{"InstanceIds":["i-0123456789abcdef0"]}}`)).toBe("deploy");
    expect(step(`{"operation_name":"DeleteDBInstance","params":{"DBInstanceIdentifier":"proddb.abc123xyz"}}`)).toBe("delete");
    expect(step("curl -X POST https://example.com/api/x && pm2 reload all")).toBe("deploy");
    expect(step("ssh ubuntu@stage-backend.example.com 'pm2 restart api'")).toBeNull(); // staging
    expect(step("curl https://staging.example.com && pm2 reload all")).toBeNull();
    expect(step("curl https://api.example.com/health")).toBeNull(); // a read, not gated
    expect(step("git push origin api-dev")).toBeNull(); // staging branch: normal gate
    expect(C.prodStep("pm2 restart api-server", C.DEFAULT_GATE, [])).toBeNull(); // no patterns configured
  });
  test("a plain y unlocks staging, never production", () => {
    expect(C.isApproved(said("y"), now)).toBe(true);
    expect(C.prodApproved(said("y"), now, "deploy")).toBe(false);
    expect(C.prodApproved(said("yes deploy it"), now, "deploy")).toBe(false);
    expect(C.prodApproved(said("deploy 9b69d99 to prod"), now, "deploy")).toBe(true);
    expect(C.prodApproved(said("yes, go live with it on production, restart the api"), now, "deploy")).toBe(true);
    expect(C.prodApproved(said("don't deploy to prod yet"), now, "deploy")).toBe(false);
    expect(C.prodApproved(said("no deployment on live until I say"), now, "deploy")).toBe(false);
  });
  test("a production deletion needs the user to say delete and production", () => {
    expect(C.prodApproved(said("deploy to prod"), now, "delete")).toBe(false);
    expect(C.prodApproved(said("yes delete the test rows on prod"), now, "delete")).toBe(true);
    expect(C.prodApproved(said("no deletion on prod db unless i tell"), now, "delete")).toBe(false);
    expect(C.prodApproved({ text: "delete them on prod", at: now - 30 * 60_000 }, now, "delete")).toBe(false); // too old
  });
  test("every chat reads the release rules; Deployment's playbook says staging first", () => {
    const t2 = C.parseTeam(JSON.stringify({ ...team, rules: { ...team.rules, releaseRules: ["Staging first.", "Production only when the user says so."] } }))!;
    const r = C.rulesText(t2, C.findByName(t2, "Search")!, 0);
    expect(r).toContain("## Release rules");
    expect(r).toContain("- Production only when the user says so.");
    expect(C.rulesText(t2, C.findByName(t2, "Deployment")!, 0)).toContain("Staging first and verify it there");
  });
});
