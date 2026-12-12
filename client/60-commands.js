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

/** The origin a script was approved for; scripts check it in the page right before they run. */
function scriptOrigin(tab) {
  try {
    const origin = new URL(tab.state.url).origin
    return origin === 'null' ? '' : origin
  } catch (_) {
    return ''
  }
}

function pageOf(tab) {
  const state = tab.state
  return { tabId: tab.handle, url: state.url, title: state.title }
}

/** Page fields only when the agent may see that site. */
function safePageOf(tab, policy) {
  const page = pageOf(tab)
  if (isWebUrl(page.url) && !agentDecision(page.url, policy).allowed) return { tabId: page.tabId, url: '', title: '' }
  return page
}

function targetArgs(args) {
  const out = {}
  if (typeof args.ref === 'string' && args.ref !== '') out.ref = args.ref
  if (typeof args.selector === 'string' && args.selector !== '') out.selector = args.selector
  return out
}

const ACTIVITY_KINDS = {
  open: 'open', tabs: 'open', history: 'open', reload: 'open',
  click: 'click', clickXY: 'click', hover: 'hover',
  type: 'type', fillForm: 'form', select: 'form', press: 'key',
  snapshot: 'read', content: 'read', find: 'read', bbox: 'read', inspect: 'read', console: 'console', network: 'network', performance: 'profile', profile: 'profile', expect: 'read', audit: 'audit',
  screenshot: 'screenshot', pdf: 'pdf', visual: 'visual', wait: 'wait', scroll: 'scroll', drag: 'drag', swipe: 'scroll',
  upload: 'upload', download: 'download', storage: 'storage', stateCollect: 'storage', stateApply: 'storage', mock: 'mock', websocket: 'network', evaluate: 'script',
  emulate: 'emulate', highlight: 'highlight', dialog: 'dialog', trace: 'trace',
}

function targetLabel(value) {
  if (!value) return ''
  return currentLocale() === 'ru' ? `«${value}»` : `“${value}”`
}

/** What the agent is doing for the indicator; `tense: 'did'` gives the past form shown between commands. */
function activityLabel(op, args, tense = 'act') {
  const target = clip(args.element || args.key || (args.url ? hostOf(args.url) : '') || args.ref || args.selector || '', 60)
  return t(`${tense}.${ACTIVITY_KINDS[op] || 'other'}`, { target: targetLabel(target) }).trimEnd()
}

/** The short label next to the agent's pointer: the action and the element's own name. */
function cursorLabel(kind, prepared, args) {
  const meta = (prepared && prepared.meta) || {}
  const name = clip(String(meta.name || meta.text || args.element || args.name || (prepared && prepared.description) || '').replace(/\s+/g, ' ').trim(), 48)
  return t(`cursor.${kind}`, { target: targetLabel(name) }).trimEnd()
}

/** Whether the pointer is worth an extra page round trip. */
function wantsCursor(tab) {
  return settings().showAgentCursor && !tab.state.paused && tab.isPresented()
}

/** The user paused the agent in this tab or is doing a step the agent handed them. */
function userHasTab(tab) {
  return tab.state.paused || Boolean(tab.state.takeover)
}

/** Options of the commands that only read the page. */
const READS = { allowPaused: true }

/**
 * Run fn on the command's tab with the paused/policy checks and the activity indicator. Reading
 * commands pass allowPaused: while the user has the tab they run quietly, without the indicator,
 * the agent's turn or a lock, so they never get in the user's way.
 */
async function onTab(c, fn, options = {}) {
  const tab = c.session.resolveTab(c.args.tabId)
  if (tab.state.paused && !options.allowPaused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
  if (options.checkPolicy !== false) assertAgentAllowed(tab.state.url, c.policy)
  c.session.activeId = tab.id
  if (!options.allowPaused) tab.lastActionAt = Date.now()
  if (userHasTab(tab) && options.allowPaused) return await fn(tab)
  const end = tab.beginActivity(activityLabel(c.command.op, c.args), activityLabel(c.command.op, c.args, 'did'), c.command.id)
  try {
    if (!tab.state.paused) await tab.emulateFocus(true)
    return await fn(tab)
  } finally {
    end()
  }
}

/** Whether the tab's partition may page files out to disk (a `persist:` one) instead of holding them in memory. */
function keepsFilesOnDisk(tab) {
  let partition = ''
  try { partition = (tab.element && tab.element.getAttribute('partition')) || '' } catch (_) { partition = '' }
  return partition.startsWith('persist:')
}

function sizeLabel(bytes) {
  const round = value => String(Math.round(value * 10) / 10)
  if (bytes >= 1024 ** 3) return `${round(bytes / 1024 ** 3)} ${t('settings.unit.gb')}`
  if (bytes >= 1024 * 1024) return `${round(bytes / 1048576)} ${t('settings.unit.mb')}`
  return `${Math.ceil(bytes / 1024)} ${t('settings.unit.kb')}`
}

/** Show in the tab's activity line how much of a file has moved, at most twice a second. */
function transferProgress(tab, total) {
  const activity = tab.state.activity
  if (!activity) return noop
  let shown = 0
  return (done) => {
    const current = tab.state.activity
    if (!current || current.token !== activity.token || Date.now() - shown < 500) return
    shown = Date.now()
    tab.store.patch({ activity: { ...current, label: `${activity.label} · ${sizeLabel(done)}${total > 0 ? ` / ${sizeLabel(total)}` : ''}` } })
  }
}

/** Move a prepared download from the page to the host, a piece at a time; the host writes it to disk. */
async function pullDownload(c, tab, id) {
  const token = String(c.args.token || '')
  const progress = transferProgress(tab, Number(c.args.size) || 0)
  let offset = 0
  try {
    for (;;) {
      if (c.signal && c.signal.aborted) throw fail('CANCELLED', 'the download was cancelled')
      const part = await tab.call('downloadChunk', { id, offset }, { timeoutMs: DOWNLOAD_PIECE_MS })
      const bytes = typeof part.base64 === 'string' && part.base64 !== '' ? bytesFromBase64(part.base64) : new Uint8Array(0)
      if (bytes.length > 0) await postDownloadPiece(token, offset, bytes, c.signal)
      offset += bytes.length
      progress(offset)
      if (part.done === true) break
    }
  } finally {
    tab.call('downloadDrop', { id }, { timeoutMs: 5000 }).catch(noop)
  }
  return { ...pageOf(tab), bytes: offset }
}

/** Console messages that arrived at or after `since` (ms) and match the wait's console condition. */
function consoleSince(tab, since, args) {
  const search = typeof args.consoleText === 'string' ? args.consoleText.toLowerCase() : ''
  for (let index = tab.console.length - 1; index >= 0; index -= 1) {
    const entry = tab.console[index]
    if (entry.at < since) break
    if (search ? entry.text.toLowerCase().includes(search) : entry.level === 'error') return entry
  }
  return undefined
}

/** The consoleErrors assertion: errors in the tab's console buffer, none by default. */
function consoleCheck(tab, check) {
  const search = typeof check.contains === 'string' ? check.contains.toLowerCase() : ''
  const errors = tab.console.filter(entry => entry.level === 'error' && (!search || entry.text.toLowerCase().includes(search)))
  const count = errors.reduce((sum, entry) => sum + (entry.count || 1), 0)
  const exact = check.equals !== undefined && check.equals !== '' ? Number(check.equals) : undefined
  const bounded = exact !== undefined || check.min !== undefined || check.max !== undefined
  const low = check.min !== undefined ? Number(check.min) : exact !== undefined ? exact : 0
  const high = check.max !== undefined ? Number(check.max) : exact !== undefined ? exact : bounded ? Infinity : 0
  const expected = !bounded ? 'none' : low === high ? `= ${low}` : high === Infinity ? `≥ ${low}` : `between ${low} and ${high}`
  const inRange = count >= low && count <= high
  return {
    what: 'consoleErrors',
    passed: check.not === true ? !inRange : inRange,
    actual: count,
    expected: check.not === true ? `not ${expected}` : expected,
    ...(errors.length ? { sample: errors.slice(-3).map(entry => clip(entry.text, 200)) } : {}),
  }
}

function raceNavigation(promise, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish({ ok: true, timedOut: true }), timeoutMs)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    const finish = (value) => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    Promise.resolve(promise).then(finish, error => finish({ ok: false, description: errorMessage(error) }))
  })
}

function commandBudget(c, reserveMs = 3000) {
  const total = Number(c.command.timeoutMs) || 30_000
  return Math.max(2000, total - reserveMs)
}

/**
 * Wait for a navigation the command started (navigation number `since` was current before it).
 * A finished load also satisfies commit and domcontentloaded.
 */
async function waitNavigation(tab, waitUntil, c, navPromise, since) {
  const timeoutMs = commandBudget(c)
  if (waitUntil === 'commit' || waitUntil === 'domcontentloaded') {
    const kind = waitUntil === 'commit' ? 'commit' : 'domcontentloaded'
    const done = new AbortController()
    const forward = () => done.abort(abortReason(c.signal))
    if (c.signal) {
      if (c.signal.aborted) throw abortReason(c.signal)
      c.signal.addEventListener('abort', forward, { once: true })
    }
    try {
      return await Promise.race([
        tab.waitFor(kind, timeoutMs, done.signal, { since, sameDocument: true }),
        Promise.resolve(navPromise).then(value => value || { ok: true }),
      ])
    } finally {
      if (c.signal) c.signal.removeEventListener('abort', forward)
      done.abort()
    }
  }
  return await raceNavigation(navPromise || Promise.resolve({ ok: true }), timeoutMs, c.signal)
}

function handlesOf(session) {
  return new Set([...session.tabs.values()].map(tab => tab.handle))
}

async function openedSince(session, before, tab, startedAt) {
  if (!tab.lastOpenRequest || tab.lastOpenRequest.at < startedAt) return undefined
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    for (const candidate of session.tabs.values()) if (!before.has(candidate.handle)) return candidate.handle
    await sleep(100)
  }
  return undefined
}

async function actionResult(tab, c, extra) {
  const state = tab.state
  const navigated = extra.beforeUrl !== undefined && state.url !== extra.beforeUrl
  const openedTab = extra.before ? await openedSince(c.session, extra.before, tab, extra.startedAt) : undefined
  let dialog
  if (!navigated) {
    try {
      const value = await tab.call('dialog', {}, { timeoutMs: 3000 })
      const last = Array.isArray(value.recent) ? value.recent[value.recent.length - 1] : undefined
      if (last && last.at >= extra.startedAt) dialog = { type: last.type, message: last.message, accepted: last.accepted }
    } catch (_) { /* the page may be navigating */ }
  }
  return {
    ...pageOf(tab),
    ...(extra.description ? { description: extra.description } : {}),
    ...(extra.method ? { method: extra.method } : {}),
    ...(navigated ? { navigated: true } : {}),
    ...(openedTab ? { openedTab } : {}),
    ...(dialog ? { dialog } : {}),
    ...(extra.fields || {}),
  }
}

/** The site of the cross-site frame an action targeted, for the result. */
function frameField(target) {
  return target && typeof target.foreignFrame === 'string' && target.foreignFrame !== '' ? { foreignFrame: target.foreignFrame } : {}
}

/** Whether a recording trace wants the Playwright locator of what each action targets. */
function locating(c) {
  return Boolean(c.session && c.session.trace)
}

/** The result with its target's locator; the host moves it into the trace step. */
function withLocator(value, locator) {
  return locator === undefined || locator === null ? value : { ...value, traceLocator: locator }
}

/** Locators of the targets a read looked at, worked out once it is done; undefined when there are none. */
async function locatorsOf(tab, c, targets) {
  if (!locating(c) || !targets.some(Boolean)) return undefined
  try {
    return (await tab.call('locateAll', { targets }, { timeoutMs: 5000 })).locators
  } catch (_) {
    return undefined
  }
}

const FRAME_HINT = 'Ask the user to do this step with browser_request_user_action. The frame input patch from the plugin README lets the agent reach such frames'

function frameUnreachable(what, site) {
  return fail('FRAME_UNREACHABLE', `${what} is inside a frame from ${site || 'another site'}, and DSH delivers input into frames of other sites (captchas, payment fields, embedded players) only with the frame input patch. ${FRAME_HINT}`)
}

/**
 * DevTools input when DSH carries the frame input patch: it reaches every document (frames of other
 * sites included) and runs while DSH is unfocused, occluded or minimized. Without the patch, real
 * mouse input is used when the tab is painted, DOM events otherwise. Input that reached any document
 * is never repeated: a second click undoes toggles and submits twice.
 */
async function clickAt(tab, point, options, c, label) {
  // offsetX/offsetY move the hit point away from the element center (canvas apps, large targets).
  const x = point.x + (Number(options.offsetX) || 0)
  const y = point.y + (Number(options.offsetY) || 0)
  const synthetic = () => tab.call('syntheticClick', {
    x,
    y,
    button: options.button || 'left',
    clickCount: options.clickCount || 1,
    modifiers: options.modifiers || [],
  })
  const what = point.description || 'the click target'
  const presented = tab.isPresented() || await tab.reveal(c.signal)
  if (presented) await tab.pointTo({ ...point, x, y }, { kind: 'click', label, signal: c.signal })
  // A real finger tap (isTrusted touch) for touch-handler-only mobile UIs; needs the frame input patch.
  if (options.touch) {
    await tab.tap(x, y, tab.safeInputScale(point.viewport.width), options.modifiers || [])
    return 'touch'
  }
  // The frame input patch delivers through DevTools: it reaches frames of other sites (reCAPTCHA,
  // and Turnstile hidden in a closed shadow root) and keeps working while DSH is unfocused,
  // occluded or minimized, so no painted tab is required. holdDurationMs rides along in options.
  if (tab.canFrameInput()) {
    await tab.frameClick(x, y, tab.safeInputScale(point.viewport.width), options)
    return 'devtools'
  }
  // Without the patch, real mouse input needs the tab painted; DOM events are the only fallback.
  if (presented) {
    const scale = tab.inputScale(point.viewport.width)
    await tab.call('probeArm', {}, { timeoutMs: 3000 })
    await tab.nativeClick(x, y, scale, options)
    await sleep(80, c.signal)
    let probe
    try {
      probe = await tab.call('probeRead', {}, { timeoutMs: 3000 })
    } catch (_) {
      return 'native'
    }
    if (!probe || probe.down || probe.up || probe.click) return 'native'
    if (probe.foreignFrame) throw frameUnreachable(what, point.foreignFrame)
    if (point.foreignFrame) return 'native-unverified'
    await synthetic()
    return 'synthetic-retry'
  }
  if (point.foreignFrame) throw frameUnreachable(what, point.foreignFrame)
  await synthetic()
  return 'synthetic'
}

/** `focus` is what focusTarget or active reported; keys for a frame of another site go through DevTools. */
async function pressKeyOn(tab, key, modifiers, c, focus) {
  const foreign = Boolean(focus && focus.foreignFrame)
  if (foreign && !tab.canFrameInput()) throw frameUnreachable('the keyboard focus', focus.foreignFrame)
  // DevTools keys reach the focused field (a cross-site frame's included) and work while DSH is
  // unfocused or minimized; the patch refuses them unless the page, not the DSH chat, holds focus.
  // While the user types in DSH the focus is theirs: a cross-site frame borrows it for the keys, and
  // so does any page under focus emulation, which does not notice the focus coming and going.
  if (tab.canFrameInput() && (foreign || (!userTypesInDsh() && (tab.hasGuestFocus() || tab.focusEmulated)))) {
    await tab.frameKey(key, modifiers, { borrow: foreign || tab.focusEmulated })
    return 'devtools'
  }
  let focused = false
  try { focused = document.hasFocus() } catch (_) { focused = false }
  if (focused && tab.isPresented()) {
    await tab.call('probeArm', {}, { timeoutMs: 3000 })
    await tab.nativeKey(key, modifiers)
    await sleep(60, c.signal)
    let probe
    try {
      probe = await tab.call('probeRead', {}, { timeoutMs: 3000 })
    } catch (_) {
      return 'native'
    }
    if (!probe || probe.key) return 'native'
    if (probe.foreignFrame) {
      if (!tab.canFrameInput()) throw frameUnreachable('the keyboard focus', '')
      await tab.frameKey(key, modifiers, { borrow: true })
      return 'devtools'
    }
    if (probe.blindFocus) return 'native-unverified'
    await tab.call('syntheticKey', { key, modifiers })
    return 'synthetic-retry'
  }
  await tab.call('syntheticKey', { key, modifiers })
  return 'synthetic'
}

const squashText = value => String(value == null ? '' : value).replace(/[\s\u00a0]+/g, ' ').trim()

async function typeInto(tab, target, text, append, slowly, c) {
  const before = (await tab.call('readValue', target)).value
  await tab.call('focusTarget', { ...target, caretEnd: true })
  // With the patch and the page focused (or under focus emulation, which lets the keys borrow the
  // focus), DevTools input types into same-origin fields too and keeps working while DSH is unfocused
  // or minimized; it falls back to DOM input if the focus slips away. While the user types in DSH
  // (the chat), the text goes in below without taking the focus.
  if (tab.canFrameInput() && !userTypesInDsh() && (tab.hasGuestFocus() || tab.focusEmulated)) {
    try {
      return await tab.holdKeyboard(async () => {
        if (!append && before !== '') {
          await tab.frameKey('a', [isMacPlatform() ? 'meta' : 'control'])
          if (text === '') await tab.frameKey('Backspace', [])
        }
        if (slowly) {
          for (const char of [...text]) {
            await tab.frameKey(char === '\n' ? 'Enter' : char, [])
            await sleep(30, c.signal)
          }
        } else if (text !== '') {
          await tab.frameText(text)
        }
        const after = (await tab.call('readValue', target)).value
        const expected = append ? before + text : text
        return { method: 'devtools', verified: squashText(after) === squashText(expected) }
      }, { borrow: tab.focusEmulated })
    } catch (error) {
      if (!(error instanceof ClientError) || error.code !== 'FOCUS_ELSEWHERE') throw error
      // the focus left the page between the check and the keys; fall back to DOM input below
    }
  }
  if (!append && before !== '') await tab.call('clearField', target)
  if (slowly) {
    let native = false
    try { native = document.hasFocus() && tab.isPresented() } catch (_) { native = false }
    const chars = [...text]
    for (let index = 0; index < chars.length; index += 1) {
      const key = chars[index] === '\n' ? 'Enter' : chars[index]
      if (native) {
        if (index === 0) await tab.call('probeArm', {}, { timeoutMs: 3000 })
        await tab.nativeKey(key, [])
        if (index === 0) {
          await sleep(40, c.signal)
          const probe = await tab.call('probeRead', {}, { timeoutMs: 3000 }).catch(() => null)
          if (probe && !probe.key) {
            native = false
            await tab.call('syntheticKey', { key, modifiers: [] })
          }
        }
      } else {
        await tab.call('syntheticKey', { key, modifiers: [] })
      }
      await sleep(30, c.signal)
    }
    const after = (await tab.call('readValue', target)).value
    const expected = append ? before + text : text
    return { method: native ? 'keys' : 'synthetic-keys', verified: squashText(after) === squashText(expected) }
  }
  let inserted = false
  try {
    await tab.insertText(text)
    inserted = true
  } catch (_) {
    inserted = false
  }
  const expected = append ? before + text : text
  if (inserted) {
    const after = (await tab.call('readValue', target)).value
    if (squashText(after) === squashText(expected)) return { method: 'insertText', verified: true }
    const unchanged = squashText(after) === squashText(append ? before : '')
    if (!unchanged) return { method: 'insertText', verified: false }
  }
  const result = await tab.call('setText', { ...target, text, append })
  return { method: result.method, verified: result.verified }
}

/**
 * Typing into a frame of another site goes to the field focused inside it, which neither refs nor
 * readValue reach; the agent clicks that field first, and checks the result on a screenshot.
 */
async function typeIntoFrame(tab, target, prepared, text, append, slowly, c) {
  const site = prepared.foreignFrame
  if (!tab.canFrameInput()) throw frameUnreachable(prepared.description, site)
  const focus = await tab.call('focusIn', target)
  if (!focus.focused) {
    throw fail('FOCUS_REQUIRED', `${prepared.description} is a frame from ${site}, and refs do not reach the fields inside it; click the field with browser_mouse_click_xy first, then type with this ref again`)
  }
  return await tab.holdKeyboard(async () => {
    if (!append) {
      await tab.frameKey('a', [isMacPlatform() ? 'meta' : 'control'])
      if (text === '') await tab.frameKey('Backspace', [])
    }
    if (slowly) {
      for (const char of [...text]) {
        await tab.frameKey(char === '\n' ? 'Enter' : char, [])
        await sleep(30, c.signal)
      }
    } else {
      await tab.frameText(text)
    }
    return { method: 'devtools' }
  }, { borrow: true })
}

/* ---------------- frames of other sites (frames channel of the patch) ---------------- */

/** Roles a frame read shows with interactiveOnly; iframe lines carry the frames nested in them. */
const FRAME_INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'gridcell', 'generic', 'iframe'])
/** Frames read per snapshot, and how deep frames of other sites inside them are followed. */
const FRAME_LIMIT = 10
const FRAME_LEVELS = 3

const isFrameRef = ref => typeof ref === 'string' && FRAME_REF.test(ref)
const quoteName = value => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const samePath = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index])
const sameSize = (viewport, layout) => Boolean(viewport && layout) && Math.abs(viewport.width - layout.width) <= 2 && Math.abs(viewport.height - layout.height) <= 2
const overlap = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) })

function frameSiteOf(url) {
  return isWebUrl(url) ? hostOf(url) : 'the page itself'
}

/** A frame's address the agent may see: a web page its site policy allows, or a document the page wrote itself. */
function frameAllowed(url, policy) {
  if (url === 'about:blank' || url === 'about:srcdoc') return { allowed: true }
  return isWebUrl(url) ? agentDecision(url, policy) : { allowed: false, reason: 'the frame holds no web page' }
}

/** The f<frame>e<element> ref of an element a frame read showed; the same frame and element path keep their ref. */
function frameRefFor(tab, key, entry) {
  let frame = tab.frameNumbers.get(key)
  if (!frame) {
    if (tab.frameNumbers.size >= 100) {
      tab.frameNumbers.clear()
      tab.frameRefs.clear()
    }
    tab.frameSeq += 1
    frame = { number: tab.frameSeq, elements: new Map() }
    tab.frameNumbers.set(key, frame)
  }
  const at = entry.node.join('.')
  let element = frame.elements.get(at)
  if (element === undefined) {
    element = frame.elements.size + 1
    frame.elements.set(at, element)
  }
  const ref = `f${frame.number}e${element}`
  tab.frameRefs.set(ref, entry)
  return ref
}

/**
 * Read one frame of another site through the patch and turn what it holds into snapshot lines, the
 * frames of other sites inside it too, FRAME_LEVELS deep. The patch runs only its own reading function
 * in the frame, which masks passwords, card numbers and one-time codes before anything leaves it.
 * The read must come from the frame the page shows (same window.frames path and viewport size) and
 * from a site the agent may open. Returns {lines, site} or {note} saying why there is nothing to show.
 */
async function readFrame(tab, c, frame, state) {
  state.frames += 1
  let answer
  try {
    answer = await tab.framesRequest({ action: 'read', path: frame.path, maxNodes: 1500, maxText: Math.max(100, Math.min(50_000, state.budget)) })
  } catch (error) {
    return { note: `its content could not be read (${clip(errorMessage(error), 200)})` }
  }
  const url = typeof answer.url === 'string' ? answer.url : ''
  const site = frameSiteOf(url)
  const decision = frameAllowed(url, c.policy)
  if (!decision.allowed) return { site, note: `its content is not shown: ${decision.reason}` }
  if (!sameSize(answer.viewport, frame.layout)) return { site, note: 'its content could not be matched to it; click inside it at points from a screenshot' }
  const flat = state.options.interactiveOnly
  const plain = flat || state.options.compact
  const out = []
  const names = []
  const add = (depth, text) => {
    const size = text.length + 2 * depth + 3
    if (size > state.budget) {
      state.truncated = true
      return false
    }
    state.budget -= size
    out.push([flat ? frame.depth : depth, text])
    return true
  }
  if (!plain && !add(frame.depth, `/url: ${clip(url, 200)}`)) return { site, lines: out }
  for (const node of Array.isArray(answer.nodes) ? answer.nodes : []) {
    if (state.truncated) break
    if (!node || typeof node.role !== 'string' || !Number.isInteger(node.d)) continue
    const level = Math.max(0, Math.min(node.d, 60))
    const depth = frame.depth + level
    names.length = level
    const name = typeof node.name === 'string' ? node.name : ''
    if (node.role === 'text') {
      if (!plain && name !== '' && names[level - 1] !== name) add(depth, `text: ${name}`)
      continue
    }
    names[level] = name
    const nested = node.role === 'iframe' && Array.isArray(node.frame) && Array.isArray(node.content)
    if (flat && !(node.ref === true && FRAME_INTERACTIVE.has(node.role))) continue
    let ref = ''
    if (node.ref === true && Array.isArray(node.node) && node.node.length > 0 && node.node.length <= 200) {
      ref = frameRefFor(tab, frame.key, { top: frame.top, topPath: frame.topPath, hops: frame.hops, path: frame.path, node: node.node, role: node.role, name, site, url })
    }
    let text = `${node.role}${name ? ` ${quoteName(name)}` : ''}${ref ? ` [ref=${ref}]` : ''}`
    for (const flag of Array.isArray(node.states) ? node.states : []) text += ` [${flag}]`
    if (typeof node.value === 'string' && node.value !== '') text += `: ${node.value}`
    else if (typeof node.text === 'string' && node.text !== '') text += `: ${node.text}`
    if (!nested) {
      if (add(depth, text) && typeof node.href === 'string' && !plain) add(depth + 1, `/url: ${clip(node.href, 200)}`)
      continue
    }
    const path = frame.path.concat(node.frame)
    if (frame.level >= FRAME_LEVELS || state.frames >= FRAME_LIMIT || path.length > 4) {
      add(depth, `${text} (a frame of another site inside it, not read)`)
      continue
    }
    const inner = await readFrame(tab, c, {
      top: frame.top,
      topPath: frame.topPath,
      key: `${frame.key}|${node.node.join('.')}`,
      hops: frame.hops.concat([{ path: frame.path, node: node.node }]),
      path,
      layout: { width: node.content[4], height: node.content[5] },
      depth: (flat ? frame.depth : depth) + 1,
      level: frame.level + 1,
    }, state)
    if (!inner.lines) {
      add(depth, `${text} (a frame from ${inner.site || 'another site'}: ${inner.note})`)
      continue
    }
    if (!add(depth, `${text} (a frame from ${inner.site})`)) break
    for (const line of inner.lines) out.push(line)
  }
  if (answer.truncated === true) state.truncated = true
  return { site, lines: out }
}

/** Lines of [depth, text] as the outline shows them: a line with deeper lines below it ends with a colon. */
function outlineLines(items) {
  return items.map(([depth, text], index) => {
    const next = items[index + 1]
    return `${'  '.repeat(depth)}- ${text}${next && next[0] > depth && !text.endsWith(':') ? ':' : ''}`
  })
}

/**
 * Fill the frames of other sites a snapshot found in, through the frames channel of the patch (the
 * setting crossSiteFrames): each gets the lines of what it holds, with refs for browser_click,
 * browser_hover and browser_type; a frame that is not read keeps a line saying why.
 */
async function fillFrames(tab, c, value) {
  const lines = String(value.outline).split('\n')
  const state = {
    budget: Math.max(2000, Math.min(Number(c.args.maxChars) || 12_000, 40_000)),
    frames: 0,
    truncated: false,
    options: { interactiveOnly: c.args.interactiveOnly === true, compact: c.args.compact === true },
  }
  const replaced = new Map()
  for (const frame of value.frames) {
    if (!frame || !Number.isInteger(frame.line) || typeof lines[frame.line] !== 'string' || !Array.isArray(frame.path)) continue
    const head = lines[frame.line]
    const note = reason => head.replace(/\):$/, `: ${reason})`)
    if (state.frames >= FRAME_LIMIT || state.budget < 200 || (c.signal && c.signal.aborted)) {
      replaced.set(frame.line, [frame.fallback])
      continue
    }
    if (frame.site !== 'another site' && !agentDecision(`http://${frame.site}/`, c.policy).allowed) {
      replaced.set(frame.line, [note(`its content is not shown: ${agentDecision(`http://${frame.site}/`, c.policy).reason}`)])
      continue
    }
    const read = await readFrame(tab, c, { top: frame.ref, topPath: frame.path, key: frame.ref, hops: [], path: frame.path, layout: frame.layout, depth: frame.depth + 1, level: 1 }, state)
    if (!read.lines) replaced.set(frame.line, [note(read.note)])
    else if (read.lines.length === 0) replaced.set(frame.line, [note('it shows nothing')])
    else replaced.set(frame.line, [head, ...outlineLines(read.lines)])
  }
  const outline = lines.flatMap((line, index) => replaced.get(index) || [line]).join('\n')
  return { ...value, outline, truncated: value.truncated || state.truncated }
}

/**
 * Aim at an element inside a frame of another site by its ref: where the frame is on the page (the page
 * runtime) and where the element is inside it (the patch's reading function, which scrolls it into
 * view), checked against what the snapshot showed. Gives what `prepare` gives for an element of the page.
 */
async function prepareFrameRef(tab, c, ref, force) {
  const entry = tab.frameRefs.get(ref)
  if (!entry) throw fail('STALE_REF', `ref ${ref} is unknown on this page; take a new browser_snapshot`)
  if (!tab.canReadFrames()) throw fail('FRAMES_UNREACHABLE', `ref ${ref} is inside a frame of another site, and acting inside such frames by ref needs the setting crossSiteFrames with the DSH patch of plugin 1.7 or later`)
  const decision = frameAllowed(entry.url, c.policy)
  if (!decision.allowed) throw fail('POLICY_DENIED', `${decision.reason}; the plugin settings decide which sites the agent may use`)
  const what = `${entry.role}${entry.name ? ` ${quoteName(clip(entry.name, 60))}` : ''} in the frame from ${entry.site}`
  const stale = () => fail('STALE_REF', `ref ${ref} (${what}) is no longer there: the frame changed or loaded another page; take a new browser_snapshot`)
  const outer = await tab.call('frameBox', { ref: entry.top, scroll: true })
  if (!samePath(outer.path, entry.topPath)) throw stale()
  const located = await tab.framesRequest({ action: 'locate', path: entry.path, node: entry.node, scroll: true })
  if (!located || located.found !== true || !Array.isArray(located.self) || located.self[0] !== entry.role || String(located.self[1] || '') !== entry.name) throw stale()
  if (!Array.isArray(located.box) || located.box.length !== 4 || !located.meta) throw stale()
  const box = await tab.call('frameBox', { ref: entry.top })
  if (entry.hops.length === 0 && !sameSize(located.viewport, box.layout)) throw stale()
  let x = box.x
  let y = box.y
  let scale = box.scale > 0 ? box.scale : 1
  let visible = { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height }
  for (const hop of entry.hops) {
    const parent = await tab.framesRequest({ action: 'locate', path: hop.path, node: hop.node, scroll: false })
    if (!parent || parent.found !== true || !Array.isArray(parent.content) || parent.content.length !== 6) throw stale()
    const [left, top, width, height, layoutWidth] = parent.content
    x += left * scale
    y += top * scale
    visible = overlap(visible, { left: x, top: y, right: x + width * scale, bottom: y + height * scale })
    scale *= layoutWidth > 0 ? width / layoutWidth : 1
  }
  const [left, top, width, height] = located.box
  if (width <= 0 && height <= 0) throw fail('NOT_VISIBLE', `${what} is not visible (hidden or zero-size); open the menu or section that contains it first`)
  const rect = { left: x + left * scale, top: y + top * scale, right: x + (left + width) * scale, bottom: y + (top + height) * scale }
  const shown = overlap(overlap(rect, visible), { left: 0, top: 0, right: box.viewport.width, bottom: box.viewport.height })
  if (shown.right - shown.left < 1 || shown.bottom - shown.top < 1) throw fail('OUT_OF_VIEW', `${what} is outside the visible part of its frame; scroll the page or the frame (browser_scroll), then try again`)
  const point = { x: (shown.left + shown.right) / 2, y: (shown.top + shown.bottom) / 2 }
  let obscuredBy = ''
  if (!force) {
    obscuredBy = (await tab.call('frameBox', { ref: entry.top, probe: point })).obscuredBy || ''
    if (!obscuredBy && Array.isArray(located.covered)) obscuredBy = `${located.covered[0]}${located.covered[1] ? ` ${quoteName(clip(located.covered[1], 60))}` : ''} inside the frame`
  }
  const meta = located.meta
  const control = meta.tag === 'select' ? 'select'
    : ['checkbox', 'radio', 'range'].includes(meta.type) ? meta.type
      : ['checkbox', 'switch', 'radio'].includes(meta.role) ? meta.role : undefined
  const peers = Array.isArray(located.peers) ? located.peers : [0, -1]
  const locator = entry.hops.length > 0 || !entry.name || entry.name.length > 100 || entry.name.includes('\u2022') || entry.role === 'generic' ? undefined : {
    frames: outer.selectors,
    kind: 'role',
    role: entry.role,
    name: entry.name,
    exact: true,
    ...(peers[0] > 1 && peers[1] >= 0 ? { nth: peers[1] } : {}),
    ...(control ? { control } : {}),
  }
  return {
    ...point,
    box: { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top },
    inViewport: true,
    visible: true,
    obscuredBy,
    meta: { ...meta, description: what, frameField: true },
    description: what,
    viewport: box.viewport,
    foreignFrame: entry.site,
    entry,
    ...(locating(c) && locator ? { locator } : {}),
  }
}

/**
 * Typing into a field inside a frame of another site by its ref: a DevTools click focuses it, the keys
 * go to it, and the frame's reading function checks the result, by length for a field whose value
 * never leaves the frame (passwords, card numbers, codes).
 */
async function typeIntoFrameRef(tab, prepared, text, append, slowly, c) {
  if (!tab.canFrameInput()) throw frameUnreachable(prepared.description, prepared.foreignFrame)
  const entry = prepared.entry
  const look = () => tab.framesRequest({ action: 'locate', path: entry.path, node: entry.node, scroll: false })
  const focused = answer => Boolean(answer && answer.found === true && answer.meta && answer.meta.focused)
  let before = prepared.meta.focused ? await look() : undefined
  // A frame that has only just drawn may let the first click through to the page around it; a
  // second click on a text field changes nothing else, so the focus gets one more try.
  for (let attempt = 0; attempt < 2 && !focused(before); attempt += 1) {
    await tab.frameClick(prepared.x, prepared.y, tab.safeInputScale(prepared.viewport.width), {})
    await sleep(attempt === 0 ? 80 : 250, c.signal)
    before = await look()
  }
  const focus = await tab.call('focusIn', { ref: entry.top })
  if (!focused(before) || !focus.focused) {
    throw fail('FOCUS_REQUIRED', `${prepared.description} did not take the keyboard focus; click it with browser_click, then type again`)
  }
  await tab.holdKeyboard(async () => {
    if (append) {
      await tab.frameKey(isMacPlatform() ? 'Down' : 'End', [isMacPlatform() ? 'meta' : 'control'])
    } else if (before.meta.valueLength > 0) {
      await tab.frameKey('a', [isMacPlatform() ? 'meta' : 'control'])
      if (text === '') await tab.frameKey('Backspace', [])
    }
    if (slowly) {
      for (const char of [...text]) {
        await tab.frameKey(char === '\n' ? 'Enter' : char, [])
        await sleep(30, c.signal)
      }
    } else if (text !== '') {
      await tab.frameText(text)
    }
  }, { borrow: true })
  const after = await look().catch(() => undefined)
  if (!after || after.found !== true || !after.meta) return { method: 'devtools', verified: false }
  const expected = append ? `${before.meta.value}${text}` : text
  const verified = after.meta.valueLength === (append ? before.meta.valueLength : 0) + text.length
    || (!after.meta.secret && !before.meta.secret && squashText(after.meta.value) === squashText(expected))
  return { method: 'devtools', verified }
}

function evalWrapper(source) {
  const body = source.trim().replace(/;\s*$/, '')
  if (/^(async\s+)?function\b/.test(body) || /^(async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(body)) return body
  if (/\breturn\b/.test(body) || /;/.test(body)) return `async () => { ${body} }`
  return `() => (${body})`
}

/* ---------------- screenshots ---------------- */

function scaleCanvas(canvas, factor) {
  if (!(factor > 0) || Math.abs(factor - 1) < 0.01) return canvas
  const out = newCanvas(canvas.width * factor, canvas.height * factor)
  const context = out.getContext('2d')
  context.imageSmoothingQuality = 'high'
  context.drawImage(canvas, 0, 0, out.width, out.height)
  return out
}

/**
 * The viewport, one element or a region as a canvas in CSS pixels (device pixels when the page is
 * zoomed out); `origin` is its top-left corner in the viewport and `scale` its pixels per CSS pixel.
 */
async function visibleCanvas(tab, c) {
  let rect
  const target = targetArgs(c.args)
  if ((target.ref || target.selector) && userHasTab(tab)) {
    // the user is working in the tab: never scroll it, shoot the element where it is
    rect = (await tab.call('bbox', target)).box
  } else if (target.ref || target.selector) {
    const prepared = await tab.call('prepare', { ...target, force: true })
    await sleep(100, c.signal)
    rect = prepared.box
  } else if (c.args.region) {
    rect = c.args.region
  }
  const info = await tab.call('info', {})
  const image = await tab.captureFrame()
  const width = image.naturalWidth || image.width
  const height = image.naturalHeight || image.height
  const ratio = width / Math.max(1, info.viewport.width)
  let sx = 0
  let sy = 0
  let sw = width
  let sh = height
  let clipped = false
  if (rect) {
    const x0 = Math.max(0, rect.x)
    const y0 = Math.max(0, rect.y)
    const x1 = Math.min(info.viewport.width, rect.x + rect.width)
    const y1 = Math.min(info.viewport.height, rect.y + rect.height)
    if (x1 - x0 < 1 || y1 - y0 < 1) throw fail('OUT_OF_VIEW', 'the requested area is outside the visible viewport; scroll to it first')
    clipped = x0 > rect.x || y0 > rect.y || x1 < rect.x + rect.width || y1 < rect.y + rect.height
    sx = x0 * ratio
    sy = y0 * ratio
    sw = (x1 - x0) * ratio
    sh = (y1 - y0) * ratio
  }
  const cropped = cropImage(image, sx, sy, sw, sh)
  const canvas = scaleCanvas(cropped, ratio > 1 ? 1 / ratio : 1)
  return { canvas, clipped, origin: { x: sx / ratio, y: sy / ratio }, scale: canvas.width / Math.max(1, sw / ratio) }
}

async function visibleShot(tab, c, maxEdge, mediaType, quality) {
  const { canvas: css, clipped, origin, scale } = await visibleCanvas(tab, c)
  const fitted = fitCanvas(css, maxEdge)
  return {
    ...pageOf(tab),
    imageBase64: canvasBase64(fitted.canvas, mediaType, quality),
    mediaType: mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
    width: fitted.canvas.width,
    height: fitted.canvas.height,
    sourceWidth: css.width,
    sourceHeight: css.height,
    scaled: fitted.scaled,
    clipped,
    // image pixels per viewport CSS pixel, and the viewport point of the image's top-left corner
    cssScale: Math.round(scale * (fitted.canvas.width / Math.max(1, css.width)) * 1000) / 1000,
    origin: { x: Math.round(origin.x), y: Math.round(origin.y) },
  }
}

/** Paint mask boxes (CSS pixels of the viewport, or of the document for a full page) pink on a shot. */
function paintMasks(canvas, rects, origin, scale) {
  const context = canvas.getContext('2d')
  context.fillStyle = '#ff00ff'
  let painted = 0
  for (const rect of rects) {
    const x0 = Math.max(0, Math.floor((rect.x - origin.x) * scale))
    const y0 = Math.max(0, Math.floor((rect.y - origin.y) * scale))
    const x1 = Math.min(canvas.width, Math.ceil((rect.x + rect.width - origin.x) * scale))
    const y1 = Math.min(canvas.height, Math.ceil((rect.y + rect.height - origin.y) * scale))
    if (x1 - x0 < 1 || y1 - y0 < 1) continue
    context.fillRect(x0, y0, x1 - x0, y1 - y0)
    painted += 1
  }
  return painted
}

/** Scroll through the page and stitch frames into one CSS-pixel canvas (fixed headers appear once). */
async function stitchFullPage(tab, signal) {
  const info = await tab.call('info', {})
  const vw = Math.max(1, info.viewport.width)
  const vh = Math.max(1, info.viewport.height)
  const total = Math.max(vh, Math.min(info.scroll.height, 16_384))
  const clipped = info.scroll.height > 16_384
  const canvas = newCanvas(vw, total)
  const context = canvas.getContext('2d')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  try {
    for (let index = 0, y = 0; index < 40; index += 1, y += vh) {
      const target = Math.min(y, Math.max(0, total - vh))
      const position = await tab.call('scrollTo', { x: 0, y: target })
      if (index === 1) await tab.call('hideFixed', { hide: true })
      await sleep(index === 0 ? 150 : 220, signal)
      const image = await tab.captureFrame()
      const ratio = (image.naturalWidth || image.width) / vw
      const frameHeight = (image.naturalHeight || image.height) / ratio
      context.drawImage(image, 0, 0, image.naturalWidth || image.width, image.naturalHeight || image.height, 0, position.y, vw, frameHeight)
      if (target + vh >= total || position.y + vh >= total) break
    }
  } finally {
    await tab.call('hideFixed', { hide: false }).catch(noop)
    await tab.call('scrollTo', { x: info.scroll.x, y: info.scroll.y }).catch(noop)
  }
  return { canvas, clipped }
}

async function fullPageShot(tab, c, maxEdge, mediaType, quality) {
  const { canvas, clipped } = await stitchFullPage(tab, c.signal)
  let out = canvas
  let scaled = false
  const widthFactor = out.width > maxEdge ? maxEdge / out.width : 1
  const heightFactor = out.height * widthFactor > 8000 ? 8000 / (out.height * widthFactor) : 1
  if (widthFactor * heightFactor < 1) {
    out = scaleCanvas(out, widthFactor * heightFactor)
    scaled = true
  }
  return {
    ...pageOf(tab),
    imageBase64: canvasBase64(out, mediaType, quality),
    mediaType: mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
    width: out.width,
    height: out.height,
    sourceWidth: canvas.width,
    sourceHeight: canvas.height,
    scaled,
    fullPage: true,
    clipped,
  }
}

/**
 * The staged steps of browser_drag (press / move / release / cancel): a drag held across commands so
 * the agent can read the page (snapshot, inspect, evaluate) and let go only when the target — a
 * slider, a canvas handle — sits where it should. The tab releases the held button on its own if the
 * user takes control, the turn ends or the page navigates, so it never gets stuck.
 */
async function stagedDrag(c, action) {
  return await onTab(c, async (tab) => {
    const hasEnd = Boolean(c.args.endRef || c.args.endSelector || (c.args.endX !== undefined && c.args.endY !== undefined))
    const resolveEnd = async () => {
      if (c.args.endRef || c.args.endSelector) {
        const p = await tab.call('prepare', { ref: c.args.endRef, selector: c.args.endSelector, force: true, locate: locating(c) })
        return { point: { x: p.x, y: p.y, viewport: p.viewport }, description: p.description, locator: p.locator }
      }
      return { point: { x: Number(c.args.endX), y: Number(c.args.endY) }, description: `(${Math.round(Number(c.args.endX))}, ${Math.round(Number(c.args.endY))})` }
    }
    const glideTo = (point, label) => {
      const glide = wantsCursor(tab) ? Math.max(0, Number(settings().cursorAnimationMs) || 0) : 0
      // the cursor glide is cosmetic; always catch it so a following hold step that rejects (e.g. NO_DRAG) never orphans it
      return tab.pointTo({ ...point }, { kind: 'drag', label, pressed: true, duration: glide, signal: c.signal }).catch(noop)
    }
    if (action === 'cancel') {
      const cancelled = await tab.holdCancel()
      tab.markCursor({ pressed: false })
      tab.settleCursor()
      return { ...pageOf(tab), action, held: false, cancelled }
    }
    if (action === 'press') {
      const prepared = await tab.call('prepare', { ref: c.args.startRef, selector: c.args.startSelector, force: true, locate: locating(c) })
      const approval = approvalFor(c, tab, 'drag', [prepared.meta])
      if (approval) return approval
      const x = prepared.x + (Number(c.args.offsetX) || 0)
      const y = prepared.y + (Number(c.args.offsetY) || 0)
      const label = cursorLabel('drag', prepared, c.args)
      await tab.pointTo({ x, y, box: prepared.box, viewport: prepared.viewport }, { kind: 'drag', label, signal: c.signal })
      const method = await tab.holdPress({ x, y, viewport: prepared.viewport }, { button: c.args.button })
      tab.markCursor({ pressed: true })
      let to
      let toLocator
      if (hasEnd) {
        const end = await resolveEnd()
        const gliding = glideTo(end.point, label)
        await tab.holdMoveTo(end.point)
        await gliding
        to = end.description
        toLocator = end.locator
      }
      const size = prepared.box ? { width: prepared.box.width, height: prepared.box.height } : undefined
      return withLocator({ ...pageOf(tab), action, from: prepared.description, to, held: true, method }, prepared.locator ? { from: prepared.locator, to: toLocator || null, size } : undefined)
    }
    if (action === 'move') {
      const end = await resolveEnd()
      const label = cursorLabel('drag', { description: end.description }, c.args)
      const gliding = glideTo(end.point, label)
      const method = await tab.holdMoveTo(end.point)
      await gliding
      tab.markCursor({ pressed: true })
      return withLocator({ ...pageOf(tab), action, to: end.description, held: true, method }, end.locator ? { to: end.locator } : undefined)
    }
    let to
    let point
    let toLocator
    if (hasEnd) {
      const end = await resolveEnd()
      point = end.point
      to = end.description
      toLocator = end.locator
      await glideTo(point, cursorLabel('drag', { description: to }, c.args))
    }
    const method = await tab.holdRelease(point)
    tab.markCursor({ pressed: false })
    tab.settleCursor()
    await tab.settle(c.signal)
    return withLocator({ ...pageOf(tab), action, to, held: false, method }, toLocator ? { to: toLocator } : undefined)
  })
}

/* ---------------- axe-core ---------------- */

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']
const AXE_ITEMS = 5
/** The built-in accessibility checks that rules of axe-core cover; the others still run next to it. */
const AXE_COVERS = new Set(['names', 'image-alt', 'contrast', 'headings', 'heading-order', 'lang', 'title', 'main', 'aria-hidden-focus', 'tabindex', 'zoom-disabled'])
/** axe-core as the host sent it, kept for the later audits of this window. */
const axeKept = { version: '', source: '' }

async function axeSource(spec, signal) {
  if (axeKept.version !== String(spec.version) || axeKept.source === '') {
    const bytes = await fetchBlob(spec.token, signal)
    axeKept.source = new TextDecoder().decode(bytes)
    axeKept.version = String(spec.version)
  }
  return axeKept.source
}

/** Runs in the page once axe-core is loaded: its findings, cut down to what an audit shows. */
async function axeFindings(options) {
  const engine = window.axe
  if (!engine || typeof engine.run !== 'function') return { error: 'axe-core did not load in the page' }
  const result = await engine.run(document, {
    runOnly: { type: 'tag', values: options.tags },
    rules: options.rules,
    resultTypes: ['violations', 'incomplete'],
    iframes: false,
    elementRef: false,
    ancestry: false,
    xpath: false,
    absolutePaths: false,
    performanceTimer: false,
  })
  const flat = target => (Array.isArray(target) ? target.map(part => (Array.isArray(part) ? part.join(' >>> ') : String(part))).join(' >>> ') : '')
  // "Fix any of the following" lists every way out; the first one says what is missing
  const summary = (text) => {
    const parts = []
    for (const block of String(text || '').split(/\n\s*\n/)) {
      const lines = block.split('\n').map(line => line.trim()).filter(Boolean)
      const any = /^Fix any of the following:?$/i.test(lines[0] || '')
      const items = /^Fix (?:any|all) of the following:?$/i.test(lines[0] || '') ? lines.slice(1) : lines
      parts.push(...(any ? items.slice(0, 1) : items))
    }
    return parts.join('; ')
  }
  return {
    version: String(engine.version || ''),
    violations: result.violations.map(rule => ({
      id: String(rule.id),
      impact: String(rule.impact || 'minor'),
      help: String(rule.help || rule.id),
      helpUrl: String(rule.helpUrl || ''),
      tags: Array.isArray(rule.tags) ? rule.tags.map(String) : [],
      count: rule.nodes.length,
      nodes: rule.nodes.slice(0, options.items).map(node => ({ target: flat(node.target), summary: summary(node.failureSummary).slice(0, 400) })),
    })),
    review: result.incomplete.map(rule => ({ id: String(rule.id), count: rule.nodes.length })),
  }
}

/** Load axe-core into the page for one run, then give the page its own `window.axe` back. */
function axeCode(source, options) {
  return `(async () => {
  const had = Object.prototype.hasOwnProperty.call(window, 'axe')
  const before = window.axe
  try {
    (function () { var define, module, exports; ${source}
    }).call(window)
    return await (${axeFindings.toString()})(${JSON.stringify(options)})
  } catch (error) {
    return { error: String((error && error.message) || error).slice(0, 300) }
  } finally {
    try { if (had) window.axe = before; else delete window.axe } catch (_) {}
  }
})()`
}

/** The WCAG criteria and level of an axe rule, from its tags. */
function axeCriterion(tags) {
  const level = tags.map(tag => /^wcag2\d?(a{1,3})$/.exec(tag)).find(Boolean)
  if (!level) return tags.includes('best-practice') ? 'best practice' : ''
  const numbers = tags.map(tag => /^wcag(\d)(\d)(\d{1,2})$/.exec(tag)).filter(Boolean).map(match => `${match[1]}.${match[2]}.${match[3]}`)
  return `WCAG ${numbers.length > 0 ? `${numbers.join(', ')} ` : ''}${level[1].toUpperCase()}`
}

/** axe-core's violations as audit results, their elements described by the page runtime. */
async function axeResults(tab, found, c) {
  const targets = found.violations.flatMap(rule => rule.nodes.map(node => node.target))
  let described = []
  if (targets.length > 0) {
    try {
      described = (await tab.call('auditTargets', { targets }, { timeoutMs: 15_000, signal: c.signal })).items || []
    } catch (error) {
      if (c.signal && c.signal.aborted) throw error
    }
  }
  let index = 0
  return found.violations.map((rule) => {
    const items = rule.nodes.map((node) => {
      const item = described[index] || { selector: clip(node.target, 300) }
      index += 1
      return { ...item, ...(node.summary ? { detail: clip(node.summary, 300) } : {}) }
    })
    const criterion = axeCriterion(rule.tags)
    return {
      id: rule.id,
      severity: rule.impact === 'critical' || rule.impact === 'serious' ? 'error' : 'warning',
      message: `${clip(rule.help, 200)} (${rule.impact}${criterion ? `; ${criterion}` : ''})`,
      count: rule.count,
      items,
      ...(rule.helpUrl ? { help: clip(rule.helpUrl, 300) } : {}),
    }
  })
}

/* ---------------- the proxy of a cookie jar ---------------- */

/** Open tabs of every chat whose guest uses the cookie jar `key`. */
function tabsOfJar(key) {
  const tabs = []
  for (const session of manager.sessions.values()) {
    for (const tab of session.tabs.values()) if (!tab.disposed && tab.lease && tab.storageKeyInUse === key) tabs.push(tab)
  }
  return tabs
}

/** Which cookie jar browser_proxy acts on: the tab's, a profile's, or the chat's own while no tab is open. */
async function proxyJar(c) {
  const session = c.session
  const scope = settings().cookieScope
  const profile = profileName(c.args.profile)
  let tab
  if (c.args.tabId) {
    tab = session.tabByHandle(String(c.args.tabId))
    if (!tab || tab.disposed) throw fail('NO_TAB', `tab ${c.args.tabId} does not exist in this chat; use browser_tabs to list tabs`)
  } else if (profile) {
    tab = [...session.tabs.values()].find(item => !item.disposed && item.profile === profile)
  } else {
    tab = session.activeTab()
    if (tab && tab.disposed) tab = undefined
  }
  if (!tab && !profile && scope === 'tab') throw fail('NO_TAB', 'with cookieScope tab every tab has its own cookie jar, and this chat has no tab yet; open one with browser_tabs new first')
  const key = tab && tab.lease && tab.storageKeyInUse ? tab.storageKeyInUse : await session.storageKey(tab || { profile }, c.signal)
  const own = []
  let others = 0
  for (const item of tabsOfJar(key)) {
    if (item.session === session) own.push(item.handle)
    else others += 1
  }
  const named = tab ? tab.profile : profile
  return {
    key,
    ...(tab ? { tabId: tab.handle } : {}),
    // A workspace jar may fall back to the chat's own, and a profile has one jar per chat even with cookieScope tab.
    scope: key.startsWith('cwd:') ? 'workspace' : key.startsWith(`${PLUGIN_ID}:tab:`) ? 'tab' : 'chat',
    ...(named ? { profile: named } : {}),
    tabs: own,
    others,
    channel: hasProxyChannel(),
  }
}

/** Resolve once the settings of the host have the proxy revision `revision`, or after `ms`. */
function proxyRevisionArrives(revision, ms, signal) {
  if (settings().proxyRevision === revision) return Promise.resolve(true)
  return new Promise((resolve) => {
    let stop = noop
    let timer
    const done = (value) => {
      clearTimeout(timer)
      stop()
      resolve(value)
    }
    timer = setTimeout(() => done(false), ms)
    stop = transport.settings.subscribe(() => { if (settings().proxyRevision === revision) done(true) })
    if (signal) signal.addEventListener('abort', () => done(false), { once: true })
  })
}

/** browser_proxy changed the jar's proxy on the host: put it on the open tabs of the jar and say how that went. */
async function proxyWait(c) {
  const key = String(c.args.key || '')
  await proxyRevisionArrives(String(c.args.revision || ''), 5000, c.signal)
  if (c.args.tabId) {
    const tab = c.session.tabByHandle(String(c.args.tabId))
    if (tab && !tab.disposed && tab.lease && tab.storageKeyInUse !== key) return { moved: true }
  }
  const tabs = tabsOfJar(key)
  if (tabs.length === 0) return { pending: true }
  const problems = await Promise.all(tabs.map(tab => tab.ensureProxy()))
  const problem = problems.find(item => item && item.code !== 'TAB_CLOSED')
  if (problem) return { problem: { code: String(problem.code), description: clip(problem.description, 300) } }
  return { applied: true }
}

/* ---------------- handlers ---------------- */

const COMMANDS = {
  async open(c) {
    const url = String(c.args.url || '')
    if (!isWebUrl(url)) throw fail('INVALID_URL', 'only http(s) addresses can be opened')
    assertAgentAllowed(url, c.policy)
    let tab
    let created = false
    if (c.args.newTab || c.args.profile || (!c.args.tabId && c.session.tabs.size === 0)) {
      tab = await c.session.openNewTab(url, c.signal, profileName(c.args.profile))
      created = true
    } else {
      tab = c.session.resolveTab(c.args.tabId)
      if (tab.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    }
    c.session.activeId = tab.id
    const end = tab.beginActivity(activityLabel('open', c.args), activityLabel('open', c.args, 'did'), c.command.id)
    try {
      const since = created ? 0 : tab.navSeq
      const navPromise = created && tab.navPromise ? tab.navPromise : tab.navigate(url)
      const result = await waitNavigation(tab, c.args.waitUntil || 'load', c, navPromise, since)
      if (result && result.ok === false) {
        if (isProxyProblem(result.code)) throw proxyBlockedError(result, tab.state.proxyChoice)
        throw fail(result.code === 'TAB_CLOSED' ? 'TAB_CLOSED' : 'NAVIGATION_FAILED', describeLoadFailure(result.code, result.description, url, tab.state.proxyChoice))
      }
      tab.reveal(c.signal).catch(noop)
      return { ...pageOf(tab), loading: tab.isLoading(), newTab: created }
    } finally {
      end()
    }
  },

  async history(c) {
    return await onTab(c, async (tab) => {
      const back = c.args.direction === 'back'
      const held = tab.unguardedProblem()
      if (held) throw proxyBlockedError(held, tab.state.proxyChoice)
      const moved = back ? tab.goBack() : tab.goForward()
      if (!moved) return { ...pageOf(tab), moved: false }
      await tab.waitFor('load', commandBudget(c, 5000), c.signal, { sameDocument: true, fresh: true })
      return { ...pageOf(tab), moved: true, loading: tab.isLoading() }
    }, { checkPolicy: false })
  },

  async reload(c) {
    return await onTab(c, async (tab) => {
      const held = tab.unguardedProblem()
      if (held) throw proxyBlockedError(held, tab.state.proxyChoice)
      const wait = tab.waitFor('load', commandBudget(c, 5000), c.signal, { fresh: true })
      tab.reload(c.args.ignoreCache === true)
      await wait
      return { ...pageOf(tab), loading: tab.isLoading() }
    }, { checkPolicy: false })
  },

  async tabs(c) {
    const session = c.session
    const action = c.args.action
    if (action === 'new') {
      const tab = await session.openNewTab(c.args.url, c.signal, profileName(c.args.profile))
      session.activeId = tab.id
      if (c.args.url && tab.navPromise) await raceNavigation(tab.navPromise, commandBudget(c, 5000), c.signal)
    } else if (action === 'select') {
      const tab = session.resolveTab(c.args.tabId)
      session.activeId = tab.id
      try {
        if (manager.mountedSession() === session.id) manager.ctx.sidebarRight.focus(tab.id)
      } catch (_) { /* selection still applies to the agent */ }
    } else if (action === 'close') {
      const tab = session.resolveTab(c.args.tabId)
      if (tab.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
      let closed = false
      try {
        if (tab.closeAction) {
          tab.closeAction(tab.id)
          closed = true
        } else if (manager.mountedSession() === session.id) {
          manager.ctx.sidebarRight.close(tab.id)
          closed = true
        }
      } catch (error) {
        throw fail('SESSION_NOT_VISIBLE', `the tab could not be closed: ${errorMessage(error)}`)
      }
      if (!closed) throw fail('SESSION_NOT_VISIBLE', 'tabs can be closed only while this chat is on screen')
      const deadline = Date.now() + 1500
      while (session.tabs.has(tab.id) && Date.now() < deadline) await sleep(50, c.signal)
    }
    return { tabs: session.list().map(item => ({ ...item, ...safePageOf(session.tabByHandle(item.tabId), c.policy) })) }
  },

  async wait(c) {
    return await onTab(c, async (tab) => {
      const args = c.args
      const started = Date.now()
      // requests and console messages count from the agent's last action here, which started them
      const since = Math.min(started, tab.lastActionAt || started)
      if (args.timeMs) await sleep(Math.min(Number(args.timeMs), 30_000), c.signal)
      const condition = {}
      for (const key of ['text', 'textGone', 'selector', 'state', 'url', 'load', 'request']) if (args[key] !== undefined) condition[key] = args[key]
      if (args.networkIdle) condition.networkIdle = true
      if (args.requestFailed === true) condition.requestFailed = true
      if (condition.request !== undefined || condition.requestFailed) condition.since = since
      const pageKeys = Object.keys(condition).filter(key => key !== 'state' && key !== 'since')
      const consoleKey = args.consoleText !== undefined ? 'consoleText' : args.consoleError === true ? 'consoleError' : undefined
      const resumed = args.resumed === true
      if (pageKeys.length === 0 && !consoleKey && !resumed) return { ...pageOf(tab), waitedMs: Date.now() - started }
      const timeoutMs = Math.min(Number(args.timeoutMs) || (resumed ? 600_000 : 10_000), resumed ? 1_800_000 : 60_000)
      const deadline = Date.now() + timeoutMs
      let results = {}
      let request
      let message
      for (;;) {
        results = {}
        if (resumed) results.resumed = !tab.state.paused && !tab.state.takeover
        if (consoleKey) {
          message = consoleSince(tab, since, args)
          results[consoleKey] = Boolean(message)
        }
        if (pageKeys.length > 0) {
          let last
          try {
            last = await tab.call('check', condition, { timeoutMs: 5000, signal: c.signal })
          } catch (error) {
            if (error && (error.code === 'INVALID_SELECTOR' || error.code === 'NO_PAGE')) throw error
          }
          for (const key of pageKeys) results[key] = Boolean(last && last.results && last.results[key])
          if (last && last.request) request = last.request
        }
        if (Object.values(results).every(Boolean)) break
        if (Date.now() >= deadline) {
          const unmet = Object.keys(results).filter(key => !results[key]).join(', ') || 'unknown'
          throw fail('TIMEOUT', `the condition did not hold within ${timeoutMs} ms (unmet: ${unmet})`)
        }
        await sleep(250, c.signal)
      }
      assertAgentAllowed(tab.state.url, c.policy)
      return {
        ...pageOf(tab),
        waitedMs: Date.now() - started,
        results,
        ...(request ? { request } : {}),
        ...(message ? { console: { level: message.level, text: clip(message.text, 1000) } } : {}),
      }
    }, READS)
  },

  async expect(c) {
    return await onTab(c, async (tab) => {
      const checks = Array.isArray(c.args.checks) ? c.args.checks.slice(0, 20) : []
      const pageChecks = checks.filter(check => check.what !== 'consoleErrors')
      const timeoutMs = Math.max(0, Math.min(Number(c.args.timeoutMs ?? 5000) || 0, 30_000))
      const started = Date.now()
      const deadline = started + timeoutMs
      let results = []
      let attempts = 0
      for (;;) {
        attempts += 1
        let pageResults
        if (pageChecks.length > 0) {
          try {
            pageResults = (await tab.call('expect', { checks: pageChecks }, { timeoutMs: 10_000, signal: c.signal })).results
          } catch (error) {
            if (error && (error.code === 'INVALID_ARGS' || error.code === 'INVALID_SELECTOR')) throw error
            pageResults = pageChecks.map(check => ({ what: check.what, passed: false, actual: `the page could not be checked (${clip(errorMessage(error), 120)})`, expected: check.what }))
          }
        }
        let next = 0
        results = checks.map(check => (check.what === 'consoleErrors' ? consoleCheck(tab, check) : pageResults[next++]))
        if (results.every(result => result && result.passed) || Date.now() >= deadline) break
        await sleep(Math.min(250, Math.max(0, deadline - Date.now())), c.signal)
      }
      assertAgentAllowed(tab.state.url, c.policy)
      const locators = await locatorsOf(tab, c, checks.map((check) => {
        if (!(check.ref || check.selector) || (check.what === 'count' && !check.ref)) return null
        return { ...targetArgs(check), ...(check.what === 'text' ? { avoidText: true } : {}) }
      }))
      return withLocator({ ...pageOf(tab), passed: results.every(result => result && result.passed), results, waitedMs: Date.now() - started, attempts }, locators)
    }, READS)
  },

  async snapshot(c) {
    return await onTab(c, async (tab) => {
      const frameRead = tab.canReadFrames()
      const taken = await tab.call('snapshot', { ...targetArgs(c.args), interactiveOnly: c.args.interactiveOnly === true, compact: c.args.compact === true, maxDepth: c.args.maxDepth, maxChars: c.args.maxChars, frameInput: tab.canFrameInput(), frameRead }, { timeoutMs: 25_000, signal: c.signal })
      const { frames, ...value } = frameRead && Array.isArray(taken.frames) ? await fillFrames(tab, c, taken) : taken
      return { ...value, tabId: tab.handle, tabCount: c.session.tabs.size, ...(userHasTab(tab) ? { userHasTab: true } : {}) }
    }, READS)
  },

  async screenshot(c) {
    return await onTab(c, async (tab) => {
      if (userHasTab(tab) && c.args.fullPage) {
        throw fail('USER_PAUSED', 'the user is working in this tab, and a full-page screenshot scrolls it; take a viewport, region or element screenshot meanwhile, or wait with browser_wait_for resumed:true')
      }
      // Try to bring the tab on screen (a live frame and the agent cursor), but do not insist: a
      // minimized or background window still yields a frame through capturePage. captureFrame throws
      // NOT_VISIBLE only when nothing is painted at all (the window is hidden to the system tray).
      if (!userHasTab(tab)) await tab.reveal(c.signal)
      const maxEdge = Math.max(200, Math.min(Number(c.args.maxEdge) || settings().screenshotMaxEdge || 1600, 4096))
      const mediaType = c.args.type === 'jpeg' ? 'image/jpeg' : 'image/png'
      const quality = Number(c.args.quality)
      return c.args.fullPage ? await fullPageShot(tab, c, maxEdge, mediaType, quality) : await visibleShot(tab, c, maxEdge, mediaType, quality)
    }, READS)
  },

  async visual(c) {
    return await onTab(c, async (tab) => {
      const fullPage = c.args.fullPage === true
      if (userHasTab(tab) && fullPage) {
        throw fail('USER_PAUSED', 'the user is working in this tab, and a full-page shot scrolls it; check the viewport or an element meanwhile, or wait with browser_wait_for resumed:true')
      }
      if (!userHasTab(tab)) await tab.reveal(c.signal)
      const stabilize = c.args.stabilize !== false
      await tab.call('visualStart', { stabilize }, { timeoutMs: 10_000, signal: c.signal })
      try {
        if (stabilize) await sleep(120, c.signal)
        const shot = fullPage ? await stitchFullPage(tab, c.signal) : await visibleCanvas(tab, c)
        const found = await tab.call('visualMasks', { selectors: Array.isArray(c.args.mask) ? c.args.mask : [], fullPage }, { timeoutMs: 10_000, signal: c.signal })
        const masked = paintMasks(shot.canvas, found.rects, shot.origin || { x: 0, y: 0 }, shot.scale || 1)
        const target = targetArgs(c.args)
        const locators = await locatorsOf(tab, c, [target.ref || target.selector ? target : null])
        return withLocator({
          ...pageOf(tab),
          imageBase64: canvasBase64(shot.canvas, 'image/png'),
          width: shot.canvas.width,
          height: shot.canvas.height,
          viewport: found.viewport,
          masked,
          missing: found.missing,
          clipped: shot.clipped,
          ...(fullPage ? { fullPage: true } : {}),
        }, locators && locators[0])
      } finally {
        await tab.call('visualEnd', {}).catch(noop)
      }
    }, READS)
  },

  async audit(c) {
    return await onTab(c, async (tab) => {
      const groups = ['layout', 'a11y', 'errors'].filter(name => !Array.isArray(c.args.checks) || c.args.checks.includes(name))
      const settleMs = Math.max(0, Math.min(Number(c.args.settleMs) || 0, 10_000))
      if (settleMs > 0) await sleep(settleMs, c.signal)
      const emulation = tab.state.emulation
      let axe
      const spec = c.args.axe
      if (groups.includes('a11y') && spec && typeof spec.token === 'string') {
        try {
          const source = await axeSource(spec, c.signal)
          // the layout group measures tap targets itself
          const rules = groups.includes('layout') ? { 'target-size': { enabled: false } } : {}
          const found = await tab.exec(axeCode(source, { tags: AXE_TAGS, rules, items: AXE_ITEMS }), 60_000, 'the accessibility check')
          if (!found || found.error || !Array.isArray(found.violations)) throw fail('AXE_FAILED', (found && found.error) || 'axe-core gave no answer')
          axe = found
        } catch (error) {
          if (c.signal && c.signal.aborted) throw error
          axe = { error: clip(errorMessage(error), 200) }
        }
      }
      const byAxe = Boolean(axe && !axe.error)
      const page = await tab.call('audit', { checks: groups, touch: Boolean(emulation && emulation.touch) }, { timeoutMs: 30_000, signal: c.signal })
      const results = (Array.isArray(page.results) ? page.results : []).filter(result => !(byAxe && AXE_COVERS.has(result.id)))
      if (byAxe) results.push(...await axeResults(tab, axe, c))
      if (groups.includes('errors')) {
        const since = Number(c.args.since) || 0
        const errors = tab.console.filter(entry => entry.level === 'error' && entry.at >= since)
        if (errors.length > 0) {
          results.push({
            id: 'console-errors',
            severity: 'error',
            message: `${errors.length} console error(s) since the page started loading`,
            count: errors.length,
            items: errors.slice(0, 5).map(entry => ({ text: clip(entry.text, 300), ...(entry.source ? { detail: `${clip(entry.source, 200)}${entry.line ? `:${entry.line}` : ''}` } : {}) })),
          })
        }
        const failed = page.failed
        if (failed && failed.total > 0) {
          results.push({
            id: 'failed-requests',
            severity: 'error',
            message: `${failed.total} request(s) failed`,
            count: failed.total,
            items: failed.entries.map(entry => ({ what: `${entry.method || 'GET'} ${entry.status || 'failed'}${entry.type ? ` ${entry.type}` : ''}`, detail: `${entry.url}${entry.error ? ` — ${entry.error}` : ''}` })),
          })
        }
      }
      let shot
      if (c.args.shot !== false) {
        try {
          if (!userHasTab(tab)) await tab.reveal(c.signal)
          await tab.call('visualStart', { stabilize: true }, { timeoutMs: 10_000, signal: c.signal })
          try {
            await sleep(120, c.signal)
            const { canvas } = await visibleCanvas(tab, c)
            shot = { imageBase64: canvasBase64(canvas, 'image/png'), width: canvas.width, height: canvas.height }
          } finally {
            await tab.call('visualEnd', {}).catch(noop)
          }
        } catch (error) {
          if (c.signal && c.signal.aborted) throw error
          shot = { shotError: clip(errorMessage(error), 200) }
        }
      }
      return {
        ...pageOf(tab),
        device: emulation ? { name: emulation.device, label: emulation.label, width: emulation.width, height: emulation.height, touch: Boolean(emulation.touch) } : undefined,
        touchDevice: tab.touchEmulated(),
        viewport: page.viewport,
        pageSize: page.page,
        coarsePointer: page.touch,
        scanned: page.scanned,
        truncated: page.truncated,
        results,
        ...(groups.includes('a11y') ? {
          a11y: byAxe ? { engine: 'axe-core', version: axe.version, review: axe.review.slice(0, 30) }
            : { engine: 'built-in', ...(axe ? { axeError: axe.error } : {}) },
        } : {}),
        ...shot,
      }
    }, READS)
  },

  async content(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('content', { ...targetArgs(c.args), format: c.args.format, maxChars: c.args.maxChars }, { timeoutMs: 25_000, signal: c.signal })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async find(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('find', { text: c.args.text, role: c.args.role, name: c.args.name, selector: c.args.selector, exact: c.args.exact === true, limit: c.args.limit, offset: c.args.offset, attributes: c.args.attributes }, { timeoutMs: 20_000, signal: c.signal })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async bbox(c) {
    return await onTab(c, async tab => ({ ...(await tab.call('bbox', targetArgs(c.args))), tabId: tab.handle }), READS)
  },

  async inspect(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('inspect', { ...targetArgs(c.args), styles: c.args.styles, includeHtml: c.args.includeHtml !== false }, { timeoutMs: 20_000, signal: c.signal })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async console(c) {
    return await onTab(c, async (tab) => {
      const order = { debug: 0, info: 1, warning: 2, error: 3 }
      const min = c.args.level === 'all' ? 0 : (order[c.args.level] ?? 1)
      const search = typeof c.args.search === 'string' ? c.args.search.toLowerCase() : ''
      let list = tab.console.filter(entry => order[entry.level] >= min)
      if (search) list = list.filter(entry => entry.text.toLowerCase().includes(search))
      const total = list.length
      const limit = Math.max(1, Math.min(Number(c.args.limit) || 100, 1000))
      const entries = list.slice(-limit).map(entry => ({
        level: entry.level,
        text: entry.text,
        ...(entry.source ? { source: entry.source } : {}),
        ...(entry.line ? { line: entry.line } : {}),
        ...(entry.count > 1 ? { count: entry.count } : {}),
        at: new Date(entry.at).toISOString(),
      }))
      if (c.args.clear) tab.clearConsole()
      return { ...pageOf(tab), entries, total }
    }, READS)
  },

  async network(c) {
    return await onTab(c, async (tab) => {
      if (tab.canFullNetwork()) return { ...(await fullNetwork(c, tab)), tabId: tab.handle }
      if (c.args.id !== undefined) throw fail('INVALID_ARGS', 'id needs the full network log: the setting fullNetwork with the DSH patch of plugin 1.7 or later')
      const value = await tab.call('network', { filter: c.args.filter, failedOnly: c.args.failedOnly === true, type: c.args.type, limit: c.args.limit, clear: c.args.clear === true, includeHeaders: c.args.includeHeaders === true, includeBodies: c.args.includeBodies === true })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async performance(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('performance', { reset: c.args.reset === true }, { timeoutMs: 20_000, signal: c.signal })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async profile(c) {
    return await onTab(c, async (tab) => {
      if (c.args.coverage === 'start') {
        await tab.coverageStart()
        if (c.args.reload === true) {
          const wait = tab.waitFor('load', commandBudget(c, 15_000), c.signal, { fresh: true })
          tab.reload()
          await wait
        }
        return { ...safePageOf(tab, c.policy), coverage: 'started', reloaded: c.args.reload === true, tabId: tab.handle }
      }
      if (c.args.coverage === 'stop') {
        const summary = await tab.coverageStop(c.args.top)
        return { ...safePageOf(tab, c.policy), coverage: 'stopped', ...summary, tabId: tab.handle }
      }
      if (c.args.memory === 'start') {
        const before = await tab.memoryStart()
        return { ...safePageOf(tab, c.policy), memory: 'started', before, tabId: tab.handle }
      }
      if (c.args.memory === 'stop') {
        const summary = await tab.memoryStop(c.args.top)
        return { ...safePageOf(tab, c.policy), memory: 'stopped', ...summary, tabId: tab.handle }
      }
      if (!tab.canProfile()) throw fail('PROFILE_UNREACHABLE', 'CPU profiling needs the DSH frame input patch (scripts/dsh-patch.mjs); apply it, then profile')
      const durationMs = Math.max(50, Math.min(Number(c.args.durationMs) || 3000, 30_000))
      const samplingIntervalUs = await tab.profileStart(c.args.intervalUs)
      try {
        await sleep(durationMs, c.signal)
      } catch (error) {
        await tab.profileStop(1).catch(() => {})
        throw error
      }
      const summary = await tab.profileStop(c.args.top)
      const metrics = await tab.engineMetrics().catch(() => undefined)
      return { ...safePageOf(tab, c.policy), ...summary, metrics, durationMs, samplingIntervalUs, tabId: tab.handle }
    })
  },

  async click(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const prepared = isFrameRef(target.ref)
        ? await prepareFrameRef(tab, c, target.ref, c.args.force === true)
        : await tab.call('prepare', { ...target, force: c.args.force === true, locate: locating(c) })
      const meta = prepared.meta || {}
      if (meta.tag === 'input' && meta.type === 'file') throw fail('USE_FILE_UPLOAD', `${prepared.description} is a file input; use browser_file_upload instead of clicking it`)
      if (prepared.obscuredBy && !c.args.force) throw fail('OBSCURED', `${prepared.description} is covered by ${prepared.obscuredBy}; close that overlay, scroll, or pass force:true`)
      if (meta.disabled && !c.args.force) throw fail('DISABLED', `${prepared.description} is disabled`)
      const approval = approvalFor(c, tab, 'click', [meta])
      if (approval) return approval
      const startedAt = Date.now()
      const before = handlesOf(c.session)
      const beforeUrl = tab.state.url
      const method = await clickAt(tab, prepared, c.args, c, cursorLabel('click', prepared, c.args))
      await tab.settle(c.signal)
      return withLocator(await actionResult(tab, c, { description: prepared.description, method, beforeUrl, before, startedAt, fields: frameField(prepared) }), prepared.locator)
    })
  },

  async clickXY(c) {
    return await onTab(c, async (tab) => {
      const x = Number(c.args.x)
      const y = Number(c.args.y)
      const info = await tab.call('pointInfo', { x, y })
      if (x > info.viewport.width || y > info.viewport.height) throw fail('OUT_OF_VIEW', `(${x}, ${y}) is outside the ${info.viewport.width}x${info.viewport.height} viewport`)
      const approval = approvalFor(c, tab, 'click', [info.meta])
      if (approval) return approval
      const startedAt = Date.now()
      const before = handlesOf(c.session)
      const beforeUrl = tab.state.url
      const method = await clickAt(tab, info, c.args, c, cursorLabel('click', info, c.args))
      await tab.settle(c.signal)
      return await actionResult(tab, c, { description: info.description, method, beforeUrl, before, startedAt, fields: frameField(info) })
    })
  },

  async hover(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const prepared = isFrameRef(target.ref)
        ? await prepareFrameRef(tab, c, target.ref, true)
        : await tab.call('prepare', { ...target, force: true, locate: locating(c) })
      if (prepared.entry && !tab.canFrameInput()) throw frameUnreachable(prepared.description, prepared.foreignFrame)
      const presented = tab.isPresented()
      if (presented) await tab.pointTo(prepared, { kind: 'hover', label: cursorLabel('hover', prepared, c.args), signal: c.signal })
      let method
      if (tab.canFrameInput()) {
        await tab.frameMove(prepared.x, prepared.y)
        method = 'devtools'
      } else if (presented) {
        await tab.nativeMove(prepared.x, prepared.y, tab.inputScale(prepared.viewport.width))
        method = 'native'
      } else {
        await tab.call('syntheticClick', { x: prepared.x, y: prepared.y, hoverOnly: true })
        method = 'synthetic'
      }
      await sleep(150, c.signal)
      return withLocator({ ...pageOf(tab), description: prepared.description, method }, prepared.locator)
    })
  },

  async type(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const inFrame = isFrameRef(target.ref)
      const prepared = inFrame
        ? await prepareFrameRef(tab, c, target.ref, true)
        : await tab.call('prepare', { ...target, force: true, locate: locating(c) })
      const frame = prepared.foreignFrame
      const meta = frame ? { ...prepared.meta, foreignFrame: frame } : prepared.meta || {}
      if ((inFrame || !frame) && !meta.editable) throw fail('NOT_EDITABLE', `${prepared.description} is not an editable field; take a snapshot to find the input`)
      const approval = approvalFor(c, tab, 'type', [meta])
      if (approval) return approval
      const startedAt = Date.now()
      const beforeUrl = tab.state.url
      const text = String(c.args.text ?? '')
      await tab.pointTo(prepared, { kind: 'type', label: cursorLabel('type', prepared, c.args), signal: c.signal })
      const typed = inFrame
        ? await typeIntoFrameRef(tab, prepared, text, c.args.append === true, c.args.slowly === true, c)
        : frame
          ? await typeIntoFrame(tab, target, prepared, text, c.args.append === true, c.args.slowly === true, c)
          : await typeInto(tab, target, text, c.args.append === true, c.args.slowly === true, c)
      let submitted = false
      if (c.args.submit) {
        tab.markCursor({ key: 'Enter' })
        if (frame) {
          await tab.frameKey('Enter', [], { borrow: true })
        } else {
          await tab.call('focusTarget', target)
          await pressKeyOn(tab, 'Enter', [], c)
        }
        submitted = true
        await tab.settle(c.signal)
      }
      return withLocator(await actionResult(tab, c, {
        description: prepared.description,
        method: typed.method,
        beforeUrl,
        startedAt,
        fields: { length: text.length, submitted, ...(typed.verified === undefined ? {} : { verified: typed.verified }), ...frameField(prepared) },
      }), inFrame && prepared.locator ? { ...prepared.locator, secret: true } : prepared.locator)
    })
  },

  async fillForm(c) {
    return await onTab(c, async (tab) => {
      const fields = Array.isArray(c.args.fields) ? c.args.fields : []
      const prepared = []
      for (const field of fields) {
        try {
          prepared.push(await tab.call('prepare', { ...targetArgs(field), force: true, allowHidden: true, scroll: false, locate: locating(c) }))
        } catch (error) {
          prepared.push({ error })
        }
      }
      const approval = approvalFor(c, tab, 'fill', prepared.filter(item => !item.error).map(item => item.meta))
      if (approval) return approval
      const results = []
      for (let index = 0; index < fields.length; index += 1) {
        const field = fields[index]
        const label = field.name || field.ref || field.selector
        if (prepared[index].error) {
          results.push({ description: label, ok: false, error: errorMessage(prepared[index].error) })
          continue
        }
        try {
          if (wantsCursor(tab)) {
            const spot = await tab.call('prepare', { ...targetArgs(field), force: true, allowHidden: true }).catch(() => undefined)
            if (spot && spot.visible !== false) await tab.pointTo(spot, { kind: 'type', label: cursorLabel('fill', spot, field), signal: c.signal })
          }
          const value = await tab.call('fillField', { ...targetArgs(field), type: field.type, value: field.value })
          results.push({ description: value.description || prepared[index].description, ok: value.ok !== false, ...(value.ok === false ? { error: 'the value did not stick; check the field with browser_snapshot' } : {}) })
        } catch (error) {
          results.push({ description: prepared[index].description || label, ok: false, error: errorMessage(error) })
        }
      }
      return withLocator({ ...pageOf(tab), fields: results }, locating(c) ? prepared.map(item => item.locator || null) : undefined)
    })
  },

  async select(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const prepared = await tab.call('prepare', { ...target, force: true, locate: locating(c) })
      const approval = approvalFor(c, tab, 'select', [prepared.meta])
      if (approval) return approval
      if (await tab.pointTo(prepared, { kind: 'click', label: cursorLabel('select', prepared, c.args), signal: c.signal })) tab.pulseCursor()
      const value = await tab.call('selectOptions', { ...target, values: c.args.values })
      return withLocator({ ...value, tabId: tab.handle }, prepared.locator)
    })
  },

  async press(c) {
    return await onTab(c, async (tab) => {
      const { key, modifiers } = parseKey(c.args.key)
      const target = targetArgs(c.args)
      const focus = target.ref || target.selector ? await tab.call('focusTarget', { ...target, locate: locating(c) }) : await tab.call('active', {})
      if (focus.meta) {
        const activation = key === 'Enter' || key === ' '
        const approval = approvalFor(c, tab, 'press', [activation ? focus.meta : { ...focus.meta, name: '', text: '', submitLabel: '' }])
        if (approval) return approval
      }
      const startedAt = Date.now()
      const before = handlesOf(c.session)
      const beforeUrl = tab.state.url
      const keyName = clip(String(c.args.key || key), 40)
      if (focus.box) await tab.pointTo({ x: focus.box.x + focus.box.width / 2, y: focus.box.y + focus.box.height / 2, box: focus.box, viewport: focus.viewport }, { kind: 'key', key: keyName, signal: c.signal })
      else tab.markCursor({ key: keyName, label: '', box: undefined })
      const method = await pressKeyOn(tab, key, modifiers, c, focus)
      await tab.settle(c.signal)
      return withLocator(await actionResult(tab, c, { description: focus.description, method, beforeUrl, before, startedAt, fields: frameField(focus) }), focus.locator)
    })
  },

  async scroll(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const hasTarget = Boolean(target.ref || target.selector)
      const wheel = c.args.wheel === true && c.args.to === undefined
      let spot = { center: true }
      let viewport
      if (hasTarget) {
        const found = await tab.call('bbox', target).catch(() => undefined)
        if (found && found.visible && found.inViewport) {
          spot = { x: found.box.x + found.box.width / 2, y: found.box.y + found.box.height / 2, box: found.box, viewport: found.viewport }
          viewport = found.viewport
        }
      }
      if (wantsCursor(tab)) {
        const direction = c.args.to === 'top' ? 'up' : c.args.to === 'bottom' ? 'down' : c.args.direction || (hasTarget ? '' : 'down')
        await tab.pointTo(spot, { kind: 'scroll', label: t('cursor.scroll'), direction, signal: c.signal })
      }
      if (wheel) {
        if (!viewport) {
          const metrics = await tab.call('scroll', { deltaX: 0, deltaY: 0 })
          viewport = { width: metrics.viewportWidth, height: metrics.viewportHeight }
        }
        const x = spot.center ? Math.round((viewport.width || 0) / 2) : spot.x
        const y = spot.center ? Math.round((viewport.height || 0) / 2) : spot.y
        const hasDelta = c.args.deltaX !== undefined || c.args.deltaY !== undefined
        let dx = Number(c.args.deltaX) || 0
        let dy = Number(c.args.deltaY) || 0
        if (!hasDelta) {
          const horizontal = c.args.direction === 'left' || c.args.direction === 'right'
          const amount = Number(c.args.amount) || Math.round((horizontal ? viewport.width : viewport.height) * 0.8)
          dx = c.args.direction === 'left' ? -amount : c.args.direction === 'right' ? amount : 0
          dy = c.args.direction === 'up' ? -amount : c.args.direction === 'down' || !c.args.direction ? amount : 0
        }
        await tab.wheelAt(x, y, dx, dy, tab.safeInputScale(viewport.width), c.args.modifiers)
        await new Promise(resolve => setTimeout(resolve, 60))
        const after = await tab.call('scroll', { deltaX: 0, deltaY: 0 })
        return { ...after, wheel: true, tabId: tab.handle }
      }
      const value = await tab.call('scroll', { ...target, direction: c.args.direction, amount: c.args.amount, to: c.args.to, deltaX: c.args.deltaX, deltaY: c.args.deltaY })
      const locators = hasTarget ? await locatorsOf(tab, c, [target]) : undefined
      return withLocator({ ...value, tabId: tab.handle }, locators && locators[0])
    })
  },

  async swipe(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const hasTarget = Boolean(target.ref || target.selector)
      let viewport
      let start
      if (hasTarget) {
        const found = await tab.call('bbox', target).catch(() => undefined)
        if (found && found.visible && found.inViewport) {
          start = { x: found.box.x + found.box.width / 2, y: found.box.y + found.box.height / 2 }
          viewport = found.viewport
        }
      }
      if (!viewport) {
        const metrics = await tab.call('scroll', { deltaX: 0, deltaY: 0 })
        viewport = { width: metrics.viewportWidth, height: metrics.viewportHeight }
      }
      if (c.args.startX !== undefined || c.args.startY !== undefined) start = { x: Number(c.args.startX) || 0, y: Number(c.args.startY) || 0 }
      if (!start) start = { x: Math.round(viewport.width / 2), y: Math.round(viewport.height / 2) }
      let end
      if (c.args.endX !== undefined || c.args.endY !== undefined) {
        end = { x: Number(c.args.endX === undefined ? start.x : c.args.endX), y: Number(c.args.endY === undefined ? start.y : c.args.endY) }
      } else {
        // direction is the finger's travel: "up" moves the finger toward the top (content follows).
        const direction = c.args.direction || 'up'
        const horizontal = direction === 'left' || direction === 'right'
        const distance = Number(c.args.distance) || Math.round((horizontal ? viewport.width : viewport.height) * 0.6)
        const dx = direction === 'left' ? -distance : direction === 'right' ? distance : 0
        const dy = direction === 'up' ? -distance : direction === 'down' ? distance : 0
        end = { x: start.x + dx, y: start.y + dy }
      }
      const clampX = value => Math.max(0, Math.min((viewport.width || 1) - 1, Math.round(value)))
      const clampY = value => Math.max(0, Math.min((viewport.height || 1) - 1, Math.round(value)))
      const steps = Math.max(2, Math.min(Number(c.args.steps) || 12, 60))
      const points = []
      for (let index = 0; index <= steps; index += 1) {
        const fraction = index / steps
        points.push({ x: clampX(start.x + (end.x - start.x) * fraction), y: clampY(start.y + (end.y - start.y) * fraction) })
      }
      if (wantsCursor(tab)) await tab.pointTo({ x: points[0].x, y: points[0].y, viewport }, { kind: 'drag', label: t('cursor.swipe'), signal: c.signal })
      const stepMs = c.args.duration ? Math.round(Number(c.args.duration) / steps) : 16
      await tab.swipe(points, tab.safeInputScale(viewport.width), { modifiers: c.args.modifiers, stepMs })
      await sleep(60, c.signal)
      const after = await tab.call('scroll', { deltaX: 0, deltaY: 0 })
      return { ...safePageOf(tab, c.policy), from: points[0], to: points[points.length - 1], scrollX: after.scrollX, scrollY: after.scrollY, tabId: tab.handle }
    })
  },

  async drag(c) {
    const action = c.args.action === 'press' || c.args.action === 'move' || c.args.action === 'release' || c.args.action === 'cancel' ? c.args.action : 'drag'
    if (action !== 'drag') return await stagedDrag(c, action)
    return await onTab(c, async (tab) => {
      const args = {
        startRef: c.args.startRef, startSelector: c.args.startSelector,
        endRef: c.args.endRef, endSelector: c.args.endSelector,
        ...(c.args.endX === undefined ? {} : { endX: c.args.endX }),
        ...(c.args.endY === undefined ? {} : { endY: c.args.endY }),
      }
      const toCoords = c.args.endX !== undefined && c.args.endY !== undefined && !c.args.endRef && !c.args.endSelector
      const info = await tab.call('dragInfo', { ...args, locate: locating(c) })
      const approval = approvalFor(c, tab, 'drag', [info.sourceMeta])
      if (approval) return approval
      const patched = tab.canFrameInput()
      // the patch's own drag is real input that also carries HTML5 drags; method "html5" keeps the page-side one
      const real = tab.canPatchDrag() && c.args.method !== 'html5'
      const presented = tab.isPresented() || await tab.reveal(c.signal)
      let method = c.args.method === 'mouse' || c.args.method === 'html5' ? c.args.method : info.draggable ? 'html5' : 'mouse'
      // A bare point has no element, so HTML5 drag-and-drop cannot target it; mouse input is required.
      if (toCoords) method = 'mouse'
      else if (method === 'mouse' && !patched && !presented) method = 'html5'
      const label = cursorLabel('drag', { meta: info.sourceMeta, description: info.fromDescription }, c.args)
      const from = { ...info.from, viewport: info.viewport }
      const to = { ...info.to, viewport: info.viewport }
      const shown = presented ? await tab.pointTo(from, { kind: 'drag', label, signal: c.signal }) : false
      const glide = shown ? Math.max(0, Number(settings().cursorAnimationMs) || 0) : 0
      if (real) {
        const gliding = shown ? tab.pointTo(to, { kind: 'drag', label, pressed: true, duration: glide, signal: c.signal }) : undefined
        const done = await tab.patchDrag(info.from, info.to, 10)
        if (gliding) await gliding
        method = done.html5 ? 'html5' : 'mouse'
      } else if (method === 'mouse' && patched) {
        // DevTools drag reaches frames and runs while DSH is unfocused or minimized.
        const gliding = shown ? tab.pointTo(to, { kind: 'drag', label, pressed: true, duration: glide, signal: c.signal }) : undefined
        await tab.frameDrag(info.from, info.to, 10)
        if (gliding) await gliding
      } else if (method === 'mouse') {
        const scale = tab.inputScale(info.viewport.width)
        const px = value => Math.round(value * scale)
        const steps = 10
        const stepMs = Math.max(16, Math.round(glide / steps))
        await tab.agentSend({ type: 'mouseMove', x: px(info.from.x), y: px(info.from.y) })
        await tab.agentSend({ type: 'mouseDown', x: px(info.from.x), y: px(info.from.y), button: 'left', clickCount: 1 })
        const gliding = shown ? tab.pointTo(to, { kind: 'drag', label, pressed: true, duration: stepMs * steps, signal: c.signal }) : undefined
        for (let step = 1; step <= steps; step += 1) {
          const x = info.from.x + ((info.to.x - info.from.x) * step) / steps
          const y = info.from.y + ((info.to.y - info.from.y) * step) / steps
          await tab.agentSend({ type: 'mouseMove', x: px(x), y: px(y), modifiers: ['leftButtonDown'] })
          await sleep(stepMs, c.signal)
        }
        if (gliding) await gliding
        await tab.agentSend({ type: 'mouseUp', x: px(info.to.x), y: px(info.to.y), button: 'left', clickCount: 1 })
      } else {
        if (shown) await tab.pointTo(to, { kind: 'drag', label, pressed: true, duration: glide, signal: c.signal })
        await tab.call('html5Drag', args)
      }
      tab.markCursor({ pressed: false })
      await tab.settle(c.signal)
      return withLocator({ ...pageOf(tab), from: info.fromDescription, to: info.toDescription, method }, info.fromLocator ? { from: info.fromLocator, to: info.toLocator || null } : undefined)
    })
  },

  async upload(c) {
    return await onTab(c, async (tab) => {
      const files = Array.isArray(c.args.files) ? c.args.files : []
      const total = files.reduce((sum, file) => sum + Math.max(0, Number(file.size) || 0), 0)
      if (total > TAB_FILE_MEMORY && !keepsFilesOnDisk(tab)) {
        throw fail('TOO_LARGE', `the files have ${(total / 1024 ** 3).toFixed(1)} GB together, but a browser tab of DSH keeps attached files in its memory, about 2 GB in all; attach fewer or smaller files at a time`)
      }
      const token = String(c.args.token || '')
      const progress = transferProgress(tab, total)
      const staged = []
      let moved = 0
      try {
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index]
          const size = Math.max(0, Number(file.size) || 0)
          const id = randomId().slice(0, 16)
          await tab.call('blobSeed', { id })
          staged.push({ id, name: file.name, mime: file.mime, size })
          for (let offset = 0; offset < size;) {
            if (c.signal && c.signal.aborted) throw fail('CANCELLED', 'the upload was cancelled')
            const bytes = await fetchUploadPiece(token, index, offset, Math.min(UPLOAD_RANGE, size - offset), c.signal)
            if (bytes.length === 0) throw fail('UPLOAD_FAILED', `${file.name} became shorter while it was being uploaded`)
            for (let at = 0; at < bytes.length; at += UPLOAD_PIECE) {
              await tab.call('blobChunk', { id, chunk: base64FromBytes(bytes.subarray(at, at + UPLOAD_PIECE)) }, { timeoutMs: 30_000 })
            }
            offset += bytes.length
            moved += bytes.length
            progress(moved)
          }
        }
        const { locator, ...value } = await tab.call('attachFiles', { ...targetArgs(c.args), files: staged, locate: locating(c) }, { timeoutMs: 30_000 })
        return withLocator({ ...pageOf(tab), ...value }, locator)
      } catch (error) {
        for (const file of staged) tab.call('blobDrop', { id: file.id }, { timeoutMs: 5000 }).catch(noop)
        throw error
      }
    })
  },

  async dialog(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('dialog', { mode: c.args.mode, accept: c.args.accept === true, promptText: c.args.promptText })
      tab.store.patch({ dialogsAlways: value.policy && value.policy.mode === 'always' && value.policy.accept === true })
      return { ...value, tabId: tab.handle }
    })
  },

  async evaluate(c) {
    return await onTab(c, async (tab) => {
      const source = String(c.args.source || '')
      const approval = scriptApproval(c, tab, 'run JavaScript in the browser page', source)
      if (approval) return approval
      const origin = scriptOrigin(tab)
      const target = targetArgs(c.args)
      const hasTarget = Boolean(target.ref || target.selector)
      await tab.ensureRuntime()
      if (hasTarget) await tab.call('takeElement', target)
      const maxChars = Math.max(1000, Number(c.args.maxChars) || 30_000)
      const code = `(async () => {
  const api = window.__dshBetterBrowser
  if (${JSON.stringify(origin)} !== '' && location.origin !== ${JSON.stringify(origin)}) return { ok: false, changed: true, message: 'the page moved to ' + location.origin + ' before the script ran; check the tab and retry' }
  const target = ${hasTarget ? 'api.takeLastElement()' : 'undefined'}
  try {
    const fn = (${evalWrapper(source)})
    const value = typeof fn === 'function' ? await fn(target) : await fn
    return { ok: true, result: api.serialize(value, ${maxChars}) }
  } catch (error) {
    return { ok: false, message: String(error && error.stack ? error.stack : error).slice(0, 4000) }
  }
})()`
      let outcome
      try {
        outcome = await tab.exec(code, commandBudget(c), 'the script')
      } catch (error) {
        if (error && error.code === 'PAGE_BUSY') throw error
        throw fail('EVAL_ERROR', `the script could not run: ${errorMessage(error)}`)
      }
      if (outcome && outcome.changed) throw fail('PAGE_CHANGED', outcome.message)
      if (!outcome || outcome.ok !== true) throw fail('EVAL_ERROR', outcome && outcome.message ? outcome.message : 'the script failed')
      return { ...pageOf(tab), ...outcome.result }
    })
  },

  async highlight(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('highlight', { ...targetArgs(c.args), label: c.args.label, durationMs: c.args.durationMs })
      return { ...pageOf(tab), ...value }
    })
  },

  async emulate(c) {
    return await onTab(c, async (tab) => {
      const args = c.args
      const clear = Array.isArray(args.clear) ? args.clear.filter(key => Object.hasOwn(ENVIRONMENT_GROUPS, key)) : []
      await tab.setEnvironment(args.reset ? {} : nextEnvironment(tab.environment, environmentInput(args.environment || {}), clear))
      let reload = false
      if (args.reset) {
        reload = tab.setEmulation(undefined)
        tab.setZoom(1)
      } else if (args.device === 'none') {
        // the plain pane again; unlike reset, the environment and zoom stay
        reload = tab.setEmulation(undefined)
      } else {
        if (args.device || args.width || args.height || args.userAgent || typeof args.touch === 'boolean') {
          const preset = args.device ? DEVICES[args.device] : undefined
          const current = tab.state.emulation
          const width = Number(args.width) || (preset && preset.width) || (current && current.width) || 1280
          const height = Number(args.height) || (preset && preset.height) || (current && current.height) || 800
          const userAgent = args.userAgent || (preset ? preset.userAgent : current && current.userAgent)
          const touch = typeof args.touch === 'boolean' ? args.touch : preset ? Boolean(preset.touch) : Boolean(current && current.touch)
          const onlyTouch = current && !args.device && !args.width && !args.height && !args.userAgent
          const device = args.device || (onlyTouch ? current.device : 'custom')
          const label = preset ? preset.label : onlyTouch ? current.label : `${width}×${height}`
          reload = tab.setEmulation({ device, label, width, height, userAgent, touch })
        }
        if (args.zoom !== undefined) tab.setZoom(args.zoom)
      }
      await tab.syncDevice()
      if (reload && tab.state.url) {
        const wait = tab.waitFor('load', commandBudget(c, 5000), c.signal, { fresh: true })
        tab.reload()
        await wait
      }
      await sleep(150, c.signal)
      const state = tab.state
      return {
        ...safePageOf(tab, c.policy),
        emulation: state.emulation ? { active: true, ...state.emulation } : { active: false },
        environment: { ...tab.environment },
        patched: tab.emulationPatched(),
        touchPatched: tab.touchDevicePatched(),
        // a guest that is not ready yet gets the device when its first page loads
        touchDevice: tab.touchEmulated() || (Boolean(tab.deviceMetrics()) && !tab.canEmulateEnvironment()),
        zoom: state.emulation ? Math.round(state.fit * 100) / 100 : state.zoom,
        fitted: Boolean(state.emulation) && state.fit < 1,
        reloaded: reload,
      }
    }, { checkPolicy: false })
  },

  async pdf(c) {
    return await onTab(c, async (tab) => {
      const element = tab.requireElement()
      const data = await withTimeout(element.printToPDF({
        landscape: c.args.landscape === true,
        printBackground: c.args.printBackground !== false,
        pageSize: c.args.pageSize || 'A4',
      }), 60_000, 'PDF_FAILED', 'printing to PDF timed out')
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
      if (bytes.length === 0) throw fail('PDF_FAILED', 'the page printed to an empty PDF')
      return { ...pageOf(tab), pdfBase64: base64FromBytes(bytes) }
    })
  },

  async mock(c) {
    const action = c.args.action
    if (action === 'add') {
      return await onTab(c, async (tab) => {
        const spec = c.args.rule && typeof c.args.rule === 'object' ? c.args.rule : {}
        if (!spec.url) throw fail('INVALID_ARGS', 'add needs url')
        const typed = Array.isArray(spec.types)
        if (typed && !tab.canFullMocks()) {
          const bridge = desktopBridge()
          const patched = Boolean(bridge && typeof bridge.fetch === 'function')
          throw fail('INVALID_ARGS', `types need ${patched ? '' : 'the DSH patch of plugin 1.7 or later (npm run dsh:patch with DSH closed) and '}the setting fullMocks; without them a rule answers fetch/XHR and sendBeacon only`)
        }
        const answers = spec.socket ? [...(spec.socket.greeting || []), ...(spec.socket.replies || []).flatMap(reply => [].concat(reply.send))].join(' | ') : spec.base64 ? '' : spec.body
        const kinds = typed ? spec.types.slice(0, -1).join(', ') + (spec.types.length > 1 ? ' and ' : '') + spec.types[spec.types.length - 1] : ''
        const what = spec.socket ? 'answer the page\'s WebSocket in its place' : typed ? `replace the page's ${kinds} requests` : 'replace responses of the page\'s requests'
        const approval = scriptApproval(c, tab, what, `${mockSummary(spec)}${answers ? `: ${answers}` : ''}`)
        if (approval) return approval
        if (tab.mocks.length >= MAX_MOCKS) throw fail('TOO_MANY_MOCKS', `this tab already has ${MAX_MOCKS} mock rules; remove some with action "remove" or "clear"`)
        tab.mockSeq += 1
        const rule = { ...spec, id: `m${tab.mockSeq}`, hits: 0, left: Number.isInteger(spec.times) ? spec.times : Infinity }
        tab.mocks.push(rule)
        try {
          await tab.syncMocks()
        } catch (error) {
          if (!typed) throw error
          tab.mocks = tab.mocks.filter(item => item !== rule)
          await tab.syncMocks().catch(noop)
          throw error
        }
        return { ...pageOf(tab), action, mock: publicMock(rule), mocks: tab.mocks.map(publicMock), fromFirstRequest: typed || tab.earlyHas(rule.socket ? 'sockets' : 'network'), ...(typed ? { inBrowser: true } : {}) }
      })
    }
    return await onTab(c, async (tab) => {
      const before = tab.mocks.length
      if (action === 'remove') {
        tab.mocks = tab.mocks.filter(rule => rule.id !== c.args.id)
        if (tab.mocks.length === before) throw fail('NOT_FOUND', `tab ${tab.handle} has no mock ${c.args.id}; use action "list"`)
      } else if (action === 'clear') {
        tab.mocks = []
      }
      if (tab.mocks.length !== before) await tab.syncMocks().catch(noop)
      else await tab.refreshFetchHits().catch(noop)
      return { ...pageOf(tab), action, removed: before - tab.mocks.length, mocks: tab.mocks.map(publicMock) }
    }, { allowPaused: true, checkPolicy: false })
  },

  async websocket(c) {
    const action = c.args.action
    const read = (tab, id, limit) => tab.call('sockets', { id, limit, search: c.args.search, clear: action === 'messages' && c.args.clear === true })
    if (action === 'list' || action === 'messages') {
      return await onTab(c, async (tab) => ({ ...(await read(tab, c.args.socket, c.args.limit ?? (action === 'list' ? 3 : 100))), tabId: tab.handle, action }), READS)
    }
    return await onTab(c, async (tab) => {
      const method = action === 'send' ? 'socketPush' : 'socketClose'
      if (action === 'send') {
        const { sockets } = await read(tab, c.args.socket, 1)
        const open = sockets.filter(socket => socket.state === 'open')
        const target = c.args.socket ? sockets[0] : open.length === 1 ? open[0] : undefined
        if (target && !target.mocked) {
          const approval = scriptApproval(c, tab, 'send the page a WebSocket message as if its server did', `${target.url}: ${c.args.data}`)
          if (approval) return approval
        }
      }
      const done = await tab.call(method, { id: c.args.socket, data: c.args.data, code: c.args.code, reason: c.args.reason })
      if (action === 'close') await sleep(50)
      return { ...(await read(tab, done.id, 5)), tabId: tab.handle, action, socketId: done.id }
    })
  },

  async storage(c) {
    const action = c.args.action
    return await onTab(c, async (tab) => {
      const jarred = tab.canJarCookies() && Boolean(jarAddress(tab.state.url)) && (c.args.area === 'cookies' || (action === 'list' && !c.args.area))
      if (!jarred && action === 'set' && c.args.area === 'cookies' && c.args.cookie && c.args.cookie.httpOnly === true) {
        throw fail('COOKIES_UNREACHABLE', tab.canJarCookies()
          ? 'the cookie jar takes sites with a dotted name, localhost or an IPv4 address; here only the cookies a page can set are reachable, and a page cannot set an HttpOnly cookie'
          : 'a page cannot set an HttpOnly cookie; that needs the cookie jar: the setting httpOnlyCookies with the DSH patch of plugin 1.7 or later')
      }
      if (action !== 'list') {
        const what = action === 'get' ? 'read stored values of the site' : action === 'set' ? 'write a stored value of the site' : 'delete a stored value of the site'
        const detail = action === 'set' ? `${c.args.area} "${c.args.name}" = ${c.args.value ?? ''}` : `${c.args.area} ${c.args.name ? `"${c.args.name}"` : '(every value)'}`
        const approval = scriptApproval(c, tab, what, detail)
        if (approval) return approval
      }
      if (jarred) return await jarStorage(c, tab, action)
      const value = await tab.call('storage', { action, area: c.args.area, name: c.args.name, value: c.args.value, cookie: c.args.cookie, origin: scriptOrigin(tab) }, { timeoutMs: 10_000 })
      return { ...pageOf(tab), ...value }
    }, action === 'list' || action === 'get' ? READS : {})
  },

  /** Phases: prepare (find the file, the default), pull (send it to the host) and drop (let it go). */
  async download(c) {
    const phase = c.args.phase === 'pull' || c.args.phase === 'drop' ? c.args.phase : 'prepare'
    return await onTab(c, async (tab) => {
      const id = String(c.args.id || '')
      if (phase === 'drop') {
        await tab.call('downloadDrop', { id }, { timeoutMs: 5000 }).catch(noop)
        return { ...pageOf(tab), dropped: true }
      }
      if (phase === 'pull') return await pullDownload(c, tab, id)
      if (c.args.url) {
        let target
        try { target = new URL(String(c.args.url), tab.state.url) } catch (_) { throw fail('INVALID_ARGS', `not a URL: ${clip(String(c.args.url), 200)}`) }
        if (isWebUrl(target.href)) assertAgentAllowed(target.href, c.policy)
      }
      const maxBytes = Math.max(1, Math.min(Number(c.args.maxBytes) || DOWNLOAD_MAX_BYTES, DOWNLOAD_MAX_BYTES))
      const file = await tab.call('downloadPrepare', { ...targetArgs(c.args), url: c.args.url, maxBytes }, { timeoutMs: 90_000, signal: c.signal })
      return { ...pageOf(tab), file: { id: file.id, name: file.name, mime: file.mime, size: file.size, exact: file.exact === true, url: file.url, source: file.source } }
    }, READS)
  },

  async trace(c) {
    const action = c.args.action
    const session = c.session
    if (action === 'start') {
      const trace = session.startTrace({ screenshots: c.args.screenshots !== false, video: c.args.video === true })
      const video = trace.video ? (trace.video.error ? { error: trace.video.error } : { recording: true }) : undefined
      return { action, tabs: session.tabs.size, ...(video ? { video } : {}) }
    }
    if (action === 'stop') {
      const result = await session.stopTrace()
      return result ? { action, active: true, ...result } : { action, active: false }
    }
    if (action === 'video') {
      const video = session.traceVideo
      if (!video || video.id !== c.args.id) throw fail('NOT_FOUND', 'the trace video is no longer in the browser')
      const offset = Math.max(0, Number(c.args.offset) || 0)
      const bytes = new Uint8Array(await video.blob.slice(offset, offset + TRACE_CHUNK).arrayBuffer())
      return { base64: base64FromBytes(bytes), bytes: bytes.length }
    }
    if (action === 'drop') {
      session.traceVideo = undefined
      return { action }
    }
    throw fail('INVALID_ARGS', `unknown trace action "${action}"`)
  },

  async lock(c) {
    const tab = c.session.resolveTab(c.args.tabId)
    if (tab.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    const locked = c.args.action === 'lock'
    tab.store.patch({ locked: locked ? { message: clip(c.args.message || '', 200) } : undefined })
    tab.touchTurn({ unlocked: !locked })
    if (!locked) tab.returnFocus()
    return { tabId: tab.handle, locked }
  },

  async takeover(c) {
    const tab = c.session.resolveTab(c.args.tabId)
    const timeoutMs = Math.max(10_000, Number(c.args.timeoutMs) || 600_000)
    const stop = tab.revealOnReturn(c.signal)
    try {
      const outcome = await tab.requestUser(String(c.args.message || ''), timeoutMs, c.signal)
      return { ...safePageOf(tab, c.policy), outcome }
    } finally {
      stop()
    }
  },

  /** The sign-in of the tab's site and the sites the host named, from every tab of its cookie jar. */
  async stateCollect(c) {
    return await onTab(c, async (tab) => {
      if (!isWebUrl(tab.state.url)) throw fail('NO_PAGE', 'the tab has no web page; open the site whose sign-in to save first')
      const patterns = Array.isArray(c.args.sites) && c.args.sites.length ? c.args.sites.map(String) : [new URL(tab.state.url).hostname.replace(/^www\./, '')]
      const jar = tab.canJarCookies()
      const cookies = new Map()
      const origins = new Map()
      const skipped = []
      const used = []
      for (const other of jarTabs(c.session, tab)) {
        const url = new URL(other.state.url)
        if (!patterns.some(pattern => matchHostPattern(pattern, url))) continue
        if (!agentDecision(url.href, c.policy).allowed) {
          skipped.push({ tabId: other.handle, reason: 'outside the site policy' })
          continue
        }
        let found
        try {
          found = await other.call('stateCollect', {}, { timeoutMs: 10_000, signal: c.signal })
        } catch (error) {
          skipped.push({ tabId: other.handle, reason: clip(errorMessage(error), 200) })
          continue
        }
        used.push(other)
        // the page sees neither the domain, the path nor the expiry of a cookie
        if (!jar || !jarAddress(other.state.url)) {
          for (const item of Array.isArray(found.cookies) ? found.cookies : []) {
            cookies.set(`${item.name}\n${found.host}`, { name: item.name, value: item.value, domain: found.host, path: '/', expires: -1, httpOnly: false, secure: found.secure === true, sameSite: 'Lax' })
          }
        }
        if (Array.isArray(found.localStorage) && found.localStorage.length) origins.set(found.origin, { origin: found.origin, localStorage: found.localStorage })
      }
      if (jar) {
        // what the used tabs get, and what the jar holds for the sites named, within the site policy
        const urls = [...new Set(used.map(other => jarAddress(other.state.url)).filter(Boolean))].slice(0, 20)
        const domains = [...new Set(patterns.map(patternDomain).filter(Boolean))].slice(0, 20)
        const sent = urls.length ? (await tab.jarCookies({ action: 'get', urls })).cookies || [] : []
        const held = domains.length ? (await tab.jarCookies({ action: 'get', domains })).cookies || [] : []
        const named = (item) => {
          const host = String(item.domain || '').replace(/^\./, '')
          let url
          try { url = new URL(`https://${host}/`) } catch (_) { return false }
          return patterns.some(pattern => matchHostPattern(pattern, url)) && cookieHostAllowed(host, c.policy, used)
        }
        for (const item of [...sent, ...held.filter(named)]) {
          const cookie = stateCookieOf(item)
          cookies.set(`${cookie.name}\n${cookie.domain}\n${cookie.path}`, cookie)
        }
      }
      return { ...pageOf(tab), ...(tab.profile ? { profile: tab.profile } : {}), tabs: used.length, skipped, jar, state: { cookies: [...cookies.values()], origins: [...origins.values()] } }
    }, READS)
  },

  /** Put a saved sign-in into the tab's cookie jar: open tabs of its sites now, the others when a tab opens them. */
  async stateApply(c) {
    return await onTab(c, async (tab) => {
      const bytes = await fetchBlob(String(c.args.token || ''), c.signal)
      let state
      try {
        state = JSON.parse(new TextDecoder().decode(bytes))
      } catch (_) {
        throw fail('INVALID_ARGS', 'the saved sign-in did not arrive as JSON')
      }
      const pending = pendingState(tab, state)
      const tabs = jarTabs(c.session, tab)
      // with the cookie channel the cookies go straight into the jar, HttpOnly ones too; pages get their localStorage
      // and the cookies of hosts the channel does not take
      let jar
      let placed = []
      if (tab.canJarCookies()) {
        const now = Date.now() / 1000
        const live = (Array.isArray(state.cookies) ? state.cookies : []).filter(cookie => cookie && typeof cookie.name === 'string' && typeof cookie.domain === 'string' && !(Number(cookie.expires) > 0 && Number(cookie.expires) < now))
        const allowed = live.filter(cookie => cookieHostAllowed(cookie.domain, c.policy, tabs))
        const fitting = allowed.filter(jarCookieFits)
        const done = fitting.length ? await tab.jarCookies({ action: 'set', cookies: fitting.map(jarCookieOf) }) : { set: 0, failed: [] }
        const failed = new Set((Array.isArray(done.failed) ? done.failed : []).map(item => item.index))
        placed = fitting.filter((_cookie, index) => !failed.has(index))
        const set = Number(done.set) || 0
        jar = { set, refused: fitting.length - set, outside: live.length - allowed.length }
        pending.cookies = pending.cookies.filter(cookie => !jarCookieFits(cookie))
        pending.httpOnly = live.filter(cookie => cookie.httpOnly === true && !jarCookieFits(cookie)).length
      }
      const applied = []
      for (const other of tabs) {
        if (!agentDecision(other.state.url, c.policy).allowed) continue
        const part = takeStatePart(pending, other.state.url)
        const page = new URL(other.state.url)
        const inJar = placed.filter(cookie => cookieDomainMatches(cookie.domain, page.hostname.toLowerCase())).length
        if (!part && !inJar) continue
        try {
          const done = part ? await other.call('stateApply', part, { timeoutMs: 10_000, signal: c.signal }) : { origin: page.origin, cookies: 0, stored: 0, failed: [] }
          applied.push({ tabId: other.handle, origin: done.origin, cookies: done.cookies + inJar, values: done.stored, refused: Array.isArray(done.failed) ? done.failed.length : 0 })
          other.reload()
        } catch (error) {
          applied.push({ tabId: other.handle, origin: part ? part.origin : page.origin, error: clip(errorMessage(error), 200) })
        }
      }
      c.session.keepPendingState(pending)
      return { ...pageOf(tab), applied, waiting: pendingSummary(pending), httpOnly: pending.httpOnly, expired: pending.expired, ...(jar ? { jar } : {}) }
    })
  },

  async session(c) {
    const session = c.session
    const action = c.args.action
    if (action === 'reset') {
      const reloaded = session.reset()
      return { generation: session.generation, reloaded }
    }
    if (action === 'clear_storage') {
      return await onTab(c, async (tab) => {
        const value = await tab.call('clearStorage', {}, { timeoutMs: 20_000 })
        tab.reload()
        return { ...value, tabId: tab.handle }
      })
    }
    return {
      cookieScope: settings().cookieScope,
      scopeNote: session.scopeNote(),
      generation: session.generation,
      tabs: session.list().map(item => ({ ...item, ...safePageOf(session.tabByHandle(item.tabId), c.policy) })),
      mounted: manager.mountedSession() === session.id,
      visible: document.visibilityState === 'visible',
      capabilities: patchCapabilities(),
    }
  },

  async proxy(c) {
    if (c.args.action === 'jar') return await proxyJar(c)
    if (c.args.action === 'wait') return await proxyWait(c)
    throw fail('INVALID_ARGS', 'the proxy command takes action jar or wait')
  },
}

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
