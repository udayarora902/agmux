# agmux-limits

A Claude Code mod that writes your account's usage limits — the 5-hour session window and the
weekly window — to `~/.agmux/limits.json` whenever one of them moves by a point (the engine pushes
`session.measure`; nothing polls). The agmux sidebar draws them as two bars at the top.

agmux loads it into every chat it opens through `CLAUDE_CODE_PLUGIN_DIRS`. Limits only exist on a
Claude subscription; on API billing the file is never written and the bars stay hidden.
