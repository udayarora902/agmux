// sessions.ts — every Claude Code chat on this Mac, from ~/.claude/projects/*/*.jsonl.
// Transcripts can be hundreds of MB, so we never read a whole file: the head (cwd, first
// prompt) and the tail (latest title, branch, last reply) are enough. Results are cached by
// (path, mtime, size) in ~/.agmux/index.json, so a warm scan only stats files.
import fs from "node:fs";
import path from "node:path";
import { PROJECTS_DIR, LOCKS_DIR, INDEX_FILE, AGMUX_HOME } from "./paths";

export const HEAD_BYTES = 32 * 1024;
export const TAIL_BYTES = 32 * 1024;

export interface Chat {
  id: string;          // session id (file name)
  file: string;
  cwd: string;
  title: string;       // customTitle > aiTitle > summary > first prompt
  branch: string;      // gitBranch recorded in the transcript
  mtime: number;       // last activity (ms)
  size: number;
  lastReply?: string;  // tail: latest assistant text (preview)
}

interface IndexEntry extends Chat { first: string; named: string }
type Index = Record<string, IndexEntry>;

function readSlice(fd: number, start: number, len: number): string {
  const b = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, b, 0, len, start);
  return b.subarray(0, n).toString("utf8");
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.filter((x: any) => x && x.type === "text" && typeof x.text === "string").map((x: any) => x.text).join(" ");
  return "";
}

const clean = (s: string, n = 120) => s.replace(/\s+/g, " ").trim().slice(0, n);

/** Parse whole JSON lines out of a byte window (partial first/last lines are dropped). */
function lines(chunk: string, partialStart: boolean): any[] {
  const parts = chunk.split("\n");
  if (partialStart) parts.shift();
  const out: any[] = [];
  for (const l of parts) {
    if (!l || l[0] !== "{") continue;
    try { out.push(JSON.parse(l)); } catch { /* cut line */ }
  }
  return out;
}

/** Extract fields from the head window. */
export function parseHead(chunk: string): { cwd: string; first: string; branch: string } {
  let cwd = "", first = "", branch = "";
  for (const j of lines(chunk, false)) {
    if (!cwd && typeof j.cwd === "string") cwd = j.cwd;
    if (!branch && typeof j.gitBranch === "string") branch = j.gitBranch;
    if (!first && j.type === "user" && j.message && !j.isMeta) {
      const t = textOf(j.message.content).trim();
      if (t && !t.startsWith("<")) first = clean(t, 80);
    }
    if (cwd && first && branch) break;
  }
  // a cut-off first line can still carry cwd
  if (!cwd) { const m = chunk.match(/"cwd":"((?:[^"\\]|\\.)*)"/); if (m) cwd = JSON.parse(`"${m[1]}"`); }
  return { cwd, first, branch };
}

/** Extract fields from the tail window: latest names, branch, last assistant reply. */
export function parseTail(chunk: string, partialStart: boolean): { custom: string; ai: string; summary: string; branch: string; cwd: string; lastReply: string } {
  let custom = "", ai = "", summary = "", branch = "", cwd = "", lastReply = "";
  for (const j of lines(chunk, partialStart)) {
    if (typeof j.customTitle === "string" && j.customTitle) custom = j.customTitle;
    if (typeof j.aiTitle === "string" && j.aiTitle) ai = j.aiTitle;
    if (j.type === "summary" && typeof j.summary === "string") summary = j.summary;
    if (typeof j.gitBranch === "string" && j.gitBranch) branch = j.gitBranch;
    if (typeof j.cwd === "string" && j.cwd) cwd = j.cwd;
    if (j.type === "assistant" && j.message) { const t = clean(textOf(j.message.content), 160); if (t) lastReply = t; }
  }
  // titles are short single-line records; also catch one that straddles the window edge
  if (!custom) { const m = [...chunk.matchAll(/"customTitle":"((?:[^"\\]|\\.)*)"/g)].pop(); if (m) try { custom = JSON.parse(`"${m[1]}"`); } catch {} }
  if (!ai) { const m = [...chunk.matchAll(/"aiTitle":"((?:[^"\\]|\\.)*)"/g)].pop(); if (m) try { ai = JSON.parse(`"${m[1]}"`); } catch {} }
  return { custom, ai, summary, branch, cwd, lastReply };
}

/** Read one transcript cheaply. `prev` lets a grown file keep a title seen earlier. */
export function readChat(file: string, st: fs.Stats, prev?: IndexEntry): IndexEntry | null {
  let fd: number;
  try { fd = fs.openSync(file, "r"); } catch { return null; }
  try {
    const size = st.size;
    const head = prev && prev.cwd ? { cwd: prev.cwd, first: prev.first, branch: prev.branch }
      : parseHead(readSlice(fd, 0, Math.min(HEAD_BYTES, size)));
    const tStart = Math.max(0, size - TAIL_BYTES);
    const tail = parseTail(readSlice(fd, tStart, size - tStart), tStart > 0);
    const named = tail.custom || tail.ai || tail.summary || prev?.named || "";
    const cwd = head.cwd || tail.cwd;
    return {
      id: path.basename(file, ".jsonl"), file, cwd,
      first: head.first, named,
      title: named || head.first,
      branch: tail.branch || head.branch,
      mtime: st.mtimeMs, size,
      lastReply: tail.lastReply || prev?.lastReply,
    };
  } finally { fs.closeSync(fd); }
}

function loadIndex(): Index {
  try { return JSON.parse(fs.readFileSync(INDEX_FILE, "utf8")); } catch { return {}; }
}
function saveIndex(ix: Index) {
  try {
    fs.mkdirSync(AGMUX_HOME, { recursive: true });
    const tmp = INDEX_FILE + "." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(ix));
    fs.renameSync(tmp, INDEX_FILE);
  } catch { /* cache is best-effort */ }
}

/** claude-mem's observer sessions and SDK runs aren't yours to reopen. */
export function isNoise(c: Pick<Chat, "cwd" | "title">): boolean {
  return !c.cwd || !c.title || c.cwd.includes("/.claude-mem/");
}

export interface ScanStats { files: number; read: number; ms: number }

/** All chats, newest first. Rescans only files whose (mtime,size) changed. */
export function scan(dir = PROJECTS_DIR, opts: { useCache?: boolean } = {}): { chats: Chat[]; stats: ScanStats } {
  const t0 = performance.now();
  const useCache = opts.useCache !== false;
  const ix = useCache ? loadIndex() : {};
  const next: Index = {};
  let files = 0, read = 0;
  let projects: string[] = [];
  try { projects = fs.readdirSync(dir); } catch { /* no claude dir */ }
  for (const p of projects) {
    const d = path.join(dir, p);
    let names: string[];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const f of names) {
      if (!f.endsWith(".jsonl")) continue;
      const file = path.join(d, f);
      let st: fs.Stats;
      try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile()) continue;
      files++;
      const prev = ix[file];
      if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) { next[file] = prev; continue; }
      const e = readChat(file, st, prev && st.size >= prev.size ? prev : undefined);
      read++;
      if (e) next[file] = e;
    }
  }
  if (useCache && (read > 0 || Object.keys(ix).length !== Object.keys(next).length)) saveIndex(next);
  const chats = Object.values(next).filter((c) => !isNoise(c))
    .map(({ first, named, ...c }) => c)
    .sort((a, b) => b.mtime - a.mtime);
  return { chats, stats: { files, read, ms: Math.round(performance.now() - t0) } };
}

/** Find one transcript by id without a full scan. */
export function findChat(id: string, dir = PROJECTS_DIR): Chat | null {
  let projects: string[] = [];
  try { projects = fs.readdirSync(dir); } catch { return null; }
  for (const p of projects) {
    const file = path.join(dir, p, id + ".jsonl");
    try {
      const st = fs.statSync(file);
      const e = readChat(file, st);
      if (e) { const { first, named, ...c } = e; return c; }
    } catch { /* not here */ }
  }
  return null;
}

// ---- live sessions ---------------------------------------------------------------------
// Claude Code writes ~/.claude/sessions/<pid>.json while a session runs. A lock whose pid is
// alive means the chat is open somewhere (another terminal, Antigravity, a background job).

export interface Lock { pid: number; sessionId: string; cwd: string; name?: string; kind?: string; entrypoint?: string; tmux?: string; status?: string }

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
}

export function liveLocks(dir = LOCKS_DIR, alive = pidAlive): Lock[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: Lock[] = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      if (typeof j.pid === "number" && typeof j.sessionId === "string" && alive(j.pid)) out.push(j);
    } catch { /* half-written */ }
  }
  return out;
}

/** session id → the live lock running it, excluding processes agmux itself owns. */
export function liveElsewhere(ownPids: Set<number> = new Set(), dir = LOCKS_DIR, alive = pidAlive): Map<string, Lock> {
  const m = new Map<string, Lock>();
  for (const l of liveLocks(dir, alive)) if (!ownPids.has(l.pid)) m.set(l.sessionId, l);
  return m;
}

/** Most recent distinct folders, for "New chat in folder…". */
export function recentFolders(chats: Chat[], limit = 30): { cwd: string; mtime: number }[] {
  const seen = new Set<string>(); const out: { cwd: string; mtime: number }[] = [];
  for (const c of chats) {
    if (seen.has(c.cwd)) continue;
    seen.add(c.cwd);
    if (fs.existsSync(c.cwd)) out.push({ cwd: c.cwd, mtime: c.mtime });
    if (out.length >= limit) break;
  }
  return out;
}

/** Case-insensitive: every word must appear in title or folder. */
export function filterChats<T extends { title: string; cwd: string }>(rows: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.filter((r) => { const hay = (r.title + " " + r.cwd).toLowerCase(); return words.every((w) => hay.includes(w)); });
}

export function relTime(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** Read the git branch of a folder straight from .git/HEAD (no git process). */
export function gitBranch(dir: string): string {
  let d = dir;
  for (let i = 0; i < 30; i++) {
    const g = path.join(d, ".git");
    try {
      let gitdir = g;
      const st = fs.statSync(g);
      if (st.isFile()) { // worktree / submodule: "gitdir: <path>"
        const m = fs.readFileSync(g, "utf8").match(/gitdir:\s*(.+)/);
        if (!m) return "";
        gitdir = path.resolve(d, m[1].trim());
      }
      const head = fs.readFileSync(path.join(gitdir, "HEAD"), "utf8").trim();
      const m = head.match(/^ref: refs\/heads\/(.+)$/);
      return m ? m[1] : head.slice(0, 7);
    } catch { /* keep walking */ }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return "";
}
