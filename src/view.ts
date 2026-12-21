// view.ts — the sidebar as a pure function of state → rows + click regions.
// Kept pure so it can be snapshot-tested and rendered to docs/screens without tmux.
import type { Span, Style } from "./text";
import { truncate, width } from "./text";
import { C } from "./tmuxconf";
import { unhash, label, type Pane, type Closed } from "./state";

export type Action =
  | { do: "focus"; pane: string } | { do: "close"; pane: string } | { do: "nick"; pane: string } | { do: "zoom"; pane: string } | { do: "keep"; pane: string } | { do: "hide"; pane: string } | { do: "unhide"; pane: string } | { do: "confirm"; pane: string } | { do: "cancel" }
  | { do: "add" } | { do: "folder" } | { do: "search" } | { do: "restore" } | { do: "reopen"; sid?: string } | { do: "forget"; sid: string } | { do: "forgetAll" };

export interface Region { y: number; x0: number; x1: number; action: Action }
export interface Row { spans: Span[]; fill?: Style }

export interface Model {
  chats: Pane[];          // in grid order
  hidden?: Pane[];        // hidden chats: still running, off the grid
  activeId: string;       // tmux's active pane
  sidebarActive: boolean; // the sidebar itself has focus → show the keyboard cursor
  cursor: number;
  confirm?: string;       // pane id awaiting "close while working?"
  flash?: string;
  saved: number;          // chats in the restore file
  kept?: Set<string>;     // chat panes kept open (never closed for being idle)
  scroll: number;
  recent?: Closed[];      // recently closed, not open now, newest first
  lastChat?: string;      // the chat the owner was last in: what the action bar acts on
  limits?: Limit[];       // Claude's session (five_hour) and weekly (seven_day) usage, from the agmux-limits mod
  dragging?: string;      // chat being dragged to a new place
  dropOver?: string;      // chat it would take the place of
}

/** The chat the action bar acts on: the focused chat, else the last one used, else the cursor. */
export function targetChat(m: Model): Pane | undefined {
  return m.chats.find((c) => c.id === m.activeId) ?? m.chats.find((c) => c.id === m.lastChat) ?? m.chats[m.cursor];
}

/** "✎ Rename  ⤢ Zoom  × Close" for the target chat — every action is a click, no shortcuts needed. */
function actionBar(m: Model, w: number, y: number): { rows: Row[]; regions: Region[] } {
  const c = targetChat(m);
  if (!c) return { rows: [], regions: [] };
  const n = m.chats.indexOf(c) + 1;
  const name = truncate(label(c) || "New chat", Math.max(4, w - 6 - String(n).length));
  const btn = (t: string): Span => [t, { fg: C.text, bg: C.raise }];
  const parts: [Span, Action][] = [
    [btn(" ✎ Rename "), { do: "nick", pane: c.id }],
    [btn(" ⤢ Zoom "), { do: "zoom", pane: c.id }],
    [btn(" × Close "), { do: "close", pane: c.id }],
  ];
  const spans: Span[] = [[" "]];
  const regions: Region[] = [];
  let x = 1;
  for (const [sp, a] of parts) {
    const bw = width(sp[0]);
    if (x + bw > w) break;
    regions.push({ y: y + 1, x0: x, x1: x + bw, action: a });
    spans.push(sp, [" "]);
    x += bw + 1;
  }
  const kept = !!m.kept?.has(c.id);
  const hideW = width(" ◌ Hide ");
  const long = kept ? " ⚑ Kept open " : " ⚐ Keep open ";
  // a narrow sidebar: shorter Keep label so Hide still fits on the row
  const keep = btn(1 + width(long) + 1 + hideW <= w ? long : kept ? " ⚑ Kept " : " ⚐ Keep ");
  const kw = width(keep[0]);
  regions.push({ y: y + 2, x0: 1, x1: 1 + kw, action: { do: "keep", pane: c.id } });
  const row3: Span[] = [[" "], kept ? [keep[0], { fg: C.ink, bg: C.work }] : keep];
  const hide = btn(" ◌ Hide ");
  if (1 + kw + 1 + width(hide[0]) <= w) {
    regions.push({ y: y + 2, x0: 2 + kw, x1: 2 + kw + width(hide[0]), action: { do: "hide", pane: c.id } });
    row3.push([" "], hide);
  }
  return { rows: [{ spans: [[" "], [`${n} `, S.accent], [name, S.title]] }, { spans }, { spans: row3 }], regions };
}

export interface Limit { kind: string; percentUsed: number; resetsAt?: string }

/** "42m", "3h", "4d" until t — "" if t has passed or is unknown. */
export function until(t: string | undefined, now = Date.now()): string {
  const ms = t ? Date.parse(t) - now : NaN;
  if (!(ms > 0)) return "";
  const m = Math.ceil(ms / 60000);
  return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

/** Two quiet bars at the top of the sidebar: Session 5h and Week. Amber from 80%, red from 95%. */
export function limitRows(m: Model, w: number, now = Date.now()): Row[] {
  const rows: Row[] = [];
  const narrow = w < 28;
  for (const [kind, name] of [["five_hour", narrow ? "5h" : "Session"], ["seven_day", narrow ? "Wk" : "Week"]] as const) {
    const l = m.limits?.find((x) => x.kind === kind);
    if (!l) continue;
    const reset = until(l.resetsAt, now);
    const pct = reset || !l.resetsAt ? Math.max(0, Math.min(100, l.percentUsed)) : 0; // a window that reset is empty
    const tail = `${Math.round(pct)}%`.padStart(4) + (narrow ? "" : reset ? ` ${reset}`.padStart(5) : "     ");
    const labelW = narrow ? 3 : 8;
    const barW = Math.max(1, w - 2 - labelW - width(tail) - 1);
    const fill = Math.round((pct / 100) * barW);
    const color = pct >= 95 ? "#e07a7a" : pct >= 80 ? "#e0b36a" : C.accent;
    rows.push({ spans: [[" " + name.padEnd(labelW), S.muted], ["━".repeat(fill), { fg: color }], ["━".repeat(barW - fill), { fg: C.line }], [" "], [tail, pct >= 80 ? { fg: color } : S.faint]] });
  }
  return rows;
}

/** "now", "5m", "3h", "2d" — short enough for a sidebar row. */
export function ago(t: number, now = Date.now()): string {
  const s = Math.max(0, (now - t) / 1000);
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

/** One "↺ name … 5m ×" row; the row reopens the chat, the × (last 3 cols, like chat rows) forgets it. */
function recentRow(r: Closed, w: number, now?: number): Span[] {
  const t = ago(r.closedAt, now);
  const name = truncate(r.nick || r.title || "chat", Math.max(4, w - 11 - t.length));
  return [["  ↺ ", S.muted], [name, S.text], [" ".repeat(Math.max(1, w - 4 - width(name) - t.length - 4))], [t, S.faint], [" "], [" ×", S.faint], [" "]];
}

const S = {
  text: { fg: C.text }, title: { fg: C.text, bold: true }, muted: { fg: C.muted }, faint: { fg: C.faint },
  accent: { fg: C.accent }, accentBold: { fg: C.accent, bold: true }, badge: { fg: C.ink, bg: C.accent, bold: true },
  work: { fg: C.work },
} satisfies Record<string, Style>;

function statusLine(c: Pane, confirming: boolean): Span[] {
  const msg = unhash(c.msg);
  if (confirming) return [["close while working?  ", S.accent], [" yes ", S.badge], ["  "], ["no", S.muted]];
  if (c.dead) return msg ? [["✕ stopped", { fg: "#e07a7a" }], [" · ", S.faint], [msg, S.muted]] : [["exited", S.faint], [" · click × to close", S.faint]];
  switch (c.state) {
    case "needs": return [["● needs you", c.ring ? S.accentBold : S.accent], ...(msg ? [[" · ", S.faint], [msg, S.muted]] as Span[] : [])];
    case "done": return [["✓ done", S.accent], ...(msg ? [[" · ", S.faint], [msg, S.muted]] as Span[] : [])];
    case "working": return [["● working…", S.work]];
    case "exited": return [["exited", S.faint]];
    case "new": return [["new chat — say hello", S.faint]];
    default: return [[msg || "idle", S.faint]];
  }
}

/** Rows for one chat (3 lines, or 2 in compact mode) + its click regions. */
function chatRows(c: Pane, n: number, w: number, m: Model, y: number, compact: boolean): { rows: Row[]; regions: Region[] } {
  const focused = c.id === m.activeId;
  const cursor = m.sidebarActive && m.chats[m.cursor]?.id === c.id;
  const target = !!m.dragging && m.dropOver === c.id && m.dragging !== c.id;
  const fill: Style | undefined = target || cursor || (focused && !m.sidebarActive) ? { bg: C.raise } : undefined;
  const working = c.state === "working" && !c.dead;
  const bar: Span = target ? ["▶", S.accent] : c.ring ? ["▌", S.accent] : working ? ["▌", S.work] : focused ? ["▌", { fg: C.text }] : [" "];
  const badge: Span[] = c.unread > 0 ? [[` ${c.unread > 9 ? "9+" : c.unread} `, S.badge]] : c.ring || c.state === "needs" ? [["●", S.accent]] : [];
  const right: Span[] = [...badge, [" ", {}], ["×", S.faint], [" ", {}]];
  const rightW = right.reduce((a, [t]) => a + width(t), 0);
  const num: Span = [`${n} `, focused ? S.accent : S.faint];
  const titleW = Math.max(4, w - 4 - rightW);
  const title = truncate(label(c) || "New chat", titleW);
  const l1: Span[] = [bar, [" "], num, [title, m.dragging === c.id ? S.accent : focused || c.ring ? S.title : S.text], [" ".repeat(Math.max(1, titleW - width(title) + 0))], ...right];
  const where = [c.branch, c.folder].filter(Boolean).join(" · ");
  const side: Span = c.ring || working ? bar : [" "]; // the ring (lavender) or working (mint) bar runs down all rows
  const l2: Span[] = [side, ["   "], ...statusLine(c, m.confirm === c.id)];
  const l3: Span[] = [side, ["   "], ...(m.kept?.has(c.id) ? [["⚑ ", S.work] as Span] : []), [where, S.faint]];
  const rows: Row[] = compact ? [{ spans: l1, fill }, { spans: l2, fill }] : [{ spans: l1, fill }, { spans: l2, fill }, { spans: l3, fill }];
  const regions: Region[] = [
    { y, x0: 0, x1: w - 3, action: { do: "focus", pane: c.id } },
    { y, x0: w - 3, x1: w, action: { do: "close", pane: c.id } },
  ];
  for (let i = 1; i < rows.length; i++) regions.push({ y: y + i, x0: 0, x1: w, action: { do: "focus", pane: c.id } });
  if (m.confirm === c.id) {
    regions.splice(2, 1, { y: y + 1, x0: 0, x1: 4 + 22 + 5, action: { do: "confirm", pane: c.id } }, { y: y + 1, x0: 4 + 22 + 5, x1: w, action: { do: "cancel" } });
  }
  return { rows, regions };
}

export const FOOTER: Span[][] = [
  [[" a ", S.muted], ["add  ", S.faint], ["x ", S.muted], ["close  ", S.faint], ["u ", S.muted], ["reopen  ", S.faint], ["z ", S.muted], ["zoom", S.faint]],
  [[" e ", S.muted], ["rename  ", S.faint], ["/ ", S.muted], ["find  ", S.faint], ["n ", S.muted], ["new  ", S.faint], ["1-9 ", S.muted], ["go", S.faint]],
  [[" h ", S.muted], ["hide  ", S.faint], ["in a chat: ", S.faint], ["Ctrl-b", S.muted], [" + key", S.faint]],
];

/** One hidden chat: "◌ name   ● needs you". The row brings it back onto the grid. */
function hiddenRow(c: Pane, w: number): Span[] {
  const st: Span = c.dead ? ["stopped", { fg: "#e07a7a" }] : c.ring || c.state === "needs" ? [c.state === "done" ? "✓ done" : "● needs you", S.accentBold]
    : c.state === "working" ? ["working…", S.work] : c.state === "done" ? ["✓ done", S.accent] : ["idle", S.faint];
  const name = truncate(label(c) || "chat", Math.max(4, w - 6 - width(st[0])));
  return [["  ◌ ", c.ring ? S.accent : S.muted], [name, S.text], [" ".repeat(Math.max(1, w - 4 - width(name) - width(st[0]) - 1))], st, [" "]];
}

export function render(m: Model, w: number, h: number): { rows: Row[]; regions: Region[] } {
  if (!m.chats.length) return renderEmpty(m, w, h);
  const hidden = m.hidden ?? [];
  const lim = limitRows(m, w);
  const rows: Row[] = lim.length ? [...lim, { spans: [] }] : [{ spans: [] }];
  const regions: Region[] = [];
  const footerH = FOOTER.length + 1 + 4; // + action bar (name, buttons, keep open, gap)
  const flashH = m.flash ? 2 : 0;
  const listH = h - rows.length - footerH - flashH - 2; // limits/top pad, footer, flash, add button
  const full = m.chats.length * 4 - 1;
  const compact = full > listH;
  const per = compact ? 3 : 4;
  const fit = Math.max(1, Math.floor((listH + 1) / per));
  const scroll = Math.min(Math.max(0, m.scroll), Math.max(0, m.chats.length - fit));
  m.chats.slice(scroll, scroll + fit).forEach((c, i) => {
    const r = chatRows(c, scroll + i + 1, w, m, rows.length, compact);
    rows.push(...r.rows); regions.push(...r.regions);
    rows.push({ spans: [] });
  });
  if (m.chats.length > fit) rows.splice(rows.length - 1, 1, { spans: [["   ", {}], [`${scroll + 1}–${Math.min(m.chats.length, scroll + fit)} of ${m.chats.length} · scroll`, S.faint]] });
  regions.push({ y: rows.length, x0: 0, x1: w, action: { do: "add" } });
  rows.push({ spans: [[" ＋ ", S.accent], ["Add chat", S.text], [" ".repeat(Math.max(1, w - 15))], ["a ", S.faint]] });
  // hidden chats, then recently closed, fill the space the chat list doesn't need (never pushing chats off screen)
  const hroom = h - footerH - flashH - rows.length - 2;
  if (hidden.length && hroom >= 1) {
    rows.push({ spans: [] });
    rows.push({ spans: [[` Hidden · ${hidden.length} running`, S.faint]] });
    for (const c of hidden.slice(0, Math.min(8, hroom))) {
      regions.push({ y: rows.length, x0: 0, x1: w, action: { do: "unhide", pane: c.id } });
      rows.push({ spans: hiddenRow(c, w) });
    }
  }
  const recent = m.recent ?? [];
  const room = h - footerH - flashH - rows.length - 2;
  if (recent.length && room >= 1) {
    rows.push({ spans: [] });
    regions.push({ y: rows.length, x0: w - 7, x1: w, action: { do: "forgetAll" } });
    const head = w >= 23 ? " Recently closed" : " Recent"; // narrow sidebar: keep "clear" whole
    rows.push({ spans: [[head, S.faint], [" ".repeat(Math.max(1, w - 6 - width(head)))], ["clear ", S.muted]] });
    for (const r of recent.slice(0, Math.min(5, room))) {
      regions.push({ y: rows.length, x0: 0, x1: w - 3, action: { do: "reopen", sid: r.sid } }, { y: rows.length, x0: w - 3, x1: w, action: { do: "forget", sid: r.sid } });
      rows.push({ spans: recentRow(r, w) });
    }
  }
  // spacer to push the footer down
  while (rows.length < h - footerH - flashH) rows.push({ spans: [] });
  if (m.flash) { rows.push({ spans: [[" " + m.flash, S.accent]] }); rows.push({ spans: [] }); }
  rows.push({ spans: [[" " + "─".repeat(Math.max(0, w - 2)), { fg: C.line }]] });
  const bar = actionBar(m, w, rows.length);
  rows.push(...bar.rows); regions.push(...bar.regions);
  rows.push({ spans: [] });
  for (const f of FOOTER) rows.push({ spans: f });
  return { rows: rows.slice(0, h), regions: regions.filter((r) => r.y < h) };
}

function renderEmpty(m: Model, w: number, h: number): { rows: Row[]; regions: Region[] } {
  const block: { spans: Span[]; action?: Action; tail?: { at: number; action: Action } }[] = [
    { spans: [["agmux", S.accentBold]] },
    { spans: [["Claude Code chats, side by side.", S.muted]] },
    { spans: [] },
    { spans: [["＋  ", S.accent], ["Add a chat               ", S.text], ["a", S.faint]], action: { do: "add" } },
    { spans: [["⌕  ", S.muted], ["Find a chat by name       ", S.text], ["/", S.faint]], action: { do: "search" } },
    { spans: [["⌂  ", S.muted], ["New chat in a folder…     ", S.text], ["n", S.faint]], action: { do: "folder" } },
  ];
  for (const [i, c] of (m.hidden ?? []).entries()) {
    if (i === 0) block.push({ spans: [] }, { spans: [[`Hidden · ${m.hidden!.length} running`, S.faint]] });
    block.push({ spans: hiddenRow(c, 36), action: { do: "unhide", pane: c.id } });
  }
  if (m.saved) block.push({ spans: [["↻  ", S.muted], [`Restore last ${m.saved === 1 ? "chat" : m.saved + " chats"}`.padEnd(25), S.text], ["r", S.faint]], action: { do: "restore" } });
  const recent = (m.recent ?? []).slice(0, 5);
  if (recent.length) {
    // "clear" and each "×" sit at column 34, past the row's reopen area
    block.push({ spans: [] }, { spans: [["Recently closed".padEnd(34), S.faint], ["clear", S.muted]], tail: { at: 34, action: { do: "forgetAll" } } });
    for (const r of recent) block.push({ spans: [["↺  ", S.muted], [truncate(r.nick || r.title || "chat", 24).padEnd(25), S.text], [ago(r.closedAt).padEnd(6), S.faint], ["×", S.faint]], action: { do: "reopen", sid: r.sid }, tail: { at: 34, action: { do: "forget", sid: r.sid } } });
  }
  block.push({ spans: [] }, { spans: [["Inside a chat, press Ctrl-b then the key.", S.faint]] });
  if (m.flash) block.push({ spans: [] }, { spans: [[m.flash, S.accent]] });
  const bw = Math.max(...block.map((b) => b.spans.reduce((a, [t]) => a + width(t), 0)));
  const left = Math.max(1, Math.floor((w - bw) / 2));
  const top = Math.max(1, Math.floor((h - block.length) / 2) - 1);
  const rows: Row[] = [];
  const regions: Region[] = [];
  const lim = limitRows(m, w);
  for (let i = 0; i < top; i++) rows.push(i < lim.length && top > lim.length ? lim[i] : { spans: [] });
  for (const b of block) {
    if (b.tail) regions.push({ y: rows.length, x0: left + b.tail.at - 1, x1: left + bw + 1, action: b.tail.action });
    if (b.action) regions.push({ y: rows.length, x0: left - 1, x1: b.tail ? left + b.tail.at - 1 : left + bw + 1, action: b.action });
    rows.push({ spans: [[" ".repeat(left)], ...b.spans] });
  }
  while (rows.length < h) rows.push({ spans: [] });
  return { rows: rows.slice(0, h), regions };
}

export function hit(regions: Region[], x: number, y: number): Action | null {
  for (const r of regions) if (r.y === y && x >= r.x0 && x < r.x1) return r.action;
  return null;
}
