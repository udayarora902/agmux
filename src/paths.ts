// paths.ts — every location agmux touches, overridable by env for tests.
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOME = os.homedir();
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BIN = path.join(ROOT, "bin", "agmux");
export const HOOK_BIN = path.join(ROOT, "bin", "agmux-hook");
export const TMUX_CONF = path.join(ROOT, "tmux", "agmux.conf");

export const AGMUX_HOME = process.env.AGMUX_HOME || path.join(HOME, ".agmux");
export const EVENTS_DIR = path.join(AGMUX_HOME, "events");
export const STATE_FILE = path.join(AGMUX_HOME, "state.json"); // last open set, for `agmux restore`
export const INDEX_FILE = path.join(AGMUX_HOME, "index.json"); // session-scan cache
export const LAST_LIST = path.join(AGMUX_HOME, "last-list.json"); // numbers from `agmux ls --all`
export const CONFIG_FILE = path.join(AGMUX_HOME, "config.json");
export const NICKS_FILE = path.join(AGMUX_HOME, "nicknames.json"); // session id → nickname
export const RECENT_FILE = path.join(AGMUX_HOME, "recent.json"); // recently closed chats

export const CLAUDE_DIR = process.env.AGMUX_CLAUDE_DIR || path.join(HOME, ".claude");
export const PROJECTS_DIR = path.join(CLAUDE_DIR, "projects");
export const LOCKS_DIR = path.join(CLAUDE_DIR, "sessions");
export const SETTINGS_FILE = process.env.AGMUX_SETTINGS || path.join(CLAUDE_DIR, "settings.json");

export const SOCKET = process.env.AGMUX_SOCKET || "agmux"; // tmux -L <socket>: agmux has its own server
export const SESSION = "agmux";

/** Claude args: AGMUX_CLAUDE_ARGS, falling back to the old CHATS_CLAUDE_ARGS. */
export function claudeArgs(env = process.env): string[] {
  const raw = env.AGMUX_CLAUDE_ARGS ?? env.CHATS_CLAUDE_ARGS ?? "";
  return raw.split(/\s+/).filter(Boolean);
}
export const claudeBin = (env = process.env) => env.AGMUX_CLAUDE || "claude";

export function tildify(p: string): string {
  return p === HOME ? "~" : p.startsWith(HOME + "/") ? "~" + p.slice(HOME.length) : p;
}

/** "~/Documents/Projects/dev-tools/agmux" → "~/…/dev-tools/agmux" when it doesn't fit. */
export function shortPath(p: string, max = 28): string {
  const t = tildify(p);
  if (t.length <= max) return t;
  const parts = t.split("/");
  for (let keep = parts.length - 1; keep >= 1; keep--) {
    const s = [parts[0], "…", ...parts.slice(parts.length - keep)].join("/");
    if (s.length <= max) return s;
  }
  return "…" + t.slice(t.length - max + 1);
}
