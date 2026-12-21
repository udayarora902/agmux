// grid.ts — the operations: start the session, add / close / focus chats, re-flow the grid.
// Every function is synchronous tmux calls against agmux's own server, safe to call from
// the CLI, the picker popup or the sidebar.
import fs from "node:fs";
import path from "node:path";
import { tmux, hasSession, sh } from "./tmux";
import { SESSION, SOCKET, AGMUX_HOME, EVENTS_DIR, BIN, ROOT, claudeArgs, claudeBin, shortPath } from "./paths";
import { teamName, safeName } from "./team";
import { layoutString, baseLayoutString, cardArea, cardRects, sideWidth, type Rect } from "./layout";
import { PANE_FORMAT, parsePanes, chatsOf, shownOf, hiddenOf, saveOpenSet, loadOpenSet, stateOptions, loadConfig, isNeverOpen, unhash, label, cleanNick,
  loadNicks, setNick, loadRecent, pushRecent, dropRecent, loadSideWidth, type Pane, type Closed } from "./state";
import { liveElsewhere, gitBranch, findChat, type Chat } from "./sessions";
import { applyFocus } from "./hooks";
import { confText } from "./tmuxconf";

const T = `=${SESSION}:`; // the session's current window
const ZOOM = "@agmux_zoom"; // window option: the chat shown full-size, or unset
export const MAX_CHATS = 12;

export function listPanes(): Pane[] {
  const r = tmux("list-panes", "-s", "-t", `=${SESSION}`, "-F", PANE_FORMAT);
  return r.ok ? parsePanes(r.out) : [];
}

export function writeConf(): string {
  fs.mkdirSync(AGMUX_HOME, { recursive: true });
  const file = path.join(AGMUX_HOME, "tmux.conf");
  fs.writeFileSync(file, confText());
  return file;
}

/** Start agmux's tmux session (sidebar only) if it isn't running. */
export function ensureSession(cols = 200, rows = 50): boolean {
  fs.mkdirSync(EVENTS_DIR, { recursive: true });
  const conf = writeConf();
  if (hasSession()) { tmux("source-file", conf); tmux("set-environment", "-g", "CLAUDE_CODE_TMUX_TRUECOLOR", "1"); return false; }
  const env = ["-e", `AGMUX_HOME=${AGMUX_HOME}`];
  const r = tmux("-f", conf, "new-session", "-d", "-s", SESSION, "-n", "chats", "-x", String(cols), "-y", String(rows),
    ...env, "-P", "-F", "#{pane_id}", `exec ${sh(BIN)} sidebar`);
  if (!r.ok) throw new Error(`could not start tmux: ${r.err}`);
  const side = r.out.trim();
  tmux("source-file", conf); // an already-running server ignores -f
  tmux("set-environment", "-g", "AGMUX_HOME", AGMUX_HOME);
  tmux("set-environment", "-g", "AGMUX_BIN", BIN);
  tmux("set-environment", "-g", "AGMUX_CLAUDE_ARGS", claudeArgs().join(" "));
  // Claude Code drops to 256 colours inside tmux unless told the terminal does truecolor;
  // with it, chats keep Claude's own palette (the tinted background on your messages, etc.)
  tmux("set-environment", "-g", "CLAUDE_CODE_TMUX_TRUECOLOR", "1");
  if (process.env.AGMUX_CLAUDE) tmux("set-environment", "-g", "AGMUX_CLAUDE", process.env.AGMUX_CLAUDE);
  tmux("set", "-p", "-t", side, "@agmux_role", "sidebar");
  tmux("set", "-p", "-t", side, "remain-on-exit", "on");
  tmux("select-pane", "-t", side, "-T", "agmux");
  return true;
}

/** Re-apply the layout: [sidebar | backdrop] tiled, every chat a floating card on top. */
export function reflow(force = false): void {
  withLayoutLock(() => reflowLocked(force));
}

/** The CLI and the sidebar both change the layout; two at once can each add a backdrop or apply a
 *  stale width. One at a time, across processes (a lock dir; a stale one from a crash is taken after 2s). */
function withLayoutLock<R>(fn: () => R): R {
  const lock = path.join(AGMUX_HOME, `reflow-${SOCKET}.lock`);
  const until = Date.now() + 2000;
  try { fs.mkdirSync(AGMUX_HOME, { recursive: true }); } catch {}
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch {
      if (Date.now() > until) { try { fs.rmSync(lock, { recursive: true, force: true }); fs.mkdirSync(lock); } catch {} break; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch {} }
}

function reflowLocked(force: boolean): void {
  let panes = listPanes();
  const side = panes.find((p) => p.role === "sidebar");
  if (!side) return;
  const chats = shownOf(panes); // hidden chats live in their own background windows
  const w = tmux("display", "-p", "-t", T, "#{window_width} #{window_height}").out.split(" ");
  const [W, H] = [+w[0], +w[1]];
  // numbers + count are shown in headers; cheap to refresh every time
  chats.forEach((c, i) => tmux("set", "-p", "-t", c.id, "@agmux_n", String(i + 1)));
  tmux("set", "-p", "-t", side.id, "@agmux_count", chats.length === 1 ? "1 chat" : `${chats.length} chats`);
  // chats opened by agmux ≤0.3 are tiled panes: lift them out into cards, processes untouched
  const tiled = chats.filter((c) => !c.floating);
  if (tiled.length) {
    if (tmux("display", "-p", "-t", T, "#{window_zoomed_flag}").out === "1") tmux("resize-pane", "-Z", "-t", T);
    for (const c of tiled) tmux("break-pane", "-W", "-d", "-s", c.id, "-x", "40", "-y", "10", "-X", "0", "-Y", "0");
    panes = listPanes();
    chats.splice(0, chats.length, ...shownOf(panes));
    force = true;
  }
  let backdrop = panes.find((p) => p.role === "backdrop");
  if (!chats.length) {
    if (backdrop) tmux("kill-pane", "-t", backdrop.id);
    tmux("set", "-wu", "-t", T, ZOOM);
    if (backdrop || force || side.width !== W) tmux("select-layout", "-t", T, layoutString(+side.id.slice(1), [], W, H));
    placeCloseButtons();
    return;
  }
  if (!backdrop) {
    const r = tmux("new-pane", "-L", "-d", "-h", "-t", side.id, "-m", "", "-P", "-F", "#{pane_id}", "true");
    if (!r.ok) return;
    tmux("set", "-p", "-t", r.out.trim(), "@agmux_role", "backdrop");
    panes = listPanes();
    backdrop = panes.find((p) => p.role === "backdrop");
    force = true;
  }
  // the owner's sidebar width (set by the after-resize-pane hook when they drag its edge)
  const pref = +tmux("show", "-gqv", "@agmux_sidew").out || 0;
  const sw = sideWidth(W, chats.length, pref);
  const sig = `${W}x${H}:${chats.length}`;
  if (force || tmux("show", "-gqv", "@agmux_sig").out !== sig || side.left !== 0 || side.height < H - 2 || side.width !== sw) {
    const r = tmux("select-layout", "-t", T, baseLayoutString(+side.id.slice(1), +backdrop!.id.slice(1), W, H, chats.length, pref));
    if (!r.ok) tmux("select-layout", "-t", T, "even-horizontal"); // never leave the owner with a broken screen
    tmux("set", "-g", "@agmux_sig", sig);
  }
  let zoom = tmux("show", "-wqv", "-t", T, ZOOM).out;
  if (zoom && !chats.some((c) => c.id === zoom)) { tmux("set", "-wu", "-t", T, ZOOM); zoom = ""; }
  const rects = cardRects(chats.length, W, H, pref);
  chats.forEach((c, i) => placeCard(c, c.id === zoom ? cardArea(W, H, chats.length, pref) : rects[i]));
  if (zoom) tmux("move-pane", "-t", zoom, "-P", "front");
  placeCloseButtons(zoom);
}

/** Move/resize one card to an outer rectangle. tmux can land one row off; read back and correct once. */
function placeCard(c: Pane, r: Rect): void {
  const fits = (p: { left: number; top: number; width: number; height: number }) =>
    p.left === r.x + 1 && p.top === r.y + 1 && p.width === r.w - 2 && p.height === r.h - 2;
  if (fits(c)) return;
  // no detour through a corner (that flickers): shrink in place then move, or move then grow
  const resize = () => tmux("resize-pane", "-t", c.id, "-x", String(r.w), "-y", String(r.h));
  const move = () => tmux("move-pane", "-t", c.id, "-X", String(r.x), "-Y", String(r.y));
  if (r.w <= c.width + 2 && r.h <= c.height + 2) { resize(); move(); } else { move(); resize(); }
  const g = tmux("display", "-p", "-t", c.id, "#{pane_left} #{pane_top} #{pane_width} #{pane_height}").out.split(" ").map(Number);
  const now = { left: g[0], top: g[1], width: g[2], height: g[3] };
  if (!fits(now)) {
    tmux("resize-pane", "-t", c.id, "-x", String(r.w + (r.w - 2 - now.width)), "-y", String(r.h + (r.h - 2 - now.height)));
    tmux("move-pane", "-t", c.id, "-X", String(r.x), "-Y", String(r.y));
  }
}

/** One 3×1 floating, process-less pane per chat, sitting on the right end of its card's top edge. */
export function placeCloseButtons(zoom = ""): void {
  const panes = listPanes();
  const chats = new Map(shownOf(panes).filter((c) => !zoom || c.id === zoom).map((c) => [c.id, c]));
  const buttons = panes.filter((p) => p.role === "close");
  const have = new Map<string, Pane>();
  for (const b of buttons) {
    if (!chats.has(b.forPane) || have.has(b.forPane)) { tmux("kill-pane", "-t", b.id); continue; }
    have.set(b.forPane, b);
  }
  for (const c of chats.values()) {
    const x = c.left + c.width - 4, y = Math.max(0, c.top - 1);
    const b = have.get(c.id);
    if (b) {
      if (b.left !== x || b.top !== y) tmux("move-pane", "-t", b.id, "-X", String(x), "-Y", String(y));
      continue;
    }
    const r = tmux("new-pane", "-d", "-t", T, "-B", "none", "-x", "3", "-y", "1", "-X", String(x), "-Y", String(y),
      "-m", "#[fg=#8b8b95] × ", "-P", "-F", "#{pane_id}", "true");
    if (r.ok) {
      const id = r.out.trim();
      tmux("set", "-p", "-t", id, "@agmux_role", "close");
      tmux("set", "-p", "-t", id, "@agmux_for", c.id);
    }
  }
  raiseButtons();
}

/** Selecting a card brings it to the front, over its own ×. Put the buttons back on top. */
export function raiseButtons(): void {
  for (const b of listPanes()) if (b.role === "close") tmux("move-pane", "-t", b.id, "-P", "front");
}

export interface AddResult { ok: boolean; pane?: string; message: string; focused?: boolean }

/** Open a chat (resume `sid`) or a fresh one in `cwd` as a new pane. */
export function addChat(opts: { sid?: string; cwd: string; title: string; preview?: string; nick?: string; fresh?: boolean; prompt?: string }): AddResult {
  if (!hasSession()) ensureSession();
  const panes = listPanes();
  const chats = chatsOf(panes);
  if (opts.sid && !opts.fresh) {
    const open = chats.find((c) => c.sid === opts.sid);
    if (open) { focusPane(open.id); return { ok: true, pane: open.id, focused: true, message: `already open — focused “${opts.title}”` }; }
    const cfg = loadConfig();
    const ownPids = new Set(chats.map((c) => c.pid));
    const live = liveElsewhere(ownPids).get(opts.sid);
    if (isNeverOpen(cfg, { sid: opts.sid, title: opts.title }, live?.name))
      return { ok: false, message: `“${opts.title}” is on the never-open list (~/.agmux/config.json)` };
    if (live) return { ok: false, message: `“${live.name || opts.title}” is running elsewhere (pid ${live.pid}) — opening it twice would corrupt it` };
  }
  if (chats.length >= MAX_CHATS) return { ok: false, message: `${MAX_CHATS} chats is the limit — close one first` };
  if (!fs.existsSync(opts.cwd)) return { ok: false, message: `folder no longer exists: ${opts.cwd}` };

  // the server's environment was captured from the owner's shell when agmux started
  const args = claudeArgs({ AGMUX_CLAUDE_ARGS: serverEnv("AGMUX_CLAUDE_ARGS") ?? process.env.AGMUX_CLAUDE_ARGS, CHATS_CLAUDE_ARGS: process.env.CHATS_CLAUDE_ARGS });
  const bin = serverEnv("AGMUX_CLAUDE") ?? claudeBin();
  // a team chat starts under its role name, the address teammates use with SendMessage
  const team = loadConfig().team; // off: no team rules, no messaging between chats, no y/n gate
  const role = team ? teamName(opts.sid) : null;
  const argv = [bin, ...args, ...(team ? ["--plugin-dir", TEAM_MOD] : []), ...(role ? ["-n", safeName(role)] : []), ...(opts.sid ? [opts.fresh ? "--session-id" : "--resume", opts.sid] : []),
    ...(opts.prompt ? [opts.prompt.replace(/[\r\n]+/g, " ").slice(0, 500)] : [])].map(sh).join(" "); // a first prompt: claude's positional argument
  const cmd = `unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_SSE_PORT; exec ${argv}`;

  if (!panes.some((p) => p.role === "sidebar")) return { ok: false, message: "agmux sidebar is missing — run `agmux doctor`" };
  // a floating card; reflow() puts it in its grid slot right after
  // Keep a chat that fails on screen with its error. Set on the window *before* the pane starts —
  // set on the pane afterwards, a claude that dies in milliseconds (broken install) is already gone.
  // A chat that exits cleanly (/exit) stays too, as a dead pane, until the sidebar files it under
  // Recently closed and removes it — so an exit can't slip past the sidebar unseen.
  tmux("set", "-w", "-t", T, "remain-on-exit", "on");
  tmux("set", "-w", "-t", T, "remain-on-exit-format", `#{?#{==:#{pane_dead_status},0},#[fg=#8a8f98] chat ended · closing…,#[fg=#e07a7a] chat failed to start or crashed (exit #{pane_dead_status}) — reason in the sidebar · scroll up for all of it · × closes}`);
  const r = tmux("new-pane", "-d", "-t", T, "-B", "single", "-x", "40", "-y", "10", "-X", "0", "-Y", "0", "-c", opts.cwd,
    "-e", "AGMUX_PANE=1", "-e", `AGMUX_HOME=${AGMUX_HOME}`, "-e", "CLAUDE_CODE_TMUX_TRUECOLOR=1",
    "-e", `CLAUDE_CODE_PLUGIN_DIRS=${pluginDirs()}`, "-P", "-F", "#{pane_id}", cmd);
  if (!r.ok) return { ok: false, message: `tmux: ${r.err}` };
  const id = r.out.trim();
  const seq = Math.max(0, ...chats.map((c) => c.seq)) + 1;
  const set = (k: string, v: string) => tmux("set", "-p", "-t", id, k, v);
  set("@agmux_role", "chat");
  set("@agmux_seq", String(seq));
  set("@agmux_cwd", opts.cwd);
  set("@agmux_folder", shortPath(opts.cwd, 30));
  set("@agmux_branch", gitBranch(opts.cwd));
  for (const [k, v] of stateOptions({ sid: opts.sid ?? "", title: opts.title, state: opts.sid && !opts.fresh ? "idle" : "new", ring: false, unread: 0, msg: opts.preview ?? "" })) set(k, v);
  const nick = cleanNick(opts.nick ?? (opts.sid ? loadNicks()[opts.sid] ?? "" : ""));
  if (nick) set("@agmux_nick", nick);
  if (opts.sid) dropRecent(opts.sid);
  tmux("select-pane", "-t", id, "-T", (nick || opts.title).slice(0, 60));
  reflow(true);
  focusPane(id);
  persist();
  return { ok: true, pane: id, message: `opened “${opts.title}”` };
}

/** The line that explains why a chat died: the last non-empty output line before tmux's own
 *  "chat failed…/Pane is dead" line. tmux 3.8 scrolls a dead pane's output off the visible
 *  screen, so it's read from history. Pure, for tests. */
export function pickError(captured: string): string {
  const lines = captured.split("\n").map((l) => l.trim()).filter(Boolean)
    .filter((l) => !/^chat failed to start or crashed|^Pane is dead/.test(l));
  return (lines.find((l) => /error|not found|cannot|failed|denied|no such/i.test(l)) ?? lines[lines.length - 1] ?? "").slice(0, 160);
}
export function deadReason(paneId: string): string {
  const r = tmux("capture-pane", "-p", "-J", "-S", "-200", "-t", paneId);
  return r.ok ? pickError(r.out) : "";
}

/** The agmux-limits mod (session/weekly usage → the sidebar bars), after any plugin dirs the owner set. */
export function pluginDirs(): string {
  const mine = path.join(ROOT, "mod", "agmux-limits");
  const theirs = (serverEnv("CLAUDE_CODE_PLUGIN_DIRS") ?? process.env.CLAUDE_CODE_PLUGIN_DIRS ?? "").split(":").filter((d) => d && d !== mine);
  return [...theirs, mine].join(":");
}

/** The agmux-team mod (team rules, the deploy/push/live-DB/delete gate, the message log). Passed as
 *  --plugin-dir: CLAUDE_CODE_PLUGIN_DIRS set in ~/.claude/settings.json overrides the pane's env. */
export const TEAM_MOD = path.join(ROOT, "mod", "agmux-team");

/** Remember the open set for `agmux restore`. */
export function persist(): void {
  const chats = chatsOf(listPanes());
  saveOpenSet(chats.filter((c) => c.sid).map((c) => ({ sid: c.sid, cwd: c.cwd, title: unhash(c.title) })), undefined,
    +tmux("show", "-gqv", "@agmux_sidew").out || 0);
}

export interface CloseResult { ok: boolean; message: string; needsConfirm?: boolean; title?: string }

/** Close a chat pane: ends its claude process and re-flows. Asks first if it's mid-response. */
export function closeChat(paneId: string, force = false): CloseResult {
  const panes = listPanes();
  const c = panes.find((p) => p.id === paneId && p.role === "chat");
  if (!c) return { ok: false, message: `no chat in pane ${paneId}` };
  const title = unhash(c.title) || "chat";
  if (c.state === "working" && !c.dead && !force) return { ok: false, needsConfirm: true, title, message: `“${title}” is mid-response` };
  const pid = c.pid;
  rememberClosed(c);
  tmux("kill-pane", "-t", c.id); // SIGHUP to claude; transcripts are append-only so nothing is lost
  for (const b of panes) if (b.role === "close" && b.forPane === c.id) tmux("kill-pane", "-t", b.id);
  if (pid > 0) setTimeout(() => { try { process.kill(pid, 0); process.kill(pid, "SIGTERM"); } catch {} }, 1500).unref?.();
  reflow(true);
  persist();
  return { ok: true, message: `closed “${title}”`, title };
}

/** Pane id for "1".."9" (position in the grid), "%id", a session id, or "0" for the sidebar. */
export function resolveChat(key: string): Pane | null {
  const panes = listPanes();
  if (key === "0") return panes.find((p) => p.role === "sidebar") ?? null;
  const chats = chatsOf(panes);
  if (/^\d+$/.test(key)) return shownOf(panes)[+key - 1] ?? null;
  if (key.startsWith("%")) return panes.find((p) => p.id === key) ?? null;
  return chats.find((c) => c.sid === key || c.sid.startsWith(key)) ?? null;
}

export function focusPane(id: string): void {
  const zoom = tmux("show", "-wqv", "-t", T, ZOOM).out;
  if (zoom && zoom !== id) { tmux("set", "-wu", "-t", T, ZOOM); reflow(); }
  tmux("select-pane", "-t", id);
  raiseButtons();
  const p = listPanes().find((x) => x.id === id);
  if (p && p.role === "chat" && (p.ring || p.unread)) for (const [k, v] of stateOptions(applyFocus(p))) tmux("set", "-p", "-t", id, k, v);
}

export function humanClient(): string {
  const r = tmux("list-clients", "-t", `=${SESSION}`, "-F", "#{client_control_mode} #{client_activity} #{client_name}");
  const rows = r.out.split("\n").filter((l) => l.startsWith("0 ")).map((l) => l.split(" "));
  rows.sort((a, b) => +b[1] - +a[1]);
  return rows[0]?.slice(2).join(" ") ?? "";
}

/** Ask on the owner's screen (tmux prompt) before closing a working chat. */
export function confirmClose(paneId: string, title: string): boolean {
  const client = humanClient();
  if (!client) return false;
  const t = title.replace(/["'#]/g, "").slice(0, 40);
  tmux("confirm-before", "-t", client, "-p", `“${t}” is mid-response. Close it? (y/n)`, `run-shell -b "${BIN} close --pane ${paneId} --force"`);
  return true;
}

export function message(text: string): void {
  const client = humanClient();
  if (client) tmux("display-message", "-c", client, text.replace(/#/g, "##"));
}

/** Reopen the last saved set, skipping anything open or running elsewhere. */
export function restore(): { opened: string[]; skipped: string[] } {
  const saved = loadOpenSet();
  const sw = loadSideWidth();
  if (sw && !tmux("show", "-gqv", "@agmux_sidew").out) tmux("set", "-g", "@agmux_sidew", String(sw));
  const opened: string[] = [], skipped: string[] = [];
  const open = (s: (typeof saved)[number]) => {
    const chat: Chat | null = findChat(s.sid);
    return addChat({ sid: s.sid, cwd: chat?.cwd || s.cwd, title: chat?.title || s.title, preview: chat?.lastReply });
  };
  const busy: typeof saved = [];
  for (const s of saved) {
    const r = open(s);
    if (!r.ok && /running elsewhere/.test(r.message)) { busy.push(s); continue; }
    (r.ok && !r.focused ? opened : skipped).push(r.ok ? s.title : `${s.title} — ${r.message}`);
  }
  // right after a crash the old claude processes take a moment to exit: wait (≤3s) and retry once
  if (busy.length) {
    const own = () => new Set(chatsOf(listPanes()).map((c) => c.pid));
    const end = Date.now() + 3000;
    while (Date.now() < end && busy.some((s) => liveElsewhere(own()).has(s.sid))) Bun.sleepSync(100);
    for (const s of busy) {
      const r = open(s);
      (r.ok && !r.focused ? opened : skipped).push(r.ok ? s.title : `${s.title} — ${r.message}`);
    }
  }
  return { opened, skipped };
}

/** A variable from the tmux server's global environment (undefined if unset). */
export function serverEnv(name: string): string | undefined {
  const r = tmux("show-environment", "-g", name);
  return r.ok && r.out.startsWith(name + "=") ? r.out.slice(name.length + 1) : undefined;
}

/** Are we already inside agmux's own tmux server? */
export const insideAgmux = (env = process.env) => !!env.TMUX && env.TMUX.split(",")[0].endsWith("/" + SOCKET);

// ---- "Move here" ------------------------------------------------------------------------

export interface MoveOpts {
  confirmBusy: () => boolean | Promise<boolean>; // asked only if the other copy is mid-response
  onStep?: (s: string) => void;
  timing?: import("./takeover").Timing;
}

/** Open a chat that may be running in another terminal: close it there gracefully, open it here. */
export async function moveHere(chat: { sid: string; cwd: string; title: string; preview?: string }, o: MoveOpts): Promise<AddResult> {
  const { inspect, closeElsewhere, waitLockReleased } = await import("./takeover");
  if (!hasSession()) ensureSession();
  const own = chatsOf(listPanes());
  if (own.some((c) => c.sid === chat.sid)) return addChat(chat); // already here → focus
  const v = inspect(chat.sid, chat.title, new Set(own.map((c) => c.pid)));
  if (v.kind === "refuse") return { ok: false, message: v.reason };
  if (v.kind === "movable") {
    if (v.busy && !(await o.confirmBusy())) return { ok: false, message: "left it where it is (it was busy)" };
    // remember any agmux pane (another session on this server) holding it — dead panes lose their pid
    const holderPanes = tmux("list-panes", "-a", "-F", "#{pane_id} #{pane_pid}").out.split("\n")
      .map((l) => l.split(" ")).filter(([, pid]) => +pid === v.proc.pid).map(([id]) => id);
    const env = process.env.AGMUX_MOVE_TIMING?.split(",").map(Number); // tests: "gap,int,term" in ms
    const timing = o.timing ?? (env?.length === 3 ? { interruptGap: env[0], afterInterrupt: env[1], afterTerm: env[2] } : undefined);
    const r = await closeElsewhere(v.proc.pid, o.onStep, timing);
    if (!r.ok) return { ok: false, message: r.message };
    await waitLockReleased(v.proc.pid);
    for (const id of holderPanes) tmux("kill-pane", "-t", id); // its claude ended; close the pane too
  }
  const r = addChat(chat);
  return r.ok && v.kind === "movable" ? { ...r, message: `moved “${chat.title}” here (closed pid ${v.proc.pid} in the other terminal)` } : r;
}

// ---- zoom, nicknames, recently closed -------------------------------------------------------

/** Show one chat over the whole grid area (or back to the grid if it already is). */
export function toggleZoom(id: string): void {
  const zoom = tmux("show", "-wqv", "-t", T, ZOOM).out;
  if (zoom === id) tmux("set", "-wu", "-t", T, ZOOM);
  else tmux("set", "-w", "-t", T, ZOOM, id);
  reflow();
  tmux("select-pane", "-t", id);
  raiseButtons();
}

/** Give a chat a nickname ("" clears it). Kept by session id, so it survives close/reopen. */
export function nickname(paneId: string, nick: string): { ok: boolean; message: string } {
  const c = chatsOf(listPanes()).find((p) => p.id === paneId);
  if (!c) return { ok: false, message: `no chat in pane ${paneId}` };
  const n = cleanNick(nick);
  if (n) tmux("set", "-p", "-t", c.id, "@agmux_nick", n); else tmux("set", "-pu", "-t", c.id, "@agmux_nick");
  tmux("select-pane", "-t", c.id, "-T", (n || unhash(c.title)).slice(0, 60));
  if (c.sid) setNick(c.sid, n);
  tmux("set-buffer", "-b", "agmux-ev", "nick"); // the sidebar redraws on this
  return { ok: true, message: n ? `named “${n}”` : "nickname cleared" };
}

/** The command the nickname prompt runs. In a prompt template %1…%9 mean "the answer", so a
 *  pane id like %1 would be replaced by the typed name: pass the id without its %. */
export function nickTemplate(paneId: string, bin = BIN): string {
  return `run-shell -b "${bin} nick --pane-n ${paneId.replace(/^%/, "")} --name \\"%%%\\""`;
}

/** Ask the owner for a nickname (tmux prompt on their screen, pre-filled). */
export function askNick(paneId: string): boolean {
  const client = humanClient();
  const c = chatsOf(listPanes()).find((p) => p.id === paneId);
  if (!client || !c) return false;
  tmux("command-prompt", "-t", client, "-I", unhash(c.nick || ""), "-p", ` Nickname for “${label(c).replace(/["#]/g, "").slice(0, 30)}” (empty clears):`,
    nickTemplate(paneId));
  return true;
}

/** A chat now has a session id: carry a nickname given while it was brand new. */
export function carryNick(p: Pane): void {
  if (p.sid && p.nick && loadNicks()[p.sid] !== unhash(p.nick)) setNick(p.sid, unhash(p.nick));
}

export function rememberClosed(c: Pane): void {
  if (c.sid) pushRecent({ sid: c.sid, cwd: c.cwd, title: unhash(c.title), nick: c.nick ? unhash(c.nick) : undefined });
}

/** Recently closed chats that aren't open right now, newest first. */
export function recentClosed(open = chatsOf(listPanes())): Closed[] {
  const ids = new Set(open.map((c) => c.sid));
  return loadRecent().filter((r) => !ids.has(r.sid));
}

/** Reopen a recently closed chat (the newest one if no id is given). */
export function reopen(sid?: string): AddResult {
  if (!hasSession()) ensureSession();
  const r = sid ? loadRecent().find((x) => x.sid === sid) : recentClosed()[0];
  if (!r) return { ok: false, message: "nothing recently closed" };
  const chat = findChat(r.sid);
  if (!chat) { dropRecent(r.sid); return { ok: false, message: `“${r.nick || r.title}” is gone (transcript deleted?)` }; }
  return addChat({ sid: r.sid, cwd: chat.cwd || r.cwd, title: chat.title || r.title, preview: chat.lastReply, nick: r.nick });
}


/** Put chat `paneId` at position `to` (0-based) in the grid; everything else keeps its order. */
export function moveChat(paneId: string, to: number): boolean {
  const chats = shownOf(listPanes());
  const from = chats.findIndex((c) => c.id === paneId);
  if (from < 0) return false;
  const dest = Math.max(0, Math.min(chats.length - 1, to));
  if (dest === from) return false;
  const [c] = chats.splice(from, 1);
  chats.splice(dest, 0, c);
  chats.forEach((x, i) => { if (x.seq !== i + 1) tmux("set", "-p", "-t", x.id, "@agmux_seq", String(i + 1)); });
  reflow(true);
  persist(); // restore brings them back in this order
  tmux("set-buffer", "-b", "agmux-ev", "order"); // the sidebar redraws on this
  return true;
}

// ---- hide / unhide ------------------------------------------------------------------------
// A hidden chat moves to a background window of the same session: claude keeps running and
// keeps ringing (the sidebar lists it under Hidden), it just isn't on the grid. Unhide moves it
// back as a card. The pane, and so the process, is never restarted.

/** Hide a chat from the grid; it keeps running. */
export function hideChat(paneId: string): { ok: boolean; message: string } {
  return withLayoutLock(() => {
    const panes = listPanes();
    const c = chatsOf(panes).find((p) => p.id === paneId);
    if (!c) return { ok: false, message: `no chat in pane ${paneId}` };
    const title = unhash(label(c)) || "chat";
    if (c.hidden) return { ok: true, message: `“${title}” is already hidden` };
    // flag it first: a re-flow running in between then leaves it alone instead of laying it out
    tmux("set", "-p", "-t", c.id, "@agmux_hidden", "1");
    if (tmux("show", "-wqv", "-t", T, ZOOM).out === c.id) tmux("set", "-wu", "-t", T, ZOOM);
    for (const b of panes) if (b.role === "close" && b.forPane === c.id) tmux("kill-pane", "-t", b.id);
    const r = tmux("break-pane", "-d", "-s", c.id, "-n", "agmux-hidden", "-P", "-F", "#{window_id}");
    if (!r.ok) { tmux("set", "-pu", "-t", c.id, "@agmux_hidden"); return { ok: false, message: `tmux: ${r.err}` }; }
    tmux("set", "-w", "-t", r.out.trim(), "remain-on-exit", "on"); // a clean exit is filed under Recently closed, like on the grid
    reflowLocked(true);
    return { ok: true, message: `hid “${title}”: it keeps running · Hidden in the sidebar brings it back` };
  });
}

/** Bring a hidden chat back onto the grid and focus it. */
export function unhideChat(paneId: string, focus = true): { ok: boolean; message: string } {
  const r = withLayoutLock(() => {
    const panes = listPanes();
    const c = hiddenOf(panes).find((p) => p.id === paneId);
    if (!c) return { ok: false, message: "that chat isn't hidden" };
    const title = unhash(label(c)) || "chat";
    // into the grid's window next to a tiled pane (tmux can't split a floating card), still flagged
    // so nothing lays it out half-moved; then unflag: the re-flow lifts it into a card
    const host = panes.find((p) => p.role === "backdrop") ?? panes.find((p) => p.role === "sidebar");
    if (!host) return { ok: false, message: "agmux sidebar is missing — run `agmux doctor`" };
    const j = tmux("join-pane", "-d", "-h", "-s", c.id, "-t", host.id);
    if (!j.ok) return { ok: false, message: `tmux: ${j.err}` };
    tmux("set", "-pu", "-t", c.id, "@agmux_hidden");
    reflowLocked(true);
    return { ok: true, message: `“${title}” is back` };
  });
  if (r.ok && focus) focusPane(paneId);
  return r;
}

/** A hidden chat by position in the Hidden list ("1"), pane id, session id or name; none → the newest. */
export function resolveHidden(key = ""): Pane | null {
  const hidden = hiddenOf(listPanes());
  if (!key) return hidden[hidden.length - 1] ?? null;
  if (/^h?\d+$/i.test(key)) return hidden[+key.replace(/^h/i, "") - 1] ?? null; // "2" or "h2", as `agmux ls` shows
  const k = key.toLowerCase();
  return hidden.find((c) => c.id === key || c.sid === key || c.sid.startsWith(key)) ??
    hidden.find((c) => unhash(label(c)).toLowerCase().includes(k)) ?? null;
}
