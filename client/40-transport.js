/* ------------------------------------------------------------------ */
/* Transport: long-poll command channel to the host plugin.           */
/* hello → epoch; poll → command | control | idle | reset; result.    */
/* Commands of one chat run in order; a cancel aborts a running one;  */
/* a turn-end notice releases the tabs an agent turn was driving; a   */
/* settings notice only carries the settings every answer applies.    */
/* ------------------------------------------------------------------ */

const DEFAULT_SETTINGS = Object.freeze({
  securityPreset: 'default',
  mode: 'act',
  cookieScope: 'chat',
  maxTabs: 8,
  pollWaitMs: 20_000,
  searchUrl: 'https://www.google.com/search?q=%s',
  attachScreenshots: true,
  screenshotMaxEdge: 1600,
  allowedHosts: ['*'],
  blockedHosts: [],
  autoLock: true,
  showAgentCursor: true,
  cursorAnimationMs: 400,
  userAgent: 'auto',
  networkCapture: 'off',
  popupLink: 'ask',
  httpOnlyCookies: false,
  fullNetwork: false,
  fullMocks: false,
  crossSiteFrames: false,
  memoryProfiling: false,
  proxyMode: 'system',
  proxyServer: '',
  proxyLogin: false,
  proxyRevision: '',
  proxyProblem: '',
  proxyChoices: 0,
  agentProxy: 'ask',
})

const transport = {
  clientId: randomId(),
  epoch: 0,
  turnEvents: false,
  /** Whether a host has given its settings since the window started; until then the proxy of the tabs is unknown. */
  settingsKnown: false,
  stopped: true,
  settings: createStore({ ...DEFAULT_SETTINGS }),
  connected: createStore(false),
  running: new Map(),
  queues: new Map(),
  connection: null,
}

function settings() {
  return transport.settings.get()
}

function applySettings(next) {
  if (!next || typeof next !== 'object') return
  const current = transport.settings.get()
  const merged = { ...current }
  let changed = false
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (next[key] === undefined || Object.is(next[key], current[key])) continue
    if (typeof next[key] !== 'object' || JSON.stringify(next[key]) !== JSON.stringify(current[key])) {
      merged[key] = next[key]
      changed = true
    }
  }
  if (changed) transport.settings.set(merged)
}

async function apiFetch(path, options = {}) {
  const controller = new AbortController()
  const outer = options.signal
  const onAbort = () => controller.abort(outer.reason)
  if (outer) {
    if (outer.aborted) throw abortReason(outer)
    outer.addEventListener('abort', onAbort, { once: true })
  }
  const timer = options.timeoutMs ? setTimeout(() => controller.abort(fail('TIMEOUT', `${path} did not answer`)), options.timeoutMs) : undefined
  try {
    const init = {
      method: options.body === undefined && options.bytes === undefined ? 'GET' : 'POST',
      signal: controller.signal,
      credentials: 'same-origin',
      cache: 'no-store',
    }
    if (options.bytes !== undefined) {
      init.headers = { 'content-type': 'application/octet-stream' }
      init.body = options.bytes
    } else if (options.body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(options.body)
    }
    const response = await fetch(`${API_PREFIX}${path}${options.query ? `?${new URLSearchParams(options.query)}` : ''}`, init)
    if (options.binary && response.ok) return new Uint8Array(await response.arrayBuffer())
    const raw = await response.text()
    let value = {}
    try {
      value = raw ? JSON.parse(raw) : {}
    } catch (_) {
      value = {}
    }
    if (!response.ok) {
      const code = value && value.error && typeof value.error.code === 'string' ? value.error.code : `HTTP_${response.status}`
      const message = value && value.error && typeof value.error.message === 'string' ? value.error.message : `the host answered ${response.status}`
      throw fail(code, message)
    }
    return value
  } finally {
    clearTimeout(timer)
    if (outer) outer.removeEventListener('abort', onAbort)
  }
}

function presence() {
  let focused = false
  try { focused = document.hasFocus() } catch (_) { focused = false }
  return {
    sessions: manager.sessionIds(),
    mounted: manager.mountedSession() ?? null,
    visible: document.visibilityState === 'visible',
    focused,
    locale: currentLocale(),
  }
}

function handleMessage(message, epoch) {
  if (!message || typeof message !== 'object' || (transport.connection && transport.epoch !== epoch)) return
  if (message.kind === 'reset') {
    if (transport.epoch === epoch) disconnect()
    return
  }
  if (message.settings) applySettings(message.settings)
  if (message.kind === 'control') {
    for (const control of Array.isArray(message.controls) ? message.controls : []) {
      if (control && control.type === 'cancel') {
        const running = transport.running.get(control.id)
        if (running) running.abort(fail('CANCELLED', 'the tool call was cancelled'))
      } else if (control && control.type === 'turn-end' && typeof control.sessionId === 'string') {
        const session = manager.peek(control.sessionId)
        if (session) session.endAgentTurn()
      }
    }
    return
  }
  if (message.kind === 'command' && message.command && typeof message.command.id === 'string') dispatchCommand(message.command, epoch)
}

/** An epoch can repeat after a host restart. The connection object identifies
 * the lifetime of a single hello, including both polls and result delivery. */
function disconnect() {
  const connection = transport.connection
  transport.connection = null
  transport.epoch = 0
  transport.connected.set(false)
  if (!connection) return
  clearTimeout(connection.timer)
  const error = fail('UNAVAILABLE', 'the browser connection was closed')
  connection.controller.abort(error)
  for (const controller of transport.running.values()) controller.abort(error)
  transport.running.clear()
  transport.queues.clear()
  manager.endAgentTurns()
}

async function pollHost(connection, waitMs) {
  const message = await apiFetch('/poll', {
    body: { clientId: transport.clientId, epoch: connection.epoch, waitMs, ...presence() },
    signal: connection.controller.signal,
    timeoutMs: waitMs ? waitMs + 20_000 : 10_000,
  })
  if (transport.connection !== connection) return
  if (!['command', 'control', 'idle', 'reset'].includes(message?.kind)) throw fail('BAD_RESPONSE', 'invalid browser poll response')
  handleMessage(message, connection.epoch)
}

async function transportLoop(signal) {
  let backoff = 1000
  let warned = false
  while (!signal.aborted && !transport.stopped) {
    let connection = transport.connection
    try {
      if (!connection) {
        const hello = await apiFetch('/hello', {
          body: { clientId: transport.clientId, version: CLIENT_VERSION, protocol: PROTOCOL_VERSION, ...presence() },
          signal,
          timeoutMs: 15_000,
        })
        if (signal.aborted || transport.stopped) return
        const epoch = Number(hello?.epoch)
        if (!Number.isSafeInteger(epoch) || epoch <= 0) throw fail('BAD_RESPONSE', 'invalid browser hello response')
        if (hello.protocol !== PROTOCOL_VERSION) console.warn(LOG, `host protocol ${hello.protocol} differs from client protocol ${PROTOCOL_VERSION}; update both halves of the plugin`)
        connection = { epoch, controller: new AbortController(), nudging: false, nudgeAgain: false }
        transport.connection = connection
        transport.epoch = epoch
        transport.turnEvents = hello.turnEvents === true
        applySettings(hello.settings)
        transport.settingsKnown = true
        rememberProxyMode(proxyModeOf(settings()))
        manager.syncProxy()
        transport.connected.set(true)
      }
      await pollHost(connection, settings().pollWaitMs)
      if (transport.connection !== connection) continue
      backoff = 1000
      warned = false
      transport.connected.set(true)
    } catch (error) {
      if (signal.aborted || transport.stopped) return
      if (transport.connection !== connection) continue
      transport.connected.set(false)
      if (backoff >= 4000 || ['UNKNOWN_CLIENT', 'BAD_REQUEST'].includes(error?.code)) disconnect()
      if (!warned) {
        warned = true
        console.info(LOG, `host bridge unavailable (${errorMessage(error)}); retrying in the background`)
      }
      await sleep(backoff, signal).catch(noop)
      backoff = Math.min(backoff * 2, 15_000)
    }
  }
}

/** Push fresh presence without disturbing the long poll in flight: one zero-wait poll. */
async function nudgeTransport() {
  const connection = transport.connection
  if (transport.stopped || !connection || connection.timer) return
  if (connection.nudging) {
    connection.nudgeAgain = true
    return
  }
  connection.nudging = true
  await pollHost(connection, 0).catch(noop)
  connection.nudging = false
  if (connection.nudgeAgain && transport.connection === connection) {
    connection.nudgeAgain = false
    connection.timer = setTimeout(() => {
      connection.timer = undefined
      void nudgeTransport()
    }, 50)
  }
}

function dispatchCommand(command, epoch) {
  if (transport.running.has(command.id)) return
  const controller = new AbortController()
  const connectionSignal = transport.connection?.controller.signal
  transport.running.set(command.id, controller)
  const deadline = Number(command.timeoutMs) > 0 ? Number(command.timeoutMs) + 2000 : 0
  const timer = deadline ? setTimeout(() => controller.abort(fail('TIMEOUT', `${command.op} took too long`)), deadline) : undefined
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  const key = typeof command.sessionId === 'string' && command.sessionId !== '' ? command.sessionId : '_'
  const previous = transport.queues.get(key) || Promise.resolve()
  const work = previous.catch(noop).then(() => {
    if (controller.signal.aborted) throw abortReason(controller.signal)
    return runCommand(command, controller.signal)
  })
  const respond = payload => postResult(command.id, epoch, payload, connectionSignal)
  const reply = untilAborted(work, controller.signal).then(
    value => respond({ ok: true, value: value === undefined ? {} : value }),
    error => respond({
      ok: false,
      error: {
        code: controller.signal.aborted && errorCode(error) === 'CLIENT_ERROR' ? 'CANCELLED' : errorCode(error),
        message: clip(errorMessage(error), 3000),
        ...(error && typeof error.traceShot === 'string' ? { traceShot: error.traceShot } : {}),
      },
    }),
  )
  const task = Promise.allSettled([work, reply]).finally(() => {
    clearTimeout(timer)
    if (transport.running.get(command.id) === controller) transport.running.delete(command.id)
    if (transport.queues.get(key) === task) transport.queues.delete(key)
  })
  transport.queues.set(key, task)
}

/** The abort reason as soon as the signal fires; the next command of the chat still waits for the work. */
function untilAborted(promise, signal) {
  let onAbort = noop
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(abortReason(signal))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort))
}

async function postResult(id, epoch, payload, signal) {
  let body = payload
  for (let attempt = 0; attempt < 3 && !signal?.aborted; attempt += 1) {
    try {
      await apiFetch('/result', { body: { clientId: transport.clientId, epoch, id, ...body }, signal, timeoutMs: 60_000 })
      return
    } catch (error) {
      if (error && error.code === 'TOO_LARGE' && body.ok) {
        body = { ok: false, error: { code: 'RESULT_TOO_LARGE', message: 'the result was too large to deliver; narrow the request (smaller region, maxChars, or no fullPage)' } }
        continue
      }
      if (transport.stopped || attempt === 2) return
      await sleep(400 * (attempt + 1), signal).catch(noop)
    }
  }
}

/** Store a user selection (or a PDF) on the host; requires a live connection. */
async function postCapture(payload) {
  if (transport.epoch === 0) throw fail('NO_HOST', 'the host plugin is not connected')
  return await apiFetch('/capture', { body: { clientId: transport.clientId, epoch: transport.epoch, ...payload }, timeoutMs: 60_000 })
}

/**
 * The host's proxy plan for the cookie jar `key`, for the patch's proxy channel: the agent's choice
 * for the jar or the proxy of the settings. It may hold the password of an http(s) proxy.
 */
async function fetchProxyPlan(key) {
  if (transport.epoch === 0) throw fail('NO_HOST', 'the host plugin is not connected')
  return await apiFetch('/proxy', { body: { clientId: transport.clientId, epoch: transport.epoch, ...(key ? { key } : {}) }, timeoutMs: 30_000 })
}

/** Put the tabs of the jar `key`, or of every jar, back on the proxy of the settings. */
async function forgetProxyChoice(key) {
  if (transport.epoch === 0) throw fail('NO_HOST', 'the host plugin is not connected')
  return await apiFetch('/proxy', { body: { clientId: transport.clientId, epoch: transport.epoch, ...(key ? { action: 'forget', key } : { action: 'forget-all' }) }, timeoutMs: 30_000 })
}

/** Status, set or clear of the proxy password in the DSH credential store; the answer never holds the password. */
async function proxyPassword(action, value) {
  if (transport.epoch === 0) throw fail('NO_HOST', 'the host plugin is not connected')
  return await apiFetch('/proxy-password', { body: { clientId: transport.clientId, epoch: transport.epoch, action, ...(value === undefined ? {} : { value }) }, timeoutMs: 30_000 })
}

async function fetchBlob(token, signal) {
  return await apiFetch('/blob', { query: { token, clientId: transport.clientId }, binary: true, signal, timeoutMs: 60_000 })
}

/** Bytes of file `file` of an upload the host opened, from `offset`. */
async function fetchUploadPiece(token, file, offset, length, signal) {
  return await apiFetch('/upload', { query: { token, clientId: transport.clientId, file, offset, length }, binary: true, signal, timeoutMs: 60_000 })
}

/** The next piece of a download the host writes to disk; resolves to the bytes written so far. */
async function postDownloadPiece(token, offset, bytes, signal) {
  const value = await apiFetch('/download', { query: { token, clientId: transport.clientId, offset }, bytes, signal, timeoutMs: 60_000 })
  return Number(value.written) || 0
}

function startTransport(ctx) {
  if (!transport.stopped) return noop
  const lifetime = new AbortController()
  transport.stopped = false
  transport.epoch = 0
  const { signal } = lifetime
  document.addEventListener('visibilitychange', nudgeTransport, { signal })
  window.addEventListener('focus', nudgeTransport, { signal })
  window.addEventListener('blur', nudgeTransport, { signal })
  let unsubscribe
  try {
    const mounted = ctx.sidebarRight && ctx.sidebarRight.mounted
    unsubscribe = mounted?.subscribe?.(nudgeTransport)
  } catch (_) { /* presence still travels with every poll */ }
  void transportLoop(signal)
  return () => {
    if (signal.aborted) return
    transport.stopped = true
    lifetime.abort()
    disconnect()
    transport.settingsKnown = false
    try { unsubscribe?.() } catch (_) { /* sidebar already gone */ }
  }
}
