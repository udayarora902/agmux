// state.ts — where agmux keeps state.
//  • Live state lives in tmux itself, as pane user-options (@agmux_*). It survives detach,
//    sidebar restarts, and is what the pane borders render from. No daemon needed.
//  • ~/.agmux/state.json remembers the last open set so `agmux restore` can rebuild it.
import fs from "node:fs";
import { STATE_FILE, CONFIG_FILE, AGMUX_HOME, NICKS_FILE, RECENT_FILE } from "./paths";
import type { PaneState, ChatState } from "./hooks";

export interface Pane extends PaneState {
  id: string;        // tmux pane id, e.g. %3
  role: "sidebar" | "chat" | "close" | "backdrop" | "";
  cwd: string;
  seq: number;       // add order → the 1–9 numbers
  forPane: string;   // close buttons: which chat they close
  active: boolean;
  dead: boolean;
  pid: number;
  left: number; top: number; width: number; height: number;
  floating: boolean;
  branch: string;
  folder: string;
  nick: string;      // the owner's name for the chat; shown instead of the title
  hidden: boolean;   // hidden: still running, in a background window, off the grid
}

const F = "\x1f"; // unit separator: titles can contain anything else
export const PANE_FORMAT = [
  "#{pane_id}", "#{@agmux_role}", "#{@agmux_sid}", "#{@agmux_title}", "#{@agmux_cwd}", "#{@agmux_state}",
  "#{@agmux_ring}", "#{@agmux_unread}", "#{@agmux_msg}", "#{@agmux_seq}", "#{@agmux_for}", "#{pane_active}",
  "#{pane_dead}", "#{pane_pid}", "#{pane_left}", "#{pane_top}", "#{pane_width}", "#{pane_height}", "#{pane_floating_flag}", "#{@agmux_branch}", "#{@agmux_folder}", "#{@agmux_nick}", "#{@agmux_hidden}",
].join(F);

export function parsePanes(out: string): Pane[] {
  return out.split("\n").filter(Boolean).map((l) => {
    const f = l.split(F);
    return {
      id: f[0], role: (f[1] || "") as Pane["role"], sid: f[2] || "", title: f[3] || "", cwd: f[4] || "",
      state: (f[5] || "new") as ChatState, ring: f[6] === "1", unread: +f[7] || 0, msg: f[8] || "",
      seq: +f[9] || 0, forPane: f[10] || "", active: f[11] === "1", dead: f[12] === "1", pid: +f[13] || 0,
      left: +f[14] || 0, top: +f[15] || 0, width: +f[16] || 0, height: +f[17] || 0, floating: f[18] === "1", branch: f[19] || "", folder: f[20] || "", nick: f[21] || "", hidden: f[22] === "1",
    };
  });
}

/** Every open chat, hidden ones included (for "is it open?" checks, limits, restore). */
export const chatsOf = (panes: Pane[]) => panes.filter((p) => p.role === "chat").sort((a, b) => a.seq - b.seq);
/** The chats on the grid, numbered 1–9 in the sidebar. */
export const shownOf = (panes: Pane[]) => chatsOf(panes).filter((c) => !c.hidden);
/** Hidden chats: still running, off the grid. */
export const hiddenOf = (panes: Pane[]) => chatsOf(panes).filter((c) => c.hidden);

/** tmux `set -p` arguments to persist a pane's state. Values are sanitised to one line. */
export function stateOptions(s: Partial<PaneState>): [string, string][] {
  const out: [string, string][] = [];
  const clean = (v: string) => v.replace(/[\r\n\t\x1f]+/g, " ").replace(/#/g, "##").slice(0, 200);
  if (s.state !== undefined) out.push(["@agmux_state", s.state]);
  if (s.ring !== undefined) out.push(["@agmux_ring", s.ring ? "1" : "0"]);
  if (s.unread !== undefined) out.push(["@agmux_unread", String(s.unread)]);
  if (s.msg !== undefined) out.push(["@agmux_msg", clean(s.msg)]);
  if (s.sid !== undefined) out.push(["@agmux_sid", s.sid]);
  if (s.title !== undefined) out.push(["@agmux_title", clean(s.title)]);
  return out;
}
/** tmux escapes '#' in option values we wrote as '##'; undo it for display in the TUI. */
export const unhash = (s: string) => s.replace(/##/g, "#");
/** What a chat is called on screen: its nickname, else its title. */
export const label = (p: { nick?: string; title: string }) => unhash(p.nick || p.title);
/** Nicknames are one short line; '#' would read as a tmux format, so it's dropped. */
export const cleanNick = (s: string) => s.replace(/[\r\n\t\x1f#]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 48);

function writeJson(file: string, data: unknown) {
  try {
    fs.mkdirSync(AGMUX_HOME, { recursive: true });
    const tmp = `${file}.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  } catch { /* best effort */ }
}
function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return fallback; }
}

// ---- nicknames (by session id, so they follow a chat across restarts) ----------------------

export function loadNicks(file = NICKS_FILE): Record<string, string> {
  const j = readJson<Record<string, unknown>>(file, {});
  return Object.fromEntries(Object.entries(j && typeof j === "object" ? j : {}).filter(([, v]) => typeof v === "string")) as Record<string, string>;
}
export function setNick(sid: string, nick: string, file = NICKS_FILE) {
  if (!sid) return;
  const all = loadNicks(file);
  const n = cleanNick(nick);
  if (n) all[sid] = n; else delete all[sid];
  writeJson(file, all);
}

// ---- recently closed -----------------------------------------------------------------------

export interface Closed { sid: string; cwd: string; title: string; nick?: string; closedAt: number }
export const RECENT_MAX = 20;

export function loadRecent(file = RECENT_FILE): Closed[] {
  const j = readJson<unknown>(file, []);
  return Array.isArray(j) ? j.filter((c) => c && typeof c.sid === "string" && c.sid) : [];
}
/** Newest first, one entry per chat. */
export function pushRecent(c: Omit<Closed, "closedAt">, file = RECENT_FILE, now = Date.now()) {
  if (!c.sid) return;
  const all = loadRecent(file);
  const old = all.find((x) => x.sid === c.sid);
  // the same close can be reported twice (CLI + sidebar); keep what either one knew
  const merged: Closed = { ...old, ...Object.fromEntries(Object.entries(c).filter(([, v]) => v)), closedAt: old && now - old.closedAt < 10_000 ? old.closedAt : now } as Closed;
  writeJson(file, [merged, ...all.filter((x) => x.sid !== c.sid)].slice(0, RECENT_MAX));
}
export function clearRecent(file = RECENT_FILE) { writeJson(file, []); }
export function dropRecent(sid: string, file = RECENT_FILE) {
  const all = loadRecent(file);
  if (all.some((x) => x.sid === sid)) writeJson(file, all.filter((x) => x.sid !== sid));
}

// ---- restore file -----------------------------------------------------------------------

export interface Saved { version: 2; savedAt: number; chats: { sid: string; cwd: string; title: string }[]; sideWidth?: number }

export function saveOpenSet(chats: { sid: string; cwd: string; title: string }[], file = STATE_FILE, sideWidth = 0) {
  try {
    fs.mkdirSync(AGMUX_HOME, { recursive: true });
    const data: Saved = { version: 2, savedAt: Date.now(), chats: chats.filter((c) => c.sid), ...(sideWidth > 0 ? { sideWidth } : {}) };
    const tmp = `${file}.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  } catch { /* best effort */ }
}

export function loadOpenSet(file = STATE_FILE): Saved["chats"] {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return j && j.version === 2 && Array.isArray(j.chats) ? j.chats : []; // ignores agmux v0.1's file
  } catch { return []; }
}

/** The sidebar width the owner dragged to, as last saved (0 = default). */
export function loadSideWidth(file = STATE_FILE): number {
  try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return j?.version === 2 && +j.sideWidth > 0 ? +j.sideWidth : 0; } catch { return 0; }
}

// ---- config -----------------------------------------------------------------------------

// neverOpen: titles or session ids agmux must never open. idleCloseMinutes: close a seen, idle chat
// after this long (0 = never; default 35). kanban: start claude-code-kanban with agmux (default on).
// team: load the agmux-team mod (team rules, chats messaging each other, the y/n gate) and wake
// on-demand members (default off).
// keepOpen: chats that never close for being idle — session ids, titles or nicknames (`agmux keep`, k).
export interface Config { neverOpen: string[]; autoRestore?: boolean; idleCloseMinutes: number; kanban: boolean; keepOpen: string[]; team: boolean }
export const IDLE_CLOSE_MIN = 35;

export function loadConfig(file = CONFIG_FILE): Config {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const idle = typeof j.idleCloseMinutes === "number" && j.idleCloseMinutes >= 0 ? j.idleCloseMinutes : IDLE_CLOSE_MIN;
    const keep = Array.isArray(j.keepOpen) ? j.keepOpen.filter((x: unknown): x is string => typeof x === "string" && x.trim() !== "") : [];
    return { neverOpen: Array.isArray(j.neverOpen) ? j.neverOpen : [], autoRestore: j.autoRestore !== false, idleCloseMinutes: idle, kanban: j.kanban !== false, keepOpen: keep, team: j.team === true };
  } catch { return { neverOpen: [], autoRestore: true, idleCloseMinutes: IDLE_CLOSE_MIN, kanban: true, keepOpen: [], team: false }; }
}

/** Is this chat on the keep-open list (by session id, title or nickname, any case)? */
export function isKept(cfg: Pick<Config, "keepOpen">, c: { sid?: string; title?: string; nick?: string }): boolean {
  const keys = new Set(cfg.keepOpen.map((k) => k.trim().toLowerCase()));
  return [c.sid, c.title && unhash(c.title), c.nick && unhash(c.nick)].some((v) => !!v && keys.has(v.trim().toLowerCase()));
}

/** Turn keep-open on or off for a chat (on: its session id and its name). Other keys
 *  of config.json are kept as they are. Returns the new state. */
export function setKept(c: { sid?: string; title?: string; nick?: string }, on: boolean, file = CONFIG_FILE): boolean {
  const j = readJson<Record<string, unknown>>(file, {});
  const cfg = { keepOpen: Array.isArray(j.keepOpen) ? (j.keepOpen as unknown[]).filter((x): x is string => typeof x === "string") : [] };
  const names = [c.sid, c.title && unhash(c.title), c.nick && unhash(c.nick)].filter((v): v is string => !!v).map((v) => v.toLowerCase());
  let keep = cfg.keepOpen.filter((k) => !names.includes(k.trim().toLowerCase()));
  // the session id, and the name too: a team chat keeps its name (-n Deployment) when a rotate gives it a new id
  if (on) keep = [...keep, ...new Set([c.sid, unhash(c.nick || c.title || "").trim()].filter((v): v is string => !!v))];
  writeJson(file, { ...j, keepOpen: keep });
  return on;
}

/** Chats to close for being idle: finished and seen (no ring, nothing unread, not needing you, not
 *  working), not the pane you're on, not kept open, and untouched for `minutes`. A chat's clock
 *  (lastSeen) restarts on any of its events and whenever you go into or out of it. */
export function idleToClose(chats: Pane[], lastSeen: Map<string, number>, now: number, minutes: number,
  activeId: string, kept: (c: Pane) => boolean = () => false): Pane[] {
  if (!(minutes > 0)) return [];
  return chats.filter((c) => c.role === "chat" && !c.dead && c.state === "idle" && !c.ring && c.unread === 0
    && c.id !== activeId && !kept(c)
    && now - (lastSeen.get(c.id) ?? now) >= minutes * 60_000);
}

export function isNeverOpen(cfg: Config, chat: { id?: string; sid?: string; title: string }, lockName?: string): boolean {
  const keys = new Set(cfg.neverOpen.map((s) => s.toLowerCase()));
  const id = (chat.id || chat.sid || "").toLowerCase();
  return keys.has(id) || keys.has(chat.title.toLowerCase()) || (!!lockName && keys.has(lockName.toLowerCase()));
}
