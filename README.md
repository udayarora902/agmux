# agmux

Run many **Claude Code chats side by side** in one terminal, in the style of cmux. agmux has a
sidebar of open chats, a grid that re-flows by itself, and a **ring** on any chat that needs you.
It runs on tmux and works in Antigravity's integrated terminal, Terminal and iTerm.

```
── agmux  3 chats ───────────────┬── 1 Search quality pass  ● needs you  Allow Bash? ×┬── 3 Notify stage 3  ✓ done  ~/…/backend ×
                                 │                                                   │
▌ 1 Search quality pass    2  ×  │  claude  (chat 1)                                 │  claude  (chat 3)
▌   ● needs you · Allow Bash: …  │                                                   │
▌   api-dev · ~/…/api-server   │                                                   │
                                 │                                                   │
  2 Billing order ops         ×  │                                                   ├── 2 Billing order ops  working… ×
    working…                     │                                                   │
    billing-dev · ~/…/billing        │                                                   │  claude  (chat 2)
                                 │                                                   │
▌ 3 Notify stage 3         1  ×  │                                                   │
▌   ✓ done · Pushed be 12b36…    │                                                   │
▌   feat-notify · ~/…/backend    │                                                   │
                                 │                                                   │
 ＋ Add chat                 a   │                                                   │
 ─────────────────────────────── │                                                   │
 a add  x close  z zoom  1-9 go  │                                                   │
 / find  n new  q detach         │                                                   │
 in a chat: Ctrl-b + key         │                                                   │
```

Real captures from the test harness are in [`docs/screens/`](docs/screens). They cover the
empty state, 1, 2, 3 (with rings), 4 and 6 chats, and the Add-chat picker.

## Start

```bash
agmux            # opens the grid, or re-attaches to it (chatgrid does the same)
```

Detach with `q` (or `Ctrl-b d`). Your chats keep running, and `agmux` brings you back. After a
reboot, run `agmux restore` to reopen the last set of chats in the same order.

## Sidebar

The sidebar lists every open chat in grid order:

- **Line 1:** number, title, unread badge, and **×** to close the chat.
- **Line 2:** status: `● needs you · <message>`, `✓ done · <latest reply>`, `working…`, or the last reply.
- **Line 3:** git branch and folder (the branch is read from `.git/HEAD`, so no git process runs).

A lit `▌` bar means the chat is ringing. The highlighted row is the chat you're focused on.

## Keys and mouse

| | Sidebar focused | From inside a chat |
|---|---|---|
| Add chat (picker) | `a` | `Ctrl-b a` · `⌥a` |
| Find a chat by name | `/` | `Ctrl-b /` |
| New chat in a folder | `n` | `Ctrl-b n` |
| Close chat | `x` (asks if it's mid-response) | `Ctrl-b x` |
| Jump to chat 1–9 | `1`–`9` | `Ctrl-b 1`–`9` · `⌥1`–`⌥9` |
| Zoom / unzoom | `z` | `Ctrl-b z` · `⌥z` |
| Back to the sidebar | — | `Ctrl-b Tab` |
| Restore last set | `r` | `Ctrl-b r` |
| Reorder chats (the grid follows) | drag a chat up/down in the sidebar · `Shift+J` / `Shift+K` | — |
| Reopen last closed chat | `u` (or click it under *Recently closed*) | `Ctrl-b T` · `⌥t` |
| Rename (nickname) a chat | `e`, ✎ on its row, or double-click the row | `⌥e` · `Ctrl-b ,` · double-click the card's title bar |
| Chat menu (focus, nickname, zoom, close) | — | right-click the card |
| Detach | `q` | `Ctrl-b q` / `Ctrl-b d` |
| Move | `↑↓` / `j k`, `Enter` focuses | — |

The `⌥` keys need Option-as-Meta turned on in your terminal (in Antigravity/VS Code, set
`terminal.integrated.macOptionIsMeta`).

You can do the same things with the mouse:

- Click a chat in the sidebar to focus it.
- Click **×** in the sidebar or on a pane's header to close that chat.
- Click **＋ Add chat** to open the picker.
- Click inside a pane to type there.
- Drag a border to resize panes.

The **picker** lists every Claude chat on the Mac, from all folders, newest first. Each row
shows the title, the folder and when the chat was last active. Type to filter, then press
`Enter` to add the chat. `Tab` switches to the folder list for a **new chat in a folder** (you
can also type a path there).

The picker marks some chats:

- **open**: already in the grid. Picking it focuses that pane.
- **elsewhere**: open in another terminal. Pressing `Enter` (or clicking) does **Move here**:
  it closes that copy and opens the chat in the grid. See [Move here](#move-here).
- **never**: on your never-open list in `~/.agmux/config.json`.

## Move here

Opening a chat twice corrupts it, so agmux never runs two copies of a chat. Instead it takes
over: it closes the other copy the way you would, then resumes the chat in the grid. You can
start a move from the picker (`Enter` on an **elsewhere** chat) or from the CLI with
`agmux add <n|query> --move`.

1. **Find the copy.** agmux finds the claude process holding that session id. It checks the
   Claude lock file (`~/.claude/sessions/<pid>.json`), process arguments and the TTY.
2. **Refuse anything unclear.** It won't touch:
   - chats on the never-open list;
   - background sessions (`claude bg-*`, `bg-pty-host`, or a child of a claude daemon or
     SDK, such as claude-mem observers);
   - chats open in the IDE extension;
   - processes with no terminal;
   - a session held by more than one process (ambiguous).
3. **Ask if it's busy.** If the other copy is mid-response (its lock says busy, or its
   transcript changed in the last 5s), agmux asks "This chat is busy in another terminal: move
   anyway?". The default is no. On the CLI, `--force` answers yes.
4. **Close it gently.** agmux sends **Ctrl-C twice**, 300ms apart, which is how Claude Code
   exits and saves the transcript. It waits up to 5s, then sends **SIGTERM** and waits 3s. It
   never sends SIGKILL. If the process still won't exit, the move is aborted and the chat stays
   open where it was.
5. **Open it here.** After the lock is released, agmux runs `claude --resume <id>` with your
   args, re-flows the grid and focuses the chat.
6. **Clean up the old tab.** The old terminal tab shows that claude ended. If the old copy was
   in an agmux pane in another session, that pane is closed too.

Detection runs only when you ask: when you press Enter in the picker, or run `--move`. It
doesn't add any polling.

## Grid

The grid re-flows whenever you add or close a chat, and when the window resizes:

```
1 chat        2 chats        3 chats           4 chats        5–6 chats          7+
┌────────┐   ┌────┬────┐   ┌─────┬───┐       ┌────┬────┐   ┌───┬───┬───┐      tiled,
│        │   │    │    │   │     │   │       │    │    │   │   │   │   │      ~√n columns
│        │   │    │    │   │     ├───┤       ├────┼────┤   ├───┼───┼───┤
│        │   │    │    │   │     │   │       │    │    │   │   │   │   │
└────────┘   └────┴────┘   └─────┴───┘       └────┴────┘   └───┴───┴───┘
```

Narrow windows use fewer columns (each column is at least 38 cells wide). The grid holds up to
12 chats.

Each pane has a slim header with the number, title, state and folder, and a **×** in the
top-right corner. The focused pane gets a muted lavender border and the other panes are dimmed.
When you close a chat, its `claude` process gets SIGHUP. If it's still alive 1.5s later, it gets
SIGTERM. Transcripts are append-only, so nothing is lost and the chat stays resumable.

## Notification rings

```
Claude Code hook ──▶ bin/agmux-hook (POSIX sh, ~11–15ms)
                       ├─ writes ~/.agmux/events/<t>.<pid>.<Event>.ev   (payload, ≤64KB)
                       └─ tmux set-buffer -b agmux-ev                   (pokes agmux's tmux)
                                   │
sidebar's control-mode client ◀── %paste-buffer-changed   (pushed by tmux: no polling)
   └─ applies the event to that pane's @agmux_* options ──▶ sidebar row + pane header light up
```

| Hook | Effect |
|---|---|
| `Notification` (permission or question) | `● needs you` + the message. It rings and adds unread if you aren't looking at that pane. |
| `Stop` (turn finished) | `✓ done` + the latest reply. It rings if you aren't looking at that pane. |
| `UserPromptSubmit`, `PostToolUse` | `working…` (`PostToolUse` also covers the moment after you approve a permission) |
| `SessionStart` | Records the session id. A new chat gets its title from the first prompt. |
| `SessionEnd` | `exited` |

Focusing a ringing pane turns its ring off and clears its unread count. Claude's 60-second
"waiting for your input" nudge never re-rings a chat. The hook command is
`[ -z "$AGMUX_PANE" ] || …/agmux-hook EVENT; exit 0`. Outside agmux it does nothing (about 7ms
for `sh`), and it can't fail or block Claude.

```bash
agmux hooks install     # merge into ~/.claude/settings.json (backs it up first; idempotent)
agmux hooks uninstall   # removes only agmux's entries, leaves e.g. claude-mem's alone
agmux hooks status
```

Claude Code reads hooks when a session starts, so chats that are already open pick them up only
after they restart. Any chat agmux opens after the install is covered.

## Team

Off by default. Set `"team": true` in `~/.agmux/config.json` to turn it on; chats opened after
that load the `agmux-team` mod. With it off, chats get no team rules, don't message each other,
have no y/n gate and on-demand members are never started.

Chats can work as a team: a CEO, a PM per project, and role chats (Deployment, Search, Security…)
that message each other with Claude Code's built-in `SendMessage`. The team is
`~/.agmux/team.json`: each member has a `name`, the chat's session id (`sid`), `project`, `role`
and `reportsTo`. A project with one chat has that chat as its lead; it gets a PM chat when it gets
a second chat.

- **Role names.** agmux starts a team chat as `claude -n <name> --resume <sid>`, so teammates
  address it by role ("message Deployment").
- **Same mode, no approval prompts.** Every chat agmux starts gets the same `AGMUX_CLAUDE_ARGS`.
  Two chats in different permission modes hold each other's messages behind an approve prompt,
  so start team chats from agmux, not by hand.
- **Team rules.** The `agmux-team` mod (passed as `--plugin-dir`) puts each chat's role, teammates
  and the team rules in its system prompt: report to `reportsTo` when done, handoffs to
  Deployment carry repo/branch/commit/tests/what to check, no thank-you replies, cross-project
  questions through the CEO.
- **Hard gate, in code.** Deploys, `git push`, pm2/systemctl restarts, migrations, live database
  writes and deletes are denied unless the user's own latest message in that chat says yes
  (within 20 minutes; any "no / don't / wait / hold" means no). A message from another chat never
  counts, and it cancels an earlier yes. Patterns can be overridden in `rules.gatePatterns`.
- **Backup inbox.** A teammate whose chat is closed can't receive `SendMessage`; leave it with
  `agmux inbox <name> --from <me> "<msg>"`. The chat is told about waiting messages beside its
  next prompt and reads them with `agmux inbox <name> --read` (read ones move to `inbox/<name>/read/`).
- **Log.** Every message a team chat receives from another chat is written to `~/.agmux/messages/`.
- **Only teammates.** A team chat can message its own project, the all-projects members (CEO,
  Security…) and whoever it reports to; anything else (another project, a claude-mem observer, a
  random session) is refused. Replies to a received message's `from` address are allowed.
- **Brake.** More than `maxMessagesPerHourPerPair` (default 10) messages between two chats in an
  hour, both directions counted, and sends between them are refused, with a toast for you.
- **Board and decisions.** Each project has a task board (`agmux task`): one owner per task, a
  claim lock so two chats don't do the same work, and "done" only with evidence. CEO/PM decisions go
  to `~/.agmux/decisions.md`. Both outlive chats, compaction and restarts.
- **Roles.** Each role (CEO, PM, builder, devops, reviewer, security, lead) gets a short playbook
  in its system prompt. The flow: user → PM (→ CEO for decisions) → builder → Deployment, which asks
  the user y/n before every deploy.
- **Pause.** At `pauseTeamAtUsagePercent` (default 90) of your session or weekly usage, team sends
  are refused until the window resets. `agmux team pause` / `agmux team resume` do it by hand;
  resume overrides the usage pause until that window resets.
- **Bundling.** Messages a chat sends one teammate within `bundleSeconds` (default 15) arrive as
  one message: one turn for the receiver instead of several. If the receiver is gone by then, or
  the sender is closing, the message goes to the receiver's backup inbox instead of being lost.

`agmux team` shows the members, who reports to whom, which are open, and waiting messages.

## CLI

```bash
agmux                        # open / re-attach
agmux ls                     # open chats: n, title, state, branch · folder   (--json)
agmux ls --all [words]       # every chat on the Mac, numbered (numbers feed `agmux add`)
agmux add 3                  # add #3 from the last `ls --all`
agmux add search quality     # add the newest chat whose title/folder matches all words
agmux add 3 --move           # it's open in another terminal: close it there, open it here
agmux add --new ~/code/x     # fresh claude in a folder
agmux close 2 [--force]      # close chat 2 (asks if mid-response; --force skips)
agmux focus 2                # focus chat 2 (0 = sidebar)
agmux restore                # reopen the last saved set
agmux notify --pane %3 --event Notification --message "deploy finished"   # ring by hand
agmux hooks install|uninstall|status
agmux team                   # the team: roles, reports-to, open/closed, waiting messages, usage, paused?
agmux team pause|resume      # stop / restart chat-to-chat messages
agmux team start <Name>      # open a member's chat (a fresh one if it has none yet: CEO, Reviewer)
agmux team rotate <Name>     # replace a long chat with a fresh one that reads ~/.agmux/handoffs/<Name>.md
agmux task ls [project]      # the board; add <project> "<title>" --owner Name · claim <id> --by Name
agmux task set <id> done --by Name --note "<commit, tests, live check>"   # done needs evidence
agmux decision "<what>" --why "<why>" --by Name   # team decisions → ~/.agmux/decisions.md
agmux inbox Deployment --from Search "deploy abc123"   # leave a message for a closed chat
agmux inbox Deployment --read                          # read (and clear) waiting messages
agmux doctor                 # checks tmux, claude, hooks, sidebar, scan speed, leftovers
agmux kill                   # end the session (chats stay resumable)
```

Chats start as `claude $AGMUX_CLAUDE_ARGS --resume <id>`. If `AGMUX_CLAUDE_ARGS` isn't set,
agmux falls back to `CHATS_CLAUDE_ARGS`, so your existing `--dangerously-skip-permissions` keeps
working.

## Performance

These numbers come from an M-series Mac with agmux 0.2, 100 real transcripts (2.4GB, the
largest 300MB) and tmux 3.8.

| | before (`chats` + `chatgrid`) | agmux 0.2 |
|---|---|---|
| List every chat | 1.67s, 45MB (reads every transcript in full) | **19ms** cold · **1ms** warm (32KB head + 32KB tail, cached by path/mtime/size) |
| Open the grid, cold, to first sidebar frame | — | **~130ms** |
| Re-attach to a running grid | — | **~70–100ms** (bash fast path, no Bun) |
| Hook cost per event | — | **11–15ms** (sh + one tmux client call) · ~7ms outside agmux |
| Hook → ring visible on screen | — | **~47ms** |
| Sidebar idle | — | **0.01s CPU per 30s (≈0.03%)**, **27–29MB RSS** |
| Sidebar after 200-event burst | — | 0.10s CPU total, 35MB → settles back |
| Control-mode client (tmux -C) | — | 1.8MB, 0 CPU |
| tmux server | — | 3MB |
| Resident daemons | — | **none**. Live state is tmux pane options, and the restore set is in `~/.agmux/state.json`. |

Here is what keeps it cheap:

- **No polling.** The sidebar wakes only for tmux control-mode notifications (layout or focus
  changes, and the hook poke), its own keyboard and mouse input, and resizes. There are no
  animation timers.
- **No pane output reaches agmux.** The control client runs with `no-output,ignore-size`.
- **The sidebar redraws only lines that changed.**
- **The picker is a separate process.** It runs in a popup and exists only while open.
- **`fs.watch` was dropped.** In Bun it cost 13MB, so a tmux buffer poke replaces it.

## Files

| | |
|---|---|
| `bin/agmux` | Entry point. Bash fast path for re-attach; uses `dist/agmux.js` (bundled) unless sources are newer. |
| `bin/agmux-hook` | The Claude Code hook (POSIX sh). |
| `src/cli.ts` | Commands. |
| `src/grid.ts` | Session, add / close / focus, re-flow, × buttons, restore. |
| `src/layout.ts` | Pure layout math → tmux layout strings (with tmux's checksum). |
| `src/sidebar.ts` | Event-driven sidebar runtime. |
| `src/view.ts` | Sidebar view as a pure function (snapshot-tested). |
| `src/picker.ts` | The Add-chat popup. |
| `src/takeover.ts` | Move here: find the holder, refuse unsafe cases, Ctrl-C ×2 → SIGTERM. |
| `src/sessions.ts` | Transcript scan (head/tail + cache), live-lock detection, git branch. |
| `src/hooks.ts` | settings.json merge, event parsing, the state reducer. |
| `src/state.ts` | Pane model, restore file, config. |
| `src/team.ts` | The team: role names at launch, backup inbox, `agmux team`. |
| `mod/agmux-team/` | Mod in every chat: team rules, the deploy/push/live-DB/delete gate, message log. Pure logic in `hooks/core.ts`. |
| `src/tmuxconf.ts` | Look and keys of agmux's tmux server (generated to `~/.agmux/tmux.conf`). |
| `src/tmux.ts` | tmux calls + the control-mode client. |
| `test/` | Unit tests, isolated-tmux e2e tests (`tmux -L agmuxtest` + fake `claude`), and the screens generator. |

agmux runs its own tmux server (`tmux -L agmux`) with its own config, so your `~/.tmux.conf` and
any other tmux sessions are untouched. Never-open chats go in `~/.agmux/config.json`:
`{"neverOpen": ["title or session id", …]}`. The same file sets `"idleCloseMinutes"` (default 35, `0`
turns it off): a chat that finished, was seen and sat untouched that long closes into Recently closed
(`u` reopens it). Unseen (lavender), needs-you and working (mint) chats stay, and so do chats you keep
open: `p` in the sidebar, the ⚐ Keep open button, or `agmux keep <n>` (`--off` undoes it); they show ⚑.
To get a chat out of the way without stopping it, hide it: `h` in the sidebar, the ◌ Hide button,
`Ctrl-b h` inside the chat, its right-click menu, or `agmux hide <n>`. It keeps running in the
background and is listed under **Hidden** in the sidebar with its state (working, needs you, done);
hidden chats never close for being idle. Click the row, press `H`, or run `agmux unhide [n|name]` to put
the same chat back on the grid.
`"kanban": false` stops agmux starting [claude-code-kanban](https://github.com/NikiforovAll/claude-code-kanban)
on http://127.0.0.1:3541, where every agmux board shows as a kanban (`agmux task sync` rebuilds it).
`"team": true` turns on team mode (below); it is off by default, so chats run independently.

## Install

```bash
git clone https://github.com/udayarora902/agmux.git
cd agmux
./install.sh     # bun build, symlinks ~/.local/bin/agmux + chatgrid, installs hooks
agmux doctor
```

Requires [Bun](https://bun.sh), tmux ≥ 3.6 (3.8 tested) and Claude Code. Floating panes make
the header ×.

## Develop

```bash
bun test               # 56 tests: unit, e2e and Move-here (isolated tmux sockets, fake claude that traps Ctrl-C)
bun run build          # dist/agmux.js
bun test/screens.ts    # regenerate docs/screens/*.txt and print timings
```

## License

MIT — see [LICENSE](LICENSE).
