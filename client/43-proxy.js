/* ---------------- proxy ---------------- */

/** Codes of the problems that keep tabs from loading because their proxy cannot be put in place. */
function isProxyProblem(code) {
  return typeof code === 'string' && (code.startsWith('PROXY_') || code === 'NO_HOST')
}

/** Who decides the proxy of a tab, for the agent: the user's settings or a choice made with browser_proxy. */
function proxyOwnerNote(choice) {
  if (choice) return 'This proxy was chosen with browser_proxy; browser_proxy reset puts the tabs back on the user\'s proxy'
  if (settings().agentProxy === 'never') return 'The user sets the proxy on the plugin\'s page in DSH; the browser tools cannot change it (setting agentProxy: never)'
  return 'The user sets the proxy on the plugin\'s page in DSH; browser_proxy changes it for this chat only when the user asks for that'
}

/** The error of a command the proxy keeps from loading anything. */
function proxyBlockedError(problem, choice) {
  return fail('PROXY_BLOCKED', `${problem.description} (${problem.code}); the tab opened nothing. ${proxyOwnerNote(choice)}`)
}

/** Whether DSH can put a proxy on the sessions of the tabs: the proxy channel of the patch. */
function hasProxyChannel() {
  const bridge = desktopBridge()
  return Boolean(bridge && typeof bridge.proxy === 'function')
}

/**
 * A proxy mode an unpatched DSH cannot put on a session. `unguarded`: nothing holds the session
 * back, so the tab itself must load nothing.
 */
function needsPatchProblem(mode) {
  return { code: 'PROXY_NEEDS_PATCH', unguarded: true, description: `proxy mode ${mode === 'direct' ? 'direct' : 'server'} needs the proxy channel of the DSH patch (the user runs "npm run dsh:patch" in the plugin folder with DSH closed), so the tabs load nothing until then` }
}

/** A proxy problem in the words of the interface. */
function proxyText(problem) {
  const key = `proxy.error.${problem.code}`
  const text = t(key)
  return text === key ? String(problem.description || problem.code) : text
}

/** What a proxy failure of a page says about the proxy of its tab: the agent's choice or the settings. */
function proxyHint(choice) {
  if (choice) return `; the tabs of this cookie jar go through ${proxyChoiceText(choice)} (browser_proxy status shows the last problem of its relay; reset goes back to the user's proxy)`
  const state = settings()
  if (state.proxyMode !== 'server') return ''
  const relay = state.proxyProblem ? `; the plugin's relay reports: ${state.proxyProblem}` : ''
  return `; the tabs go through the proxy ${state.proxyServer || '(not set)'}${relay}. The user checks it on the plugin's page in DSH`
}

const PROXY_MODE_KEY = `${PLUGIN_ID}.proxy-mode`

/**
 * The proxy mode the host last gave this window, `agent` while the agent chose a proxy for some
 * cookie jar. A restart does not load a tab under anything but the system proxy before the host
 * says which proxy the tabs use.
 */
function rememberedProxyMode() {
  try {
    const value = localStorage.getItem(PROXY_MODE_KEY)
    return value === 'direct' || value === 'server' || value === 'agent' ? value : 'system'
  } catch (_) {
    return 'system'
  }
}

function rememberProxyMode(mode) {
  try {
    if (mode === 'direct' || mode === 'server' || mode === 'agent') localStorage.setItem(PROXY_MODE_KEY, mode)
    else localStorage.removeItem(PROXY_MODE_KEY)
  } catch (_) { /* storage unavailable */ }
}

/** What a restart must remember of the host's settings: `agent` while some jar has the agent's proxy. */
function proxyModeOf(state) {
  return Number(state.proxyChoices) > 0 ? 'agent' : state.proxyMode
}

/** The revision of the proxy settings tabs must have on their session before they load. */
function proxyRevision() {
  return transport.settingsKnown ? `host:${settings().proxyRevision}` : `remembered:${rememberedProxyMode()}`
}

/** The host's plans by cookie jar for the current revision; they stay in this window only. */
const proxyPlans = new Map()

/** What the window shows of the agent's choice for a jar, from the plan of the host. */
function proxyChoiceOf(value) {
  if (!value || typeof value !== 'object') return undefined
  if (value.mode !== 'server' && value.mode !== 'direct' && value.mode !== 'system') return undefined
  return { mode: value.mode, ...(value.mode === 'server' && typeof value.server === 'string' ? { server: clip(value.server, 300) } : {}), login: value.login === true }
}

/** The plan for the patch's proxy channel from an answer of the host, with the agent's choice it comes from. */
function proxyPlanOf(answer) {
  if (!answer || typeof answer !== 'object') return { problem: { code: 'PROXY_FAILED', description: 'the plugin host gave no proxy plan' } }
  const choice = proxyChoiceOf(answer.choice)
  const from = choice ? { choice } : {}
  if (answer.error) return { retry: answer.error.code === 'PROXY_RELAY_FAILED', problem: { code: String(answer.error.code || 'PROXY_FAILED'), description: String(answer.error.message || 'the proxy cannot be used') }, ...from }
  if (answer.mode === 'system' || answer.mode === 'direct') return { plan: { mode: answer.mode }, ...from }
  if (answer.mode !== 'fixed' || typeof answer.rules !== 'string') return { problem: { code: 'PROXY_FAILED', description: 'the plugin host gave an unknown proxy plan' }, ...from }
  const login = typeof answer.username === 'string' && typeof answer.password === 'string' ? { username: answer.username, password: answer.password } : {}
  return { plan: { mode: 'fixed', rules: answer.rules, bypass: Array.isArray(answer.bypass) ? answer.bypass.map(String) : [], ...login }, ...from }
}

/**
 * What the session of a tab whose cookie jar is `key` should use now: `{plan}` for the patch's
 * proxy channel, or `{problem}` that keeps the tab from loading, with `choice` when the agent chose
 * the proxy. While no jar has the agent's proxy, system and direct need no round trip to the host.
 */
async function proxyTarget(key) {
  if (!transport.settingsKnown) {
    if (rememberedProxyMode() === 'system') return { plan: { mode: 'system' } }
    return { problem: { code: 'PROXY_WAITING', wait: true, description: 'the plugin host has not said yet which proxy the tabs use' } }
  }
  const state = settings()
  if (!(Number(state.proxyChoices) > 0) && (state.proxyMode === 'system' || state.proxyMode === 'direct')) return { plan: { mode: state.proxyMode } }
  const slot = typeof key === 'string' ? key : ''
  let entry = proxyPlans.get(slot)
  if (!entry || entry.revision !== state.proxyRevision) {
    for (const [name, item] of [...proxyPlans]) if (item.revision !== state.proxyRevision) proxyPlans.delete(name)
    entry = {
      revision: state.proxyRevision,
      promise: fetchProxyPlan(slot).then(proxyPlanOf, error => ({
        retry: true,
        problem: { code: error && error.code === 'NO_HOST' ? 'NO_HOST' : 'PROXY_FAILED', description: `the plugin host did not give the proxy of the tabs: ${errorMessage(error)}` },
      })),
    }
    proxyPlans.set(slot, entry)
  }
  const target = await entry.promise
  if (target.retry && proxyPlans.get(slot) === entry) proxyPlans.delete(slot)
  return target
}

/** Equal for the same choice, to patch the state of a tab only when it changes. */
function proxyChoiceKey(choice) {
  return choice ? `${choice.mode}|${choice.server || ''}|${choice.login ? 1 : 0}` : ''
}

/** The agent's choice in a line for the agent, as the tab list and the errors give it. */
function proxyChoiceText(choice) {
  if (choice.mode === 'system') return 'the system proxy, chosen with browser_proxy'
  if (choice.mode === 'direct') return 'no proxy, chosen with browser_proxy'
  return `${choice.server}${choice.login ? ' with a login' : ''}, chosen with browser_proxy`
}

/** The agent's choice in the words of the interface. */
function proxyChoiceLabel(choice) {
  if (choice.mode === 'system') return t('proxy.agent.system')
  if (choice.mode === 'direct') return t('proxy.agent.direct')
  return `${choice.server}${choice.login ? ` ${t('proxy.agent.login')}` : ''}`
}
