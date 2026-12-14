#!/usr/bin/env bash
# install.sh — build agmux, link it into ~/.local/bin (agmux + chatgrid alias), install hooks.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUN="$(command -v bun || echo "$HOME/.bun/bin/bun")"
command -v tmux >/dev/null || { echo "tmux is required: brew install tmux"; exit 1; }
cd "$DIR" && "$BUN" run build >/dev/null
chmod +x "$DIR/bin/agmux" "$DIR/bin/agmux-hook"
mkdir -p "$HOME/.local/bin"
ln -sfn "$DIR/bin/agmux" "$HOME/.local/bin/agmux"
# chatgrid becomes an alias (replaces the old bash script)
if [ -f "$HOME/.local/bin/chatgrid" ] && [ ! -L "$HOME/.local/bin/chatgrid" ]; then
  mkdir -p "$HOME/.agmux/legacy-0.1" && mv "$HOME/.local/bin/chatgrid" "$HOME/.agmux/legacy-0.1/chatgrid.sh"
fi
ln -sfn "$DIR/bin/agmux" "$HOME/.local/bin/chatgrid"
"$HOME/.local/bin/agmux" hooks install
echo "✓ agmux installed — run: agmux"
