// State this mod keeps with the engine (survives a hot reload of the mod; a file would be forgeable
// by the chat itself). approval: the user's own latest prompt in this chat, for the deploy gate.
declare module 'claude-code' {
  interface PluginState {
    'agmux-team': {
      approval: { text: string; at: number } | null
    }
  }
}
