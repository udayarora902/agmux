// picker.ts — "＋ Add chat": every Claude chat on the Mac, newest first, type to filter.
// Runs inside a tmux popup only while open (lazy: the scan happens here, not in the sidebar).
import fs from "node:fs";
import path from "node:path";
import { scan, liveElsewhere, recentFolders, filterChats, relTime, type Chat, type Lock } from "./sessions";
import { shortPath, HOME } from "./paths";
import { line, width, truncate, type Span } from "./text";
import { C } from "./tmuxconf";
import { loadConfig, isNeverOpen, chatsOf } from "./state";
import * as grid from "./grid";

type Item =
  | { kind: "to-folders" }
  | { kind: "chat"; chat: Chat; open: boolean; live?: Lock; never: boolean }
  | { kind: "folder"; cwd: string; mtime: number; typed?: boolean };

export interface PickerState {
  mode: "chats" | "folders";
  query: string;
  cursor: number;
  scroll: number;
  note?: string;
  ask?: (yes: boolean) => void; // pending y/N question
  busy?: boolean;               // a move is in progress
}

const S = {
  text: { fg: C.text }, muted: { fg: C.muted }, faint: { fg: C.faint }, accent: { fg: C.accent },
  sel: { bg: C.raise }, badge: { fg: C.ink, bg: C.accent },
};

export function items(st: PickerState, chats: Chat[], openSids: Set<string>, live: Map<string, Lock>, never: (c: Chat, l?: Lock) => boolean): Item[] {
  if (st.mode === "folders") {
    const folders = recentFolders(chats, 40);
    const q = st.query.trim();
    const out: Item[] = [];
    if (q.startsWith("/") || q.startsWith("~")) {
      const p = q.startsWith("~") ? path.join(HOME, q.slice(1)) : q;
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) out.push({ kind: "folder", cwd: p, mtime: 0, typed: true });
    }
    for (const f of folders.filter((f) => filterChats([{ title: "", cwd: f.cwd }], q).length)) out.push({ kind: "folder", ...f });
    return out;
  }
  const rows: Item[] = st.query ? [] : [{ kind: "to-folders" }];
  for (const c of filterChats(chats, st.query)) {
    const l = live.get(c.id);
    rows.push({ kind: "chat", chat: c, open: openSids.has(c.id), live: l, never: never(c, l) });
  }
  return rows;
}

export function renderPicker(st: PickerState, list: Item[], total: number, w: number, h: number): Span[][] {
  const rows: Span[][] = [];
  const prompt = st.mode === "chats" ? "Search all chats" : "Folder for a new chat (or type a path)";
  const count = st.mode === "chats" ? `${list.filter((i) => i.kind === "chat").length} of ${total}` : `${list.length} folders`;
  const q: Span[] = st.query ? [[st.query, S.text], ["▏", S.accent]] : [["▏", S.accent], [prompt, S.faint]];
  const qw = q.reduce((a, [t]) => a + width(t), 0);
  rows.push([[" › ", S.accent], ...q, [" ".repeat(Math.max(1, w - 3 - qw - count.length - 1))], [count, S.faint]]);
  rows.push([[" " + "─".repeat(Math.max(0, w - 2)), { fg: C.line }]]);
  const bodyH = h - 4;
  const scroll = Math.min(Math.max(0, st.scroll), Math.max(0, list.length - bodyH));
  const folderW = Math.min(30, Math.floor(w * 0.32));
  list.slice(scroll, scroll + bodyH).forEach((it, i) => {
    const sel = scroll + i === st.cursor;
    const bar: Span = sel ? ["▌", S.accent] : [" "];
    if (it.kind === "to-folders") { rows.push([bar, [" ⌂  ", S.muted], ["New chat in folder…", S.text], ["   tab", S.faint]]); return; }
    if (it.kind === "folder") {
      const when = it.typed ? "typed path" : relTime(it.mtime);
      const p = truncate(it.typed ? it.cwd : shortPath(it.cwd, w - 14), w - 14);
      rows.push([bar, [" ⌂  ", S.muted], [p, S.text], [" ".repeat(Math.max(1, w - 5 - width(p) - when.length - 1))], [when, S.faint]]);
      return;
    }
    const c = it.chat;
    const tag = it.open ? "open" : it.never ? "never" : it.live ? (sel ? "⏎ move here" : "elsewhere") : "";
    const when = relTime(c.mtime);
    const tw = Math.max(8, w - 5 - folderW - 2 - 6 - (tag ? tag.length + 2 : 0));
    const t = truncate(c.title, tw);
    const dim = !!it.never;
    rows.push([bar, ["    "], [t, dim ? S.faint : S.text], [" ".repeat(Math.max(1, tw - width(t) + 1))],
      ...(tag ? [[tag, tag === "open" || tag.startsWith("⏎") ? S.accent : S.faint], ["  "]] as Span[] : []),
      [truncate(shortPath(c.cwd, folderW), folderW).padEnd(folderW), S.faint], [" "], [when.padStart(5), S.faint]]);
  });
  while (rows.length < h - 2) rows.push([]);
  rows.push(st.note ? [[" " + st.note, S.accent]] : []);
  rows.push([[" ↑↓ ", S.muted], ["move  ", S.faint], ["⏎ ", S.muted], ["add  ", S.faint], ["tab ", S.muted],
    [st.mode === "chats" ? "folders  " : "chats  ", S.faint], ["esc ", S.muted], ["close", S.faint],
    ...(st.mode === "chats" ? [["   · “elsewhere” = open in another terminal: ⏎ moves it here", S.faint]] as Span[] : [])]);
  return rows.slice(0, h);
}

export function runPicker(args: string[]) {
  const out = process.stdout;
  const st: PickerState = { mode: args.includes("--folder") ? "folders" : "chats", query: "", cursor: 0, scroll: 0 };
  const { chats } = scan();
  const panes = grid.listPanes();
  const open = chatsOf(panes);
  const openSids = new Set(open.map((c) => c.sid));
  const live = liveElsewhere(new Set(open.map((c) => c.pid)));
  const cfg = loadConfig();
  const never = (c: Chat, l?: Lock) => isNeverOpen(cfg, { id: c.id, title: c.title }, l?.name);
  let list: Item[] = [];
  let prev: string[] = [];

  const draw = () => {
    const w = out.columns || 80, h = out.rows || 24;
    list = items(st, chats, openSids, live, never);
    st.cursor = Math.min(Math.max(0, st.cursor), Math.max(0, list.length - 1));
    const bodyH = h - 4;
    if (st.cursor < st.scroll) st.scroll = st.cursor;
    if (st.cursor >= st.scroll + bodyH) st.scroll = st.cursor - bodyH + 1;
    const lines = renderPicker(st, list, chats.length, w, h).map((r, i) => line(r, w, i === 2 + st.cursor - st.scroll ? S.sel : {}));
    let buf = "";
    lines.forEach((l, i) => { if (prev[i] !== l) buf += `\x1b[${i + 1};1H${l}`; });
    prev = lines;
    out.write(buf);
  };
  const quit = (code = 0) => { out.write("\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l"); process.exit(code); };

  const choose = async () => {
    const it = list[st.cursor];
    if (!it) return;
    if (it.kind === "to-folders") { st.mode = "folders"; st.query = ""; st.cursor = 0; draw(); return; }
    if (it.kind === "folder") {
      const r = grid.addChat({ cwd: it.cwd, title: "" });
      if (r.ok) quit(); else { st.note = r.message; draw(); }
      return;
    }
    if (it.never) { st.note = `“${it.chat.title}” is on your never-open list`; draw(); return; }
    if (it.live) {
      st.busy = true; st.note = "Moving here…"; draw();
      const r = await grid.moveHere({ sid: it.chat.id, cwd: it.chat.cwd, title: it.chat.title, preview: it.chat.lastReply }, {
        confirmBusy: () => new Promise<boolean>((res) => { st.ask = res; st.note = "This chat is busy in another terminal: move anyway? y/N"; draw(); }),
        onStep: (m) => { st.note = m; draw(); },
      });
      st.busy = false;
      if (r.ok) quit(); else { st.note = r.message; draw(); }
      return;
    }
    const r = grid.addChat({ sid: it.chat.id, cwd: it.chat.cwd, title: it.chat.title, preview: it.chat.lastReply });
    if (r.ok) quit(); else { st.note = r.message; draw(); }
  };

  out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[2J");
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  out.on("resize", () => { prev = []; draw(); });
  process.stdin.on("data", (d: string) => {
    if (st.ask) { const a = st.ask; st.ask = undefined; st.note = "Moving here…"; a(/^[yY]/.test(d)); if (!/^[yY]/.test(d)) st.note = undefined; draw(); return; }
    if (st.busy) return; // a move is running; keys wait
    const mre = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
    let m: RegExpExecArray | null, mouse = false;
    while ((m = mre.exec(d))) {
      mouse = true;
      const [b, y, kind] = [+m[1], +m[3] - 1, m[4]];
      if (kind !== "M") continue;
      if (b === 64) st.cursor--; else if (b === 65) st.cursor++;
      else if (b === 0 && y >= 2) { const i = st.scroll + y - 2; if (i < list.length) { st.cursor = i; draw(); choose(); return; } }
    }
    if (mouse) { st.note = undefined; draw(); return; }
    for (const k of d.match(/\x1b\[[0-9;]*[A-Za-z~]|\x1b.|[\s\S]/g) ?? []) {
      st.note = undefined;
      if (k === "\x1b" || k === "\x03") { if (st.mode === "folders" && !args.includes("--folder")) { st.mode = "chats"; st.query = ""; st.cursor = 0; } else return quit(); }
      else if (k === "\r") { choose(); return; }
      else if (k === "\t") { st.mode = st.mode === "chats" ? "folders" : "chats"; st.query = ""; st.cursor = 0; }
      else if (k === "\x1b[A" || k === "\x10") st.cursor--;
      else if (k === "\x1b[B" || k === "\x0e") st.cursor++;
      else if (k === "\x1b[5~") st.cursor -= 10;
      else if (k === "\x1b[6~") st.cursor += 10;
      else if (k === "\x7f" || k === "\b") { st.query = st.query.slice(0, -1); st.cursor = 0; }
      else if (k === "\x15") { st.query = ""; st.cursor = 0; }
      else if (k.length === 1 && k >= " ") { st.query += k; st.cursor = st.mode === "chats" ? 0 : 0; }
    }
    draw();
  });
  draw();
}
