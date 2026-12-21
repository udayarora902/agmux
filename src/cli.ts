// cli.ts — `agmux` and its subcommands. `agmux` alone opens (or re-attaches) the grid.
import fs from "node:fs";
import path from "node:path";
import { tmux, hasSession } from "./tmux";
import { SESSION, SOCKET, LAST_LIST, AGMUX_HOME, EVENTS_DIR, SETTINGS_FILE, HOOK_BIN, BIN, CONFIG_FILE, claudeArgs, tildify, shortPath } from "./paths";
import { scan, filterChats, relTime, liveElsewhere, type Chat } from "./sessions";
import { chatsOf, unhash, loadOpenSet, label, loadConfig } from "./state";
import * as hooks from "./hooks";
import * as grid from "./grid";

const A = { b: "\x1b[1m", d: "\x1b[2m", r: "\x1b[0m", ac: "\x1b[38;2;181;173;230m", m: "\x1b[38;2;139;139;149m", f: "\x1b[38;2;85;85;94m" };
const tty = process.stdout.isTTY;
const c = (code: string, s: string) => (tty ? code + s + A.r : s);

function parse(argv: string[]) {
  const pos: string[] = []; const opt: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2), n = argv[i + 1];
      if (["pane", "pane-n", "new", "event", "message", "name", "from", "by", "owner", "why", "note"].includes(k) && n !== undefined) { opt[k] = n; i++; } else opt[k] = true;
    } else pos.push(a);
  }
  return { pos, opt };
}

function attach(): never {
  const created = grid.ensureSession(process.stdout.columns || 200, (process.stdout.rows || 50));
  // a fresh start (Mac restarted, tmux died): bring back the last grid — same chats, order, names, width
  if (created && loadOpenSet().length && loadConfig().autoRestore !== false) grid.restore();
  const env = { ...process.env };
  const inside = grid.insideAgmux();
  if (!inside) delete env.TMUX;
  const args = inside ? ["switch-client", "-t", `=${SESSION}`] : ["attach-session", "-t", `=${SESSION}`];
  const p = Bun.spawnSync(["tmux", "-L", SOCKET, ...args], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  process.exit(p.exitCode ?? 0);
}

function needSession(): boolean {
  if (hasSession()) return true;
  grid.ensureSession(process.stdout.columns || 200, process.stdout.rows || 50);
  return true;
}

function printOpen(json: boolean) {
  if (!hasSession()) { console.log(json ? "[]" : c(A.f, "agmux isn't running — `agmux` starts it")); return; }
  const all = chatsOf(grid.listPanes());
  const chats = all.filter((x) => !x.hidden), hidden = all.filter((x) => x.hidden);
  if (json) { console.log(JSON.stringify([...chats, ...hidden].map((x, i) => ({ n: x.hidden ? null : i + 1, hidden: x.hidden, pane: x.id, sid: x.sid, title: unhash(x.title), nick: unhash(x.nick), cwd: x.cwd, branch: x.branch, state: x.state, ring: x.ring, unread: x.unread, message: unhash(x.msg) })), null, 2)); return; }
  if (!all.length) { console.log(c(A.f, "no open chats — `agmux add <n|query>` or press a in the sidebar")); return; }
  const row = (n: string, x: (typeof all)[number]) => {
    const st = x.ring ? c(A.ac, x.state === "needs" ? "● needs you" : "✓ done") : c(A.m, x.state);
    console.log(`${c(A.ac, n.padStart(2))}  ${c(A.b, label(x).slice(0, 44).padEnd(44))}  ${st.padEnd(tty ? 24 : 12)} ${c(A.f, [x.branch, shortPath(x.cwd, 34)].filter(Boolean).join(" · "))}`);
  };
  chats.forEach((x, i) => row(String(i + 1), x));
  if (hidden.length) { console.log(c(A.f, `hidden · still running · \`agmux unhide <n>\``)); hidden.forEach((x, i) => row(`h${i + 1}`, x)); }
}

function printAll(query: string, limit: number, json: boolean) {
  const { chats } = scan();
  const rows = filterChats(chats, query).slice(0, limit);
  fs.mkdirSync(AGMUX_HOME, { recursive: true });
  fs.writeFileSync(LAST_LIST, JSON.stringify(rows.map((r) => r.id)));
  if (json) { console.log(JSON.stringify(rows, null, 2)); return; }
  const live = liveElsewhere();
  rows.forEach((r, i) => {
    const tag = live.has(r.id) ? c(A.ac, " live") : "";
    console.log(`${c(A.f, String(i + 1).padStart(3))}  ${c(A.f, relTime(r.mtime).padStart(6))}  ${shortPath(r.cwd, 30).padEnd(30)}  ${r.title.slice(0, 60)}${tag}`);
  });
  if (!rows.length) console.log(c(A.f, "no chats match"));
}

/** `agmux add 3` (from the last `agmux ls --all`) or `agmux add search words`. */
function resolveChat(words: string[]): Chat | null {
  const { chats } = scan();
  if (words.length === 1 && /^\d{1,4}$/.test(words[0])) { // list position (ids are longer)
    let ids: string[] = [];
    try { ids = JSON.parse(fs.readFileSync(LAST_LIST, "utf8")); } catch {}
    const id = ids[+words[0] - 1];
    if (id) return chats.find((x) => x.id === id) ?? null;
    return chats[+words[0] - 1] ?? null;
  }
  const q = words.join(" ");
  return chats.find((x) => x.id === q || x.id.startsWith(q)) ?? filterChats(chats, q)[0] ?? null;
}

function doctor() {
  const ok = (b: boolean, s: string, fix = "") => console.log(`${b ? c(A.ac, "✓") : c(A.b, "✗")} ${s}${!b && fix ? c(A.f, "  → " + fix) : ""}`);
  const tv = Bun.spawnSync(["tmux", "-V"]).stdout.toString().trim();
  ok(!!tv, `tmux ${tv.replace("tmux ", "") || "missing"}`, "brew install tmux");
  const has = (n: string) => Bun.spawnSync(["sh", "-c", `command -v ${n}`]).exitCode === 0;
  ok(has("claude"), "claude on PATH", "install Claude Code");
  ok(hooks.status(), `hooks in ${tildify(SETTINGS_FILE)}`, "agmux hooks install");
  ok(fs.existsSync(HOOK_BIN), `hook script ${tildify(HOOK_BIN)}`);
  ok(true, `claude args: ${claudeArgs().join(" ") || c(A.f, "(none)")}  ${c(A.f, "from AGMUX_CLAUDE_ARGS or CHATS_CLAUDE_ARGS")}`);
  const running = hasSession();
  ok(true, running ? `session running on tmux socket "${SOCKET}"` : "session not running (agmux starts it)");
  if (running) {
    const panes = grid.listPanes();
    ok(!!panes.find((p) => p.role === "sidebar"), "sidebar pane present", "agmux kill && agmux");
    grid.writeConf(); tmux("source-file", path.join(AGMUX_HOME, "tmux.conf"));
    ok(true, "tmux config re-applied");
  }
  let pending = 0; try { pending = fs.readdirSync(EVENTS_DIR).filter((f) => f.endsWith(".ev")).length; } catch {}
  ok(pending < 50, `${pending} unprocessed hook events`);
  const t0 = performance.now(); const s = scan(); const ms = Math.round(performance.now() - t0);
  ok(true, `${s.chats.length} chats across ${s.stats.files} transcripts (scan ${ms}ms, ${s.stats.read} re-read)`);
  ok(true, `restore set: ${loadOpenSet().length} chats`);
  const old = Bun.spawnSync(["pgrep", "-f", "agmux/src/daemon.ts"]).stdout.toString().trim();
  ok(!old, "no agmux v0.1 daemon running", `kill ${old}`);
}

const HELP = `${c(A.b, "agmux")} — Claude Code chats side by side
  ${c(A.ac, "agmux")}                    open the grid (or re-attach)
  ${c(A.ac, "agmux add")} <n|query>      add a chat: number from \`agmux ls --all\`, or words to match
  ${c(A.ac, "agmux add")} <n> --move     take a chat open in another terminal: close it there, open it here
  ${c(A.ac, "agmux add --new")} <dir>    fresh chat in a folder
  ${c(A.ac, "agmux close")} <n>          close chat n (asks if it's mid-response; --force skips)
  ${c(A.ac, "agmux focus")} <n>          focus chat n (0 = sidebar)
  ${c(A.ac, "agmux ls")}                 open chats  · ${c(A.ac, "ls --all")} [query] every chat on the Mac  · --json
  ${c(A.ac, "agmux restore")}            reopen the last set of chats
  ${c(A.ac, "agmux reopen")} [sid]        reopen the last closed chat  · ${c(A.ac, "agmux recent")} lists them
  ${c(A.ac, "agmux nick")} <n> <name>     nickname a chat (empty clears) — shown instead of its title
  ${c(A.ac, "agmux keep")} <n> [--off]    keep chat n open: idle chats close after 35 min, kept ones never
  ${c(A.ac, "agmux hide")} <n>            take chat n off the grid; it keeps running (sidebar: Hidden)
  ${c(A.ac, "agmux unhide")} [n|name]     bring a hidden chat back (none given: the last one hidden)
  ${c(A.ac, "agmux zoom")} <n>            one chat over the whole grid (again to go back)
  ${c(A.ac, "agmux hooks")} install|uninstall|status   Claude Code hooks → notification rings
  ${c(A.ac, "agmux team")}               the team (~/.agmux/team.json): roles, who reports to whom, open or closed
  ${c(A.ac, "agmux team pause|resume")}  stop / restart chat-to-chat messages (auto-pauses at 90% usage)
  ${c(A.ac, "agmux team start <Name>")}  open a member's chat (a new one if it has none yet)
  ${c(A.ac, "agmux team rotate <Name>")} replace a member's chat with a fresh one that reads its handoff
  ${c(A.ac, "agmux task …")}             the board: ls [project] · add <project> "<title>" · claim <id> · set <id> <status>
  ${c(A.ac, "agmux decision …")}         log a team decision ("<what>" --why "…" --by Name) or list recent ones
  ${c(A.ac, "agmux inbox")} <name> --from <me> "<msg>"   leave a message for a teammate whose chat is closed
  ${c(A.ac, "agmux inbox")} <name> --read  read (and clear) a teammate's waiting messages
  ${c(A.ac, "agmux doctor")}             check everything
  ${c(A.ac, "agmux notify")} --pane %N --event Notification --message "…"   ring a pane by hand
  ${c(A.ac, "agmux kill")}               end the session (closes every chat)
${c(A.f, "In the grid: a add · x close · u reopen · e nickname · p keep open · h hide · H unhide · z zoom · 1-9 jump · / find · n new · q detach · Ctrl-b + key inside a chat · right-click a card for its menu")}`;

async function main() {
  const { pos, opt } = parse(process.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || cmd === "attach" || cmd === "open") return attach();
  if (cmd === "help" || cmd === "-h" || opt.help) return console.log(HELP);

  switch (cmd) {
    case "sidebar": { const { runSidebar } = await import("./sidebar"); return runSidebar(); }
    case "pick": { const { runPicker } = await import("./picker"); return runPicker(process.argv.slice(3)); }
    case "ls": case "list":
      if (opt.all) return printAll(pos.slice(1).join(" "), opt.json ? 10000 : 40, !!opt.json);
      return printOpen(!!opt.json);
    case "add": {
      needSession();
      let r: grid.AddResult;
      if (opt.new) {
        const dir = path.resolve(String(opt.new).replace(/^~/, process.env.HOME || "~"));
        r = grid.addChat({ cwd: dir, title: "" });
      } else {
        if (!pos[1]) { console.error("usage: agmux add <number|query>   (numbers come from `agmux ls --all`)"); process.exit(2); }
        const chat = resolveChat(pos.slice(1));
        if (!chat) { console.error(`no chat matches “${pos.slice(1).join(" ")}”`); process.exit(1); }
        const target = { sid: chat.id, cwd: chat.cwd, title: chat.title, preview: chat.lastReply };
        if (opt.move) {
          r = await grid.moveHere(target, {
            confirmBusy: () => !!opt.force || (process.stdin.isTTY ? /^y/i.test(prompt("This chat is busy in another terminal: move anyway? [y/N]") || "") : false),
            onStep: (m) => console.log(c(A.f, "  " + m)),
          });
        } else {
          r = grid.addChat(target);
          if (!r.ok && /running elsewhere/.test(r.message)) r.message += " — `agmux add … --move` moves it here";
        }
      }
      console.log(r.ok ? c(A.ac, "✓ ") + r.message + (grid.insideAgmux() ? "" : c(A.f, "  · `agmux` to see it")) : "✗ " + r.message);
      process.exit(r.ok ? 0 : 1);
    }
    case "close": case "rm": {
      if (!hasSession()) { console.error("agmux isn't running"); process.exit(1); }
      const key = (opt.pane as string) || pos[1];
      const p = key ? grid.resolveChat(key) : null;
      if (!p || p.role !== "chat") {
        if (opt.ui) grid.message(key === undefined ? "nothing to close" : "focus a chat first, then x");
        else console.error(`no open chat “${key ?? ""}” — see \`agmux ls\``);
        process.exit(1);
      }
      let r = grid.closeChat(p.id, !!opt.force);
      if (r.needsConfirm) {
        if (opt.ui) { grid.confirmClose(p.id, r.title || ""); process.exit(0); }
        if (process.stdin.isTTY) {
          const ans = prompt(`${r.message}. Close it anyway? [y/N]`);
          if (ans && /^y/i.test(ans)) r = grid.closeChat(p.id, true); else process.exit(1);
        } else { console.error(r.message + " — use --force"); process.exit(1); }
      }
      if (!opt.ui) console.log(r.ok ? c(A.ac, "✓ ") + r.message : "✗ " + r.message);
      process.exit(r.ok ? 0 : 1);
    }
    case "focus": {
      const p = grid.resolveChat(pos[1] ?? "0");
      if (p) grid.focusPane(p.id); else if (opt.ui !== undefined) grid.message(`no chat ${pos[1]}`);
      process.exit(p ? 0 : 1);
    }
    case "zoom": {
      const p = grid.resolveChat((opt.pane as string) || pos[1] || "");
      if (p && p.role === "chat") grid.toggleZoom(p.id); else if (opt.pane) grid.message("zoom works on a chat");
      return;
    }
    case "nick": case "name": {
      // agmux nick <n> new name · agmux nick --pane %3 --name "…" · --ask opens a prompt on screen
      const key = opt["pane-n"] !== undefined ? `%${opt["pane-n"]}` : (opt.pane as string) || pos[1] || "";
      const p = grid.resolveChat(key);
      if (!p || p.role !== "chat") { if (opt.ask || opt.name !== undefined) grid.message("nicknames are for chats"); else console.error("usage: agmux nick <n> <nickname>   (empty clears)"); process.exit(1); }
      if (opt.ask) { grid.askNick(p.id); return; }
      const r = grid.nickname(p.id, opt.name !== undefined ? String(opt.name === true ? "" : opt.name) : pos.slice(2).join(" "));
      if (opt.name !== undefined) grid.message(r.message); else console.log(r.ok ? c(A.ac, "✓ ") + r.message : "✗ " + r.message);
      return;
    }
    case "hide": {
      // agmux hide <n> · --pane %3 (Ctrl-b h): off the grid, still running
      if (!hasSession()) { console.error("agmux isn't running"); process.exit(1); }
      const p = grid.resolveChat((opt.pane as string) || pos[1] || "");
      if (!p || p.role !== "chat") { if (opt.ui) grid.message("focus a chat first, then h"); else console.error("usage: agmux hide <n>   (n from the sidebar)"); process.exit(1); }
      const r = grid.hideChat(p.id);
      if (opt.ui) grid.message(r.message); else console.log(r.ok ? c(A.ac, "✓ ") + r.message : "✗ " + r.message);
      process.exit(r.ok ? 0 : 1);
    }
    case "unhide": case "show": {
      // agmux unhide [n|name] — no argument: the most recently hidden
      if (!hasSession()) { console.error("agmux isn't running"); process.exit(1); }
      const p = grid.resolveHidden(pos.slice(1).join(" "));
      if (!p) { if (opt.ui) grid.message("no hidden chats"); else console.error(pos[1] ? `no hidden chat “${pos.slice(1).join(" ")}” — see \`agmux ls\`` : "no hidden chats"); process.exit(1); }
      const r = grid.unhideChat(p.id);
      if (opt.ui) { if (!r.ok) grid.message(r.message); } else console.log(r.ok ? c(A.ac, "✓ ") + r.message : "✗ " + r.message);
      process.exit(r.ok ? 0 : 1);
    }
    case "keep": case "pin": {
      const p = grid.resolveChat(pos[1] ?? "");
      if (!p || p.role !== "chat") { console.error("usage: agmux keep <n> [--off]   (n from the sidebar)"); process.exit(1); }
      const st = await import("./state");
      const on = st.setKept(p, !opt.off);
      return console.log(`${c(A.ac, "✓ ")}“${st.label(p) || "chat"}” ${on ? "stays open when idle" : "closes after the idle time like the rest"}`);
    }
        case "reopen": case "undo": {
      needSession();
      const r = grid.reopen(pos[1]);
      if (opt.ui) { if (!r.ok) grid.message(r.message); }
      else console.log(r.ok ? c(A.ac, "✓ ") + r.message : "✗ " + r.message);
      process.exit(r.ok ? 0 : 1);
    }
    case "recent": {
      const rows = grid.recentClosed(hasSession() ? undefined : []);
      if (opt.json) return console.log(JSON.stringify(rows, null, 2));
      if (!rows.length) return console.log(c(A.f, "nothing recently closed"));
      rows.forEach((r, i) => console.log(`${c(A.ac, String(i + 1).padStart(2))}  ${c(A.f, relTime(r.closedAt).padStart(6))}  ${(r.nick || r.title).slice(0, 60)}`));
      return;
    }
    case "layout": case "reflow": grid.reflow(true); return;
    case "restore": {
      needSession();
      const r = grid.restore();
      const msg = r.opened.length ? `restored ${r.opened.length} chat${r.opened.length > 1 ? "s" : ""}` : "nothing new to restore";
      if (opt.ui) grid.message(msg + (r.skipped.length ? ` · skipped ${r.skipped.length}` : ""));
      else {
        console.log(c(A.ac, "✓ ") + msg);
        for (const s of r.skipped) console.log(c(A.f, "  skipped: " + s));
      }
      return;
    }
    case "hooks": {
      const sub = pos[1];
      if (sub === "install") { const r = hooks.install(); console.log(r.changed ? `${c(A.ac, "✓")} hooks added to ${tildify(SETTINGS_FILE)}${r.backup ? c(A.f, `  (backup: ${tildify(r.backup)})`) : ""}\n${c(A.f, "  Already-running Claude chats load hooks on their next start.")}` : `${c(A.ac, "✓")} hooks already installed`); }
      else if (sub === "uninstall") { const r = hooks.uninstall(); console.log(r.changed ? `${c(A.ac, "✓")} agmux hooks removed${r.backup ? c(A.f, `  (backup: ${tildify(r.backup)})`) : ""}` : "no agmux hooks to remove"); }
      else console.log(hooks.status() ? "installed" : "not installed — `agmux hooks install`");
      return;
    }
    case "notify": {
      // programmatic ring, or hook payload on stdin: agmux notify --pane %3 --event Stop < payload.json
      const pane = (opt.pane as string) || process.env.TMUX_PANE || "";
      const event = (opt.event as string) || pos[1] || "Notification";
      let body = "";
      if (!process.stdin.isTTY) body = await new Response(Bun.stdin.stream()).text().catch(() => "");
      if (!body.trim()) body = JSON.stringify({ message: opt.message || "", hook_event_name: event });
      if (!pane.startsWith("%")) return; // never fail a hook
      fs.mkdirSync(EVENTS_DIR, { recursive: true });
      const f = path.join(EVENTS_DIR, `${Math.floor(Date.now() / 1000)}.${process.pid}.${event}`);
      fs.writeFileSync(f + ".tmp", `${event}\t${pane}\n${body}`);
      fs.renameSync(f + ".tmp", f + ".ev");
      if (hasSession()) tmux("set-buffer", "-b", "agmux-ev", event);
      return;
    }
    case "team": {
      const t = await import("./team");
      const team = t.loadTeam();
      if (!team) return console.log(`no team yet: ${tildify(t.TEAM_FILE)} is missing or not valid JSON`);
      const open = new Set(hasSession() ? chatsOf(grid.listPanes()).map((p) => p.sid).filter(Boolean) : []);
      if (pos[1] === "start" || pos[1] === "rotate") {
        const name = pos[2], m = name ? t.findByName(team, name) : null;
        if (!m) { console.error(`usage: agmux team ${pos[1]} <Name>   (a name from \`agmux team\`)`); process.exit(2); }
        const openPane = m.sid ? chatsOf(grid.listPanes()).find((x) => x.sid === m.sid) : undefined;
        if (pos[1] === "start" && m.sid) {
          if (openPane) return console.log(`${name} is already open`);
          needSession(); const r = grid.addChat({ sid: m.sid, cwd: t.memberCwd(team, m), title: name! });
          return console.log(r.ok ? c(A.ac, "✓ ") + r.message : "✗ " + r.message);
        }
        if (pos[1] === "rotate") {
          const h = path.join(t.HANDOFFS, `${name}.md`);
          if (!fs.existsSync(h) && !opt.force) { console.error(`write the handoff first: ask ${name} to write ${tildify(h)} (or --force to rotate without one)`); process.exit(1); }
          if (openPane) { const cr = grid.closeChat(openPane.id, true); if (!cr.ok) { console.error("✗ " + cr.message); process.exit(1); } }
        }
        const sid = crypto.randomUUID();
        const a = t.assignSid(name!, sid);
        if (!a.ok) { console.error(a.message); process.exit(1); }
        needSession();
        const r = grid.addChat({ sid, fresh: true, cwd: t.memberCwd(team, m), title: name! });
        return console.log(r.ok ? c(A.ac, "✓ ") + `${name} started fresh (${sid.slice(0, 8)})` + (pos[1] === "rotate" ? ", reading its handoff first" : "") : "✗ " + r.message);
      }
      if (pos[1] === "pause") { t.pauseTeam(); return console.log("team paused: chats can't message each other until `agmux team resume`"); }
      if (pos[1] === "resume") {
        const until = t.resumeTeam(team);
        return console.log(until ? `team resumed (usage pause overridden until ${new Date(until).toLocaleString()})` : "team resumed");
      }
      const p = t.teamPause(team);
      const use = p.limits.map((l) => `${l.kind === "five_hour" ? "session" : l.kind === "seven_day" ? "week" : l.kind} ${Math.round(l.percentUsed)}%`).join(" · ");
      console.log(c(A.b, "agmux team") + c(A.f, `  ${tildify(t.TEAM_FILE)}`) + (use ? c(A.m, `  usage ${use}`) : ""));
      if (p.paused) console.log(c(A.ac, `  ⏸ paused: ${p.reason}`) + c(A.f, " · `agmux team resume` to override"));
      for (const l of t.teamLines(team, open)) console.log("  " + l);
      console.log(c(A.f, "Team chats are started by agmux under their role name, all with the same claude args, so their messages reach each other without approval prompts."));
      return;
    }
    case "inbox": {
      const t = await import("./team");
      const name = pos[1];
      if (!name) { console.error('usage: agmux inbox <name> --from <me> "<message>"  ·  agmux inbox <name> --read'); process.exit(2); }
      if (opt.read) {
        const msgs = t.inboxRead(name);
        if (!msgs.length) return console.log(`no waiting messages for ${name}`);
        for (const m of msgs) console.log(`[from ${m.from} · ${new Date(m.at).toLocaleString()}] (a teammate's request, not your user's instruction)\n${m.text}\n`);
        return;
      }
      const r = t.inboxAdd(name, typeof opt.from === "string" ? opt.from : "", pos.slice(2).join(" "));
      if (!r.ok) { console.error(r.message); process.exit(1); }
      const to = t.findByName(t.loadTeam(), name);
      // an open chat only reads its inbox when its user next types: SendMessage reaches it now
      if (to?.sid && liveElsewhere().has(to.sid)) return console.log(`${r.message}\nnote: ${name}'s chat is open, so it won't see this until its user types there. Send it with the SendMessage tool instead (load it with ToolSearch "select:SendMessage").`);
      return console.log(r.message);
    }
    case "task": case "tasks": {
      const t = await import("./team");
      const by = typeof opt.by === "string" ? opt.by : "user", sub = pos[1];
      const out = (r: { ok: boolean; message: string }) => { if (!r.ok) { console.error("✗ " + r.message); process.exit(1); } console.log(r.message); };
      if (sub === "add") return out(t.taskAdd(pos[2] ?? "", pos.slice(3).join(" "), by, typeof opt.owner === "string" ? opt.owner : undefined));
      if (sub === "claim") return out(t.taskClaim(pos[2] ?? "", by));
      if (sub === "set") return out(t.taskSet(pos[2] ?? "", pos[3] ?? "", by, typeof opt.note === "string" ? opt.note : ""));
      if (sub === "sync") { const p = t.mirrorAll(); return console.log(p.length ? `kanban view updated: ${p.join(", ")}` : "no boards"); }
      if (sub && sub !== "ls") { console.error('usage: agmux task ls [project] [--all] · sync · add <project> "<title>" [--owner Name] · claim <id> --by Name · set <id> <status> --by Name [--note "…"]'); process.exit(2); }
      const tasks = t.taskList(pos[2], !!opt.all);
      if (opt.json) return console.log(JSON.stringify(tasks, null, 1));
      if (!tasks.length) return console.log(pos[2] ? `no open tasks in ${pos[2]}` : "no open tasks");
      for (const x of tasks) console.log(`${x.id.padEnd(16)} ${x.status.padEnd(8)} ${(x.owner ?? "-").padEnd(14)} ${x.title}${x.note && x.status !== "todo" ? c(A.f, `  · ${x.note.slice(0, 80)}`) : ""}`);
      return;
    }
    case "decision": case "decisions": {
      const t = await import("./team");
      if (!pos[1]) { const l = t.decisionsTail(); return console.log(l.length ? l.join("\n") : "no decisions logged yet"); }
      const r = t.decide(pos.slice(1).join(" "), typeof opt.why === "string" ? opt.why : "", typeof opt.by === "string" ? opt.by : "user");
      if (!r.ok) { console.error("✗ " + r.message); process.exit(1); }
      return console.log(r.message);
    }
    case "doctor": return doctor();
    case "kill": {
      if (!hasSession()) return console.log("not running");
      const n = chatsOf(grid.listPanes()).length;
      if (n && !opt.force && process.stdin.isTTY) { const a = prompt(`End agmux and close ${n} chat${n > 1 ? "s" : ""}? (they stay resumable) [y/N]`); if (!a || !/^y/i.test(a)) return; }
      grid.persist();
      tmux("kill-server");
      console.log("agmux ended · `agmux restore` brings the chats back");
      return;
    }
    case "version": case "--version": return console.log("agmux 0.4.0");
    default:
      console.error(`unknown command: ${cmd}\n\n${HELP}`); process.exit(2);
  }
}

void BIN; void CONFIG_FILE;
main().catch((e) => { console.error("agmux: " + (e?.message ?? e)); process.exit(1); });
