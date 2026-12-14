// hooks.ts — Claude Code hooks → notification rings.
//  • install/uninstall: merge agmux's entries into ~/.claude/settings.json (backup first,
//    idempotent, never touches anyone else's hooks)
//  • parseEvent/applyEvent: pure reducer from a hook payload to a pane's state
import fs from "node:fs";
import path from "node:path";
import { SETTINGS_FILE, HOOK_BIN } from "./paths";

export const EVENTS = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Notification", "Stop", "SessionEnd"] as const;
export type HookEvent = (typeof EVENTS)[number];
const MARK = "agmux-hook"; // how we recognise our own entries

export function hookCommand(event: string, hookBin = HOOK_BIN): string {
  // `[ -z … ] ||` makes it free outside agmux panes; `; exit 0` makes it impossible to fail Claude
  return `[ -z "$AGMUX_PANE" ] || '${hookBin}' ${event}; exit 0`;
}

type Settings = { hooks?: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[]>; [k: string]: unknown };

const isOurs = (h: { command?: string }) => typeof h.command === "string" && h.command.includes(MARK);

/** Return settings with agmux's hooks added (replacing older agmux entries). Pure. */
export function withHooks(s: Settings, hookBin = HOOK_BIN): Settings {
  const out: Settings = JSON.parse(JSON.stringify(s ?? {}));
  const cleaned = withoutHooks(out);
  cleaned.hooks = cleaned.hooks ?? {};
  for (const ev of EVENTS) {
    const groups = cleaned.hooks[ev] ?? [];
    const entry: any = { hooks: [{ type: "command", command: hookCommand(ev, hookBin), timeout: 5 }] };
    if (ev === "PostToolUse") entry.matcher = "*";
    groups.push(entry);
    cleaned.hooks[ev] = groups;
  }
  return cleaned;
}

/** Return settings with every agmux hook removed (and empty groups dropped). Pure. */
export function withoutHooks(s: Settings): Settings {
  const out: Settings = JSON.parse(JSON.stringify(s ?? {}));
  if (!out.hooks) return out;
  for (const ev of Object.keys(out.hooks)) {
    const groups = (out.hooks[ev] ?? [])
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) }))
      .filter((g) => g.hooks.length > 0);
    if (groups.length) out.hooks[ev] = groups; else delete out.hooks[ev];
  }
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}

export function hooksInstalled(s: Settings): boolean {
  return EVENTS.every((ev) => (s.hooks?.[ev] ?? []).some((g) => g.hooks?.some(isOurs)));
}

function readSettings(file: string): Settings {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, "utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw); // throws on invalid JSON — we refuse to rewrite a file we can't parse
}

function backup(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dst = `${file}.agmux-backup-${stamp}`;
  fs.copyFileSync(file, dst);
  return dst;
}

function writeAtomic(file: string, data: Settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.agmux-tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function install(file = SETTINGS_FILE, hookBin = HOOK_BIN): { changed: boolean; backup: string | null } {
  const cur = readSettings(file);
  const next = withHooks(cur, hookBin);
  if (JSON.stringify(cur) === JSON.stringify(next)) return { changed: false, backup: null };
  const b = backup(file);
  writeAtomic(file, next);
  return { changed: true, backup: b };
}

export function uninstall(file = SETTINGS_FILE): { changed: boolean; backup: string | null } {
  const cur = readSettings(file);
  const next = withoutHooks(cur);
  if (JSON.stringify(cur) === JSON.stringify(next)) return { changed: false, backup: null };
  const b = backup(file);
  writeAtomic(file, next);
  return { changed: true, backup: b };
}

export function status(file = SETTINGS_FILE): boolean {
  try { return hooksInstalled(readSettings(file)); } catch { return false; }
}

// ---- events -----------------------------------------------------------------------------

export interface Event { event: string; pane: string; payload: Record<string, any> }

/** An event file is "EVENT\tPANE\n" + the hook's JSON payload (possibly truncated at 64KB). */
export function parseEvent(text: string): Event | null {
  const nl = text.indexOf("\n");
  const head = (nl < 0 ? text : text.slice(0, nl)).split("\t");
  if (head.length < 2 || !head[1].startsWith("%")) return null;
  const body = nl < 0 ? "" : text.slice(nl + 1);
  let payload: Record<string, any> = {};
  try { payload = JSON.parse(body); } catch {
    // truncated: pull the fields we need with regexes
    for (const k of ["session_id", "message", "notification_type", "prompt", "transcript_path", "cwd", "source"]) {
      const m = body.match(new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
      if (m) try { payload[k] = JSON.parse(`"${m[1]}"`); } catch {}
    }
  }
  return { event: head[0], pane: head[1], payload };
}

export type ChatState = "new" | "working" | "idle" | "needs" | "done" | "exited";

export interface PaneState {
  state: ChatState;
  ring: boolean;    // lit until the owner focuses the pane
  unread: number;   // turns finished / asks while not focused
  msg: string;      // notification text or latest reply preview
  sid: string;
  title: string;
}

const oneLine = (s: unknown, n = 160) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** Claude's 60s "waiting for your input" nudge after a finished turn — not a new ask. */
export function isIdleNudge(p: Record<string, any>): boolean {
  return p.notification_type === "idle_prompt" || /waiting for your input/i.test(String(p.message ?? ""));
}

/** Pure reducer: apply one hook event to a pane's state. `focused` = the owner is looking at it. */
export function applyEvent(s: PaneState, ev: Event, focused: boolean): PaneState {
  const p = ev.payload;
  const n: PaneState = { ...s };
  if (typeof p.session_id === "string" && p.session_id) n.sid = p.session_id;
  switch (ev.event) {
    case "SessionStart":
      if (n.state === "new" || n.state === "exited") n.state = "idle";
      break;
    case "UserPromptSubmit":
      n.state = "working"; n.msg = "";
      if (!n.title && p.prompt) n.title = oneLine(p.prompt, 60);
      break;
    case "PostToolUse":
      if (n.state !== "working") { n.state = "working"; if (!n.ring) n.msg = ""; }
      break;
    case "Notification":
      if (isIdleNudge(p)) break; // already told them when the turn finished
      n.state = "needs";
      n.msg = oneLine(p.message) || "Claude needs your input";
      if (!focused) { n.ring = true; n.unread += 1; }
      break;
    case "Stop":
      if (p.stop_hook_active) break;
      n.msg = oneLine(p.last_assistant_message) || n.msg;
      if (focused) n.state = "idle";
      else { n.state = "done"; n.ring = true; n.unread += 1; }
      break;
    case "SessionEnd":
      n.state = "exited"; n.ring = false;
      break;
  }
  return n;
}

/** The owner looked at the pane: the ring goes out, unread clears. */
export function applyFocus(s: PaneState): PaneState {
  return { ...s, ring: false, unread: 0, state: s.state === "done" ? "idle" : s.state };
}
