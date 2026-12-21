// sidebar.ts — the left pane. Event-driven, no polling:
//   • tmux control-mode notifications  → panes added/closed/focused, window resized
//   • %paste-buffer-changed agmux-ev   → a Claude hook dropped an event in ~/.agmux/events
//   • stdin                            → keys and mouse
// Redraws only lines that changed.
import fs from "node:fs";
import path from "node:path";
import { Control, q, tmux } from "./tmux";
import { EVENTS_DIR, BIN, SESSION, AGMUX_HOME, SOCKET } from "./paths";
import { PANE_FORMAT, parsePanes, chatsOf, shownOf, hiddenOf, stateOptions, loadOpenSet, unhash, label, dropRecent, clearRecent, loadConfig, idleToClose, isKept, setKept, type Pane } from "./state";
let prevChats = new Map<string, Pane>(); // to notice chats that ended on their own (/exit)
const deadSeen = new Set<string>(); // dead chats whose reason we already read out of tmux
const lastSeen = new Map<string, number>(); // chat pane → last event, or last time you went into / out of it
import { parseEvent, applyEvent, applyFocus } from "./hooks";
import { parseTail, gitBranch, TAIL_BYTES } from "./sessions";
import { render, hit, type Model, type Region, type Action } from "./view";
import { line } from "./text";
import * as grid from "./grid";

const out = process.stdout;
const ctl = new Control();
let panes: Pane[] = [];
let regions: Region[] = [];
let prevLines: string[] = [];
let lastSig = "";
let lastActive = "";
const model: Model = { chats: [], activeId: "", sidebarActive: false, cursor: 0, saved: 0, scroll: 0 };
let flashTimer: ReturnType<typeof setTimeout> | null = null;
let lastClick = { pane: "", t: 0 };
let drag: { pane: string; y0: number; moved: boolean } | null = null; // drag a chat to reorder the grid

/** The chat whose rows are at line y (any column), if any. */
function chatAt(y: number): string | undefined {
  for (const r of regions) if (r.y === y && "pane" in r.action && (r.action.do === "focus" || r.action.do === "close")) return r.action.pane;
  return undefined;
}

function flash(msg: string) {
  model.flash = msg;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { model.flash = undefined; draw(); }, 4000); // one-shot, not a loop
  draw();
}

// ---- drawing ----------------------------------------------------------------------------

// The sidebar's real size, from tmux (set in sync). out.columns can lag: a SIGWINCH that lands while
// the sidebar is busy is sometimes missed, and rows drawn at a stale width lose their right end.
let paneSize: { w: number; h: number } | null = null;
let drawnSize = "";
function draw(full = false) {
  const w = paneSize?.w || out.columns || 32, h = paneSize?.h || out.rows || 24;
  if (`${w}x${h}` !== drawnSize) { drawnSize = `${w}x${h}`; full = true; }
  const v = render(model, w, h);
  regions = v.regions;
  const lines = v.rows.map((r) => line(r.spans, w, r.fill ?? {}));
  while (lines.length < h) lines.push(line([], w));
  let buf = "";
  for (let i = 0; i < h; i++) if (full || prevLines[i] !== lines[i]) buf += `\x1b[${i + 1};1H${lines[i]}`;
  prevLines = lines;
  if (buf) out.write(buf);
}

// ---- state sync -------------------------------------------------------------------------

async function listPanes(): Promise<Pane[]> {
  const r = await ctl.cmd(`list-panes -s -t ${q("=" + SESSION)} -F ${q(PANE_FORMAT)}`);
  return r.ok ? parsePanes(r.out) : panes;
}

async function setOpts(id: string, opts: [string, string][]) {
  for (const [k, v] of opts) await ctl.cmd(`set -p -t ${id} ${k} ${q(v)}`);
}

async function humanAttached(): Promise<boolean> {
  const r = await ctl.cmd(`list-clients -t ${q("=" + SESSION)} -F '#{client_control_mode}'`);
  return r.out.split("\n").some((l) => l.trim() === "0");
}

let syncing = false, again = false;
async function sync() {
  if (syncing) { again = true; return; }
  syncing = true;
  try {
    do {
      again = false;
      panes = await listPanes();
      // a chat that ended cleanly (exit 0) is kept as a dead pane for us: file it under Recently closed, remove it
      for (const c of chatsOf(panes)) if (c.dead && (await ctl.cmd(`display -p -t ${q(c.id)} '#{pane_dead_status}'`)).out.trim() === "0") { grid.closeChat(c.id, true); again = true; }
      if (again) continue;
      const chats = shownOf(panes);
      const active = panes.find((p) => p.active && !p.floating) ?? panes.find((p) => p.active);
      const side = panes.find((p) => p.role === "sidebar");
      if (side && side.width > 0 && side.height > 0) paneSize = { w: side.width, h: side.height };
      const win = (await ctl.cmd(`display -p -t ${q("=" + SESSION + ":")} '#{window_width}x#{window_height}'`)).out;
      const sig = `${win}:${chats.map((c) => c.id).join(",")}:${side?.width ?? 0}`; // a dragged sidebar edge re-flows the cards
      if (sig !== lastSig) {
        const structural = lastSig.split(":")[1] !== sig.split(":")[1];
        const widthMoved = lastSig.split(":")[2] !== sig.split(":")[2];
        lastSig = sig;
        grid.reflow(); // layout + × buttons (no-op if already right)
        if (structural || widthMoved) grid.persist(); // chats or the sidebar width
        panes = await listPanes();
        const s2 = panes.find((p) => p.role === "sidebar");
        if (s2 && s2.width > 0 && s2.height > 0) paneSize = { w: s2.width, h: s2.height };
      }
      // the owner focused a ringing chat → the ring goes out
      if (active && active.id !== lastActive) {
        if (lastActive) lastSeen.set(lastActive, Date.now()); // leaving a chat restarts its idle clock
        lastSeen.set(active.id, Date.now());
        lastActive = active.id;
        if (active.role === "chat" && (active.ring || active.unread) && (await humanAttached())) {
          const n = applyFocus(active);
          await setOpts(active.id, stateOptions(n));
          Object.assign(active, n);
        }
      }
      model.chats = shownOf(panes);
      model.hidden = hiddenOf(panes);
      { const cfg = loadConfig(); model.kept = new Set(model.chats.filter((c) => isKept(cfg, c)).map((c) => c.id)); }
      for (const c of model.chats) if (!lastSeen.has(c.id)) lastSeen.set(c.id, Date.now());
      for (const id of lastSeen.keys()) if (!model.chats.some((c) => c.id === id)) lastSeen.delete(id);
      // a chat that failed (e.g. a broken claude install) stays as a dead card: say why, once
      for (const c of model.chats) {
        if (!c.dead || deadSeen.has(c.id)) continue;
        deadSeen.add(c.id);
        const why = grid.deadReason(c.id);
        c.msg = why;
        await setOpts(c.id, stateOptions({ msg: why }));
        flash(`“${unhash(label(c)) || "chat"}” stopped${why ? ": " + why : ""}`);
      }
      const now = new Map(chatsOf(panes).map((c) => [c.id, c])); // hidden chats are still open
      let gone = false;
      for (const [id, c] of prevChats) if (!now.has(id)) { grid.rememberClosed(c); gone = true; }
      if (gone || !model.recent || prevChats.size !== now.size) model.recent = grid.recentClosed(chatsOf(panes));
      prevChats = now;
      model.activeId = active?.id ?? "";
      if (active?.role === "chat") model.lastChat = active.id;
      model.sidebarActive = !!side && active?.id === side.id;
      model.cursor = Math.min(model.cursor, Math.max(0, model.chats.length - 1));
      model.saved = model.chats.length ? 0 : loadOpenSet().length;
    } while (again);
  } finally { syncing = false; }
  draw();
}

// ---- hook events ------------------------------------------------------------------------

function enrichFromTranscript(file: string | undefined): { title?: string; reply?: string } {
  if (!file) return {};
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size, start = Math.max(0, size - TAIL_BYTES);
      const b = Buffer.allocUnsafe(size - start);
      fs.readSync(fd, b, 0, b.length, start);
      const t = parseTail(b.toString("utf8"), start > 0);
      return { title: t.custom || t.ai || undefined, reply: t.lastReply || undefined };
    } finally { fs.closeSync(fd); }
  } catch { return {}; }
}

let draining = false, drainAgain = false;
async function drainEvents() {
  if (draining) { drainAgain = true; return; }
  draining = true;
  try {
    do {
      drainAgain = false;
      let files: string[] = [];
      try { files = fs.readdirSync(EVENTS_DIR).filter((f) => f.endsWith(".ev")).sort(); } catch { return; }
      if (!files.length) break;
      panes = await listPanes();
      const human = await humanAttached();
      for (const f of files) {
        const p = path.join(EVENTS_DIR, f);
        let text = "";
        try { text = fs.readFileSync(p, "utf8"); fs.unlinkSync(p); } catch { continue; }
        const ev = parseEvent(text);
        if (!ev) continue;
        const pane = panes.find((x) => x.id === ev.pane && x.role === "chat");
        if (!pane) continue;
        const focused = human && pane.active;
        lastSeen.set(pane.id, Date.now());
        const next = applyEvent(pane, ev, focused);
        if (ev.event === "Stop" || ev.event === "SessionStart") {
          const e = enrichFromTranscript(ev.payload.transcript_path);
          if (e.title) next.title = e.title;
          if (ev.event === "Stop" && !ev.payload.last_assistant_message && e.reply) next.msg = e.reply;
        }
        const opts = stateOptions(next).filter(([k, v]) => {
          const cur: Record<string, string> = { "@agmux_state": pane.state, "@agmux_ring": pane.ring ? "1" : "0", "@agmux_unread": String(pane.unread),
            "@agmux_msg": pane.msg, "@agmux_sid": pane.sid, "@agmux_title": pane.title };
          return cur[k] !== v;
        });
        if (ev.event === "Stop" || ev.event === "UserPromptSubmit") {
          const b = gitBranch(pane.cwd);
          if (b !== pane.branch) opts.push(["@agmux_branch", b]);
        }
        await setOpts(pane.id, opts);
        const sidChanged = next.sid !== pane.sid;
        Object.assign(pane, next);
        if (sidChanged) { grid.persist(); grid.carryNick(pane); }
      }
    } while (drainAgain);
  } finally { draining = false; }
  // clear very old leftovers (e.g. from a pane that vanished mid-write)
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(EVENTS_DIR)) {
      const p = path.join(EVENTS_DIR, f);
      if (now - fs.statSync(p).mtimeMs > 3600_000) fs.unlinkSync(p);
    }
  } catch {}
  model.chats = shownOf(panes);
  model.hidden = hiddenOf(panes);
  draw();
  settle();
}

// After a burst of hook events, collect garbage once things go quiet (one-shot, debounced).
let gcTimer: ReturnType<typeof setTimeout> | null = null;
function settle() {
  if (gcTimer) clearTimeout(gcTimer);
  gcTimer = setTimeout(() => { gcTimer = null; Bun.gc(true); }, 2000);
}

// ---- actions ----------------------------------------------------------------------------

function popup(args: string, title: string) {
  const client = grid.humanClient();
  if (!client) return;
  Bun.spawn(["tmux", "-L", process.env.AGMUX_SOCKET || "agmux", "display-popup", "-c", client, "-E", "-w", "88%", "-h", "80%",
    "-b", "rounded", "-S", "fg=#26262c", "-T", ` ${title} `, `${BIN} pick ${args}`], { stdout: "ignore", stderr: "ignore" });
}

function act(a: Action | null) {
  if (!a) return;
  switch (a.do) {
    case "focus": model.confirm = undefined; grid.focusPane(a.pane); break;
    case "nick": grid.askNick(a.pane); break;
    case "zoom": grid.toggleZoom(a.pane); break;
    case "hide": { const r = grid.hideChat(a.pane); flash(r.message); break; }
    case "unhide": { const r = grid.unhideChat(a.pane); if (!r.ok) flash(r.message); break; }
    case "keep": {
      const c = model.chats.find((x) => x.id === a.pane);
      if (!c) break;
      const on = setKept(c, !model.kept?.has(c.id));
      if (on) (model.kept ??= new Set()).add(c.id); else model.kept?.delete(c.id);
      flash(`“${unhash(label(c)) || "chat"}” ${on ? "stays open when idle" : "closes when idle again"}`);
      draw();
      break;
    }
    case "close": {
      const r = grid.closeChat(a.pane);
      if (r.needsConfirm) { model.confirm = a.pane; draw(); }
      else if (!r.ok) flash(r.message);
      break;
    }
    case "confirm": model.confirm = undefined; grid.closeChat(a.pane, true); break;
    case "cancel": model.confirm = undefined; draw(); break;
    case "add": popup("", "Add chat"); break;
    case "search": popup("--search", "Find chat"); break;
    case "folder": popup("--folder", "New chat in folder"); break;
    case "reopen": {
      const r = grid.reopen(a.sid);
      if (!r.ok) flash(r.message);
      model.recent = grid.recentClosed();
      draw();
      break;
    }
    case "forget": dropRecent(a.sid); model.recent = grid.recentClosed(); draw(); break;
    case "forgetAll": clearRecent(); model.recent = []; flash("cleared recently closed"); break;
    case "restore": {
      const r = grid.restore();
      flash(r.opened.length ? `restored ${r.opened.length}` + (r.skipped.length ? ` · skipped ${r.skipped.length}` : "") : r.skipped[0] || "nothing to restore");
      break;
    }
  }
}

function onKey(k: string) {
  const cur = model.chats[model.cursor];
  if (model.confirm) {
    if (k === "y" || k === "\r") { const id = model.confirm; model.confirm = undefined; grid.closeChat(id, true); }
    else { model.confirm = undefined; draw(); }
    return;
  }
  switch (k) {
    case "j": case "\x1b[B": model.cursor = Math.min(model.chats.length - 1, model.cursor + 1); ensureVisible(); draw(); break;
    case "k": case "\x1b[A": model.cursor = Math.max(0, model.cursor - 1); ensureVisible(); draw(); break;
    case "\r": case " ": case "\t": case "l": if (cur) act({ do: "focus", pane: cur.id }); break;
    case "a": case "+": act({ do: "add" }); break;
    case "n": act({ do: "folder" }); break;
    case "/": act({ do: "search" }); break;
    case "r": act({ do: "restore" }); break;
    case "u": case "T": act({ do: "reopen" }); break;
    case "e": case ",": if (cur) grid.askNick(cur.id); break;
    // Shift+J / Shift+K move the selected chat down / up in the grid
    case "J": if (cur && grid.moveChat(cur.id, model.cursor + 1)) { model.cursor++; ensureVisible(); } break;
    case "K": if (cur && grid.moveChat(cur.id, model.cursor - 1)) { model.cursor--; ensureVisible(); } break;
    case "x": case "\x7f": if (cur) act({ do: "close", pane: cur.id }); break;
    case "z": if (cur) grid.toggleZoom(cur.id); break;
    case "p": if (cur) act({ do: "keep", pane: cur.id }); break;
    case "h": if (cur) act({ do: "hide", pane: cur.id }); break;
    case "H": { const h = model.hidden ?? []; if (h.length) act({ do: "unhide", pane: h[h.length - 1].id }); break; }
    case "q": { const c = grid.humanClient(); if (c) tmux("detach-client", "-t", c); break; }
    default:
      if (/^[1-9]$/.test(k)) { const c = model.chats[+k - 1]; if (c) act({ do: "focus", pane: c.id }); }
  }
}

function ensureVisible() {
  // view.ts clamps; nudging scroll keeps the cursor on screen for long lists
  if (model.cursor < model.scroll) model.scroll = model.cursor;
  const h = out.rows || 24, fit = Math.max(1, Math.floor((h - 10) / 4));
  if (model.cursor >= model.scroll + fit) model.scroll = model.cursor - fit + 1;
}

function onInput(data: string) {
  // SGR mouse: ESC [ < b ; x ; y M|m
  const re = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
  let m: RegExpExecArray | null, mouse = false;
  while ((m = re.exec(data))) {
    mouse = true;
    const [b, x, y, kind] = [+m[1], +m[2] - 1, +m[3] - 1, m[4]];
    if (kind === "M" && b === 32 && drag) { // left button held, moving
      if (y !== drag.y0) drag.moved = true;
      const over = chatAt(y);
      if (drag.moved && (model.dragging !== drag.pane || model.dropOver !== over)) { model.dragging = drag.pane; model.dropOver = over; draw(); }
      continue;
    }
    if (kind === "m" && drag) { // released
      const d = drag; drag = null;
      const over = chatAt(y);
      model.dragging = model.dropOver = undefined;
      if (d.moved && over && over !== d.pane) {
        const to = model.chats.findIndex((c) => c.id === over);
        grid.moveChat(d.pane, to);
        model.cursor = to;
      }
      draw();
      continue;
    }
    if (kind === "M" && b === 0) {
      const a = hit(regions, x, y);
      if (a?.do === "focus") drag = { pane: a.pane, y0: y, moved: false };
      // double-click a chat's row → rename it
      const dbl = a?.do === "focus" && lastClick.pane === a.pane && Date.now() - lastClick.t < 450;
      lastClick = { pane: a?.do === "focus" ? a.pane : "", t: Date.now() };
      act(dbl && a?.do === "focus" ? { do: "nick", pane: a.pane } : a);
    }
    else if (kind === "M" && b === 64) { model.scroll = Math.max(0, model.scroll - 1); draw(); }
    else if (kind === "M" && b === 65) { model.scroll = Math.min(Math.max(0, model.chats.length - 1), model.scroll + 1); draw(); }
  }
  if (mouse) return;
  if (data === "\x03") return; // Ctrl-C does nothing here: closing is x / ×
  for (const k of data.match(/\x1b\[[0-9;]*[A-Za-z~]|\x1b.|[\s\S]/g) ?? []) onKey(k);
}

// ---- Claude usage limits (written by the agmux-limits mod) ------------------------------

const LIMITS_FILE = path.join(AGMUX_HOME, "limits.json");
let resetTimer: ReturnType<typeof setTimeout> | null = null;
function loadLimits() {
  try {
    const j = JSON.parse(fs.readFileSync(LIMITS_FILE, "utf8"));
    model.limits = Array.isArray(j?.limits) ? j.limits : undefined;
  } catch { model.limits = undefined; }
  // one wake-up at the next reset so the bar empties on time (not a poll)
  if (resetTimer) clearTimeout(resetTimer);
  const next = Math.min(...(model.limits ?? []).map((l) => Date.parse(l.resetsAt ?? "") - Date.now()).filter((ms) => ms > 0));
  if (Number.isFinite(next)) resetTimer = setTimeout(() => draw(), Math.min(next + 1000, 2 ** 31 - 1));
}

// ---- idle chats close themselves ---------------------------------------------------------
// A chat that finished, was seen, and sat untouched for idleCloseMinutes (config, default 35) is
// closed into Recently closed (u / agmux reopen brings it back). Unseen (lavender), needs-you and
// working chats stay; so do chats kept open (p, the ⚐ Keep open button, `agmux keep`).
async function idleSweep() {
  const cfg = loadConfig();
  if (!(cfg.idleCloseMinutes > 0)) return;
  const all = await listPanes();
  const active = all.find((p) => p.active)?.id ?? "";
  for (const c of idleToClose(shownOf(all), lastSeen, Date.now(), cfg.idleCloseMinutes, active, (x) => isKept(cfg, x))) {
    const r = grid.closeChat(c.id);
    if (r.ok) { lastSeen.delete(c.id); flash(`closed “${unhash(label(c)) || "chat"}”: idle ${cfg.idleCloseMinutes}m · u reopens`); }
  }
}

// ---- on-demand team members wake when mail arrives ------------------------------------------
// A member with wake "on-demand" (the CEO) isn't kept open. When a teammate's message lands in its
// backup inbox and it isn't open, start it (resume, or fresh the first time) with a first prompt
// that has it read the inbox. One try per member per 5 minutes, so a failing start can't loop.
const wokeAt = new Map<string, number>();
async function wakeSweep() {
  if (SOCKET !== "agmux" || !loadConfig().team) return; // the real grid, team mode only
  const t = await import("./team");
  const team = t.loadTeam();
  if (!team) return;
  const open = new Set(chatsOf(await listPanes()).map((c) => c.sid).filter(Boolean));
  for (const { member: m, waiting } of t.membersToWake(team, open)) {
    if (Date.now() - (wokeAt.get(m.name) ?? 0) < 5 * 60_000) continue;
    wokeAt.set(m.name, Date.now());
    let sid = m.sid, fresh = false;
    if (!sid) { sid = crypto.randomUUID(); fresh = true; if (!t.assignSid(m.name, sid).ok) continue; }
    const r = grid.addChat({ sid, fresh, cwd: t.memberCwd(team, m), title: m.name, prompt: t.wakePrompt(m.name, waiting) });
    flash(r.ok ? `started ${m.name}: ${waiting} message(s) waiting` : `couldn't start ${m.name}: ${r.message}`);
  }
}

// ---- keep the server reachable ----------------------------------------------------------
// macOS deletes files in /tmp that haven't been touched for days, tmux's socket included: the grid
// keeps working but no agmux command can reach it any more. tmux re-creates its socket on SIGUSR1.
let sockInfo: { path: string; pid: number } | null = null;
async function socketSweep() {
  if (!sockInfo) {
    const [p, pid] = (await ctl.cmd(`display -p '#{socket_path} #{pid}'`)).out.trim().split(" ");
    if (p && +pid > 0) sockInfo = { path: p, pid: +pid };
  }
  if (sockInfo && !fs.existsSync(sockInfo.path)) { try { process.kill(sockInfo.pid, "SIGUSR1"); } catch {} }
}

// ---- the kanban board starts with agmux ---------------------------------------------------
const KANBAN_PORT = 3541;
async function startKanban() {
  if (SOCKET !== "agmux" || !loadConfig().kanban) return; // the real grid only (tests run their own socket)
  const bin = Bun.which("claude-code-kanban");
  if (!bin) return;
  try { await fetch(`http://127.0.0.1:${KANBAN_PORT}/`, { signal: AbortSignal.timeout(800) }); return; } catch { /* not running */ }
  try {
    const { spawn } = await import("node:child_process");
    const log = fs.openSync(path.join(AGMUX_HOME, "kanban.log"), "a");
    spawn(bin, ["--port", String(KANBAN_PORT)], { detached: true, stdio: ["ignore", log, log] }).unref(); // outlives the sidebar
    try { (await import("./team")).mirrorAll(); } catch {}
  } catch { /* the board is optional */ }
}

// ---- main -------------------------------------------------------------------------------

let e: ReturnType<typeof setTimeout> | null = null;
const drainSoon = () => { if (!e) e = setTimeout(() => { e = null; drainEvents(); }, 10); };

export function runSidebar() {
  fs.mkdirSync(EVENTS_DIR, { recursive: true });
  out.write("\x1b[?1049h\x1b[?25l\x1b[?1002h\x1b[?1006h\x1b[2J");
  const restoreTty = () => { try { out.write("\x1b[?1002l\x1b[?1006l\x1b[?25h\x1b[?1049l"); } catch {} };
  process.on("exit", restoreTty);
  for (const s of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(s, () => process.exit(0));
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d: string) => onInput(d));
  out.on("resize", () => { prevLines = []; sync(); });

  let t: ReturnType<typeof setTimeout> | null = null;
  const soon = () => { if (!t) t = setTimeout(() => { t = null; sync(); }, 25); };
  ctl.onNotify = (l) => {
    if (l.startsWith("%paste-buffer-changed agmux-ev")) { drainSoon(); soon(); return; }
    if (/^%(layout-change|window-pane-changed|session-window-changed|window-add|window-close|unlinked-window-close|sessions-changed|client-session-changed|pane-mode-changed)/.test(l)) soon();
  };
  ctl.onExit = () => process.exit(0); // session gone
  ctl.start();
  loadLimits();
  try { // the mod rewrites limits.json when a window moves a point
    let t: ReturnType<typeof setTimeout> | null = null;
    fs.watch(AGMUX_HOME, (_ev, f) => { if (f === "limits.json" && !t) t = setTimeout(() => { t = null; loadLimits(); draw(); }, 50); });
  } catch { /* no watcher: the bar still updates on the next redraw after a restart */ }
  draw(true); // first frame immediately, before tmux answers
  sync();
  drainEvents(); // anything that arrived while the sidebar was down
  setInterval(() => { idleSweep().catch(() => {}); }, 60_000);
  setInterval(() => { wakeSweep().catch(() => {}); }, 15_000);
  setInterval(() => { socketSweep().catch(() => {}); }, 10_000);
  socketSweep().catch(() => {});
  wakeSweep().catch(() => {});
  startKanban().catch(() => {});
}

void unhash;
