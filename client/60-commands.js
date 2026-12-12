/* ------------------------------------------------------------------ */
/* Commands: one handler per host op. Values follow the formats the   */
/* host tools render. Guarded actions return {needsApproval} with a   */
/* token bound to the concrete target; the host asks the user and     */
/* re-sends the command with args.approved = token.                   */
/* ------------------------------------------------------------------ */

const RISKY_PATTERNS = new Map()

function riskyPattern(source) {
  let pattern = RISKY_PATTERNS.get(source)
  if (!pattern) {
    try {
      pattern = new RegExp(String(source || '(?!)'), 'iu')
    } catch (_) {
      pattern = /(?!)/
    }
    RISKY_PATTERNS.set(source, pattern)
  }
  return pattern
}

function describeMeta(meta) {
  const role = (meta && (meta.role || meta.tag)) || 'element'
  const name = clip(String((meta && (meta.name || meta.text)) || '').replace(/\s+/g, ' ').trim(), 80)
  return name ? `${role} "${name}"` : role
}

const VERBS = { click: 'click', press: 'press a key on', select: 'select in', type: 'type into', fill: 'fill', drag: 'drag' }

/** Why one target needs the user's approval, mirroring the host's riskOf. */
function riskFor(guard, action, meta) {
  if (!guard || !meta) return undefined
  const typing = action === 'type' || action === 'fill'
  const target = describeMeta(meta)
  if (typing && meta.password) {
    if (guard.passwords === 'never') return { refused: true, reason: `typing into password fields is disabled (${target})`, setting: 'passwordFields' }
    if (guard.passwords === 'ask') return { reason: `enter text into the password field ${target}`, setting: 'passwordFields' }
  }
  if (typing && meta.card && guard.actions !== 'never') return { reason: `enter payment card data into ${target}`, setting: 'confirmActions' }
  if (typing && meta.foreignFrame && guard.actions !== 'never') {
    return {
      reason: meta.frameField
        ? `enter text into ${target} inside a frame from ${meta.foreignFrame} (it may be a login or payment form)`
        : `enter text into a frame from ${meta.foreignFrame}, whose fields cannot be inspected (it may be a login or payment form)`,
      setting: 'confirmActions',
    }
  }
  if (guard.actions === 'always' && VERBS[action]) return { reason: `${VERBS[action]} ${target}`, setting: 'confirmActions' }
  if (guard.actions === 'risky' && (action === 'click' || action === 'press')) {
    const label = [meta.name, meta.text, action === 'press' ? meta.submitLabel : ''].filter(Boolean).join(' ')
    if (label && riskyPattern(guard.pattern).test(label)) return { reason: `a possibly irreversible action: ${VERBS[action]} ${target}`, setting: 'confirmActions' }
  }
  return undefined
}

/** Combine risks of several targets into one approval bound to all of them. */
function approvalFor(c, tab, action, metas) {
  const risks = metas.map(meta => riskFor(c.guard, action, meta)).filter(Boolean)
  if (risks.length === 0) return undefined
  const host = hostOf(tab.state.url) || 'the page'
  const refused = risks.find(risk => risk.refused)
  if (refused) return { needsApproval: { reason: `${refused.reason} on ${host}`, refused: true, setting: refused.setting } }
  const reason = `${risks.map(risk => risk.reason).join('; ')} on ${host}`
  const token = fingerprint(`${c.session.id}|${action}|${tab.state.url}|${risks.map(risk => risk.reason).join('|')}`)
  if (c.args.approved === token) return undefined
  return { needsApproval: { reason, token, setting: risks[0].setting } }
}

/**
 * Page scripts and storage values under allowEvaluate "ask": asked unless the tab's site matches
 * evaluateHosts. The token binds the approval to this page and this exact script.
 */
function scriptApproval(c, tab, what, detail) {
  const policy = c.args.scripts
  if (!policy || policy.ask !== true) return undefined
  const url = tab.state.url
  const hosts = Array.isArray(policy.hosts) ? policy.hosts : []
  if (isWebUrl(url)) {
    const parsed = new URL(url)
    if (hosts.some(pattern => matchHostPattern(pattern, parsed))) return undefined
  }
  const token = fingerprint(`${c.session.id}|script|${what}|${url}|${detail}`)
  if (c.args.approved === token) return undefined
  return { needsApproval: { reason: `${what} on ${hostOf(url) || 'the page'}: ${clip(String(detail).replace(/\s+/g, ' ').trim(), 300)}`, token, setting: 'evaluateHosts' } }
}

/** The largest maxDownloadBytes the host allows. */
const DOWNLOAD_MAX_BYTES = 100 * 1024 ** 3
/** One piece of a download may wait this long for a slow server. */
const DOWNLOAD_PIECE_MS = 120_000
/** An upload comes from the host this much per request, and goes into the page this much per call. */
const UPLOAD_RANGE = 8 * 1024 * 1024
const UPLOAD_PIECE = 1536 * 1024
/** Chromium keeps the files of a partition that is not saved to disk, as DSH tabs are, in memory: 2 GB in all. */
const TAB_FILE_MEMORY = 2 * 1024 ** 3

const MAX_MOCKS = 30

/** Emulation settings from the host, checked again: the DevTools commands carry them into the page. */
function environmentInput(raw) {
  const out = {}
  const pick = (key, values) => { if (values.includes(raw[key])) out[key] = raw[key] }
  pick('colorScheme', ['light', 'dark'])
  pick('reducedMotion', ['reduce', 'no-preference'])
  pick('forcedColors', ['active', 'none'])
  pick('contrast', ['more', 'less', 'no-preference'])
  pick('media', ['screen', 'print'])
  if (typeof raw.timezone === 'string' && /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(raw.timezone)) out.timezone = raw.timezone
  if (typeof raw.locale === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(raw.locale)) out.locale = raw.locale
  const geo = raw.geolocation
  if (geo && Number.isFinite(geo.latitude) && Math.abs(geo.latitude) <= 90 && Number.isFinite(geo.longitude) && Math.abs(geo.longitude) <= 180) {
    out.geolocation = { latitude: geo.latitude, longitude: geo.longitude, accuracy: Number.isFinite(geo.accuracy) && geo.accuracy >= 0 && geo.accuracy <= 100_000 ? geo.accuracy : 50 }
  }
  if (Number.isFinite(raw.deviceScaleFactor) && raw.deviceScaleFactor >= 0.5 && raw.deviceScaleFactor <= 4) out.deviceScaleFactor = raw.deviceScaleFactor
  if (Number.isFinite(raw.cpuThrottling) && raw.cpuThrottling >= 1 && raw.cpuThrottling <= 20) out.cpuThrottling = raw.cpuThrottling
  const network = raw.network
  if (network && (Object.hasOwn(NETWORK_PRESETS, network.preset) || network.preset === 'none')) {
    out.network = { preset: network.preset }
  } else if (network && network.preset === 'custom') {
    const whole = (value, max) => (Number.isInteger(value) && value >= 0 && value <= max ? value : undefined)
    out.network = { preset: 'custom', latencyMs: whole(network.latencyMs, 60_000), downloadKbps: whole(network.downloadKbps, 1_000_000), uploadKbps: whole(network.uploadKbps, 1_000_000) }
  }
  const permissions = raw.permissions
  if (permissions && typeof permissions === 'object') {
    const states = {}
    for (const key of ['notifications', 'camera', 'microphone', 'clipboard']) {
      if (['granted', 'denied', 'prompt', 'none'].includes(permissions[key])) states[key] = permissions[key]
    }
    if (Object.keys(states).length > 0) out.permissions = states
  }
  if (typeof raw.clipboard === 'string' && raw.clipboard.length <= 10_000) out.clipboard = raw.clipboard
  return out
}

/** The environment after one browser_emulate call: cleared keys go, given keys replace, "off" values clear. */
function nextEnvironment(current, changes, clear) {
  const next = { ...current }
  for (const key of Object.keys(ENVIRONMENT_GROUPS)) {
    if (clear.includes(key)) delete next[key]
    else if (key === 'permissions' && changes.permissions) {
      // one permission at a time: the others keep their answer, "none" gives one back to the browser
      const merged = { ...(next.permissions || {}), ...changes.permissions }
      for (const name of Object.keys(merged)) if (merged[name] === 'none') delete merged[name]
      if (Object.keys(merged).length > 0) next.permissions = merged
      else delete next.permissions
    } else if (changes[key] !== undefined) next[key] = changes[key]
  }
  if (next.network && next.network.preset === 'none') delete next.network
  if (next.cpuThrottling === 1) delete next.cpuThrottling
  return next
}

/** Commands after which a recording trace keeps a picture of the page. */
const TRACE_SHOT_OPS = new Set(['open', 'history', 'reload', 'tabs', 'wait', 'click', 'clickXY', 'hover', 'type', 'fillForm', 'select', 'press', 'scroll', 'swipe', 'drag', 'upload', 'dialog', 'evaluate', 'emulate', 'mock', 'websocket', 'storage', 'takeover'])
const TRACE_READ_ACTIONS = new Set(['list', 'get', 'status', 'messages'])
const TRACE_CHUNK = 768 * 1024

function tracesShot(op, args) {
  return TRACE_SHOT_OPS.has(op) && !TRACE_READ_ACTIONS.has(args.action)
}

/** A small JPEG of a tab for the trace, or undefined when no frame can be taken quickly. */
async function traceShot(session, tabId) {
  try {
    const tab = session.resolveTab(tabId)
    if (!tab.element || !tab.ready) return undefined
    const image = await withTimeout(tab.captureFrame(), 2500, 'NOT_VISIBLE', 'no frame')
    const frame = cropImage(image, 0, 0, image.naturalWidth || image.width, image.naturalHeight || image.height)
    return canvasBase64(fitCanvas(frame, 800).canvas, 'image/jpeg', 0.6)
  } catch (_) {
    return undefined
  }
}

function mockSummary(rule) {
  const delay = rule.delayMs ? ` after ${rule.delayMs} ms` : ''
  if (rule.socket) {
    const socket = rule.socket
    if (socket.refuse) return `WebSocket ${rule.url} → refused${delay}`
    const count = (list, one, many) => (Array.isArray(list) && list.length ? [`${list.length} ${list.length === 1 ? one : many}`] : [])
    const parts = [...count(socket.greeting, 'greeting', 'greetings'), ...count(socket.replies, 'reply rule', 'reply rules'), ...(socket.echo ? ['echo'] : []), ...(Number.isInteger(socket.closeAfterMs) ? [`closes after ${socket.closeAfterMs} ms${socket.closeCode ? ` with ${socket.closeCode}` : ''}`] : [])]
    return `WebSocket ${rule.url} → answered in the page${parts.length ? ` (${parts.join(', ')})` : ''}${delay ? `, opens${delay}` : ''}`
  }
  const target = `${rule.method || 'any method'} ${rule.url}${Array.isArray(rule.types) ? ` (${rule.types.join(', ')})` : ''}`
  if (rule.block) return `${target} → blocked${delay}`
  const body = String(rule.body ?? '')
  const bytes = rule.base64 ? Math.floor(body.length * 3 / 4) - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0) : new TextEncoder().encode(body).length
  return `${target} → ${rule.status || 200}${rule.contentType ? ` ${rule.contentType}` : ''} (${bytes} bytes)${delay}`
}

function publicMock(rule) {
  return {
    id: rule.id,
    summary: mockSummary(rule),
    hits: rule.hits,
    ...(Number.isFinite(rule.left) ? { left: rule.left } : {}),
  }
}

/** What the installed DSH patch lets the plugin do beyond the stock webview. */
function patchCapabilities() {
  const bridge = desktopBridge()
  const has = name => Boolean(bridge && typeof bridge[name] === 'function')
  const level = patchLevel()
  return {
    frameInput: has('input'), profiler: has('profile'), focus: has('focus'), emulation: has('emulate'), touchDevice: has('emulate') && has('early'), early: has('early'),
    level, drag: has('drag'), coverage: has('profile') && level >= 2, clientHints: has('emulate') && level >= 2, closedShadow: has('early') && level >= 2, earlySockets: has('early') && level >= 2,
    cookies: has('cookies'), jarCookies: has('cookies') && settings().httpOnlyCookies === true,
    network: has('network'), fullNetwork: has('network') && settings().fullNetwork === true,
    fetch: has('fetch'), fullMocks: has('fetch') && settings().fullMocks === true,
    frames: has('frames'), crossSiteFrames: has('frames') && settings().crossSiteFrames === true,
    memory: has('profile') && level >= 2, memoryProfiling: has('profile') && level >= 2 && settings().memoryProfiling === true,
    proxy: has('proxy'),
    current: ['input', 'profile', 'focus', 'emulate', 'early', 'drag', 'cookies', 'network', 'fetch', 'frames', 'proxy'].every(has),
  }
}

/** Chromium's resource types as the type filter of browser_network_requests names them. */
const NETWORK_KINDS = Object.freeze({
  Document: 'document', Stylesheet: 'stylesheet', Image: 'image', Media: 'media', Font: 'font', Script: 'script', TextTrack: 'texttrack',
  XHR: 'xhr', Fetch: 'fetch', Prefetch: 'prefetch', EventSource: 'eventsource', WebSocket: 'websocket', Manifest: 'manifest',
  SignedExchange: 'signedexchange', Ping: 'ping', CSPViolationReport: 'csp-report', Preflight: 'preflight', FedCM: 'fedcm', Other: 'other',
})
const TEXT_MIME = /^(?:text\/|application\/(?:[\w.-]+\+)?(?:json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql)|image\/svg\+xml)/i
/** Requests whose response body the list shows; documents, scripts and styles only one by one. */
const LISTED_BODIES = new Set(['fetch', 'xhr', 'eventsource', 'preflight', 'other'])
const BODY_WINDOW = 20_000

function networkTypeMatches(entry, type) {
  if (!type || type === 'all') return true
  if (type === 'other') return !['fetch', 'xhr', 'document', 'script', 'stylesheet', 'image', 'font', 'websocket'].includes(entry.type)
  if (type === 'stylesheet') return entry.type === 'stylesheet' || /\.css(\?|$)/.test(entry.url)
  if (type === 'font') return entry.type === 'font' || /\.(woff2?|ttf|otf|eot)(\?|$)/.test(entry.url)
  return entry.type === type
}

/** Masking for what the network log returns: secret header and field names, tokens in addresses and what was typed into the page. */
function networkMask(typed) {
  const kit = secretKit()
  const headers = (map) => {
    if (!map || typeof map !== 'object') return undefined
    const out = {}
    for (const [name, value] of Object.entries(map)) out[name] = kit.secretField(name) ? kit.MASK : kit.withoutTyped(String(value), typed)
    return out
  }
  return {
    url: url => kit.maskUrl(String(url || ''), typed),
    text: (text, max) => kit.maskText(text, typed, max),
    headers,
  }
}

/** One entry of the patch's network log as browser_network_requests lists it. */
function logEntryOf(item, mask, withHeaders) {
  const type = NETWORK_KINDS[item.type] || 'other'
  const failed = typeof item.error === 'string'
  const error = failed ? [item.error, item.cors ? `CORS ${item.cors}` : '', item.blocked ? `blocked: ${item.blocked}` : '', item.canceled ? 'canceled' : ''].filter(Boolean).join(', ') : undefined
  const reqHeaders = withHeaders ? mask.headers(item.requestHeaders) : undefined
  const resHeaders = withHeaders ? mask.headers(item.responseHeaders) : undefined
  return {
    id: item.seq,
    method: item.method,
    url: clip(mask.url(item.url), 4096),
    type,
    ...(Number.isInteger(item.status) ? { status: item.status } : {}),
    ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
    ...(typeof item.size === 'number' && item.size > 0 ? { size: item.size } : {}),
    ...(error ? { error } : {}),
    ...(typeof item.redirectedTo === 'string' ? { redirect: clip(mask.url(item.redirectedTo), 4096) } : {}),
    ...(item.from ? { frame: item.from } : {}),
    ...(item.fromCache ? { cache: true } : {}),
    ...(item.fromServiceWorker ? { serviceWorker: true } : {}),
    ...(typeof item.mocked === 'string' ? { mocked: clip(item.mocked, 20) } : {}),
    ...(item.done === false && !failed && type !== 'websocket' ? { pending: true } : {}),
    ...(type === 'websocket' ? { frames: { sent: item.sent || 0, received: item.received || 0 } } : {}),
    ...(reqHeaders && Object.keys(reqHeaders).length ? { reqHeaders } : {}),
    ...(resHeaders && Object.keys(resHeaders).length ? { resHeaders } : {}),
    at: Number(item.start) || 0,
  }
}

/** A body of a logged request, masked: text up to `max` characters, or what kind of binary it is. */
async function logBody(tab, item, part, mask, max) {
  const answer = await tab.networkRequest({ action: 'body', seq: item.seq, part })
  const raw = answer && typeof answer.body === 'string' ? answer.body : ''
  if (answer && answer.base64Encoded === true) return { binary: true, bytes: Math.floor(raw.length * 3 / 4), truncated: answer.truncated === true }
  const text = mask.text(raw, max)
  return { text, truncated: answer.truncated === true || raw.length > max }
}

/** browser_network_requests with the setting fullNetwork: the patch's log of every request of the tab and of its frames of other sites, with the page's mocks and sockets. */
async function fullNetwork(c, tab) {
  const args = c.args
  const capture = settings().networkCapture
  const lease = tab.lease
  const [log, typed] = await Promise.all([tab.networkLog(), tab.rememberTypedSecrets()])
  const mask = networkMask(typed)
  const cleared = tab.networkCleared && tab.networkCleared.lease === lease ? tab.networkCleared.seq : 0
  const items = (Array.isArray(log.entries) ? log.entries : []).filter(item => item && item.seq > cleared)
  const scope = `the network log of the DSH patch (setting fullNetwork) keeps the last 1000 requests of the tab and of its frames of other sites and workers${log.dropped ? `; ${log.dropped} older ones are gone` : ''}${log.restarted ? '; it had to start again, so earlier requests are gone' : ''}`
  const hidden = 'Cookie, Set-Cookie and Authorization values never show; secret fields, tokens in addresses and what was typed into password fields show as ••••.'

  if (args.id !== undefined) {
    const item = items.find(entry => entry.seq === args.id)
    if (!item) throw fail('NOT_FOUND', `request ${args.id} is not in the log: ${scope}. List the requests with browser_network_requests and use an id it shows.`)
    const entry = logEntryOf(item, mask, log.headers === true)
    const initiator = item.initiator && typeof item.initiator === 'object' ? { type: item.initiator.type, ...(item.initiator.url ? { url: clip(mask.url(item.initiator.url), 2048) } : {}), ...(item.initiator.line ? { line: item.initiator.line } : {}) } : undefined
    const request = {
      ...entry,
      at: new Date(entry.at).toISOString(),
      ...(item.statusText ? { statusText: item.statusText } : {}),
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      ...(item.protocol ? { protocol: item.protocol } : {}),
      ...(item.remote ? { remote: item.remote } : {}),
      ...(initiator ? { initiator } : {}),
    }
    const notes = []
    if (log.bodies === true) {
      if (item.hasPostData) request.requestBody = await logBody(tab, item, 'request', mask, BODY_WINDOW).catch(error => ({ error: errorMessage(error) }))
      const bodiless = entry.redirect !== undefined || entry.error !== undefined || entry.type === 'websocket' || entry.pending || entry.status === 204 || entry.status === 304
      if (!bodiless) {
        const offset = Math.max(0, Number(args.offset) || 0)
        const body = await logBody(tab, item, 'response', mask, 2_000_000).catch(error => ({ error: errorMessage(error) }))
        if (typeof body.text === 'string') {
          request.responseBody = { text: body.text.slice(offset, offset + BODY_WINDOW), offset, length: body.text.length, ...(offset + BODY_WINDOW < body.text.length ? { next: offset + BODY_WINDOW } : {}), ...(body.truncated ? { truncated: true } : {}) }
        } else request.responseBody = body
      }
    } else notes.push(capture === 'off' ? 'Headers and bodies need the setting networkCapture: headers or bodies.' : 'Bodies need the setting networkCapture: bodies.')
    return { ...pageOf(tab), request, note: [`From ${scope}.`, hidden, ...notes].join(' ') }
  }

  const page = await tab.call('network', { pageOnly: true, limit: 1000, clear: args.clear === true, includeHeaders: args.includeHeaders === true, includeBodies: args.includeBodies === true }).catch(() => undefined)
  const pageEntries = page && Array.isArray(page.entries) ? page.entries : []
  const sockets = pageEntries.filter(entry => entry.type === 'websocket')
  const entries = items
    .map(item => logEntryOf(item, mask, args.includeHeaders === true && log.headers === true))
    .filter(entry => entry.type !== 'websocket' || entry.frame || !sockets.some(socket => socket.url === entry.url && Math.abs((socket.at || 0) - entry.at) < 3000))
  for (const entry of pageEntries) entries.push({ ...entry, url: clip(mask.url(entry.url), 4096) })
  let list = entries.map((entry, index) => ({ entry, index })).sort((a, b) => (a.entry.at - b.entry.at) || (a.index - b.index)).map(pair => pair.entry)
  if (args.filter) list = list.filter(entry => entry.url.includes(args.filter))
  if (args.failedOnly === true) list = list.filter(entry => entry.error || (entry.status && entry.status >= 400))
  list = list.filter(entry => networkTypeMatches(entry, args.type))
  const total = list.length
  const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 1000)
  const shown = list.slice(-limit)
  if (args.includeBodies === true && log.bodies === true) {
    const byId = new Map(items.map(item => [item.seq, item]))
    const wanted = shown.filter(entry => entry.id !== undefined).slice(-20)
    await Promise.all(wanted.map(async (entry) => {
      const item = byId.get(entry.id)
      if (item.hasPostData) {
        const sent = await logBody(tab, item, 'request', mask, 4000).catch(() => undefined)
        if (sent && typeof sent.text === 'string') entry.reqBody = sent.text
      }
      if (!LISTED_BODIES.has(entry.type) || entry.redirect !== undefined || entry.error !== undefined || entry.pending || !TEXT_MIME.test(item.mimeType || '')) return
      const got = await logBody(tab, item, 'response', mask, 4000).catch(() => undefined)
      if (got && typeof got.text === 'string') entry.body = got.text
    }))
  }
  for (const entry of shown) delete entry.at
  if (args.clear === true) tab.networkCleared = { lease, seq: Number(log.last) || 0 }
  const kinds = capture === 'off' ? 'no headers or bodies (setting networkCapture: off)' : capture === 'headers' ? 'headers, no bodies (setting networkCapture: headers)' : 'headers and bodies (setting networkCapture: bodies); the list shows the bodies of fetch/XHR calls'
  return {
    ...pageOf(tab),
    entries: shown,
    total,
    capture: capture === 'bodies' ? 'headers and bodies' : capture,
    note: `Every request: ${scope}. Capture: ${kinds}; browser_network_requests with id shows one request in full, its headers and bodies of any type. [mock id] marks what browser_mock answered: requests its rules without types answered inside the page come from the page, as do the page's WebSocket messages. ${hidden}`,
  }
}

/** browser_storage on the tab's cookie jar: the cookies the page gets, HttpOnly ones included, with their attributes. */
async function jarStorage(c, tab, action) {
  const origin = new URL(tab.state.url).origin
  const read = async url => (await tab.jarCookies({ action: 'get', urls: [url] })).cookies || []
  const shown = (item, value) => ({ name: clip(item.name, 200), ...(value === undefined ? {} : { value }), size: String(item.value).length, ...jarCookieAttributes(item) })
  if (action === 'list') {
    const cookies = await read(jarAddress(tab.state.url))
    const areas = c.args.area ? {} : ((await tab.call('storage', { action: 'list', origin: scriptOrigin(tab) }, { timeoutMs: 10_000 })).areas || {})
    areas.cookies = { count: cookies.length, items: cookies.slice(0, 200).map(item => shown(item)) }
    return { ...pageOf(tab), origin, areas, jar: true }
  }
  const name = c.args.name === undefined ? undefined : String(c.args.name)
  if (action === 'get') {
    const items = (await read(jarAddress(tab.state.url))).filter(item => name === undefined || item.name === name)
    let budget = 60_000
    return {
      ...pageOf(tab),
      origin,
      area: 'cookies',
      total: items.length,
      jar: true,
      items: items.slice(0, 200).map((item) => {
        const value = clip(String(item.value), Math.max(200, Math.min(20_000, budget)))
        budget -= value.length
        return shown(item, value)
      }),
    }
  }
  if (!name) throw fail('INVALID_ARGS', `${action} needs name`)
  if (!JAR_COOKIE_NAME.test(name)) throw fail('INVALID_ARGS', 'a cookie name is printable ASCII without spaces, ";" and "="')
  const cookie = c.args.cookie && typeof c.args.cookie === 'object' ? c.args.cookie : {}
  const path = typeof cookie.path === 'string' && cookie.path.startsWith('/') && !JAR_COOKIE_TEXT.test(cookie.path) ? cookie.path : '/'
  const domain = typeof cookie.domain === 'string' ? cookie.domain.trim().toLowerCase().replace(/^\./, '') : ''
  if (domain && !JAR_COOKIE_HOST.test(domain)) throw fail('INVALID_ARGS', `not a cookie domain: ${clip(domain, 253)}`)
  const url = new URL(path, origin).href
  if (action === 'delete') {
    await tab.jarCookies({ action: 'remove', cookies: [{ url, name }] })
    const left = (await read(url)).filter(item => item.name === name)
    const note = left.length ? `a cookie of this name is still there for ${clip(String(left[0].domain), 253)}${clip(String(left[0].path), 200)}; pass the cookie.path or cookie.domain of that one` : undefined
    return { ...pageOf(tab), origin, area: 'cookies', name, action, jar: true, ok: left.length === 0, ...(note ? { note } : {}) }
  }
  const value = String(c.args.value ?? '')
  if (value.length > 16_384 || JAR_COOKIE_TEXT.test(value)) throw fail('INVALID_ARGS', 'a cookie value is at most 16384 characters, without control characters or semicolons; encode it first (for example with encodeURIComponent)')
  const sameSite = cookie.sameSite === 'strict' ? 'strict' : cookie.sameSite === 'none' ? 'no_restriction' : cookie.sameSite === 'lax' ? 'lax' : undefined
  const done = await tab.jarCookies({
    action: 'set',
    cookies: [{
      url,
      name,
      value,
      path,
      ...(domain ? { domain: `.${domain}` } : {}),
      secure: cookie.secure === true || cookie.sameSite === 'none',
      httpOnly: cookie.httpOnly === true,
      ...(Number.isFinite(cookie.maxAgeSeconds) ? { expirationDate: Math.round(Date.now() / 1000) + Math.max(0, Math.round(cookie.maxAgeSeconds)) } : {}),
      ...(sameSite ? { sameSite } : {}),
    }],
  })
  const ok = done.set === 1
  const reason = !ok && Array.isArray(done.failed) && done.failed[0] ? clip(String(done.failed[0].error), 200) : 'no reason given'
  return { ...pageOf(tab), origin, area: 'cookies', name, action, jar: true, ok, ...(ok ? {} : { note: `the browser refused the cookie (${reason}): Secure and SameSite=None cookies need https, and the domain must be the page host or a parent of it` }) }
}
