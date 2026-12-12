/** Fail during initialization if two groups claim the same operation. */
function commandRegistry(...groups) {
  const registry = Object.create(null)
  for (const group of groups) {
    for (const [name, handler] of Object.entries(group)) {
      if (Object.hasOwn(registry, name)) throw new Error(`Duplicate browser command: ${name}`)
      registry[name] = handler
    }
  }
  return Object.freeze(registry)
}

const COMMANDS = commandRegistry(NAVIGATION_COMMANDS, OBSERVATION_COMMANDS, INTERACTION_COMMANDS, SESSION_COMMANDS)

async function runCommand(command, signal) {
  const handler = COMMANDS[command.op]
  if (!handler) throw fail('UNSUPPORTED', `unknown browser command "${command.op}"; update the plugin's client and host together`)
  const session = manager.session(command.sessionId)
  const args = command.args && typeof command.args === 'object' ? command.args : {}
  const policy = command.policy && typeof command.policy === 'object'
    ? { allowedHosts: command.policy.allowedHosts || ['*'], blockedHosts: command.policy.blockedHosts || [] }
    : { allowedHosts: settings().allowedHosts, blockedHosts: settings().blockedHosts }
  const context = { command, args, session, signal, policy, guard: command.guard }
  if (!session.trace || !session.trace.screenshots || !tracesShot(command.op, args)) return await handler(context)
  let value
  try {
    value = await handler(context)
  } catch (error) {
    if (error && typeof error === 'object' && !(signal && signal.aborted)) {
      const shot = await traceShot(session, args.tabId)
      if (shot) error.traceShot = shot
    }
    throw error
  }
  if (value && typeof value === 'object' && !value.needsApproval) {
    const shot = await traceShot(session, value.tabId || args.tabId)
    if (shot) value.traceShot = shot
  }
  return value
}
