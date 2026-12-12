/**
 * Agent turn boundaries for the bridge. The Desktop half keeps a tab locked and shows the agent at
 * work for the whole turn, not only while one command runs, so it has to hear when a turn is over.
 */

/** @returns {string | undefined} */
function sessionIdOf(session) {
  const id = session?.id ?? session?.header?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Forward turn ends and session disposal to the bridge.
 * @param {any} ctx - host Cordis context.
 * @param {{endTurn: (sessionId: string) => void, turnEvents: boolean}} core
 * @returns {() => void} disposer.
 */
export function watchTurns(ctx, core) {
  if (typeof ctx.on !== 'function') return () => {}
  const disposers = []
  const listen = (name, handler) => {
    try {
      const dispose = ctx.on(name, (...args) => {
        try {
          handler(...args)
        } catch (error) {
          ctx.logger?.warn?.(`dsh-better-browser: ${name} listener failed: ${error?.message ?? error}`)
        }
      }, { global: true })
      if (typeof dispose === 'function') disposers.push(dispose)
      return true
    } catch (error) {
      ctx.logger?.warn?.(`dsh-better-browser: cannot listen to ${name} (${error?.message ?? error}); tab locks fall back to an idle timeout`)
      return false
    }
  }
  const watching = listen('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    const id = sessionIdOf(session)
    if (id !== undefined) core.endTurn(id)
  })
  listen('session/disposed', (session) => {
    const id = sessionIdOf(session)
    if (id !== undefined) core.endTurn(id)
  })
  core.turnEvents = watching
  return () => {
    core.turnEvents = false
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* already gone */ }
    }
  }
}
