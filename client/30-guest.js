/* ------------------------------------------------------------------ */
/* Page runtime. Serialized with Function#toString and installed into */
/* the guest page's main world through webview.executeJavaScript, so  */
/* it must not reference anything outside its own body.               */
/* ------------------------------------------------------------------ */

/**
 * How captured traffic hides secrets. The page runtime gets it serialized next to it (so it must
 * not reference anything outside its own body either) for what its hooks capture; the client uses
 * it for what the network channel of the DSH patch returns, which never goes into the page.
 * `typed` is what the user typed into the password, one-time code and card fields of the page.
 */
function secretKit() {
  'use strict'
  /** Field names whose values captured traffic never shows, matched on the name split at camelCase. */
  const SECRET_FIELD = /pass(?:word|wd|phrase|code)|^pass$|pwd|secret|token|credential|^auth(?:orization)?$|(?:api|private|access|client)[_-]?key|session[_-]?(?:id|key)|card[_-]?num|cc[_-]?num|cvc|cvv|csc|security[_-]?code|(?:^|[^a-z])(?:otp|ssn|pin)(?:$|[^a-z])/
  const secretField = name => SECRET_FIELD.test(String(name).replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase())
  const MASK = '••••'

  function withoutTyped(text, typed) {
    let out = text
    for (const secret of Array.isArray(typed) ? typed : []) {
      if (typeof secret !== 'string' || secret.length < 3) continue
      for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) out = out.split(form).join(MASK)
    }
    return out
  }

  /** A JSON string or number after a key; the text is masked in place, so long numbers and broken JSON stay as they were. */
  const JSON_FIELD = /"((?:[^"\\\n]|\\.){1,200})"(\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*)/g

  /** Form-encoded pairs with the values of secret fields taken out. */
  function maskPairs(text) {
    return text.split('&').map((pair) => {
      const at = pair.indexOf('=')
      if (at <= 0) return pair
      let key = pair.slice(0, at)
      try { key = decodeURIComponent(key.replace(/\+/g, ' ')) } catch (_) { /* keep it encoded */ }
      return secretField(key) && at < pair.length - 1 ? `${pair.slice(0, at)}=${MASK}` : pair
    }).join('&')
  }

  /** Captured text (its first `max` characters) with secret fields (JSON or form fields) and typed secrets taken out. */
  function maskText(text, typed, max = 262144) {
    let out = String(text).slice(0, max)
    const trimmed = out.trim()
    if (out.includes('"')) {
      out = out.replace(JSON_FIELD, (match, key, colon, value) => {
        let name = key
        try { name = JSON.parse(`"${key}"`) } catch (_) { /* keep it escaped */ }
        return value !== '""' && secretField(name) ? `"${key}"${colon}"${MASK}"` : match
      })
    } else if (/^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(trimmed)) {
      out = maskPairs(trimmed)
    }
    return withoutTyped(out, typed)
  }

  /** An address with the values of secret query and fragment parameters and typed secrets taken out. */
  function maskUrl(url, typed) {
    const text = String(url)
    const query = text.indexOf('?')
    const hash = text.indexOf('#')
    const end = hash < 0 ? text.length : hash
    let out = query >= 0 && query < end ? `${text.slice(0, query + 1)}${maskPairs(text.slice(query + 1, end))}` : text.slice(0, end)
    if (hash >= 0) out += `#${maskPairs(text.slice(hash + 1))}`
    return withoutTyped(out, typed)
  }

  return { MASK, secretField, withoutTyped, maskText, maskUrl }
}

function guestRuntime(NONCE, VERSION, OPTIONS, SECRETS) {
  'use strict'
  const KEY = '__dshBetterBrowser'
  const previous = window[KEY]
  if (previous && previous.version === VERSION) return { installed: false }
  const netMode = (OPTIONS && OPTIONS.networkCapture) || 'off'

  const debug = typeof console.debug === 'function' ? console.debug.bind(console) : () => {}
  const report = (type, payload) => {
    try { debug(`__dshbb:${NONCE}:${type}:${JSON.stringify(payload)}`) } catch (_) { /* best effort */ }
  }

  const state = {
    refs: new Map(),
    elementRefs: new WeakMap(),
    seq: 0,
    dialogs: [],
    dialogsSinceSnapshot: 0,
    dialogPolicy: { mode: 'default', accept: false, promptText: undefined },
    network: [],
    networkClearedAt: 0,
    netHeaders: netMode === 'headers' || netMode === 'bodies',
    netBodies: netMode === 'bodies',
    pending: 0,
    lastActivity: Date.now(),
    blobs: new Map(),
    highlight: null,
    lastElement: null,
    probe: null,
    perf: freshPerf(),
    design: freshDesign(),
    freeze: null,
    flow: null,
    lastPointer: null,
    lock: { on: false, armed: false, armTimer: 0, reportedAt: 0, handlers: [] },
    objectUrls: new Map(),
    downloadIntents: [],
    downloads: new Map(),
    mocks: [],
    socketMocks: [],
    sockets: [],
    socketSeq: 0,
    visual: undefined,
    tracing: Boolean(OPTIONS && OPTIONS.trace),
    geo: undefined,
    geoWatches: undefined,
  }
  // Requests the patch's early script held since the document started; the runtime sends them on.
  let earlyNetwork
  try {
    earlyNetwork = window.__dshEarlyNetwork ? window.__dshEarlyNetwork.take() : undefined
  } catch (_) {
    earlyNetwork = undefined
  }
  const pageFetch = earlyNetwork && typeof earlyNetwork.fetch === 'function' ? earlyNetwork.fetch : window.fetch
  const nativeFetch = typeof pageFetch === 'function' ? pageFetch.bind(window) : undefined
  // Closed shadow roots: the patch's early script remembers the ones attached before the runtime came, the runtime the later ones.
  let earlyShadow
  try {
    earlyShadow = window.__dshEarlyShadow ? window.__dshEarlyShadow.take() : undefined
  } catch (_) {
    earlyShadow = undefined
  }
  const closedRoots = new WeakMap()
  const ownHosts = new WeakSet()
  const frameShadows = new WeakMap()
  const nativeAttachShadow = earlyShadow && typeof earlyShadow.attachShadow === 'function'
    ? earlyShadow.attachShadow
    : (typeof Element === 'function' ? Element.prototype.attachShadow : undefined)

  class Coded extends Error {
    constructor(code, message) { super(message); this.code = code }
  }
  const coded = (code, message) => new Coded(code, message)

  // @guest-modules

  /* ---------------- install ---------------- */

  const methods = {
    info: pageInfo,
    snapshot,
    find,
    bbox,
    prepare,
    pointInfo,
    frameBox,
    inspect,
    pick,
    hit,
    region,
    selection,
    content,
    setText,
    selectOptions,
    fillField,
    syntheticClick,
    syntheticKey,
    focusTarget,
    focusIn,
    active,
    clearField,
    readValue,
    scroll,
    dragInfo,
    html5Drag,
    scrollTo: scrollToPoint,
    hideFixed,
    probeArm,
    probeRead,
    blobSeed,
    blobChunk,
    blobDrop,
    attachFiles,
    dialog,
    network,
    typedSecrets,
    netConfig,
    mockSet,
    sockets,
    socketPush,
    socketClose,
    popupState,
    popupMessage,
    openerState,
    openerMessage,
    traceSet,
    geoSet,
    permSet,
    visualStart,
    visualMasks,
    visualEnd,
    audit,
    auditTargets,
    locateAll,
    performance: performanceReport,
    designStart,
    designStop,
    designLayout,
    designSetTool,
    designSelect,
    designText,
    designStyle,
    designHide,
    designAnnotate,
    designNoteText,
    designUndo,
    designClear,
    designGet,
    designPrepareCapture,
    freezeStart,
    freezeStop,
    freezeGet,
    recordStart,
    recordStop,
    recordGet,
    lockKeys,
    armKeys,
    check,
    expect,
    highlight,
    clearStorage,
    storage,
    stateCollect,
    stateApply,
    downloadPrepare,
    downloadChunk,
    downloadDrop,
    takeElement,
    serialize,
  }

  const toError = error => ({ code: error && typeof error.code === 'string' ? error.code : 'PAGE_ERROR', message: String(error && error.message ? error.message : error) })

  const api = {
    version: VERSION,
    call(method, args) {
      const fn = methods[method]
      if (typeof fn !== 'function') return { __error: { code: 'UNSUPPORTED', message: `unknown page method ${method}` } }
      try {
        const value = fn(args || {})
        if (value && typeof value.then === 'function') return value.then(result => ({ value: result }), error => ({ __error: toError(error) }))
        return { value }
      } catch (error) {
        return { __error: toError(error) }
      }
    },
    takeLastElement() {
      const el = state.lastElement
      state.lastElement = null
      return el
    },
    serialize,
  }

  installDialogs(window)
  if (OPTIONS && Array.isArray(OPTIONS.mocks)) mockSet({ rules: OPTIONS.mocks })
  installNetwork(earlyNetwork)
  installSockets()
  installShadowMemory()
  if (!(OPTIONS && OPTIONS.popups === false)) installPopups()
  if (OPTIONS && OPTIONS.opener) installOpener(OPTIONS.opener)
  installDownloads()
  installPerf()
  installProbe()
  installShortcuts()
  if (OPTIONS && OPTIONS.touch) installTouch()
  if (OPTIONS && OPTIONS.geo) geoSet({ geo: OPTIONS.geo })
  if (OPTIONS && OPTIONS.permissions) permSet(OPTIONS.permissions)
  // Position calls the patch's early script held go out now, through the emulated position if set.
  try {
    if (window.__dshEarlyGeo) window.__dshEarlyGeo.release()
  } catch (_) { /* the page keeps waiting until the early script lets go by itself */ }
  try { window.addEventListener('pointermove', (event) => { state.lastPointer = { x: event.clientX, y: event.clientY } }, true) } catch (_) { /* best effort */ }
  try {
    Object.defineProperty(window, KEY, { value: api, configurable: true, enumerable: false, writable: false })
  } catch (_) {
    window[KEY] = api
  }
  report('ready', { url: location.href })
  return { installed: true }
}
