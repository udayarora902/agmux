import type { Engine, Register, SessionRateLimit } from 'claude-code'

// Writes the account's rate-limit windows (five_hour = session, seven_day = weekly) where the
// agmux sidebar reads them. The engine pushes them when a window moves a point: no polling.

let last = ''

async function save($: Engine, limits: readonly SessionRateLimit[]): Promise<void> {
  if (!limits.length) return // off a subscription, or no reading yet
  const key = JSON.stringify(limits)
  if (key === last) return
  last = key
  // the mod runs from the agmux checkout (no /.claude/ in its path) or from a plugin cache under ~/.claude
  const root = $.plugin.root
  const i = root.indexOf('/.claude/')
  const home = i > 0 ? root.slice(0, i) : root.match(/^(\/Users\/[^/]+|\/home\/[^/]+)/)?.[1] ?? ''
  if (!home) return
  await $.fs.write(`${home}/.agmux/limits.json`, JSON.stringify({ at: Date.now(), limits }))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try { await save($, (await $.session.usage()).rateLimits) } catch { /* best effort */ }
    return r
  })

  on('session.measure', async ($, e, next) => {
    try { await save($, e.rateLimits) } catch { /* best effort */ }
    return next(e)
  })
}
