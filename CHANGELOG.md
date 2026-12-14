# Changelog

## Unreleased — 2026-12-09

**Added**

- **Team.** `~/.agmux/team.json` makes chats a team (CEO, a PM per project, role chats). Team
  chats start under their role name (`claude -n`), get their role, teammates and rules from the
  new `agmux-team` mod, and message each other with `SendMessage`.
- **Hard gate.** Deploys, pushes, restarts, migrations, live-DB writes and deletes are blocked in
  code unless the user's own latest message in that chat approves; teammates' messages never count.
- **Backup inbox** (`agmux inbox`) for chats that are closed, **`agmux team`**, and a log of
  chat-to-chat messages in `~/.agmux/messages/`.
- **Cost controls** (from Paperclip's playbook): team chats can message only teammates; a brake
  stops two chats past 10 messages an hour; the team pauses at 90% session/weekly usage
  (`agmux team pause|resume`); messages to one teammate within 15 s are bundled into one.

- **Workflow:** role playbooks (CEO, PM, builder, devops, reviewer, security, lead); a task board per
  project with a claim lock and evidence-required "done" (`agmux task`); a decision log
  (`agmux decision`); `agmux team start` for members with no chat yet; `agmux team rotate` to swap a
  huge chat for a fresh one that reads its handoff.

**Fixed**

- **Usage bars were stuck.** The agmux-limits mod looked for `/.claude/` in its own path to find
  your home folder; run from the agmux checkout it wrote to `mod/agmux-limit/.agmux/limits.json`,
  so `~/.agmux/limits.json` (the sidebar's bars) stopped updating.

## 0.4.0 — 2026-12-03

**Added**

- **Cards.** Every chat is its own box (a tmux 3.8 floating pane) with a 1-cell gap around it.
  The chat you're in is outlined all the way round in lavender; the others get a quiet grey
  outline. Before, only one side of the active chat was lit.
- **Claude's own colours.** agmux sets `CLAUDE_CODE_TMUX_TRUECOLOR=1`, so Claude Code no longer
  drops to 256 colours inside tmux: your messages get their tinted background back. Inactive
  chats are no longer dimmed to grey.
- **Recently closed.** Closed chats (× / x / `agmux close`, or a chat that exits on its own)
  are listed under the chat list; click one to bring it back. `u` in the sidebar,
  `Ctrl-b T` or `Alt-t` anywhere reopens the last one. CLI: `agmux reopen [sid]`,
  `agmux recent`.
- **Nicknames.** `⌥e` from any chat, double-click a card's title bar, the ✎ next to × in the
  sidebar (or double-click the row), `e` when the sidebar has focus, `Ctrl-b ,`, or
  `agmux nick <n> <name>`. A nickname replaces the title on the card and in the sidebar, and it
  follows the chat by session id (close, reopen, restore). Empty clears it.
- **Reorder by drag and drop.** Drag a chat up or down in the sidebar (a ▶ marks where it will
  land); the grid re-flows in the new order and `agmux restore` keeps it. `Shift+J` / `Shift+K`
  do the same from the keyboard.
- **Resizable sidebar.** Drag the sidebar's edge narrower (or wider) and the cards re-flow into
  the space at once; agmux keeps that width (tmux's `after-resize-pane` hook, so only a real
  drag counts) and restores it after a crash.
- **Crash recovery.** If agmux's tmux server dies (Mac restart, crash), the next `agmux` /
  `chatgrid` brings back the last grid on its own: same chats, order, nicknames and sidebar
  width. If the old claude processes are still exiting, it waits up to 3s for them.
  (`"autoRestore": false` in `~/.agmux/config.json` turns this off.) If only the terminal
  window dies, agmux keeps running and `agmux` re-attaches as before.
- **Right-click a card** (body or header) for its menu: Focus, Nickname…, Zoom, Close.
- **Zoom for cards.** `z` / `Alt-z` / `Ctrl-b z` / `agmux zoom <n>` toggles one card over the
  whole grid; focusing another chat unzooms.

**Changed**

- **Mac Option keys.** On macOS, Option+e is a dead key that types ´ unless the terminal treats
  Option as Meta, so every `⌥` shortcut was typing characters instead. agmux now also binds the
  characters a US Mac sends (´ å Ω † ¡ ™ £ ¢ ∞ § ¶ • ª), so `⌥e` rename, `⌥a` add, `⌥z` zoom,
  `⌥t` reopen and `⌥1`–`⌥9` work either way. (Turning on `terminal.integrated.macOptionIsMeta`
  in VS Code / Antigravity is still the cleanest setup.)
- Chats from agmux 0.3 (tiled panes) are lifted into cards in place on the next re-flow; their
  processes keep running.
- Long card headers are cut to fit before the ×.

## 0.3.0 — 2026-12-03

**Added**

- **Move here.** A chat that's open in another terminal is no longer refused. The picker marks
  it "elsewhere", and `Enter` takes it over; on the CLI, use `agmux add <n> --move`
  (`--force` skips the busy question).
- **How a move works.** agmux maps the chat to exactly one interactive claude process with a
  terminal and asks first if that copy is busy. It closes the copy with Ctrl-C ×2, then
  SIGTERM, and never SIGKILL. If the copy won't exit, the move aborts and nothing is lost.
  After the copy exits, agmux resumes the chat in the grid and focuses it.
- **What it refuses.** The never-open list, background, daemon-child and SDK sessions, the IDE
  extension, processes with no terminal, and ambiguous holders.

**Fixed**

- `agmux add 55555555` (an all-digit id prefix) was treated as a list number. Numbers now
  mean list positions only up to 4 digits.

## 0.2.0 — 2026-12-03

agmux is now one command for running Claude Code chats side by side. It replaces
`chats` and `chatgrid`.

**Added**

- **Sidebar.** Lists open chats with title, status (needs you / done / working / idle),
  unread badge, git branch and folder. Click a row to focus that chat; click × to close it.
  An empty state offers Add, Find, New-in-folder and Restore.
- **Add-chat picker.** A popup listing every Claude chat on the Mac, newest first. Type to
  filter. It can also start a new chat in a recent folder or a typed path. Chats running
  elsewhere, and chats on the never-open list, are refused.
- **Self-arranging grid.** 1 chat is full screen, 2 are side by side, 3 are one big pane on the
  left with two stacked on the right, 4 are 2×2, 5–6 are 3×2, and more are tiled. It re-flows
  on add, close, exit and resize.
- **Pane headers.** Each shows the chat number, title, state chip, folder and branch, plus a
  clickable × (a process-less floating pane).
- **Notification rings.** These come from Claude Code hooks (`agmux hooks install|uninstall|status`).
  The hook is POSIX sh, is a no-op outside agmux, and always exits 0.
- **CLI.** `add <n|query>`, `add --new <dir>`, `close <n> [--force]`, `focus`, `ls [--all] [--json]`,
  `restore`, `notify`, `doctor`, `kill`.
- **Restore.** `agmux restore` and `r` reopen the last set of chats in order.
- **Keys.** Plain keys work when the sidebar is focused; `Ctrl-b` + the same key works from
  inside a chat; `⌥1–9`, `⌥a` and `⌥z` also work.
- **`chatgrid`** is now an alias for `agmux`. Claude args come from `AGMUX_CLAUDE_ARGS`, falling
  back to `CHATS_CLAUDE_ARGS`.

**Performance**

- **No daemon and no polling.** The sidebar is event-driven: tmux control mode plus a tmux
  buffer poke from the hooks.
- **Fast scanning.** Transcripts are read only at the head and tail (32KB each) and cached by
  path, mtime and size. A cold scan takes 19ms and a warm one 1ms; the old `chats` took 1.67s.
- **Small and quick.** The sidebar uses about 28MB RSS and about 0% CPU at idle. A cold start
  draws in about 130ms and re-attaching takes about 70–100ms.

**Removed**

- **The Antigravity worktree daemon (`new`/`open`/`rm`, `~/.gemini` hooks).** The grid is the
  only workflow now. The code is in the `baseline` commit.
- **`~/.local/bin/chats`.** Its scanning moved into agmux.

## 0.1.0

This was the Antigravity workspace multiplexer (git-worktree workspaces and a status board
daemon).
