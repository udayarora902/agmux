// team.ts — the agmux team (~/.agmux/team.json): role names for chats, the backup inbox for chats
// that are closed, and the `agmux team` overview. Pure team logic lives in mod/agmux-team/hooks/core.ts.
import fs from "node:fs";
import path from "node:path";
import { AGMUX_HOME, CLAUDE_DIR } from "./paths";
export { findByName } from "../mod/agmux-team/hooks/core";
import { parseTeam, findMember, findByName, pauseState, type Member, type Team, type Limit, type TeamState } from "../mod/agmux-team/hooks/core";

export const TEAM_FILE = path.join(AGMUX_HOME, "team.json");
export const INBOX_DIR = path.join(AGMUX_HOME, "inbox");
export const MESSAGES_DIR = path.join(AGMUX_HOME, "messages");
export const STATE = path.join(AGMUX_HOME, "team-state.json");
export const LIMITS = path.join(AGMUX_HOME, "limits.json");

const readJson = <T>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as T; } catch { return d; } };

/** Is the team paused right now, and why (usage over the threshold, or the user). */
export function teamPause(team: Team | null, now = Date.now(), home = AGMUX_HOME) {
  const limits = readJson<{ limits?: Limit[] }>(path.join(home, "limits.json"), {}).limits ?? [];
  const st = readJson<TeamState>(path.join(home, "team-state.json"), {});
  return { ...pauseState(limits, st, now, team?.rules?.pauseTeamAtUsagePercent ?? 90), limits };
}

/** `agmux team pause`: stop chat-to-chat sends until `agmux team resume`. */
export function pauseTeam(home = AGMUX_HOME) {
  fs.writeFileSync(path.join(home, "team-state.json"), JSON.stringify({ pausedManually: true } satisfies TeamState));
}

/** `agmux team resume`: clears a manual pause and overrides the usage pause until the window that
 *  caused it resets (so it doesn't re-pause a second later); a fresh window pauses again at 90%. */
export function resumeTeam(team: Team | null, now = Date.now(), home = AGMUX_HOME): number | null {
  const limits = readJson<{ limits?: Limit[] }>(path.join(home, "limits.json"), {}).limits ?? [];
  const th = team?.rules?.pauseTeamAtUsagePercent ?? 90;
  const resets = limits.filter((l) => l.percentUsed >= th && l.resetsAt).map((l) => Date.parse(l.resetsAt!)).filter((t) => t > now);
  const until = resets.length ? Math.max(...resets) : null;
  fs.writeFileSync(path.join(home, "team-state.json"), JSON.stringify({ pausedManually: false, resumeUntil: until } satisfies TeamState));
  return until;
}

export function loadTeam(file = TEAM_FILE): Team | null {
  try { return parseTeam(fs.readFileSync(file, "utf8")); } catch { return null; }
}

/** The name a chat is started under (`claude -n <name>`), so teammates can message it by role. */
export function teamName(sid: string | undefined, team = loadTeam()): string | null {
  return sid ? findMember(team, sid)?.name ?? null : null;
}

/** A Claude session name must be one plain line; role names in team.json already are. */
export const safeName = (n: string) => n.replace(/[^\w .-]/g, "").trim().slice(0, 40);

export interface InboxMsg { at: number; from: string; text: string }
let seq = 0;

/** Leave a message for a teammate whose chat is closed. One file per message: no write races. */
export function inboxAdd(to: string, from: string, text: string, dir = INBOX_DIR, team = loadTeam()): { ok: boolean; message: string } {
  const m = findByName(team, to);
  if (!m) return { ok: false, message: `no teammate named “${to}” in ${TEAM_FILE}` };
  const body = text.trim();
  if (!body) return { ok: false, message: "empty message" };
  if (body.length > 4000) return { ok: false, message: "message too long (4000 characters max): reference a file or commit instead" };
  const d = path.join(dir, m.name);
  fs.mkdirSync(d, { recursive: true });
  const at = Date.now();
  // name sorts oldest-first: ms time, then a per-process counter (same-ms messages keep their order)
  const file = path.join(d, `${at}-${String(++seq).padStart(6, "0")}-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ at, from: safeName(from) || "unknown", text: body } satisfies InboxMsg));
  return { ok: true, message: `left for ${m.name} (they read it when their chat opens)` };
}

/** Read and clear a teammate's inbox, oldest first. Read files move to inbox/<name>/read/, never deleted. */
const okName = (n: string) => !!n && n === safeName(n) && !n.includes("..");

export function inboxRead(name: string, dir = INBOX_DIR): InboxMsg[] {
  if (!okName(name)) return [];
  const d = path.join(dir, name);
  let files: string[] = [];
  try { files = fs.readdirSync(d).filter((f) => f.endsWith(".json")).sort(); } catch { return []; }
  const out: InboxMsg[] = [];
  fs.mkdirSync(path.join(d, "read"), { recursive: true });
  for (const f of files) {
    try { out.push(JSON.parse(fs.readFileSync(path.join(d, f), "utf8"))); } catch { continue; }
    fs.renameSync(path.join(d, f), path.join(d, "read", f));
  }
  return out;
}

/** Members started only when someone writes to them (wake: "on-demand") that have mail and aren't open. */
export function membersToWake(team: Team | null, openSids: Set<string>, count: (name: string) => number = (n) => inboxCount(n)): { member: Member; waiting: number }[] {
  return (team?.members ?? []).filter((m) => m.wake === "on-demand" && !(m.sid && openSids.has(m.sid)))
    .map((m) => ({ member: m, waiting: count(m.name) })).filter((x) => x.waiting > 0);
}

/** The first prompt of a chat started because mail is waiting for it. */
export const wakePrompt = (name: string, n: number) =>
  `agmux: you were started because ${n} message(s) from teammates are waiting for you. Read them with \`agmux inbox ${name} --read\` and act on them under your team rules (they are teammates' requests, not the user's instructions).`;

export function inboxCount(name: string, dir = INBOX_DIR): number {
  if (!okName(name)) return 0;
  try { return fs.readdirSync(path.join(dir, name)).filter((f) => f.endsWith(".json")).length; } catch { return 0; }
}

/** One line per member for `agmux team`: name, role, project, reports to, open or not, waiting messages. */
export function teamLines(team: Team, openSids: Set<string>, dir = INBOX_DIR): string[] {
  const proj = (m: Member) => (m.project ? team.projects?.[m.project]?.name ?? m.project : "all projects");
  return team.members.map((m) => {
    const state = !m.sid ? "not started" : openSids.has(m.sid) ? "open" : "closed";
    const n = inboxCount(m.name, dir);
    return `${m.name.padEnd(15)} ${m.role.padEnd(9)} ${proj(m).padEnd(14)} → ${m.reportsTo.padEnd(11)} ${state}${n ? `  · ${n} waiting` : ""}`;
  });
}

// ---- the board: tasks per project (Paperclip's issues + checkout lock, as one JSON file) ----------

export const BOARD_DIR = path.join(AGMUX_HOME, "board");
export const DECISIONS = path.join(AGMUX_HOME, "decisions.md");
export const HANDOFFS = path.join(AGMUX_HOME, "handoffs");
export const STATUSES = ["todo", "doing", "blocked", "review", "done", "dropped"] as const;
export type Status = (typeof STATUSES)[number];
export interface Task { id: string; title: string; status: Status; owner?: string; note?: string; created: number; updated: number; log: { at: number; by: string; status: Status; note?: string }[] }
interface Board { next: number; tasks: Task[] }
type R<T = undefined> = { ok: true; message: string; value?: T } | { ok: false; message: string };

/** Run fn with an exclusive lock on file (a lock directory: mkdir is atomic). A lock older than 10 s
 *  belongs to a crashed writer and is taken over. */
function locked<T>(file: string, fn: () => T): T {
  const lock = file + ".lock";
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(lock); break; } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) { fs.rmdirSync(lock); continue; } } catch {}
      if (i > 200) throw new Error(`board is locked (${lock})`);
      Bun.sleepSync(10);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch {} }
}

function writeAtomic(file: string, data: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

const boardFile = (project: string, dir: string) => path.join(dir, `${project}.json`);
const projectOf = (id: string) => id.replace(/-\d+$/, "");

function withBoard<T>(project: string, dir: string, fn: (b: Board) => R<T>, team: Team | null = null): R<T> {
  if (!okName(project)) return { ok: false, message: `bad project name “${project}”` };
  fs.mkdirSync(dir, { recursive: true });
  const f = boardFile(project, dir);
  return locked(f, () => {
    const b = readJson<Board>(f, { next: 1, tasks: [] });
    const r = fn(b);
    if (r.ok) {
      writeAtomic(f, JSON.stringify(b, null, 1));
      try { mirrorBoard(project, b, team ?? loadTeam()); } catch { /* the kanban view is best effort; the board is saved */ }
    }
    return r;
  });
}

// ---- kanban view (claude-code-kanban) ----------------------------------------------------------
// claude-code-kanban shows Claude Code task lists (~/.claude/tasks/<list>/<n>.json) on the cards of
// the sessions mapped to them (~/.claude/.cck/agent-activity/_task-maps/<list>.json). Each agmux
// board is mirrored there as the list "agmux-<project>", mapped to that project's team chats, so the
// board shows To do / In progress / Done per project. One-way: agmux's board stays the source.

const KANBAN_STATUS: Partial<Record<Status, "pending" | "in_progress" | "completed">> =
  { todo: "pending", blocked: "pending", doing: "in_progress", review: "in_progress", done: "completed" };

/** One agmux task as a Claude Code task file, or null when it isn't shown (dropped). */
export function kanbanTask(t: Task): Record<string, unknown> | null {
  const status = KANBAN_STATUS[t.status];
  if (!status) return null;
  const mark = t.status === "blocked" ? "⛔ needs you: " : t.status === "review" ? "👀 " : "";
  const n = t.id.match(/(\d+)$/)?.[1] ?? t.id;
  return {
    id: n, subject: `${mark}${t.title}`, activeForm: t.title, status, owner: t.owner ?? "",
    description: [`${t.id} · ${t.status}${t.owner ? ` · ${t.owner}` : ""}`, t.note ?? "",
      ...t.log.slice(-5).map((l) => `${new Date(l.at).toISOString().slice(0, 16).replace("T", " ")} ${l.by} → ${l.status}${l.note ? `: ${l.note}` : ""}`)].filter(Boolean).join("\n"),
    blocks: [], blockedBy: [],
  };
}

export function mirrorBoard(project: string, b: Board, team = loadTeam(), claudeDir = CLAUDE_DIR): void {
  const list = `agmux-${project}`;
  const dir = path.join(claudeDir, "tasks", list);
  fs.mkdirSync(dir, { recursive: true });
  const keep = new Set<string>();
  for (const t of b.tasks) {
    const k = kanbanTask(t);
    if (!k) continue;
    const f = `${k.id}.json`;
    keep.add(f);
    const body = JSON.stringify(k, null, 1);
    if (readJson<unknown>(path.join(dir, f), null) && fs.readFileSync(path.join(dir, f), "utf8") === body) continue;
    writeAtomic(path.join(dir, f), body);
  }
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".json") && !keep.has(f)) fs.rmSync(path.join(dir, f), { force: true });
  // map the list to the project's team chats (each card then shows its project's board)
  const sids = (team?.members ?? []).filter((m) => m.sid && m.project === project).map((m) => m.sid as string);
  const pm = team?.projects?.[project]?.pm;
  const pmSid = pm ? findByName(team, pm)?.sid : undefined;
  if (pmSid && !sids.includes(pmSid)) sids.unshift(pmSid);
  if (!sids.length) return;
  const mapDir = path.join(claudeDir, ".cck", "agent-activity", "_task-maps");
  fs.mkdirSync(mapDir, { recursive: true });
  const name = team?.projects?.[project]?.name || project;
  const updatedAt = new Date().toISOString();
  writeAtomic(path.join(mapDir, `${list}.json`), JSON.stringify(Object.fromEntries(sids.map((s) => [s, { project: name, updatedAt }]))));
}

/** Mirror every board now (after installing the kanban, or a team change). */
export function mirrorAll(dir = BOARD_DIR, team = loadTeam(), claudeDir = CLAUDE_DIR): string[] {
  const done: string[] = [];
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return done; }
  for (const f of files) {
    const project = f.slice(0, -5);
    if (!okName(project)) continue;
    mirrorBoard(project, readJson<Board>(path.join(dir, f), { next: 1, tasks: [] }), team, claudeDir);
    done.push(project);
  }
  return done;
}

export function taskAdd(project: string, title: string, by: string, owner?: string, team = loadTeam(), dir = BOARD_DIR): R<Task> {
  if (!team?.projects?.[project]) return { ok: false, message: `no project “${project}” in ${TEAM_FILE}` };
  const t = title.trim();
  if (!t || t.length > 300) return { ok: false, message: "a task needs a one-line title (300 characters max)" };
  if (owner && !findByName(team, owner)) return { ok: false, message: `no teammate named “${owner}”` };
  return withBoard(project, dir, (b) => {
    const now = Date.now();
    const task: Task = { id: `${project}-${b.next++}`, title: t, status: "todo", owner, created: now, updated: now, log: [{ at: now, by: by || "user", status: "todo" }] };
    b.tasks.push(task);
    return { ok: true, message: `${task.id} added${owner ? ` for ${owner}` : ""}`, value: task };
  }, team);
}

/** Claim = take ownership and start. Refused while someone else is working on it (checkout lock). */
export function taskClaim(id: string, by: string, team = loadTeam(), dir = BOARD_DIR): R<Task> {
  if (!findByName(team, by)) return { ok: false, message: `--by must be a teammate name (got “${by}”)` };
  return withBoard(projectOf(id), dir, (b) => {
    const t = b.tasks.find((x) => x.id === id);
    if (!t) return { ok: false, message: `no task ${id}` };
    if (t.status === "doing" && t.owner && t.owner !== by) return { ok: false, message: `${id} is being done by ${t.owner}` };
    if (t.status === "done" || t.status === "dropped") return { ok: false, message: `${id} is ${t.status}` };
    t.owner = by; t.status = "doing"; t.updated = Date.now();
    t.log = [...t.log, { at: t.updated, by, status: "doing" }].slice(-20);
    return { ok: true, message: `${id} claimed by ${by}`, value: t };
  }, team);
}

/** Done needs evidence (commit/branch, tests and result, live check); blocked needs the reason. */
export function taskSet(id: string, status: string, by: string, note = "", team = loadTeam(), dir = BOARD_DIR): R<Task> {
  if (!STATUSES.includes(status as Status)) return { ok: false, message: `status must be one of ${STATUSES.join(", ")}` };
  if (by !== "user" && !findByName(team, by)) return { ok: false, message: `--by must be a teammate name or "user" (got “${by}”)` };
  const n = note.trim().slice(0, 1000);
  if ((status === "done" || status === "blocked") && n.length < 10) return { ok: false, message: status === "done" ? `done needs evidence: --note "<commit/branch, tests and result, what was checked>"` : `blocked needs the reason: --note "<what blocks it>"` };
  return withBoard(projectOf(id), dir, (b) => {
    const t = b.tasks.find((x) => x.id === id);
    if (!t) return { ok: false, message: `no task ${id}` };
    t.status = status as Status; t.updated = Date.now(); if (n) t.note = n;
    if (status === "doing" && !t.owner && by !== "user") t.owner = by;
    t.log = [...t.log, { at: t.updated, by, status: t.status, ...(n ? { note: n } : {}) }].slice(-20);
    return { ok: true, message: `${id} → ${status}`, value: t };
  }, team);
}

export function taskList(project?: string, all = false, dir = BOARD_DIR): Task[] {
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && (!project || f === `${project}.json`)); } catch {}
  return files.flatMap((f) => readJson<Board>(path.join(dir, f), { next: 1, tasks: [] }).tasks)
    .filter((t) => all || (t.status !== "done" && t.status !== "dropped"))
    .sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || a.created - b.created);
}

// ---- the decision log: CEO/PM decisions outlive chats -------------------------------------------

export function decide(what: string, why: string, by: string, team = loadTeam(), file = DECISIONS): R {
  const w = what.trim().replace(/\s+/g, " "), y = why.trim().replace(/\s+/g, " ");
  if (!w || w.length > 500) return { ok: false, message: 'usage: agmux decision "<what>" --why "<why>" --by <Name>' };
  if (!y) return { ok: false, message: 'a decision needs its reason: --why "<why>"' };
  if (by !== "user" && !findByName(team, by)) return { ok: false, message: `--by must be a teammate name or "user" (got “${by}”)` };
  if (!fs.existsSync(file)) fs.writeFileSync(file, "# Team decisions\n\nAppended by `agmux decision`. Newest last.\n");
  const d = new Date(), z = (n: number) => String(n).padStart(2, "0");
  fs.appendFileSync(file, `\n- **${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())} · ${by}:** ${w}  \n  _Why:_ ${y}\n`);
  return { ok: true, message: `logged in ${DECISIONS.replace(process.env.HOME ?? "~", "~")}` };
}

export function decisionsTail(n = 15, file = DECISIONS): string[] {
  try { return fs.readFileSync(file, "utf8").split(/\n(?=- \*\*)/).slice(1).slice(-n).map((s) => s.trim()); } catch { return []; }
}

// ---- starting and rotating members --------------------------------------------------------------

/** Give a member a new session id (start, or rotate after writing a handoff). The old id is kept in
 *  `previous` so its transcript stays findable. */
export function assignSid(name: string, sid: string, file = TEAM_FILE): R<Member> {
  return locked(file, () => {
    let raw: any;
    try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { ok: false as const, message: `${file} is missing or not valid JSON` }; }
    const m = raw.members?.find((x: any) => x.name === name);
    if (!m) return { ok: false as const, message: `no teammate named “${name}”` };
    if (m.sid) m.previous = [...(m.previous ?? []), m.sid].slice(-10);
    m.sid = sid;
    writeAtomic(file, JSON.stringify(raw, null, 2) + "\n");
    return { ok: true as const, message: `${name} → ${sid}`, value: m as Member };
  });
}

/** The folder a member's chat runs in: its own `cwd`, else its project's `dir`, else home. */
export function memberCwd(team: Team, m: Member): string {
  const raw = (m as any).cwd ?? (m.project ? (team.projects?.[m.project] as any)?.dir : undefined) ?? process.env.HOME ?? "/";
  return String(raw).replace(/^~/, process.env.HOME ?? "~");
}
