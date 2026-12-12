#!/usr/bin/env node
/**
 * Adds lease-scoped input for Sidebar browser guests to an installed DSH Desktop,
 * plus a read-only CPU-profiling, code-coverage and memory-sampling channel
 * (Profiler/Performance.getMetrics, and HeapProfiler's allocation sampling with garbage collection,
 * never a heap snapshot), a focus-emulation switch (the page acts as focused while the
 * user types in the DSH chat), an emulation channel (media features, time zone, locale, phone and
 * tablet viewports with touch and their Client Hints, pixel ratio, CPU and network throttling), an
 * early-script channel (fixed scripts that hold a page's first requests, sockets and position calls
 * until the plugin's page runtime is in place, remember closed shadow roots and give a popup its
 * opener from the start), a drag channel (a real HTML5 drag-and-drop between two points), a
 * cookie channel (the cookies of the guest's own cookie jar for given addresses or domains, HttpOnly
 * ones included, and setting or removing them there), a network channel (a log of every request
 * of the guest and of its frames of other sites, with headers but never the values of Cookie,
 * Set-Cookie and Authorization, and the bodies of logged requests on request), a fetch channel
 * (declarative rules that answer or fail the guest's page loads, scripts, styles, images, fonts
 * and media in place of the network), a frames channel (one fixed reading function of the patch
 * run in a frame of the guest: what a frame of another site shows, with passwords and card numbers
 * masked inside the frame, and where one of its elements is) and a proxy channel (the proxy of the
 * guest's session: the system one, none or one checked proxy server, with the login of an http(s)
 * proxy answered only to that proxy).
 * Two insertions inside resources/app.asar: IPC handlers in lib/main.js and
 * `dshDesktop.browser.input`/`.profile`/`.focus`/`.emulate`/`.early`/`.drag`/`.cookies`/`.network`/
 * `.fetch`/`.frames`/`.proxy` with `.patchLevel` in lib/preload-app.cjs. The original archive is kept next to it.
 *
 *   node scripts/dsh-patch.mjs status|apply|revert [--app <path to app.asar>]
 *
 * Quit DSH (tray → Quit) before apply or revert. A DSH update replaces app.asar and drops the
 * patch; run apply again after updating. apply also replaces an older version of the patch.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PATCH_MARK = 'dsh-better-browser: guest-input v1'
// A rename must not make an already patched archive look safe to patch a second time.
const PREVIOUS_PACKAGE = 'dsh-cursor-browser'
const PREVIOUS_MARK = `${PREVIOUS_PACKAGE}: guest-input v1`
export const INPUT_CHANNEL = 'dsh-desktop:browser-input'
export const PROFILE_CHANNEL = 'dsh-desktop:browser-profile'
export const FOCUS_CHANNEL = 'dsh-desktop:browser-focus'
export const EMULATION_CHANNEL = 'dsh-desktop:browser-emulation'
export const EARLY_CHANNEL = 'dsh-desktop:browser-early'
export const DRAG_CHANNEL = 'dsh-desktop:browser-drag'
export const COOKIES_CHANNEL = 'dsh-desktop:browser-cookies'
export const NETWORK_CHANNEL = 'dsh-desktop:browser-network'
export const FETCH_CHANNEL = 'dsh-desktop:browser-fetch'
export const FRAMES_CHANNEL = 'dsh-desktop:browser-frames'
export const PROXY_CHANNEL = 'dsh-desktop:browser-proxy'
/** What the window learns from `dshDesktop.browser.patchLevel`; 1.6 patches have none. */
export const PATCH_LEVEL = 3

const PACKAGE_NAME = '@deepseek-ai/dsh-desktop'
const MAIN_FILE = 'lib/main.js'
const PRELOAD_FILE = 'lib/preload-app.cjs'
const BACKUP_SUFFIX = '.dsh-better-browser.bak'
const TEMP_SUFFIX = '.dsh-better-browser.tmp'
const BLOCK_SIZE = 4 * 1024 * 1024

/** The Sidebar browser lease release handler; the input handler goes right after it. */
export const MAIN_ANCHOR = [
  '\tipcMain.handle(DESKTOP_IPC.browserRelease, (event, lease) => {',
  '\t\tassertProductSender(event);',
  '\t\treturn browserGuests.release(event.sender, lease);',
  '\t});',
  '',
].join('\n')

/** `release` of the preload browser bridge; `input` goes right after it. */
export const PRELOAD_ANCHOR = '\t\trelease: (lease) => electron.ipcRenderer.invoke(DESKTOP_IPC.browserRelease, lease),\n'

/**
 * The early scripts, serialized with Function#toString into the main-process insertion: the only
 * sources the early channel registers. One runs before the page's own scripts in the top document
 * of an http(s) page and holds the fetch/XMLHttpRequest calls (or the geolocation calls) the page
 * makes before the plugin's runtime arrives at DOMContentLoaded; the runtime takes them over and
 * they go out through its request mocks (or its emulated position). Without the runtime they go
 * out on their own after 15 seconds. They read nothing and send nothing anywhere.
 */
function earlyNetwork() {
  'use strict'
  try {
    if (window.top !== window || !/^https?:$/.test(location.protocol) || '__dshEarlyNetwork' in window) return
  } catch (_) {
    return
  }
  const nativeFetch = typeof window.fetch === 'function' ? window.fetch : undefined
  const proto = typeof XMLHttpRequest === 'function' ? XMLHttpRequest.prototype : undefined
  const nativeOpen = proto && proto.open
  const nativeSend = proto && proto.send
  const nativeAbort = proto && proto.abort
  const held = []
  const opened = new WeakMap()
  let holding = true
  let taken = false
  let hooks = {}
  function fetch(input) {
    if (!holding) return (hooks.fetch || nativeFetch).apply(this, arguments)
    const self = this
    const args = arguments
    return new Promise((resolve, reject) => { held.push({ self, args, resolve, reject }) })
  }
  function open(method, url) {
    try {
      opened.set(this, { method: String(method), url: String(url), async: arguments.length < 3 || Boolean(arguments[2]) })
    } catch (_) { /* not a request object; the browser's open throws */ }
    return (hooks.open || nativeOpen).apply(this, arguments)
  }
  function send() {
    const meta = opened.get(this)
    if (!holding || !meta || !meta.async) return (hooks.send || nativeSend).apply(this, arguments)
    held.push({ self: this, args: arguments, request: true })
    return undefined
  }
  function abort() {
    const at = held.findIndex(item => item.request && item.self === this)
    if (at >= 0) held.splice(at, 1)
    return nativeAbort.apply(this, arguments)
  }
  const handOver = (next) => {
    if (!holding) return
    holding = false
    clearTimeout(timer)
    hooks = next
    if (window.fetch === fetch) window.fetch = next.fetch || nativeFetch
    if (proto && proto.open === open) proto.open = next.open || nativeOpen
    if (proto && proto.send === send) proto.send = next.send || nativeSend
    if (proto && proto.abort === abort) proto.abort = nativeAbort
    for (const item of held.splice(0)) {
      try {
        if (item.request) (next.send || nativeSend).apply(item.self, item.args)
        else (next.fetch || nativeFetch).apply(item.self, item.args).then(item.resolve, item.reject)
      } catch (error) {
        if (item.reject) item.reject(error)
      }
    }
  }
  const timer = setTimeout(() => handOver({}), 15000)
  if (nativeFetch) window.fetch = fetch
  if (proto) {
    proto.open = open
    proto.send = send
    proto.abort = abort
  }
  Object.defineProperty(window, '__dshEarlyNetwork', {
    value: Object.freeze({
      take() {
        if (!holding || taken) return undefined
        taken = true
        setTimeout(() => handOver({}), 0)
        return Object.freeze({ fetch: nativeFetch, open: nativeOpen, send: nativeSend, opened: request => opened.get(request), handOver })
      },
    }),
  })
}

function earlyGeolocation() {
  'use strict'
  try {
    if (window.top !== window || !/^https?:$/.test(location.protocol) || '__dshEarlyGeo' in window) return
  } catch (_) {
    return
  }
  const geolocation = navigator.geolocation
  const proto = geolocation ? Object.getPrototypeOf(geolocation) : null
  if (!proto) return
  const nativeGet = proto.getCurrentPosition
  const nativeWatch = proto.watchPosition
  const nativeClear = proto.clearWatch
  const permissions = navigator.permissions
  const permissionsProto = permissions ? Object.getPrototypeOf(permissions) : null
  const nativeQuery = permissionsProto && typeof permissionsProto.query === 'function' ? permissionsProto.query : undefined
  const held = []
  const aliases = new Map()
  let holding = true
  let seq = 0
  function getCurrentPosition(success) {
    if (!holding) return nativeGet.apply(this, arguments)
    held.push({ type: 'current', self: this, args: arguments })
    return undefined
  }
  function watchPosition(success) {
    if (!holding) return nativeWatch.apply(this, arguments)
    seq += 1
    const id = 2000000 + seq
    held.push({ type: 'watch', self: this, args: arguments, id })
    return id
  }
  function clearWatch(id) {
    const at = held.findIndex(item => item.type === 'watch' && item.id === id)
    if (at >= 0) {
      held.splice(at, 1)
      return undefined
    }
    if (aliases.has(id)) {
      const real = aliases.get(id)
      aliases.delete(id)
      return proto.clearWatch.call(this, real)
    }
    return nativeClear.apply(this, arguments)
  }
  function query(descriptor) {
    if (!holding || !descriptor || descriptor.name !== 'geolocation') return nativeQuery.apply(this, arguments)
    const self = this
    const args = arguments
    return new Promise((resolve, reject) => { held.push({ type: 'query', self, args, resolve, reject }) })
  }
  const release = () => {
    if (!holding) return
    holding = false
    clearTimeout(timer)
    for (const item of held.splice(0)) {
      try {
        if (item.type === 'current') proto.getCurrentPosition.apply(item.self, item.args)
        else if (item.type === 'watch') aliases.set(item.id, proto.watchPosition.apply(item.self, item.args))
        else permissionsProto.query.apply(item.self, item.args).then(item.resolve, item.reject)
      } catch (error) {
        if (item.reject) item.reject(error)
      }
    }
  }
  const timer = setTimeout(release, 15000)
  proto.getCurrentPosition = getCurrentPosition
  proto.watchPosition = watchPosition
  proto.clearWatch = clearWatch
  if (nativeQuery) permissionsProto.query = query
  Object.defineProperty(window, '__dshEarlyGeo', { value: Object.freeze({ release }) })
}

/**
 * Holds the WebSocket connections a page opens before the runtime arrives: the page gets a socket
 * that is still connecting, and the runtime later connects it through its own WebSocket (which logs
 * it, or answers it from a mock rule) or, without the runtime, the browser does after 15 seconds.
 */
function earlySockets() {
  'use strict'
  try {
    if (window.top !== window || !/^https?:$/.test(location.protocol) || '__dshEarlySockets' in window) return
  } catch (_) {
    return
  }
  const Native = window.WebSocket
  const proto = typeof Native === 'function' ? Native.prototype : undefined
  if (!proto) return
  const held = []
  let factory
  let taken = false
  const refuse = message => new DOMException(`Failed to construct 'WebSocket': ${message}`, 'SyntaxError')
  const target = (url) => {
    let parsed
    try {
      parsed = new URL(String(url), location.href)
    } catch (_) {
      throw refuse(`The URL '${url}' is invalid.`)
    }
    if (parsed.protocol === 'http:') parsed.protocol = 'ws:'
    else if (parsed.protocol === 'https:') parsed.protocol = 'wss:'
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') throw refuse(`The URL's scheme must be either 'http', 'https', 'ws', or 'wss'. '${parsed.protocol.slice(0, -1)}' is not allowed.`)
    if (parsed.hash) throw refuse(`The URL contains a fragment identifier ('${parsed.hash}'). Fragment identifiers are not allowed in WebSocket URLs.`)
    return parsed.href
  }
  const offered = (protocols) => {
    const list = protocols === undefined ? [] : typeof protocols === 'string' ? [protocols] : Array.from(protocols, String)
    for (const item of list) if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(item)) throw refuse(`The subprotocol '${item}' is invalid.`)
    const twice = list.find((item, at) => list.indexOf(item) !== at)
    if (twice !== undefined) throw refuse(`The subprotocol '${twice}' is duplicated.`)
    return list
  }
  const utf8 = text => new TextEncoder().encode(text).length
  const closed = (face, state) => {
    state.readyState = 3
    face.dispatchEvent(new Event('error'))
    face.dispatchEvent(new CloseEvent('close', { code: 1006, reason: '', wasClean: false }))
  }
  const connect = (item) => {
    const { face, state } = item
    let backend
    try {
      backend = Reflect.construct(factory, item.args)
    } catch (_) {
      closed(face, state)
      return
    }
    try { backend.binaryType = state.binaryType } catch (_) { /* a socket without binaryType */ }
    state.backend = backend
    backend.addEventListener('open', () => face.dispatchEvent(new Event('open')))
    backend.addEventListener('message', event => face.dispatchEvent(new MessageEvent('message', { data: event.data, origin: event.origin, lastEventId: event.lastEventId })))
    backend.addEventListener('error', () => face.dispatchEvent(new Event('error')))
    backend.addEventListener('close', event => face.dispatchEvent(new CloseEvent('close', { code: event.code, reason: event.reason, wasClean: event.wasClean })))
  }
  function WebSocket(url, protocols) {
    if (!new.target) throw new TypeError('Failed to construct \'WebSocket\': Please use the \'new\' operator, this DOM object constructor cannot be called as a function.')
    if (factory) return Reflect.construct(factory, arguments.length > 1 ? [url, protocols] : [url], new.target === WebSocket ? factory : new.target)
    if (arguments.length === 0) throw new TypeError('Failed to construct \'WebSocket\': 1 argument required, but only 0 present.')
    const href = target(url)
    const list = offered(protocols)
    const face = new EventTarget()
    Object.setPrototypeOf(face, new.target === WebSocket ? proto : new.target.prototype)
    const state = { readyState: 0, binaryType: 'blob', backend: undefined }
    const handlers = {}
    const define = (name, descriptor) => Object.defineProperty(face, name, { configurable: true, enumerable: true, ...descriptor })
    const live = (name, fallback) => () => (state.backend ? state.backend[name] : fallback)
    define('url', { get: () => href })
    define('readyState', { get: () => (state.backend ? state.backend.readyState : state.readyState) })
    define('protocol', { get: live('protocol', '') })
    define('extensions', { get: live('extensions', '') })
    define('bufferedAmount', { get: live('bufferedAmount', 0) })
    define('binaryType', {
      get: () => (state.backend ? state.backend.binaryType : state.binaryType),
      set: (value) => {
        if (value !== 'blob' && value !== 'arraybuffer') return
        state.binaryType = value
        if (state.backend) state.backend.binaryType = value
      },
    })
    for (const type of ['open', 'message', 'error', 'close']) {
      let listening = false
      define(`on${type}`, {
        get: () => handlers[type] || null,
        set: (value) => {
          handlers[type] = typeof value === 'function' ? value : null
          if (listening || !handlers[type]) return
          listening = true
          face.addEventListener(type, (event) => {
            const handler = handlers[type]
            if (handler) handler.call(face, event)
          })
        },
      })
    }
    define('send', {
      writable: true,
      value: function send(data) {
        if (arguments.length === 0) throw new TypeError('Failed to execute \'send\' on \'WebSocket\': 1 argument required, but only 0 present.')
        if (state.backend) return state.backend.send(data)
        if (state.readyState === 0) throw new DOMException('Failed to execute \'send\' on \'WebSocket\': Still in CONNECTING state.', 'InvalidStateError')
        return undefined
      },
    })
    define('close', {
      writable: true,
      value: function close(code, reason) {
        if (state.backend) return state.backend.close.apply(state.backend, arguments)
        const number = code === undefined ? undefined : Number(code) & 0xffff
        if (number !== undefined && number !== 1000 && !(number >= 3000 && number <= 4999)) throw new DOMException(`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${number} is neither.`, 'InvalidAccessError')
        if (reason !== undefined && utf8(String(reason)) > 123) throw new DOMException('Failed to execute \'close\' on \'WebSocket\': The close reason must not be greater than 123 UTF-8 bytes.', 'SyntaxError')
        if (state.readyState >= 2) return undefined
        state.readyState = 2
        const at = held.findIndex(item => item.face === face)
        if (at >= 0) held.splice(at, 1)
        setTimeout(() => closed(face, state), 0)
        return undefined
      },
    })
    held.push({ face, state, args: arguments.length > 1 ? [href, list] : [href] })
    return face
  }
  WebSocket.prototype = proto
  for (const name of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Object.defineProperty(WebSocket, name, { value: Native[name], enumerable: true })
  Object.setPrototypeOf(WebSocket, Object.getPrototypeOf(Native))
  const handOver = (next) => {
    if (factory) return
    clearTimeout(timer)
    factory = typeof next === 'function' ? next : Native
    if (factory === Native && window.WebSocket === WebSocket) window.WebSocket = Native
    for (const item of held.splice(0)) connect(item)
  }
  const timer = setTimeout(() => handOver(Native), 15000)
  try {
    Object.defineProperty(window, 'WebSocket', { value: WebSocket, writable: true, configurable: true, enumerable: false })
  } catch (_) {
    return
  }
  Object.defineProperty(window, '__dshEarlySockets', {
    value: Object.freeze({
      take() {
        if (factory || taken) return undefined
        taken = true
        setTimeout(() => handOver(Native), 0)
        return Object.freeze({ Native, handOver })
      },
    }),
  })
}

/**
 * Remembers the closed shadow roots a document attaches, so the runtime can read and act inside
 * them the way DevTools does. Runs in same-origin frames too, each with its own memory.
 */
function earlyShadow() {
  'use strict'
  try {
    if (!/^https?:$/.test(location.protocol) || '__dshEarlyShadow' in window) return
  } catch (_) {
    return
  }
  const proto = typeof Element === 'function' ? Element.prototype : undefined
  const native = proto && proto.attachShadow
  if (typeof native !== 'function') return
  const roots = new WeakMap()
  let taken = false
  proto.attachShadow = function attachShadow(init) {
    const root = native.apply(this, arguments)
    if (root && root.mode === 'closed') roots.set(this, root)
    return root
  }
  Object.defineProperty(window, '__dshEarlyShadow', {
    value: Object.freeze({
      take() {
        if (taken) return undefined
        taken = true
        return Object.freeze({ rootOf: host => roots.get(host), attachShadow: native })
      },
    }),
  })
}

/**
 * Gives a popup tab its `window.opener` from the first script on: messages posted to it wait for
 * the runtime, which relays them to the page that opened the popup, and so does a `window.close()`
 * of the popup itself, which the runtime then carries out. Registered only for such tabs; without
 * the runtime the stand-in goes away after 15 seconds and the messages with it.
 */
function earlyOpener() {
  'use strict'
  try {
    if (window.top !== window || !/^https?:$/.test(location.protocol) || '__dshEarlyOpener' in window || window.opener) return
  } catch (_) {
    return
  }
  const held = []
  let holding = true
  let closing = false
  let next
  const nativeClose = window.close
  const opener = {}
  const define = (name, descriptor) => Object.defineProperty(opener, name, { enumerable: true, ...descriptor })
  define('postMessage', {
    value: function postMessage(message, options) {
      if (arguments.length === 0) throw new TypeError('Failed to execute \'postMessage\' on \'Window\': 1 argument required, but only 0 present.')
      if (next) return next.postMessage.apply(next, arguments)
      if (holding) held.push({ message: structuredClone(message), options: typeof options === 'object' && options !== null ? { targetOrigin: options.targetOrigin } : options })
      return undefined
    },
  })
  define('closed', { get: () => (next ? next.closed : !holding) })
  for (const name of ['focus', 'blur', 'close']) define(name, { value: function () { return next ? next[name].apply(next, arguments) : undefined } })
  define('location', { get: () => (next ? next.location : undefined) })
  Object.defineProperty(window, 'opener', { configurable: true, enumerable: true, get: () => (next || holding ? opener : null), set() {} })
  Object.defineProperty(window, 'close', {
    configurable: true,
    writable: true,
    enumerable: true,
    value: function close() {
      if (holding && !next) closing = true
      else if (typeof nativeClose === 'function') nativeClose.call(window)
    },
  })
  setTimeout(() => {
    holding = false
    held.length = 0
  }, 15000)
  Object.defineProperty(window, '__dshEarlyOpener', {
    value: Object.freeze({
      take(target) {
        if (!holding || next) return undefined
        next = target
        return Object.freeze({ messages: Object.freeze(held.splice(0)), close: closing })
      },
    }),
  })
}

export const EARLY_SOURCES = {
  network: `(${earlyNetwork})()`,
  geolocation: `(${earlyGeolocation})()`,
  sockets: `(${earlySockets})()`,
  shadow: `(${earlyShadow})()`,
  opener: `(${earlyOpener})()`,
}

/**
 * Main-process handlers, written in the style of the surrounding DSH code. Only the primary
 * application document may call them, only for a guest leased to it. The input channel takes only
 * whitelisted Input.* commands; Electron delivers DevTools key events of a guest to whatever holds
 * focus, which may be the DSH chat box, and `guest.isFocused()` stays true while it does, so keyboard
 * commands require the focused element of the application document to be this guest's webview. The
 * profile channel takes only read-only Profiler and Performance.getMetrics commands (no page content,
 * cookies or script results: a coverage report holds script addresses, function names and byte
 * ranges, never the source) and HeapProfiler's allocation sampling with a garbage collection (a
 * sampling profile holds call frames and sizes; nothing that reads objects or takes a heap snapshot
 * passes) and returns their output; it needs no focus, like the mouse. The focus
 * channel takes one boolean and sends only Emulation.setFocusEmulationEnabled: the page acts as
 * focused while the DSH focus is elsewhere; it reads nothing and needs no focus either. The
 * emulation channel takes only whitelisted Emulation commands that change how the page sees its
 * environment (media features, time zone, locale with Accept-Language, a user agent only together
 * with the Client Hints of an emulated device, device metrics: the size of a phone or tablet with its
 * mobile viewport, a scale to fit the panel and the pixel ratio; touch support; CPU throttling) and
 * Network.emulateNetworkConditions; it
 * returns nothing. Chromium throttles only while the Network domain is on, so the handler turns it
 * on with zero-size buffers (no bodies are kept) for throttling and off again when throttling ends,
 * unless the network log keeps it on. The early channel takes a list of
 * names and keeps exactly those of the fixed early scripts above registered for the guest's next
 * documents (Page.addScriptToEvaluateOnNewDocument, with the Page domain on while one is); the
 * caller never supplies a script, and the scripts run with the page's own rights only. The drag
 * channel takes two points and performs a left-button drag between them with
 * Input.setInterceptDrags: when the page starts an HTML5 drag, the data the page itself put on it
 * is dropped at the end point with Input.dispatchDragEvent (never files, and never data from the
 * caller); otherwise the mouse simply moves and releases there. It runs one drag at a time per
 * guest and needs no focus, like the mouse. The cookie channel works on the session of the leased
 * guest only (its cookie jar, the one its pages use) and never sends anything to the page: "get"
 * returns the cookies that up to 20 given http(s) addresses would receive or that up to 20 given
 * domains and their subdomains hold, never the whole jar and at most 3000; "set" and "remove" take up
 * to 3000 cookies with whitelisted fields, which Chromium checks against their address as it does for
 * a Set-Cookie header. The network channel keeps a log of the guest's last 1000 requests in the main
 * process while the window asks for it: the Network domain of the guest and of its frames of other
 * sites and workers (attached for this alone; each waits only until its Network domain is on and is
 * then run with Runtime.runIfWaitingForDebugger, also when that fails, and none is ever paused
 * later), with address, method, type, status,
 * timing, size, failure and initiator, the headers only when asked (the values of Cookie, Set-Cookie,
 * Authorization and Proxy-Authorization never leave the main process, nor do the cookies Chromium
 * reports beside them), and with bodies only when asked: then Chromium keeps up to 50 MB of response
 * bodies, and "body" returns the response or request body of one logged request, never of another.
 * It never changes, blocks or sends a request, and sends nothing to the page. The fetch channel takes
 * up to 50 checked rules (an address part or a * pattern, resource types out of a fixed list, a method,
 * and either a failure or a status, headers and a body of at most 2 MB, 10 MB in all) and keeps them in
 * the main process: Fetch.enable pauses only requests of those types of the guest itself, and each
 * paused request is answered by the first matching rule (Fetch.fulfillRequest or Fetch.failRequest)
 * or continued unchanged at once; whatever goes wrong continues the request. It never reads a
 * response or changes a request that goes out. "stats" returns how often each rule answered. The
 * frames channel runs dshFrameReader, a fixed function of this snippet, in one frame of the guest (a
 * path of child indexes from its top frame) with the page's own rights and checked numbers as its
 * only input: "read" returns the roles, names, states, values and boxes of what the frame shows, with
 * the values of password, card and one-time-code fields as bullets and card numbers in its text
 * masked before they leave the frame; "locate" returns where one element of an earlier read is now,
 * scrolling it into the frame's view when asked. The function only reads (and scrolls); it never
 * sends a request or an event, changes the page or runs anything the caller supplies. The proxy
 * channel sets the proxy of the leased guest's session (shared by the guests of one storage
 * partition): the system one, none, one proxy server of a checked scheme://host:port with checked
 * bypass rules, or "blocked", a closed local port that fails every request while the plugin's
 * proxy settings cannot be applied. Only a change closes the session's connections and clears its
 * sign-ins (a partition starts with the system proxy, so the system proxy changes nothing there
 * at first), and the changes of one partition run one after another. The login of an http(s) proxy
 * stays in the main process and answers only that proxy's first sign-in request of a guest of the
 * partition; any other sign-in still goes to the DSH handler, which refuses it. While a proxy
 * server is set, WebRTC of the guest sends no UDP past it.
 */
export const MAIN_SNIPPET = `\t/* ${PATCH_MARK} */
\t{
\t\tconst inputNumber = (limit) => (value) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit;
\t\tconst inputInteger = (min, max) => (value) => Number.isInteger(value) && value >= min && value <= max;
\t\tconst inputText = (max) => (value) => typeof value === "string" && value.length <= max;
\t\tconst inputFlag = (value) => typeof value === "boolean";
\t\tconst inputOneOf = (...values) => (value) => values.includes(value);
\t\tconst inputCommands = (value) => Array.isArray(value) && value.length <= 4 && value.every((item) => typeof item === "string" && /^[A-Za-z]{1,40}$/.test(item));\r\n\t\tconst inputTouchPoints = (value) => Array.isArray(value) && value.length <= 10 && value.every((point) => typeof point === "object" && point !== null && !Array.isArray(point) && typeof point.x === "number" && typeof point.y === "number" && Object.keys(point).every((key) => ["x", "y", "radiusX", "radiusY", "rotationAngle", "force", "id"].includes(key) && typeof point[key] === "number" && Number.isFinite(point[key]) && Math.abs(point[key]) <= 1e6));
\t\tconst inputSchemas = {
\t\t\t"Input.dispatchMouseEvent": {
\t\t\t\trequired: ["type", "x", "y"],
\t\t\t\tfields: {
\t\t\t\t\ttype: inputOneOf("mouseMoved", "mousePressed", "mouseReleased", "mouseWheel"),
\t\t\t\t\tx: inputNumber(1e6),
\t\t\t\t\ty: inputNumber(1e6),
\t\t\t\t\tbutton: inputOneOf("none", "left", "middle", "right", "back", "forward"),
\t\t\t\t\tbuttons: inputInteger(0, 31),
\t\t\t\t\tclickCount: inputInteger(0, 3),
\t\t\t\t\tmodifiers: inputInteger(0, 15),
\t\t\t\t\tdeltaX: inputNumber(1e5),
\t\t\t\t\tdeltaY: inputNumber(1e5)
\t\t\t\t}
\t\t\t},
\t\t\t"Input.dispatchTouchEvent": {\r\n\t\t\t\trequired: ["type", "touchPoints"],\r\n\t\t\t\tfields: {\r\n\t\t\t\t\ttype: inputOneOf("touchStart", "touchEnd", "touchMove", "touchCancel"),\r\n\t\t\t\t\ttouchPoints: inputTouchPoints,\r\n\t\t\t\t\tmodifiers: inputInteger(0, 15)\r\n\t\t\t\t}\r\n\t\t\t},\r\n\t\t\t"Input.dispatchKeyEvent": {
\t\t\t\trequired: ["type"],
\t\t\t\tfields: {
\t\t\t\t\ttype: inputOneOf("keyDown", "keyUp", "rawKeyDown", "char"),
\t\t\t\t\tmodifiers: inputInteger(0, 15),
\t\t\t\t\ttext: inputText(16),
\t\t\t\t\tunmodifiedText: inputText(16),
\t\t\t\t\tkey: inputText(32),
\t\t\t\t\tcode: inputText(32),
\t\t\t\t\twindowsVirtualKeyCode: inputInteger(0, 255),
\t\t\t\t\tnativeVirtualKeyCode: inputInteger(0, 65535),
\t\t\t\t\tautoRepeat: inputFlag,
\t\t\t\t\tisKeypad: inputFlag,
\t\t\t\t\tlocation: inputInteger(0, 3),
\t\t\t\t\tcommands: inputCommands
\t\t\t\t}
\t\t\t},
\t\t\t"Input.insertText": {
\t\t\t\trequired: ["text"],
\t\t\t\tfields: { text: inputText(1e4) }
\t\t\t}
\t\t};
\t\tconst checkInput = (command) => {
\t\t\tconst schema = typeof command === "object" && command !== null && typeof command.method === "string" && Object.hasOwn(inputSchemas, command.method) ? inputSchemas[command.method] : void 0;
\t\t\tconst params = schema === void 0 ? void 0 : command.params;
\t\t\tif (typeof params !== "object" || params === null || Array.isArray(params)) throw new Error("desktop browser: unsupported input command");
\t\t\tfor (const [key, value] of Object.entries(params)) if (!Object.hasOwn(schema.fields, key) || !schema.fields[key](value)) throw new Error("desktop browser: invalid input field " + key);
\t\t\tfor (const key of schema.required) if (!Object.hasOwn(params, key)) throw new Error("desktop browser: missing input field " + key);
\t\t\treturn {
\t\t\t\tmethod: command.method,
\t\t\t\tparams: { ...params }
\t\t\t};
\t\t};
\t\tconst profileSchemas = {
\t\t\t"Profiler.enable": { required: [], fields: {} },
\t\t\t"Profiler.disable": { required: [], fields: {} },
\t\t\t"Profiler.setSamplingInterval": { required: ["interval"], fields: { interval: inputInteger(1, 1e6) } },
\t\t\t"Profiler.start": { required: [], fields: {} },
\t\t\t"Profiler.stop": { required: [], fields: {} },
\t\t\t"Profiler.startPreciseCoverage": { required: [], fields: { callCount: inputFlag, detailed: inputFlag, allowTriggeredUpdates: inputFlag } },
\t\t\t"Profiler.takePreciseCoverage": { required: [], fields: {} },
\t\t\t"Profiler.stopPreciseCoverage": { required: [], fields: {} },
\t\t\t"Performance.enable": { required: [], fields: { timeDomain: inputOneOf("timeTicks", "threadTicks") } },
\t\t\t"Performance.disable": { required: [], fields: {} },
\t\t\t"Performance.getMetrics": { required: [], fields: {} },
\t\t\t"HeapProfiler.enable": { required: [], fields: {} },
\t\t\t"HeapProfiler.disable": { required: [], fields: {} },
\t\t\t"HeapProfiler.collectGarbage": { required: [], fields: {} },
\t\t\t"HeapProfiler.startSampling": { required: [], fields: { samplingInterval: inputInteger(1024, 1048576), includeObjectsCollectedByMajorGC: inputFlag, includeObjectsCollectedByMinorGC: inputFlag } },
\t\t\t"HeapProfiler.getSamplingProfile": { required: [], fields: {} },
\t\t\t"HeapProfiler.stopSampling": { required: [], fields: {} }
\t\t};
\t\tconst checkProfile = (command) => {
\t\t\tconst schema = typeof command === "object" && command !== null && typeof command.method === "string" && Object.hasOwn(profileSchemas, command.method) ? profileSchemas[command.method] : void 0;
\t\t\tconst params = schema === void 0 ? void 0 : command.params;
\t\t\tif (typeof params !== "object" || params === null || Array.isArray(params)) throw new Error("desktop browser: unsupported input command");
\t\t\tfor (const [key, value] of Object.entries(params)) if (!Object.hasOwn(schema.fields, key) || !schema.fields[key](value)) throw new Error("desktop browser: invalid input field " + key);
\t\t\tfor (const key of schema.required) if (!Object.hasOwn(params, key)) throw new Error("desktop browser: missing input field " + key);
\t\t\treturn { method: command.method, params: { ...params } };
\t\t};
\t\tconst inputDeadline = (promise) => {
\t\t\tlet timer;
\t\t\treturn Promise.race([promise, new Promise((_resolve, reject) => {
\t\t\t\ttimer = setTimeout(() => reject(new Error("desktop browser: the page did not take the input in time")), 5e3);
\t\t\t})]).finally(() => clearTimeout(timer));
\t\t};
\t\tconst focusedGuestScript = "(() => { let element = document.activeElement; while (element && element.localName !== 'webview' && element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement; return element && element.localName === 'webview' && typeof element.getWebContentsId === 'function' ? element.getWebContentsId() : -1; })()";
\t\tipcMain.handle("${INPUT_CHANNEL}", async (event, id, commands) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!Array.isArray(commands) || commands.length === 0 || commands.length > 64) throw new Error("desktop browser: invalid input batch");
\t\t\tconst checked = commands.map(checkInput);
\t\t\tif (checked.some((command) => command.method !== "Input.dispatchMouseEvent" && command.method !== "Input.dispatchTouchEvent") && await inputDeadline(event.sender.executeJavaScript(focusedGuestScript)) !== guest.id) throw new Error("desktop browser: keyboard focus is not in this browser tab");
\t\t\tif (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
\t\t\tfor (const command of checked) await inputDeadline(guest.debugger.sendCommand(command.method, command.params));
\t\t\treturn true;
\t\t});
\t\tipcMain.handle("${PROFILE_CHANNEL}", async (event, id, commands) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!Array.isArray(commands) || commands.length === 0 || commands.length > 16) throw new Error("desktop browser: invalid input batch");
\t\t\tconst checked = commands.map(checkProfile);
\t\t\tif (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
\t\t\tconst results = [];
\t\t\tfor (const command of checked) results.push(await inputDeadline(guest.debugger.sendCommand(command.method, command.params)));
\t\t\treturn results;
\t\t});
\t\tipcMain.handle("${FOCUS_CHANNEL}", async (event, id, enabled) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (typeof enabled !== "boolean") throw new Error("desktop browser: invalid input field enabled");
\t\t\tif (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
\t\t\tawait inputDeadline(guest.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled }));
\t\t\treturn true;
\t\t});
\t\tconst emulationNumber = (min, max) => (value) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
\t\tconst emulationText = (pattern, max) => (value) => typeof value === "string" && value.length <= max && pattern.test(value);
\t\tconst emulationFeatureNames = ["prefers-color-scheme", "prefers-reduced-motion", "forced-colors", "prefers-contrast"];
\t\tconst emulationFeatures = (value) => Array.isArray(value) && value.length <= emulationFeatureNames.length && value.every((feature) => typeof feature === "object" && feature !== null && !Array.isArray(feature) && Object.keys(feature).length === 2 && emulationFeatureNames.includes(feature.name) && typeof feature.value === "string" && /^[a-z-]{1,20}$/.test(feature.value));
\t\tconst emulationPrintable = (max) => (value) => typeof value === "string" && value.length <= max && /^[\\x20-\\x7e]*$/.test(value);
\t\tconst emulationBrands = (value) => Array.isArray(value) && value.length <= 10 && value.every((item) => typeof item === "object" && item !== null && !Array.isArray(item) && Object.keys(item).length === 2 && emulationPrintable(64)(item.brand) && emulationPrintable(32)(item.version));
\t\tconst emulationMetadataFields = { brands: emulationBrands, fullVersionList: emulationBrands, fullVersion: emulationPrintable(32), platform: emulationPrintable(32), platformVersion: emulationPrintable(32), architecture: emulationPrintable(16), model: emulationPrintable(64), mobile: inputFlag, bitness: emulationPrintable(8), wow64: inputFlag, formFactors: (value) => Array.isArray(value) && value.length <= 7 && value.every(inputOneOf("Desktop", "Automotive", "Mobile", "Tablet", "XR", "EInk", "Watch")) };
\t\tconst emulationMetadata = (value) => typeof value === "object" && value !== null && !Array.isArray(value) && ["platform", "platformVersion", "architecture", "model", "mobile"].every((key) => Object.hasOwn(value, key)) && Object.entries(value).every(([key, item]) => Object.hasOwn(emulationMetadataFields, key) && emulationMetadataFields[key](item));
\t\tconst emulationSchemas = {
\t\t\t"Emulation.setEmulatedMedia": { required: [], fields: { media: inputOneOf("", "screen", "print"), features: emulationFeatures } },
\t\t\t"Emulation.setTimezoneOverride": { required: ["timezoneId"], fields: { timezoneId: emulationText(/^[A-Za-z0-9_+\\/-]*$/, 64) } },
\t\t\t"Emulation.setLocaleOverride": { required: [], fields: { locale: emulationText(/^[A-Za-z0-9_-]*$/, 35) } },
\t\t\t"Emulation.setUserAgentOverride": { required: ["userAgent"], fields: { userAgent: emulationPrintable(512), acceptLanguage: emulationText(/^[A-Za-z0-9,-]*$/, 200), platform: emulationPrintable(64), userAgentMetadata: emulationMetadata } },
\t\t\t"Emulation.setDeviceMetricsOverride": { required: ["width", "height", "deviceScaleFactor", "mobile"], fields: { width: inputInteger(0, 4096), height: inputInteger(0, 4096), deviceScaleFactor: emulationNumber(0, 4), mobile: inputFlag, scale: emulationNumber(0.1, 1), screenWidth: inputInteger(0, 4096), screenHeight: inputInteger(0, 4096) } },
\t\t\t"Emulation.clearDeviceMetricsOverride": { required: [], fields: {} },
\t\t\t"Emulation.setTouchEmulationEnabled": { required: ["enabled"], fields: { enabled: inputFlag, maxTouchPoints: inputInteger(1, 10) } },
\t\t\t"Emulation.setCPUThrottlingRate": { required: ["rate"], fields: { rate: emulationNumber(1, 20) } },
\t\t\t"Network.emulateNetworkConditions": { required: ["offline", "latency", "downloadThroughput", "uploadThroughput"], fields: { offline: inputFlag, latency: emulationNumber(0, 6e4), downloadThroughput: emulationNumber(-1, 1e9), uploadThroughput: emulationNumber(-1, 1e9) } }
\t\t};
\t\tconst checkEmulation = (command) => {
\t\t\tconst schema = typeof command === "object" && command !== null && typeof command.method === "string" && Object.hasOwn(emulationSchemas, command.method) ? emulationSchemas[command.method] : void 0;
\t\t\tconst params = schema === void 0 ? void 0 : command.params;
\t\t\tif (typeof params !== "object" || params === null || Array.isArray(params)) throw new Error("desktop browser: unsupported emulation command");
\t\t\tfor (const [key, value] of Object.entries(params)) if (!Object.hasOwn(schema.fields, key) || !schema.fields[key](value)) throw new Error("desktop browser: invalid emulation field " + key);
\t\t\tfor (const key of schema.required) if (!Object.hasOwn(params, key)) throw new Error("desktop browser: missing emulation field " + key);
\t\t\tif (command.method === "Emulation.setUserAgentOverride") {
\t\t\t\tconst device = Object.hasOwn(params, "userAgentMetadata");
\t\t\t\tif (device ? params.userAgent === "" : params.userAgent !== "") throw new Error("desktop browser: invalid emulation field userAgent");
\t\t\t\tif (!device && Object.hasOwn(params, "platform")) throw new Error("desktop browser: invalid emulation field platform");
\t\t\t}
\t\t\treturn { method: command.method, params: { ...params } };
\t\t};
\t\tconst networkBuffers = { plain: { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 }, bodies: { maxTotalBufferSize: 5e7, maxResourceBufferSize: 1e7, maxPostDataSize: 0 } };
\t\tconst networkTargets = [{ type: "iframe" }, { type: "worker" }];
\t\tconst networkSend = (guest, method, params, session) => session === void 0 ? guest.debugger.sendCommand(method, params) : guest.debugger.sendCommand(method, params, session);
\t\tconst networkStates = new WeakMap();
\t\tconst networkState = (guest) => {
\t\t\tlet state = networkStates.get(guest);
\t\t\tif (state === void 0) {
\t\t\t\tstate = { throttled: false, mode: "off", follow: false, log: void 0, children: new Map(), queue: Promise.resolve() };
\t\t\t\tnetworkStates.set(guest, state);
\t\t\t\tguest.debugger.once("detach", () => {
\t\t\t\t\tif (state.log !== void 0) guest.debugger.removeListener("message", state.log.listener);
\t\t\t\t\tif (networkStates.get(guest) === state) networkStates.delete(guest);
\t\t\t\t});
\t\t\t}
\t\t\treturn state;
\t\t};
\t\tconst applyNetwork = (guest, state) => {
\t\t\tconst apply = async () => {
\t\t\t\tif (guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\t\tif (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
\t\t\t\tconst follow = state.log !== void 0;
\t\t\t\tconst mode = follow ? (state.log.bodies ? "bodies" : "plain") : state.throttled ? "plain" : "off";
\t\t\t\tif (mode !== state.mode) {
\t\t\t\t\tif (mode === "off") await inputDeadline(guest.debugger.sendCommand("Network.disable", {}));
\t\t\t\t\telse await inputDeadline(guest.debugger.sendCommand("Network.enable", networkBuffers[mode]));
\t\t\t\t\tstate.mode = mode;
\t\t\t\t}
\t\t\t\tif (follow !== state.follow) {
\t\t\t\t\tconst auto = follow ? { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: networkTargets } : { autoAttach: false, waitForDebuggerOnStart: false, flatten: true };
\t\t\t\t\tawait inputDeadline(guest.debugger.sendCommand("Target.setAutoAttach", auto)).catch(() => {});
\t\t\t\t\tstate.follow = follow;
\t\t\t\t}
\t\t\t\tfor (const [session, child] of [...state.children]) {
\t\t\t\t\tif (!follow) {
\t\t\t\t\t\tstate.children.delete(session);
\t\t\t\t\t\tawait inputDeadline(networkSend(guest, "Target.detachFromTarget", { sessionId: session })).catch(() => {});
\t\t\t\t\t} else if (child.mode !== mode) {
\t\t\t\t\t\tchild.mode = mode;
\t\t\t\t\t\tawait inputDeadline(networkSend(guest, "Network.enable", networkBuffers[mode], session)).catch(() => {});
\t\t\t\t\t}
\t\t\t\t}
\t\t\t};
\t\t\tconst done = state.queue.then(apply, apply);
\t\t\tstate.queue = done.catch(() => {});
\t\t\treturn done;
\t\t};
\t\tipcMain.handle("${EMULATION_CHANNEL}", async (event, id, commands) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!Array.isArray(commands) || commands.length === 0 || commands.length > 8) throw new Error("desktop browser: invalid emulation batch");
\t\t\tconst checked = commands.map(checkEmulation);
\t\t\tif (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
\t\t\tfor (const command of checked) {
\t\t\t\tconst network = command.method === "Network.emulateNetworkConditions";
\t\t\t\tconst throttled = network && (command.params.offline || command.params.latency > 0 || command.params.downloadThroughput > 0 || command.params.uploadThroughput > 0);
\t\t\t\tif (throttled) {
\t\t\t\t\tconst state = networkState(guest);
\t\t\t\t\tstate.throttled = true;
\t\t\t\t\tawait applyNetwork(guest, state);
\t\t\t\t}
\t\t\t\tawait inputDeadline(guest.debugger.sendCommand(command.method, command.params));
\t\t\t\tif (network && !throttled) {
\t\t\t\t\tconst state = networkState(guest);
\t\t\t\t\tstate.throttled = false;
\t\t\t\t\tawait applyNetwork(guest, state);
\t\t\t\t}
\t\t\t}
\t\t\treturn true;
\t\t});
\t\tconst earlySources = ${JSON.stringify(EARLY_SOURCES)};
\t\tconst earlyScripts = new WeakMap();
\t\tconst earlyQueues = new WeakMap();
\t\tipcMain.handle("${EARLY_CHANNEL}", async (event, id, features) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!Array.isArray(features) || features.length > Object.keys(earlySources).length || !features.every((feature, index) => typeof feature === "string" && Object.hasOwn(earlySources, feature) && features.indexOf(feature) === index)) throw new Error("desktop browser: invalid early script list");
\t\t\tconst wanted = [...features];
\t\t\tconst sync = async () => {
\t\t\t\tif (guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\t\tif (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
\t\t\t\tlet scripts = earlyScripts.get(guest);
\t\t\t\tif (scripts === void 0) {
\t\t\t\t\tscripts = new Map();
\t\t\t\t\tearlyScripts.set(guest, scripts);
\t\t\t\t\tguest.debugger.once("detach", () => earlyScripts.delete(guest));
\t\t\t\t}
\t\t\t\tfor (const [feature, identifier] of [...scripts]) {
\t\t\t\t\tif (wanted.includes(feature)) continue;
\t\t\t\t\tscripts.delete(feature);
\t\t\t\t\tawait inputDeadline(guest.debugger.sendCommand("Page.removeScriptToEvaluateOnNewDocument", { identifier }));
\t\t\t\t}
\t\t\t\tfor (const feature of wanted) {
\t\t\t\t\tif (scripts.has(feature)) continue;
\t\t\t\t\tif (scripts.size === 0) await inputDeadline(guest.debugger.sendCommand("Page.enable", {}));
\t\t\t\t\tconst { identifier } = await inputDeadline(guest.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: earlySources[feature] }));
\t\t\t\t\tscripts.set(feature, identifier);
\t\t\t\t}
\t\t\t\tif (scripts.size === 0) await inputDeadline(guest.debugger.sendCommand("Page.disable", {}));
\t\t\t\treturn true;
\t\t\t};
\t\t\tconst done = (earlyQueues.get(guest) ?? Promise.resolve()).then(sync, sync);
\t\t\tearlyQueues.set(guest, done.catch(() => {}));
\t\t\treturn await done;
\t\t});
\t\tconst dragPoint = (value) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 2 && inputNumber(1e6)(value.x) && inputNumber(1e6)(value.y);
\t\tconst dragPlan = (value) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => ["from", "to", "steps", "modifiers"].includes(key)) && dragPoint(value.from) && dragPoint(value.to) && (value.steps === void 0 || inputInteger(1, 50)(value.steps)) && (value.modifiers === void 0 || inputInteger(0, 15)(value.modifiers));
\t\tconst dragQueues = new WeakMap();
\t\tipcMain.handle("${DRAG_CHANNEL}", async (event, id, plan) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!dragPlan(plan)) throw new Error("desktop browser: invalid drag");
\t\t\tconst steps = plan.steps ?? 10;
\t\t\tconst modifiers = plan.modifiers ?? 0;
\t\t\tconst from = { x: plan.from.x, y: plan.from.y };
\t\t\tconst to = { x: plan.to.x, y: plan.to.y };
\t\t\tconst at = (step) => ({ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps });
\t\t\tconst send = (method, params) => inputDeadline(guest.debugger.sendCommand(method, params));
\t\t\tconst drag = async () => {
\t\t\t\tif (guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\t\tif (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
\t\t\t\tlet dragged;
\t\t\t\tconst intercepted = (_event, method, params) => {
\t\t\t\t\tif (method === "Input.dragIntercepted" && dragged === void 0) dragged = params && params.data ? params.data : {};
\t\t\t\t};
\t\t\t\tguest.debugger.on("message", intercepted);
\t\t\t\tlet step = 1;
\t\t\t\tlet dropping = false;
\t\t\t\ttry {
\t\t\t\t\tawait send("Input.setInterceptDrags", { enabled: true });
\t\t\t\t\tawait send("Input.dispatchMouseEvent", { type: "mouseMoved", ...from, modifiers });
\t\t\t\t\tawait send("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1, modifiers });
\t\t\t\t\tfor (; step <= steps && dragged === void 0; step += 1) await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at(step), button: "left", buttons: 1, modifiers });
\t\t\t\t\tfor (let wait = 0; wait < 10 && dragged === void 0; wait += 1) await new Promise((resolve) => setTimeout(resolve, 20));
\t\t\t\t\tif (dragged !== void 0) {
\t\t\t\t\t\tconst data = { items: Array.isArray(dragged.items) ? dragged.items : [], dragOperationsMask: Number.isInteger(dragged.dragOperationsMask) ? dragged.dragOperationsMask : 1 };
\t\t\t\t\t\tdropping = true;
\t\t\t\t\t\tawait send("Input.dispatchDragEvent", { type: "dragEnter", ...at(Math.min(step, steps)), data, modifiers });
\t\t\t\t\t\tfor (; step <= steps; step += 1) await send("Input.dispatchDragEvent", { type: "dragOver", ...at(step), data, modifiers });
\t\t\t\t\t\tawait send("Input.dispatchDragEvent", { type: "dragOver", ...to, data, modifiers });
\t\t\t\t\t\tawait send("Input.dispatchDragEvent", { type: "drop", ...to, data, modifiers });
\t\t\t\t\t\tdropping = false;
\t\t\t\t\t}
\t\t\t\t\tawait send("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", buttons: 0, clickCount: 1, modifiers });
\t\t\t\t\treturn { html5: dragged !== void 0 };
\t\t\t\t} catch (error) {
\t\t\t\t\tif (dropping) await send("Input.dispatchDragEvent", { type: "dragCancel", ...to, data: { items: [], dragOperationsMask: 1 }, modifiers }).catch(() => {});
\t\t\t\t\tawait send("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", buttons: 0, clickCount: 1, modifiers }).catch(() => {});
\t\t\t\t\tthrow error;
\t\t\t\t} finally {
\t\t\t\t\tguest.debugger.removeListener("message", intercepted);
\t\t\t\t\tif (!guest.isDestroyed()) await send("Input.setInterceptDrags", { enabled: false }).catch(() => {});
\t\t\t\t}
\t\t\t};
\t\t\tconst done = (dragQueues.get(guest) ?? Promise.resolve()).then(drag, drag);
\t\t\tdragQueues.set(guest, done.catch(() => {}));
\t\t\treturn await done;
\t\t});
\t\tconst cookieDeadline = (promise) => {
\t\t\tlet timer;
\t\t\treturn Promise.race([Promise.resolve(promise), new Promise((_resolve, reject) => {
\t\t\t\ttimer = setTimeout(() => reject(new Error("desktop browser: the cookie store did not answer in time")), 5e3);
\t\t\t})]).finally(() => clearTimeout(timer));
\t\t};
\t\tconst cookieText = (max) => (value) => typeof value === "string" && value.length <= max && !/[\\x00-\\x1f\\x7f;]/.test(value);
\t\tconst cookieName = (value) => typeof value === "string" && /^[\\x21-\\x3a\\x3c\\x3e-\\x7e]{1,4096}$/.test(value);
\t\tconst cookieHost = (value) => typeof value === "string" && value.length <= 253 && /^\\.?(localhost|[a-z0-9-]+(\\.[a-z0-9-]+)+)$/.test(value);
\t\tconst cookieUrl = (value) => {
\t\t\tif (typeof value !== "string" || value.length > 4096) return false;
\t\t\ttry {
\t\t\t\tconst url = new URL(value);
\t\t\t\treturn (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" && cookieHost(url.hostname);
\t\t\t} catch {
\t\t\t\treturn false;
\t\t\t}
\t\t};
\t\tconst cookieList = (check, max) => (value) => Array.isArray(value) && value.length >= 1 && value.length <= max && value.every(check);
\t\tconst cookieObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
\t\tconst cookieFields = { url: cookieUrl, name: cookieName, value: cookieText(16384), domain: cookieHost, path: (value) => cookieText(1024)(value) && value.startsWith("/"), secure: inputFlag, httpOnly: inputFlag, expirationDate: emulationNumber(0, 1e11), sameSite: inputOneOf("unspecified", "no_restriction", "lax", "strict") };
\t\tconst cookieSet = (value) => cookieObject(value) && ["url", "name", "value"].every((key) => Object.hasOwn(value, key)) && Object.entries(value).every(([key, item]) => Object.hasOwn(cookieFields, key) && cookieFields[key](item));
\t\tconst cookieRemove = (value) => cookieObject(value) && Object.keys(value).length === 2 && cookieUrl(value.url) && cookieName(value.name);
\t\tconst cookieRequest = (value) => {
\t\t\tif (!cookieObject(value)) return false;
\t\t\tconst keys = Object.keys(value);
\t\t\tif (value.action === "get") return keys.every((key) => ["action", "urls", "domains"].includes(key)) && (value.urls !== void 0 || value.domains !== void 0) && (value.urls === void 0 || cookieList(cookieUrl, 20)(value.urls)) && (value.domains === void 0 || cookieList((item) => cookieHost(item) && !item.startsWith("."), 20)(value.domains));
\t\t\tif (value.action === "set") return keys.length === 2 && cookieList(cookieSet, 3e3)(value.cookies);
\t\t\tif (value.action === "remove") return keys.length === 2 && cookieList(cookieRemove, 3e3)(value.cookies);
\t\t\treturn false;
\t\t};
\t\tconst cookieOut = (cookie) => ({ name: cookie.name, value: cookie.value, domain: cookie.domain, hostOnly: cookie.hostOnly === true, path: cookie.path, secure: cookie.secure === true, httpOnly: cookie.httpOnly === true, session: cookie.session === true, ...(typeof cookie.expirationDate === "number" ? { expirationDate: cookie.expirationDate } : {}), sameSite: cookie.sameSite });
\t\tipcMain.handle("${COOKIES_CHANNEL}", async (event, id, request) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!cookieRequest(request)) throw new Error("desktop browser: invalid cookie request");
\t\t\tconst jar = guest.session.cookies;
\t\t\tif (request.action === "get") {
\t\t\t\tconst found = new Map();
\t\t\t\tfor (const filter of [...(request.urls ?? []).map((url) => ({ url })), ...(request.domains ?? []).map((domain) => ({ domain }))]) {
\t\t\t\t\tfor (const cookie of await cookieDeadline(jar.get(filter))) {
\t\t\t\t\t\tconst key = cookie.name + "\\n" + cookie.domain + "\\n" + cookie.path;
\t\t\t\t\t\tif (!found.has(key) && found.size < 3e3) found.set(key, cookieOut(cookie));
\t\t\t\t\t}
\t\t\t\t}
\t\t\t\treturn { cookies: [...found.values()] };
\t\t\t}
\t\t\tif (request.action === "set") {
\t\t\t\tlet set = 0;
\t\t\t\tconst failed = [];
\t\t\t\tfor (const [index, cookie] of request.cookies.entries()) {
\t\t\t\t\ttry {
\t\t\t\t\t\tawait cookieDeadline(jar.set({ ...cookie }));
\t\t\t\t\t\tset += 1;
\t\t\t\t\t} catch (error) {
\t\t\t\t\t\tif (failed.length < 50) failed.push({ index, error: String(error && error.message || error).slice(0, 200) });
\t\t\t\t\t}
\t\t\t\t}
\t\t\t\tawait cookieDeadline(jar.flushStore()).catch(() => {});
\t\t\t\treturn { set, failed };
\t\t\t}
\t\t\tfor (const cookie of request.cookies) await cookieDeadline(jar.remove(cookie.url, cookie.name));
\t\t\tawait cookieDeadline(jar.flushStore()).catch(() => {});
\t\t\treturn { removed: request.cookies.length };
\t\t});
\t\tconst networkDeadline = (promise) => {
\t\t\tlet timer;
\t\t\treturn Promise.race([Promise.resolve(promise), new Promise((_resolve, reject) => {
\t\t\t\ttimer = setTimeout(() => reject(new Error("desktop browser: the page did not answer about the network in time")), 1e4);
\t\t\t})]).finally(() => clearTimeout(timer));
\t\t};
\t\tconst networkHidden = ["cookie", "set-cookie", "authorization", "proxy-authorization"];
\t\tconst networkText = (value, max) => typeof value === "string" ? value.slice(0, max) : void 0;
\t\tconst networkTime = (value) => typeof value === "number" && Number.isFinite(value) ? value : void 0;
\t\tconst networkHeaders = (headers) => {
\t\t\tconst out = {};
\t\t\tif (typeof headers !== "object" || headers === null || Array.isArray(headers)) return out;
\t\t\tlet count = 0;
\t\t\tfor (const [name, value] of Object.entries(headers)) {
\t\t\t\tif (++count > 60) break;
\t\t\t\tconst key = String(name).toLowerCase().slice(0, 100);
\t\t\t\tout[key] = networkHidden.includes(key) ? "\\u2022\\u2022\\u2022\\u2022" : String(value).slice(0, 500);
\t\t\t}
\t\t\treturn out;
\t\t};
\t\tconst networkAdd = (log, key, fields) => {
\t\t\tconst entry = { seq: ++log.seq, key, ...fields };
\t\t\tconst mocked = log.mocked.get(entry.id);
\t\t\tif (mocked !== void 0) {
\t\t\t\tentry.mocked = mocked;
\t\t\t\tlog.mocked.delete(entry.id);
\t\t\t}
\t\t\tlog.entries.push(entry);
\t\t\tlog.live.set(key, entry);
\t\t\tlog.byId.set(entry.id, entry);
\t\t\twhile (log.entries.length > 1e3) {
\t\t\t\tconst old = log.entries.shift();
\t\t\t\tif (log.live.get(old.key) === old) log.live.delete(old.key);
\t\t\t\tif (log.byId.get(old.id) === old) log.byId.delete(old.id);
\t\t\t\tlog.dropped += 1;
\t\t\t}
\t\t\treturn entry;
\t\t};
\t\tconst networkEnd = (entry, timestamp) => {
\t\t\tconst at = networkTime(timestamp);
\t\t\tif (at !== void 0 && entry.startTs !== void 0) entry.durationMs = Math.max(0, Math.round((at - entry.startTs) * 1e4) / 10);
\t\t\tentry.done = true;
\t\t};
\t\tconst networkResponse = (log, entry, response) => {
\t\t\tif (Number.isInteger(response.status)) entry.status = response.status;
\t\t\tif (typeof response.statusText === "string") entry.statusText = response.statusText.slice(0, 200);
\t\t\tif (typeof response.mimeType === "string") entry.mimeType = response.mimeType.slice(0, 200);
\t\t\tif (typeof response.protocol === "string") entry.protocol = response.protocol.slice(0, 20);
\t\t\tif (typeof response.remoteIPAddress === "string" && response.remoteIPAddress !== "") entry.remote = response.remoteIPAddress.slice(0, 100) + (Number.isInteger(response.remotePort) ? ":" + response.remotePort : "");
\t\t\tif (response.fromDiskCache === true || response.fromPrefetchCache === true) entry.fromCache = true;
\t\t\tif (response.fromServiceWorker === true) entry.fromServiceWorker = true;
\t\t\tif (log.headers) entry.responseHeaders = { ...entry.responseHeaders, ...networkHeaders(response.headers) };
\t\t};
\t\tconst networkEvent = (log, session, from, method, params) => {
\t\t\tconst id = networkText(params.requestId, 200);
\t\t\tif (!id) return;
\t\t\tconst key = session + "\\n" + id;
\t\t\tlet entry = log.live.get(key);
\t\t\tif (method === "Network.requestWillBeSent" || method === "Network.webSocketCreated") {
\t\t\t\tconst socket = method === "Network.webSocketCreated";
\t\t\t\tconst request = typeof params.request === "object" && params.request !== null ? params.request : {};
\t\t\t\tconst redirect = typeof params.redirectResponse === "object" && params.redirectResponse !== null ? params.redirectResponse : void 0;
\t\t\t\tif (entry !== void 0 && redirect !== void 0) {
\t\t\t\t\tnetworkResponse(log, entry, redirect);
\t\t\t\t\tentry.redirectedTo = networkText(request.url, 4096) ?? "";
\t\t\t\t\tnetworkEnd(entry, params.timestamp);
\t\t\t\t}
\t\t\t\tconst initiator = typeof params.initiator === "object" && params.initiator !== null ? params.initiator : {};
\t\t\t\tconst early = log.early.get(key);
\t\t\t\tlog.early.delete(key);
\t\t\t\tnetworkAdd(log, key, {
\t\t\t\t\tsession,
\t\t\t\t\tid,
\t\t\t\t\turl: networkText(socket ? params.url : request.url, 4096) ?? "",
\t\t\t\t\tmethod: socket ? "GET" : networkText(request.method, 20) ?? "GET",
\t\t\t\t\ttype: socket ? "WebSocket" : networkText(params.type, 40) ?? "Other",
\t\t\t\t\tstart: Math.round((networkTime(params.wallTime) ?? Date.now() / 1e3) * 1e3),
\t\t\t\t\tstartTs: networkTime(params.timestamp),
\t\t\t\t\tinitiator: { type: networkText(initiator.type, 40) ?? "other", ...(typeof initiator.url === "string" && initiator.url !== "" ? { url: initiator.url.slice(0, 2048) } : {}), ...(Number.isInteger(initiator.lineNumber) ? { line: initiator.lineNumber + 1 } : {}) },
\t\t\t\t\t...(log.headers ? { requestHeaders: { ...networkHeaders(request.headers), ...(early ?? {}) } } : {}),
\t\t\t\t\thasPostData: request.hasPostData === true,
\t\t\t\t\t...(from === void 0 ? {} : { from }),
\t\t\t\t\tdone: false
\t\t\t\t});
\t\t\t\treturn;
\t\t\t}
\t\t\tif (method === "Network.requestWillBeSentExtraInfo") {
\t\t\t\tif (!log.headers) return;
\t\t\t\tconst headers = networkHeaders(params.headers);
\t\t\t\tif (entry !== void 0) entry.requestHeaders = { ...entry.requestHeaders, ...headers };
\t\t\t\telse if (log.early.size < 200) log.early.set(key, headers);
\t\t\t\treturn;
\t\t\t}
\t\t\tif (entry === void 0) {
\t\t\t\t// a frame of another site finishes the request of its document, which its parent started
\t\t\t\tconst started = log.byId.get(id);
\t\t\t\tif (started === void 0 || started.done || session === "" || started.session === session) return;
\t\t\t\tif (started.from === void 0 && from !== void 0) started.from = from;
\t\t\t\tstarted.via = session;
\t\t\t\tentry = started;
\t\t\t}
\t\t\tswitch (method) {
\t\t\t\tcase "Network.responseReceived":
\t\t\t\t\tif (typeof params.type === "string") entry.type = params.type.slice(0, 40);
\t\t\t\t\tif (typeof params.response === "object" && params.response !== null) networkResponse(log, entry, params.response);
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.responseReceivedExtraInfo":
\t\t\t\t\tif (log.headers) entry.responseHeaders = { ...entry.responseHeaders, ...networkHeaders(params.headers) };
\t\t\t\t\tif (Number.isInteger(params.statusCode) && entry.status === void 0) entry.status = params.statusCode;
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.requestServedFromCache":
\t\t\t\t\tentry.fromCache = true;
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.loadingFinished":
\t\t\t\t\tif (networkTime(params.encodedDataLength) !== void 0) entry.size = params.encodedDataLength;
\t\t\t\t\tnetworkEnd(entry, params.timestamp);
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.loadingFailed":
\t\t\t\t\tentry.error = networkText(params.errorText, 300) || "failed";
\t\t\t\t\tif (params.canceled === true) entry.canceled = true;
\t\t\t\t\tif (typeof params.blockedReason === "string") entry.blocked = params.blockedReason.slice(0, 100);
\t\t\t\t\tif (typeof params.corsErrorStatus === "object" && params.corsErrorStatus !== null && typeof params.corsErrorStatus.corsError === "string") entry.cors = params.corsErrorStatus.corsError.slice(0, 100);
\t\t\t\t\tnetworkEnd(entry, params.timestamp);
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.webSocketWillSendHandshakeRequest":
\t\t\t\t\tif (log.headers && typeof params.request === "object" && params.request !== null) entry.requestHeaders = networkHeaders(params.request.headers);
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.webSocketHandshakeResponseReceived":
\t\t\t\t\tif (typeof params.response === "object" && params.response !== null) networkResponse(log, entry, params.response);
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.webSocketFrameSent":
\t\t\t\t\tentry.sent = (entry.sent ?? 0) + 1;
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.webSocketFrameReceived":
\t\t\t\tcase "Network.eventSourceMessageReceived":
\t\t\t\t\tentry.received = (entry.received ?? 0) + 1;
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.webSocketFrameError":
\t\t\t\t\tentry.error = networkText(params.errorMessage, 300) || "frame error";
\t\t\t\t\tbreak;
\t\t\t\tcase "Network.webSocketClosed":
\t\t\t\t\tnetworkEnd(entry, params.timestamp);
\t\t\t\t\tbreak;
\t\t\t}
\t\t};
\t\tconst networkListener = (guest, state, log) => (_event, method, params, sessionId) => {
\t\t\tif (typeof method !== "string" || typeof params !== "object" || params === null) return;
\t\t\tconst session = typeof sessionId === "string" ? sessionId : "";
\t\t\tif (method === "Target.attachedToTarget") {
\t\t\t\tconst child = typeof params.sessionId === "string" ? params.sessionId : "";
\t\t\t\tconst type = typeof params.targetInfo === "object" && params.targetInfo !== null ? params.targetInfo.type : void 0;
\t\t\t\tif (child === "") return;
\t\t\t\tconst resume = () => Promise.resolve().then(() => networkSend(guest, "Runtime.runIfWaitingForDebugger", {}, child)).catch(() => {});
\t\t\t\tif (state.log !== log || (type !== "iframe" && type !== "worker") || state.children.size >= 50) {
\t\t\t\t\tvoid resume().then(() => networkSend(guest, "Target.detachFromTarget", { sessionId: child })).catch(() => {});
\t\t\t\t\treturn;
\t\t\t\t}
\t\t\t\tconst mode = log.bodies ? "bodies" : "plain";
\t\t\t\tstate.children.set(child, { type, mode });
\t\t\t\t// the frame or worker waits until its network domain is on, so its first requests are logged too
\t\t\t\tvoid (async () => {
\t\t\t\t\ttry {
\t\t\t\t\t\tawait inputDeadline(networkSend(guest, "Network.enable", networkBuffers[mode], child));
\t\t\t\t\t\tawait inputDeadline(networkSend(guest, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: networkTargets }, child));
\t\t\t\t\t} catch (_) {
\t\t\t\t\t} finally {
\t\t\t\t\t\tawait resume();
\t\t\t\t\t}
\t\t\t\t})();
\t\t\t\treturn;
\t\t\t}
\t\t\tif (method === "Target.detachedFromTarget") {
\t\t\t\tif (typeof params.sessionId === "string") state.children.delete(params.sessionId);
\t\t\t\treturn;
\t\t\t}
\t\t\tif (!method.startsWith("Network.") || state.log !== log) return;
\t\t\tconst child = session === "" ? void 0 : state.children.get(session);
\t\t\tif (session !== "" && child === void 0) return;
\t\t\tnetworkEvent(log, session, child === void 0 ? void 0 : child.type, method, params);
\t\t};
\t\tconst networkOut = (entry) => {
\t\t\tconst { key, session, via, id, startTs, ...out } = entry;
\t\t\treturn out;
\t\t};
\t\tconst networkRequest = (value) => {
\t\t\tif (typeof value !== "object" || value === null || Array.isArray(value)) return false;
\t\t\tconst keys = Object.keys(value);
\t\t\tif (value.action === "start") return keys.length === 3 && inputFlag(value.headers) && inputFlag(value.bodies);
\t\t\tif (value.action === "stop") return keys.length === 1;
\t\t\tif (value.action === "list") return keys.every((key) => ["action", "after", "limit"].includes(key)) && (value.after === void 0 || inputInteger(0, 1e12)(value.after)) && (value.limit === void 0 || inputInteger(1, 1e3)(value.limit));
\t\t\tif (value.action === "body") return keys.length === 3 && inputInteger(1, 1e12)(value.seq) && inputOneOf("response", "request")(value.part);
\t\t\treturn false;
\t\t};
\t\tipcMain.handle("${NETWORK_CHANNEL}", async (event, id, request) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!networkRequest(request)) throw new Error("desktop browser: invalid network request");
\t\t\tif (request.action === "start") {
\t\t\t\tconst state = networkState(guest);
\t\t\t\tlet log = state.log;
\t\t\t\tconst fresh = log === void 0;
\t\t\t\tif (fresh) {
\t\t\t\t\tlog = { headers: request.headers, bodies: request.bodies, entries: [], live: new Map(), byId: new Map(), early: new Map(), mocked: new Map(), seq: 0, dropped: 0, listener: void 0 };
\t\t\t\t\tlog.listener = networkListener(guest, state, log);
\t\t\t\t\tguest.debugger.on("message", log.listener);
\t\t\t\t\tstate.log = log;
\t\t\t\t} else {
\t\t\t\t\tif (!request.headers) for (const entry of log.entries) {
\t\t\t\t\t\tdelete entry.requestHeaders;
\t\t\t\t\t\tdelete entry.responseHeaders;
\t\t\t\t\t}
\t\t\t\t\tlog.headers = request.headers;
\t\t\t\t\tlog.bodies = request.bodies;
\t\t\t\t}
\t\t\t\ttry {
\t\t\t\t\tawait applyNetwork(guest, state);
\t\t\t\t} catch (error) {
\t\t\t\t\tif (fresh && state.log === log) {
\t\t\t\t\t\tstate.log = void 0;
\t\t\t\t\t\tguest.debugger.removeListener("message", log.listener);
\t\t\t\t\t\tawait applyNetwork(guest, state).catch(() => {});
\t\t\t\t\t}
\t\t\t\t\tthrow error;
\t\t\t\t}
\t\t\t\treturn { active: true, last: log.seq };
\t\t\t}
\t\t\tconst state = networkStates.get(guest);
\t\t\tconst log = state === void 0 ? void 0 : state.log;
\t\t\tif (request.action === "stop") {
\t\t\t\tif (log === void 0) return { active: false };
\t\t\t\tstate.log = void 0;
\t\t\t\ttry {
\t\t\t\t\tawait applyNetwork(guest, state);
\t\t\t\t} finally {
\t\t\t\t\tguest.debugger.removeListener("message", log.listener);
\t\t\t\t}
\t\t\t\treturn { active: false };
\t\t\t}
\t\t\tif (request.action === "list") {
\t\t\t\tif (log === void 0) return { active: false, last: 0, dropped: 0, entries: [] };
\t\t\t\tconst after = request.after ?? 0;
\t\t\t\tconst fresh = log.entries.filter((entry) => entry.seq > after);
\t\t\t\treturn { active: true, headers: log.headers, bodies: log.bodies, last: log.seq, dropped: log.dropped, entries: fresh.slice(-(request.limit ?? 1e3)).map(networkOut) };
\t\t\t}
\t\t\tconst entry = log === void 0 ? void 0 : log.entries.find((item) => item.seq === request.seq);
\t\t\tif (entry === void 0) throw new Error("desktop browser: the request is not in the network log");
\t\t\tif (!log.bodies) throw new Error("desktop browser: the network log keeps no bodies");
\t\t\tif (entry.redirectedTo !== void 0) throw new Error("desktop browser: a redirect has no body");
\t\t\tconst holder = entry.via ?? entry.session;
\t\t\tconst session = holder === "" ? void 0 : holder;
\t\t\tif (session !== void 0 && !state.children.has(session)) throw new Error("desktop browser: the frame of this request is gone");
\t\t\tif (request.part === "request") {
\t\t\t\tif (!entry.hasPostData) return { body: "", truncated: false };
\t\t\t\tconst sent = await networkDeadline(networkSend(guest, "Network.getRequestPostData", { requestId: entry.id }, session));
\t\t\t\tconst text = sent !== null && typeof sent === "object" && typeof sent.postData === "string" ? sent.postData : "";
\t\t\t\treturn { body: text.slice(0, 1e6), truncated: text.length > 1e6 };
\t\t\t}
\t\t\tconst got = await networkDeadline(networkSend(guest, "Network.getResponseBody", { requestId: entry.id }, session));
\t\t\tconst answer = got !== null && typeof got === "object" ? got : {};
\t\t\tconst text = typeof answer.body === "string" ? answer.body : "";
\t\t\treturn { body: text.slice(0, 2e6), base64Encoded: answer.base64Encoded === true, truncated: text.length > 2e6 };
\t\t});
\t\tconst fetchTypes = { document: "Document", stylesheet: "Stylesheet", image: "Image", media: "Media", font: "Font", script: "Script", manifest: "Manifest", other: "Other" };
\t\tconst fetchMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
\t\tconst fetchKeys = ["id", "url", "types", "method", "block", "status", "body", "base64", "contentType", "headers", "delayMs", "left"];
\t\tconst fetchHeaderName = /^[A-Za-z0-9!#$%&'*+.^_|~-]{1,200}$/;
\t\tconst fetchLine = (value, max) => typeof value === "string" && value.length <= max && !/[\\r\\n\\0]/.test(value);
\t\tconst fetchHeader = (value) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 2 && typeof value.name === "string" && fetchHeaderName.test(value.name) && fetchLine(value.value, 2e3);
\t\tconst fetchRule = (rule) => {
\t\t\tif (typeof rule !== "object" || rule === null || Array.isArray(rule) || !Object.keys(rule).every((key) => fetchKeys.includes(key))) return false;
\t\t\tif (typeof rule.id !== "string" || !/^[A-Za-z0-9_-]{1,20}$/.test(rule.id)) return false;
\t\t\tif (typeof rule.url !== "string" || rule.url.length === 0 || rule.url.length > 2e3) return false;
\t\t\tif (!Array.isArray(rule.types) || rule.types.length === 0 || rule.types.length > 8 || !rule.types.every((type, index) => typeof type === "string" && Object.hasOwn(fetchTypes, type) && rule.types.indexOf(type) === index)) return false;
\t\t\tif (rule.method !== void 0 && !fetchMethods.includes(rule.method)) return false;
\t\t\tif (rule.delayMs !== void 0 && !inputInteger(0, 6e4)(rule.delayMs)) return false;
\t\t\tif (rule.left !== void 0 && !inputInteger(0, 1e3)(rule.left)) return false;
\t\t\tif (rule.block !== void 0) return rule.block === true && ["status", "body", "base64", "contentType", "headers"].every((key) => rule[key] === void 0);
\t\t\tif (!inputInteger(200, 599)(rule.status) || typeof rule.body !== "string" || rule.body.length > 2e6) return false;
\t\t\tif (rule.base64 !== void 0 && (rule.base64 !== true || rule.body.length % 4 !== 0 || !/^[A-Za-z0-9+\\/]*={0,2}$/.test(rule.body))) return false;
\t\t\tif (rule.contentType !== void 0 && !fetchLine(rule.contentType, 200)) return false;
\t\t\treturn rule.headers === void 0 || Array.isArray(rule.headers) && rule.headers.length <= 20 && rule.headers.every(fetchHeader);
\t\t};
\t\tconst fetchRequest = (value) => {
\t\t\tif (typeof value !== "object" || value === null || Array.isArray(value)) return false;
\t\t\tconst keys = Object.keys(value);
\t\t\tif (value.action === "stats") return keys.length === 1;
\t\t\tif (value.action !== "set" || keys.length !== 2 || !Array.isArray(value.rules) || value.rules.length > 50 || !value.rules.every(fetchRule)) return false;
\t\t\treturn new Set(value.rules.map((rule) => rule.id)).size === value.rules.length && value.rules.reduce((total, rule) => total + (rule.body === void 0 ? 0 : rule.body.length), 0) <= 1e7;
\t\t};
\t\tconst fetchGlob = (pattern, text) => {
\t\t\tlet p = 0;
\t\t\tlet t = 0;
\t\t\tlet star = -1;
\t\t\tlet mark = 0;
\t\t\twhile (t < text.length) {
\t\t\t\tif (p < pattern.length && pattern[p] === "*") {
\t\t\t\t\tstar = p++;
\t\t\t\t\tmark = t;
\t\t\t\t} else if (p < pattern.length && pattern[p] === text[t]) {
\t\t\t\t\tp++;
\t\t\t\t\tt++;
\t\t\t\t} else if (star !== -1) {
\t\t\t\t\tp = star + 1;
\t\t\t\t\tt = ++mark;
\t\t\t\t} else return false;
\t\t\t}
\t\t\twhile (p < pattern.length && pattern[p] === "*") p++;
\t\t\treturn p === pattern.length;
\t\t};
\t\tconst fetchPrepared = (rule, known) => {
\t\t\tconst headers = rule.block ? void 0 : (rule.headers ?? []).map((header) => ({ name: header.name, value: header.value }));
\t\t\tif (headers !== void 0 && rule.contentType !== void 0 && !headers.some((header) => header.name.toLowerCase() === "content-type")) headers.push({ name: "Content-Type", value: rule.contentType });
\t\t\treturn {
\t\t\t\tid: rule.id,
\t\t\t\turl: rule.url,
\t\t\t\ttypes: [...rule.types],
\t\t\t\tmethod: rule.method,
\t\t\t\tblock: rule.block === true,
\t\t\t\tstatus: rule.status,
\t\t\t\tresponseHeaders: headers,
\t\t\t\tdata: rule.block || [204, 205, 304].includes(rule.status) ? void 0 : rule.base64 ? rule.body : Buffer.from(rule.body, "utf8").toString("base64"),
\t\t\t\tdelayMs: rule.delayMs ?? 0,
\t\t\t\thits: known === void 0 ? 0 : known.hits,
\t\t\t\tleft: known === void 0 ? rule.left : known.left
\t\t\t};
\t\t};
\t\tconst fetchStats = (state) => state === void 0 ? { active: false, rules: [] } : { active: true, rules: state.rules.map((rule) => ({ id: rule.id, hits: rule.hits, ...(rule.left === void 0 ? {} : { left: rule.left }) })) };
\t\tconst fetchStates = new WeakMap();
\t\tconst fetchQueues = new WeakMap();
\t\tconst fetchListener = (guest, state) => (_event, method, params, sessionId) => {
\t\t\tif (method !== "Fetch.requestPaused" || typeof sessionId === "string" && sessionId !== "" || typeof params !== "object" || params === null || typeof params.requestId !== "string") return;
\t\t\tconst requestId = params.requestId;
\t\t\tconst go = () => Promise.resolve().then(() => guest.debugger.sendCommand("Fetch.continueRequest", { requestId })).catch(() => {});
\t\t\ttry {
\t\t\t\tconst request = typeof params.request === "object" && params.request !== null ? params.request : {};
\t\t\t\tconst url = typeof request.url === "string" ? request.url.slice(0, 8192) : "";
\t\t\t\tconst type = Object.keys(fetchTypes).find((name) => fetchTypes[name] === params.resourceType);
\t\t\t\tconst rule = fetchStates.get(guest) !== state || type === void 0 ? void 0 : state.rules.find((item) => item.types.includes(type) && (item.method === void 0 || item.method === request.method) && (item.left === void 0 || item.left > 0) && (item.url.includes("*") ? fetchGlob(item.url, url) : url.includes(item.url)));
\t\t\t\tif (rule === void 0) return void go();
\t\t\t\trule.hits += 1;
\t\t\t\tif (rule.left !== void 0) rule.left -= 1;
\t\t\t\tconst network = networkStates.get(guest);
\t\t\t\tconst log = network === void 0 ? void 0 : network.log;
\t\t\t\tif (log !== void 0 && typeof params.networkId === "string") {
\t\t\t\t\tconst entry = log.byId.get(params.networkId);
\t\t\t\t\tif (entry !== void 0) entry.mocked = rule.id;
\t\t\t\t\telse if (log.mocked.size < 500) log.mocked.set(params.networkId, rule.id);
\t\t\t\t}
\t\t\t\tconst answer = () => {
\t\t\t\t\ttry {
\t\t\t\t\t\tif (guest.isDestroyed()) return;
\t\t\t\t\t\tconst sent = rule.block ? guest.debugger.sendCommand("Fetch.failRequest", { requestId, errorReason: "Failed" }) : guest.debugger.sendCommand("Fetch.fulfillRequest", { requestId, responseCode: rule.status, responseHeaders: rule.responseHeaders, ...(rule.data === void 0 ? {} : { body: rule.data }) });
\t\t\t\t\t\tvoid Promise.resolve(sent).catch(() => go());
\t\t\t\t\t} catch (_) {
\t\t\t\t\t\tvoid go();
\t\t\t\t\t}
\t\t\t\t};
\t\t\t\tif (rule.delayMs > 0) setTimeout(answer, rule.delayMs);
\t\t\t\telse answer();
\t\t\t} catch (_) {
\t\t\t\tvoid go();
\t\t\t}
\t\t};
\t\tipcMain.handle("${FETCH_CHANNEL}", async (event, id, request) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!fetchRequest(request)) throw new Error("desktop browser: invalid fetch request");
\t\t\tif (request.action === "stats") return fetchStats(fetchStates.get(guest));
\t\t\tconst wanted = request.rules;
\t\t\tconst sync = async () => {
\t\t\t\tif (guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\t\tlet state = fetchStates.get(guest);
\t\t\t\tif (wanted.length === 0) {
\t\t\t\t\tif (state === void 0) return fetchStats(void 0);
\t\t\t\t\tfetchStates.delete(guest);
\t\t\t\t\tguest.debugger.removeListener("message", state.listener);
\t\t\t\t\tif (guest.debugger.isAttached()) await inputDeadline(guest.debugger.sendCommand("Fetch.disable", {})).catch(() => {});
\t\t\t\t\treturn fetchStats(void 0);
\t\t\t\t}
\t\t\t\tif (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
\t\t\t\tconst known = new Map((state === void 0 ? [] : state.rules).map((rule) => [rule.id, rule]));
\t\t\t\tconst rules = wanted.map((rule) => fetchPrepared(rule, known.get(rule.id)));
\t\t\t\tconst fresh = state === void 0;
\t\t\t\tif (fresh) {
\t\t\t\t\tconst created = { rules, listener: void 0 };
\t\t\t\t\tcreated.listener = fetchListener(guest, created);
\t\t\t\t\tguest.debugger.on("message", created.listener);
\t\t\t\t\tfetchStates.set(guest, created);
\t\t\t\t\tguest.debugger.once("detach", () => {
\t\t\t\t\t\tguest.debugger.removeListener("message", created.listener);
\t\t\t\t\t\tif (fetchStates.get(guest) === created) fetchStates.delete(guest);
\t\t\t\t\t});
\t\t\t\t\tstate = created;
\t\t\t\t}
\t\t\t\tconst previous = state.rules;
\t\t\t\tstate.rules = rules;
\t\t\t\tconst patterns = Object.keys(fetchTypes).filter((type) => rules.some((rule) => rule.types.includes(type))).map((type) => ({ urlPattern: "*", resourceType: fetchTypes[type], requestStage: "Request" }));
\t\t\t\ttry {
\t\t\t\t\tawait inputDeadline(guest.debugger.sendCommand("Fetch.enable", { patterns, handleAuthRequests: false }));
\t\t\t\t} catch (error) {
\t\t\t\t\tif (fresh) {
\t\t\t\t\t\tfetchStates.delete(guest);
\t\t\t\t\t\tguest.debugger.removeListener("message", state.listener);
\t\t\t\t\t\tawait inputDeadline(guest.debugger.sendCommand("Fetch.disable", {})).catch(() => {});
\t\t\t\t\t} else state.rules = previous;
\t\t\t\t\tthrow error;
\t\t\t\t}
\t\t\t\treturn fetchStats(state);
\t\t\t};
\t\t\tconst done = (fetchQueues.get(guest) ?? Promise.resolve()).then(sync, sync);
\t\t\tfetchQueues.set(guest, done.catch(() => {}));
\t\t\treturn await done;
\t\t});
\t\tfunction dshFrameReader(options) {
\t\t\tconst squash = (value) => String(value == null ? "" : value).replace(/[\\s\\u00a0\\u200b]+/g, " ").trim();
\t\t\tconst clip = (value, max) => value.length > max ? value.slice(0, max - 1) + "\\u2026" : value;
\t\t\tconst luhn = (digits) => {
\t\t\t\tlet sum = 0;
\t\t\t\tfor (let index = 0; index < digits.length; index += 1) {
\t\t\t\t\tconst digit = digits.charCodeAt(digits.length - 1 - index) - 48;
\t\t\t\t\tsum += index % 2 === 1 ? (digit * 2 > 9 ? digit * 2 - 9 : digit * 2) : digit;
\t\t\t\t}
\t\t\t\treturn sum % 10 === 0;
\t\t\t};
\t\t\tconst masked = (text) => String(text).replace(/\\d(?:[ -]?\\d){12,18}/g, (found) => luhn(found.replace(/\\D/g, "")) ? "\\u2022\\u2022\\u2022\\u2022" : found);
\t\t\tconst bullets = (value) => "\\u2022".repeat(Math.min(String(value).length, 12));
\t\t\tconst secretField = (el) => {
\t\t\t\tconst type = (el.getAttribute("type") || "").toLowerCase();
\t\t\t\tconst auto = (el.getAttribute("autocomplete") || "").toLowerCase();
\t\t\t\tif (type === "password" || /^(?:cc-|current-password|new-password|one-time-code)/.test(auto)) return true;
\t\t\t\treturn /pass(?:word|wd|code)?|pwd|\\bpin\\b|otp|one.?time|cvc|cvv|csc|security.?code|card.?num|cc.?num|iban|ssn/i.test([el.getAttribute("name"), el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].join(" "));
\t\t\t};
\t\t\tconst inputRoles = { button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton", search: "searchbox", color: "button", file: "button" };
\t\t\tconst tagRoles = { button: "button", textarea: "textbox", option: "option", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", nav: "navigation", main: "main", form: "form", dialog: "dialog", ul: "list", ol: "list", menu: "list", li: "listitem", table: "table", tr: "row", td: "cell", th: "columnheader", label: "label", p: "paragraph", summary: "button", fieldset: "group", legend: "legend", progress: "progressbar", meter: "meter", iframe: "iframe", frame: "iframe", video: "video", audio: "audio", output: "status" };
\t\t\tconst interactive = ["button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "slider", "spinbutton", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "gridcell"];
\t\t\tconst fromContent = ["button", "link", "heading", "option", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "cell", "gridcell", "columnheader", "rowheader", "checkbox", "radio", "switch", "label", "legend"];
\t\t\tconst skipped = ["script", "style", "noscript", "template", "head", "meta", "link", "title", "base"];
\t\t\tconst roleOf = (el) => {
\t\t\t\tconst explicit = (el.getAttribute("role") || "").trim().split(/\\s+/)[0];
\t\t\t\tif (explicit) return explicit;
\t\t\t\tconst tag = el.localName;
\t\t\t\tif (tag === "a" || tag === "area") return el.hasAttribute("href") ? "link" : "generic";
\t\t\t\tif (tag === "input") {
\t\t\t\t\tconst type = (el.getAttribute("type") || "text").toLowerCase();
\t\t\t\t\treturn type === "hidden" ? "none" : Object.hasOwn(inputRoles, type) ? inputRoles[type] : "textbox";
\t\t\t\t}
\t\t\t\tif (tag === "select") return el.multiple || el.size > 1 ? "listbox" : "combobox";
\t\t\t\tif (tag === "img") return el.getAttribute("alt") === "" ? "presentation" : "img";
\t\t\t\tif (tag === "svg") return el.getAttribute("aria-label") || el.querySelector("title") ? "img" : "none";
\t\t\t\treturn Object.hasOwn(tagRoles, tag) ? tagRoles[tag] : "generic";
\t\t\t};
\t\t\tconst textOf = (el, max) => {
\t\t\t\tlet text = "";
\t\t\t\ttry {
\t\t\t\t\ttext = el.innerText === void 0 ? el.textContent : el.innerText;
\t\t\t\t} catch (_) {
\t\t\t\t\ttext = el.textContent;
\t\t\t\t}
\t\t\t\treturn clip(squash(text), max);
\t\t\t};
\t\t\tconst nameOf = (el, role) => {
\t\t\t\tconst ids = el.getAttribute("aria-labelledby");
\t\t\t\tif (ids) {
\t\t\t\t\tconst text = squash(ids.split(/\\s+/).map((id) => el.ownerDocument.getElementById(id)).filter(Boolean).map((node) => textOf(node, 200)).join(" "));
\t\t\t\t\tif (text) return clip(text, 200);
\t\t\t\t}
\t\t\t\tconst aria = squash(el.getAttribute("aria-label"));
\t\t\t\tif (aria) return clip(aria, 200);
\t\t\t\tconst tag = el.localName;
\t\t\t\tif (tag === "input" || tag === "textarea" || tag === "select") {
\t\t\t\t\tconst type = (el.getAttribute("type") || "").toLowerCase();
\t\t\t\t\tif (type === "submit" || type === "button" || type === "reset") return clip(squash(el.value || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "")), 200);
\t\t\t\t\tif (type === "image") return clip(squash(el.getAttribute("alt") || el.value || "Submit"), 200);
\t\t\t\t\tconst labels = squash(el.labels ? [...el.labels].map((label) => textOf(label, 200)).join(" ") : "");
\t\t\t\t\tif (labels) return clip(labels, 200);
\t\t\t\t\tconst placeholder = squash(el.getAttribute("placeholder"));
\t\t\t\t\tif (placeholder) return clip(placeholder, 200);
\t\t\t\t}
\t\t\t\tif (tag === "img" || tag === "area") {
\t\t\t\t\tconst alt = squash(el.getAttribute("alt"));
\t\t\t\t\tif (alt) return clip(alt, 200);
\t\t\t\t}
\t\t\t\tif (tag === "svg") {
\t\t\t\t\tconst title = el.querySelector("title");
\t\t\t\t\tif (title) return clip(squash(title.textContent), 200);
\t\t\t\t}
\t\t\t\tif (fromContent.includes(role)) {
\t\t\t\t\tconst text = textOf(el, 200);
\t\t\t\t\tif (text) return text;
\t\t\t\t}
\t\t\t\treturn clip(squash(el.getAttribute("title")), 200);
\t\t\t};
\t\t\tconst statesOf = (el, role) => {
\t\t\t\tconst out = [];
\t\t\t\tconst aria = (name) => el.getAttribute(name);
\t\t\t\tif (["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role)) {
\t\t\t\t\tif (aria("aria-checked") === "mixed" || el.indeterminate === true) out.push("checked=mixed");
\t\t\t\t\telse if (el.checked === true || aria("aria-checked") === "true") out.push("checked");
\t\t\t\t}
\t\t\t\tif (aria("aria-pressed") === "true") out.push("pressed");
\t\t\t\tif (aria("aria-expanded") === "true") out.push("expanded");
\t\t\t\telse if (aria("aria-expanded") === "false") out.push("expanded=false");
\t\t\t\tif (aria("aria-selected") === "true" || (el.localName === "option" && el.selected)) out.push("selected");
\t\t\t\tif (role === "heading") {
\t\t\t\t\tconst level = aria("aria-level") || (/^h([1-6])$/.exec(el.localName) || [])[1];
\t\t\t\t\tif (level) out.push("level=" + level);
\t\t\t\t}
\t\t\t\tif (el.disabled === true || aria("aria-disabled") === "true") out.push("disabled");
\t\t\t\tif (el.required === true || aria("aria-required") === "true") out.push("required");
\t\t\t\tif (aria("aria-invalid") === "true") out.push("invalid");
\t\t\t\tif (el.readOnly === true || aria("aria-readonly") === "true") out.push("readonly");
\t\t\t\tif (el === el.ownerDocument.activeElement && el !== el.ownerDocument.body) out.push("focused");
\t\t\t\treturn out;
\t\t\t};
\t\t\tconst valueOf = (el, role) => {
\t\t\t\tconst tag = el.localName;
\t\t\t\tif (tag === "input" || tag === "textarea") {
\t\t\t\t\tconst type = (el.getAttribute("type") || "text").toLowerCase();
\t\t\t\t\tif (tag === "input" && ["checkbox", "radio", "button", "submit", "reset", "image", "hidden"].includes(type)) return "";
\t\t\t\t\tif (type === "file") return el.files && el.files.length > 0 ? el.files.length + " file(s)" : "";
\t\t\t\t\tconst value = String(el.value || "");
\t\t\t\t\treturn value !== "" && secretField(el) ? bullets(value) : masked(value);
\t\t\t\t}
\t\t\t\tif (tag === "select") return [...el.selectedOptions].map((option) => squash(option.label || option.text)).join(", ");
\t\t\t\tif (["slider", "spinbutton", "progressbar", "meter"].includes(role)) return String(el.getAttribute("aria-valuetext") || el.getAttribute("aria-valuenow") || (el.value === void 0 ? "" : el.value));
\t\t\t\tif (el.isContentEditable && ["textbox", "searchbox", "combobox"].includes(role)) return masked(textOf(el, 300));
\t\t\t\treturn "";
\t\t\t};
\t\t\tconst hidden = (el) => {
\t\t\t\tif (el.hidden || el.getAttribute("aria-hidden") === "true" || el.hasAttribute("inert")) return true;
\t\t\t\ttry {
\t\t\t\t\tif (typeof el.checkVisibility === "function") return !el.checkVisibility({ checkVisibilityCSS: true }) && getComputedStyle(el).display !== "contents";
\t\t\t\t\tconst style = getComputedStyle(el);
\t\t\t\t\treturn style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse";
\t\t\t\t} catch (_) {
\t\t\t\t\treturn true;
\t\t\t\t}
\t\t\t};
\t\t\tconst pointer = (el) => {
\t\t\t\tif (el.hasAttribute("onclick") || typeof el.onclick === "function") return true;
\t\t\t\tconst tabindex = el.getAttribute("tabindex");
\t\t\t\tif (tabindex !== null && Number(tabindex) >= 0) return true;
\t\t\t\ttry {
\t\t\t\t\treturn getComputedStyle(el).cursor === "pointer" && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== "pointer");
\t\t\t\t} catch (_) {
\t\t\t\t\treturn false;
\t\t\t\t}
\t\t\t};
\t\t\tconst nodesOf = (el) => {
\t\t\t\tif (el.localName === "slot") {
\t\t\t\t\tconst assigned = el.assignedNodes({ flatten: true });
\t\t\t\t\tif (assigned.length > 0) return assigned;
\t\t\t\t}
\t\t\t\tif (el.shadowRoot) return [...el.shadowRoot.childNodes];
\t\t\t\tif (el.localName === "iframe" || el.localName === "frame") {
\t\t\t\t\tlet inner = null;
\t\t\t\t\ttry {
\t\t\t\t\t\tinner = el.contentDocument;
\t\t\t\t\t} catch (_) {
\t\t\t\t\t\tinner = null;
\t\t\t\t\t}
\t\t\t\t\treturn inner && inner.body ? [inner.body] : [];
\t\t\t\t}
\t\t\t\treturn [...el.childNodes];
\t\t\t};
\t\t\tconst offsetOf = (el) => {
\t\t\t\tlet x = 0;
\t\t\t\tlet y = 0;
\t\t\t\tlet view = el.ownerDocument.defaultView;
\t\t\t\twhile (view && view !== window && view.frameElement) {
\t\t\t\t\tconst frame = view.frameElement;
\t\t\t\t\tconst rect = frame.getBoundingClientRect();
\t\t\t\t\tconst style = getComputedStyle(frame);
\t\t\t\t\tx += rect.left + (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0);
\t\t\t\t\ty += rect.top + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0);
\t\t\t\t\tview = frame.ownerDocument.defaultView;
\t\t\t\t}
\t\t\t\treturn { x, y };
\t\t\t};
\t\t\tconst boxOf = (el) => {
\t\t\t\tconst rect = el.getBoundingClientRect();
\t\t\t\tconst offset = offsetOf(el);
\t\t\t\treturn [Math.round(rect.left + offset.x), Math.round(rect.top + offset.y), Math.round(rect.width), Math.round(rect.height)];
\t\t\t};
\t\t\tconst contentOf = (el) => {
\t\t\t\tconst rect = el.getBoundingClientRect();
\t\t\t\tconst offset = offsetOf(el);
\t\t\t\tconst style = getComputedStyle(el);
\t\t\t\tconst side = (name) => parseFloat(style[name]) || 0;
\t\t\t\tconst sx = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1;
\t\t\t\tconst sy = el.offsetHeight > 0 ? rect.height / el.offsetHeight : 1;
\t\t\t\tconst left = side("borderLeftWidth") + side("paddingLeft");
\t\t\t\tconst top = side("borderTopWidth") + side("paddingTop");
\t\t\t\tconst width = el.offsetWidth - left - side("borderRightWidth") - side("paddingRight");
\t\t\t\tconst height = el.offsetHeight - top - side("borderBottomWidth") - side("paddingBottom");
\t\t\t\treturn [rect.left + offset.x + left * sx, rect.top + offset.y + top * sy, Math.max(0, width * sx), Math.max(0, height * sy), Math.max(0, width), Math.max(0, height)];
\t\t\t};
\t\t\tconst framePathOf = (el) => {
\t\t\t\tconst path = [];
\t\t\t\tfor (let frame = el, guard = 0; frame && guard < 8; guard += 1) {
\t\t\t\t\tconst owner = frame.ownerDocument.defaultView;
\t\t\t\t\tlet index = -1;
\t\t\t\t\tfor (let at = 0; at < owner.length; at += 1) if (owner[at] === frame.contentWindow) index = at;
\t\t\t\t\tif (index < 0) return void 0;
\t\t\t\t\tpath.unshift(index);
\t\t\t\t\tframe = owner === window ? null : owner.frameElement;
\t\t\t\t}
\t\t\t\treturn path;
\t\t\t};
\t\t\tconst viewport = { width: window.innerWidth, height: window.innerHeight };
\t\t\tconst root = document.body || document.documentElement;
\t\t\tif (options.mode === "locate") {
\t\t\t\tlet el = root;
\t\t\t\tfor (const index of options.node) el = el ? nodesOf(el).filter((node) => node.nodeType === 1)[index] : void 0;
\t\t\t\tif (!el || !el.isConnected) return { found: false, viewport };
\t\t\t\tif (options.scroll) {
\t\t\t\t\tconst rect = el.getBoundingClientRect();
\t\t\t\t\tconst view = el.ownerDocument.defaultView;
\t\t\t\t\tif (rect.top < 0 || rect.left < 0 || rect.bottom > view.innerHeight || rect.right > view.innerWidth) {
\t\t\t\t\t\ttry {
\t\t\t\t\t\t\tel.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
\t\t\t\t\t\t} catch (_) {
\t\t\t\t\t\t\tel.scrollIntoView();
\t\t\t\t\t\t}
\t\t\t\t\t}
\t\t\t\t}
\t\t\t\tconst role = roleOf(el);
\t\t\t\tconst tag = el.localName;
\t\t\t\tconst type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
\t\t\t\tconst auto = (el.getAttribute("autocomplete") || "").toLowerCase();
\t\t\t\tconst field = [el.getAttribute("name"), el.id, el.getAttribute("placeholder")].join(" ").toLowerCase();
\t\t\t\tconst target = el.closest("a[href], button, [role=button], [role=link], input[type=submit], input[type=button]") || el;
\t\t\t\tconst editable = el.isContentEditable || (tag === "textarea" && !el.readOnly && !el.disabled) || (tag === "input" && !["button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color", "hidden"].includes(type) && !el.readOnly && !el.disabled);
\t\t\t\tconst name = masked(nameOf(el, role));
\t\t\t\tconst box = boxOf(el);
\t\t\t\tlet covered = null;
\t\t\t\tif (el.ownerDocument === document) {
\t\t\t\t\tconst x = (Math.max(box[0], 0) + Math.min(box[0] + box[2], viewport.width)) / 2;
\t\t\t\t\tconst y = (Math.max(box[1], 0) + Math.min(box[1] + box[3], viewport.height)) / 2;
\t\t\t\t\tconst surface = el.getRootNode();
\t\t\t\t\tconst hit = typeof surface.elementFromPoint === "function" ? surface.elementFromPoint(x, y) : null;
\t\t\t\t\tconst ownLabel = (node) => (node.localName === "label" && node.contains(el)) || Boolean(el.labels && [...el.labels].some((label) => label === node || label.contains(node)));
\t\t\t\t\tif (hit && hit !== el && !el.contains(hit) && !ownLabel(hit)) covered = [roleOf(hit), masked(nameOf(hit, roleOf(hit)))];
\t\t\t\t}
\t\t\t\tconst peers = [0, -1];
\t\t\t\tconst all = el.ownerDocument.querySelectorAll("*");
\t\t\t\tfor (let i = 0; i < all.length && i < 3e3; i += 1) {
\t\t\t\t\tif (all[i] === el) peers[1] = peers[0];
\t\t\t\t\tif (all[i] === el || (roleOf(all[i]) === role && !hidden(all[i]) && masked(nameOf(all[i], role)) === name)) peers[0] += 1;
\t\t\t\t}
\t\t\t\treturn {
\t\t\t\t\tfound: true,
\t\t\t\t\tviewport,
\t\t\t\t\tbox,
\t\t\t\t\t...(tag === "iframe" || tag === "frame" ? { content: contentOf(el) } : {}),
\t\t\t\t\tself: [role, name],
\t\t\t\t\tcovered,
\t\t\t\t\tpeers,
\t\t\t\t\tmeta: {
\t\t\t\t\t\trole,
\t\t\t\t\t\ttag,
\t\t\t\t\t\ttype,
\t\t\t\t\t\tname: masked(nameOf(target, roleOf(target))),
\t\t\t\t\t\ttext: masked(textOf(target, 200)),
\t\t\t\t\t\tpassword: type === "password" || auto === "current-password" || auto === "new-password",
\t\t\t\t\t\tcard: /^cc-/.test(auto) || /card.?num|cvc|cvv|security.?code/.test(field),
\t\t\t\t\t\tsecret: secretField(el),
\t\t\t\t\t\teditable,
\t\t\t\t\t\tdisabled: el.disabled === true || el.getAttribute("aria-disabled") === "true",
\t\t\t\t\t\tfocused: el === el.ownerDocument.activeElement,
\t\t\t\t\t\tvalue: valueOf(el, role),
\t\t\t\t\t\tvalueLength: !editable ? 0 : String(el.isContentEditable ? el.textContent : el.value || "").length
\t\t\t\t\t}
\t\t\t\t};
\t\t\t}
\t\t\tconst nodes = [];
\t\t\tlet used = 0;
\t\t\tlet truncated = false;
\t\t\tconst add = (node) => {
\t\t\t\tconst size = (node.name || "").length + (node.value || "").length + (node.text || "").length + 16;
\t\t\t\tif (nodes.length >= options.maxNodes || used + size > options.maxText) {
\t\t\t\t\ttruncated = true;
\t\t\t\t\treturn false;
\t\t\t\t}
\t\t\t\tused += size;
\t\t\t\tnodes.push(node);
\t\t\t\treturn true;
\t\t\t};
\t\t\tconst walk = (el, depth, path) => {
\t\t\t\tlet at = 0;
\t\t\t\tfor (const child of nodesOf(el)) {
\t\t\t\t\tif (truncated) return;
\t\t\t\t\tif (child.nodeType === 1) {
\t\t\t\t\t\tvisit(child, depth, path.concat([at]));
\t\t\t\t\t\tat += 1;
\t\t\t\t\t} else visit(child, depth, path);
\t\t\t\t}
\t\t\t};
\t\t\tconst visit = (node, depth, path) => {
\t\t\t\tif (truncated || depth > 60) return;
\t\t\t\tif (node.nodeType === 3) {
\t\t\t\t\tconst text = squash(node.nodeValue);
\t\t\t\t\tif (text) add({ d: depth, role: "text", name: masked(clip(text, 300)) });
\t\t\t\t\treturn;
\t\t\t\t}
\t\t\t\tif (node.nodeType !== 1) return;
\t\t\t\tconst el = node;
\t\t\t\tconst tag = el.localName;
\t\t\t\tif (skipped.includes(tag) || hidden(el)) return;
\t\t\t\tconst role = roleOf(el);
\t\t\t\tif (role === "none" && tag === "input") return;
\t\t\t\tconst rect = el.getBoundingClientRect();
\t\t\t\tif (rect.width === 0 && rect.height === 0 && !el.firstElementChild && !(el.shadowRoot && el.shadowRoot.firstElementChild) && getComputedStyle(el).display !== "contents") return;
\t\t\t\tif (tag === "iframe" || tag === "frame") {
\t\t\t\t\tconst item = { d: depth, role: "iframe", ref: true, node: path, box: boxOf(el) };
\t\t\t\t\tconst name = masked(nameOf(el, "iframe"));
\t\t\t\t\tif (name) item.name = name;
\t\t\t\t\tif (nodesOf(el).length > 0) {
\t\t\t\t\t\tif (add(item)) walk(el, depth + 1, path);
\t\t\t\t\t\treturn;
\t\t\t\t\t}
\t\t\t\t\tconst frame = framePathOf(el);
\t\t\t\t\tif (frame !== void 0) {
\t\t\t\t\t\titem.frame = frame;
\t\t\t\t\t\titem.content = contentOf(el);
\t\t\t\t\t}
\t\t\t\t\tadd(item);
\t\t\t\t\treturn;
\t\t\t\t}
\t\t\t\tconst generic = role === "generic" || role === "none" || role === "presentation";
\t\t\t\tconst clickable = generic && pointer(el);
\t\t\t\tif (generic && !clickable) {
\t\t\t\t\twalk(el, depth, path);
\t\t\t\t\treturn;
\t\t\t\t}
\t\t\t\tconst item = { d: depth, role: clickable ? "generic" : role };
\t\t\t\tconst name = masked(nameOf(el, role));
\t\t\t\tconst value = valueOf(el, role);
\t\t\t\tconst states = statesOf(el, role);
\t\t\t\tif (clickable) states.push("cursor=pointer");
\t\t\t\tif (name) item.name = name;
\t\t\t\tif (value !== "" && value !== name) item.value = clip(value, 300);
\t\t\t\tif (states.length > 0) item.states = states;
\t\t\t\tif (role === "link" && el.hasAttribute("href")) {
\t\t\t\t\ttry {
\t\t\t\t\t\titem.href = clip(new URL(el.getAttribute("href"), el.baseURI).href, 300);
\t\t\t\t\t} catch (_) {}
\t\t\t\t}
\t\t\t\tif (clickable || interactive.includes(role) || ["heading", "img", "dialog", "tabpanel", "row", "cell", "listitem", "option"].includes(role)) {
\t\t\t\t\titem.ref = true;
\t\t\t\t\titem.node = path;
\t\t\t\t\titem.box = boxOf(el);
\t\t\t\t}
\t\t\t\tconst leaf = fromContent.includes(role) && name !== "" && !el.querySelector("a[href], button, input, select, textarea, [role=button], [role=link], [tabindex]");
\t\t\t\tif (!leaf && ["paragraph", "listitem", "cell", "label", "legend", "status", "columnheader", "rowheader"].includes(role) && el.childNodes.length > 0 && [...el.childNodes].every((child) => child.nodeType === 3 || (child.nodeType === 1 && ["b", "strong", "i", "em", "span", "code", "small", "mark", "sub", "sup", "br", "abbr", "time"].includes(child.localName) && !child.firstElementChild))) {
\t\t\t\t\tconst text = masked(textOf(el, 400));
\t\t\t\t\tif (text && text !== name) item.text = text;
\t\t\t\t\tadd(item);
\t\t\t\t\treturn;
\t\t\t\t}
\t\t\t\tif (add(item) && !leaf) walk(el, depth + 1, path);
\t\t\t};
\t\t\twalk(root, 0, []);
\t\t\treturn { url: location.href, title: clip(squash(document.title), 200), viewport, nodes, truncated };
\t\t}
\t\tconst frameReader = "(" + dshFrameReader.toString() + ")";
\t\tconst framePath = (value, length, max) => Array.isArray(value) && value.length >= 1 && value.length <= length && value.every((item) => Number.isInteger(item) && item >= 0 && item <= max);
\t\tconst framesRequest = (value) => {
\t\t\tif (typeof value !== "object" || value === null || Array.isArray(value)) return false;
\t\t\tconst keys = Object.keys(value);
\t\t\tif (keys.length !== 4 || !framePath(value.path, 4, 199)) return false;
\t\t\tif (value.action === "read") return keys.every((key) => ["action", "path", "maxNodes", "maxText"].includes(key)) && inputInteger(1, 3e3)(value.maxNodes) && inputInteger(100, 5e4)(value.maxText);
\t\t\tif (value.action === "locate") return keys.every((key) => ["action", "path", "node", "scroll"].includes(key)) && framePath(value.node, 200, 1e5) && typeof value.scroll === "boolean";
\t\t\treturn false;
\t\t};
\t\tconst frameDeadline = (promise) => {
\t\t\tlet timer;
\t\t\treturn Promise.race([promise, new Promise((_resolve, reject) => {
\t\t\t\ttimer = setTimeout(() => reject(new Error("desktop browser: the frame did not answer in time")), 8e3);
\t\t\t})]).finally(() => clearTimeout(timer));
\t\t};
\t\tipcMain.handle("${FRAMES_CHANNEL}", async (event, id, request) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tif (!framesRequest(request)) throw new Error("desktop browser: invalid frames request");
\t\t\tlet frame = guest.mainFrame;
\t\t\tfor (const index of request.path) {
\t\t\t\tconst children = frame && !frame.isDestroyed() ? frame.frames : [];
\t\t\t\tframe = Array.isArray(children) ? children[index] : void 0;
\t\t\t\tif (!frame) throw new Error("desktop browser: the frame is not there");
\t\t\t}
\t\t\tif (frame.isDestroyed() || frame.detached === true) throw new Error("desktop browser: the frame is not there");
\t\t\tconst options = request.action === "read" ? { mode: "read", maxNodes: request.maxNodes, maxText: request.maxText } : { mode: "locate", node: request.node, scroll: request.scroll };
\t\t\tconst answer = await frameDeadline(frame.executeJavaScript(frameReader + "(" + JSON.stringify(options) + ")", false));
\t\t\tif (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw new Error("desktop browser: the frame gave no answer");
\t\t\tlet size = Infinity;
\t\t\ttry {
\t\t\t\tsize = JSON.stringify(answer).length;
\t\t\t} catch (_) {}
\t\t\tif (!(size <= 2e6)) throw new Error("desktop browser: the frame gave too much");
\t\t\treturn answer;
\t\t});
\t\tconst proxyKey = (plan) => createHash("sha256").update(JSON.stringify(plan)).digest("hex");
\t\tlet proxySystem;
\t\tconst proxyApplied = new Map();
\t\tconst proxyLogins = new Map();
\t\tconst proxyQueues = new Map();
\t\tconst proxyGuests = new WeakSet();
\t\tconst proxyServerOf = (value) => {
\t\t\tconst match = typeof value === "string" && value.length <= 300 ? /^(socks5|socks4|http|https):\\/\\/(\\[[0-9a-f:.]{2,45}\\]|[a-z0-9_](?:[a-z0-9_.-]{0,251}[a-z0-9_])?):(\\d{1,5})$/.exec(value) : null;
\t\t\tconst port = match === null ? 0 : Number(match[3]);
\t\t\treturn match !== null && port >= 1 && port <= 65535 ? { scheme: match[1], host: match[2].replace(/^\\[|\\]$/g, ""), port } : void 0;
\t\t};
\t\tconst proxyBypassOf = (value) => Array.isArray(value) && value.length <= 64 && value.every((rule) => typeof rule === "string" && /^[A-Za-z0-9_.*:\\/[\\]<>-]{1,253}$/.test(rule) && !rule.startsWith("<-"));
\t\tconst proxyPlanOf = (value) => {
\t\t\tif (typeof value !== "object" || value === null || Array.isArray(value) || !Object.keys(value).every((key) => ["mode", "rules", "bypass", "username", "password"].includes(key))) throw new Error("desktop browser: invalid proxy plan");
\t\t\tif (value.mode === "system" || value.mode === "direct" || value.mode === "blocked") {
\t\t\t\tif (Object.keys(value).length !== 1) throw new Error("desktop browser: invalid proxy plan");
\t\t\t\treturn { mode: value.mode };
\t\t\t}
\t\t\tconst server = value.mode === "fixed" ? proxyServerOf(value.rules) : void 0;
\t\t\tif (server === void 0 || !proxyBypassOf(value.bypass)) throw new Error("desktop browser: invalid proxy plan");
\t\t\tif (value.username === void 0 && value.password === void 0) return { mode: "fixed", rules: value.rules, bypass: [...value.bypass] };
\t\t\tif ((server.scheme !== "http" && server.scheme !== "https") || typeof value.username !== "string" || value.username.length < 1 || value.username.length > 255 || typeof value.password !== "string" || value.password.length < 1 || value.password.length > 1024) throw new Error("desktop browser: invalid proxy login");
\t\t\treturn { mode: "fixed", rules: value.rules, bypass: [...value.bypass], login: { host: server.host, port: server.port, username: value.username, password: value.password } };
\t\t};
\t\tconst proxySettingsOf = (plan) => plan.mode === "fixed" ? { mode: "fixed_servers", proxyRules: plan.rules, proxyBypassRules: plan.bypass.join(",") } : plan.mode === "blocked" ? { mode: "fixed_servers", proxyRules: "http://127.0.0.1:1", proxyBypassRules: "" } : { mode: plan.mode };
\t\tipcMain.handle("${PROXY_CHANNEL}", async (event, id, plan) => {
\t\t\tassertProductSender(event);
\t\t\tconst lease = typeof id === "string" ? browserGuests.leases.get(id) : void 0;
\t\t\tconst guest = lease !== void 0 && lease.owner === event.sender ? lease.guest : void 0;
\t\t\tif (guest === void 0 || guest.isDestroyed()) throw new Error("desktop browser: the guest is not attached");
\t\t\tconst checked = proxyPlanOf(plan);
\t\t\tconst partition = lease.partition;
\t\t\tif (!proxyGuests.has(guest)) {
\t\t\t\tproxyGuests.add(guest);
\t\t\t\t// The callback of a sign-in throws when it is called again, and the DSH handler answers every
\t\t\t\t// sign-in, so the handlers the guest had run only for a sign-in this one does not answer.
\t\t\t\tconst loginHandlers = guest.rawListeners("login");
\t\t\t\tguest.removeAllListeners("login");
\t\t\t\tguest.on("login", (loginEvent, details, authInfo, callback) => {
\t\t\t\t\tconst login = proxyLogins.get(partition);
\t\t\t\t\tif (login !== void 0 && typeof authInfo === "object" && authInfo !== null && authInfo.isProxy === true && typeof details === "object" && details !== null && details.firstAuthAttempt === true && String(authInfo.host).replace(/^\\[|\\]$/g, "").toLowerCase() === login.host && Number(authInfo.port) === login.port) {
\t\t\t\t\t\tloginEvent.preventDefault();
\t\t\t\t\t\tcallback(login.username, login.password);
\t\t\t\t\t\treturn;
\t\t\t\t\t}
\t\t\t\t\tfor (const handler of loginHandlers) Reflect.apply(handler, guest, [loginEvent, details, authInfo, callback]);
\t\t\t\t});
\t\t\t}
\t\t\tguest.setWebRTCIPHandlingPolicy(checked.mode === "system" || checked.mode === "direct" ? "default" : "disable_non_proxied_udp");
\t\t\tconst key = proxyKey(checked);
\t\t\tconst run = (proxyQueues.get(partition) ?? Promise.resolve()).catch(() => {}).then(async () => {
\t\t\t\tif ((proxyApplied.has(partition) ? proxyApplied.get(partition) : proxySystem ??= proxyKey({ mode: "system" })) === key) return false;
\t\t\t\tproxyApplied.delete(partition);
\t\t\t\tif (checked.login === void 0) proxyLogins.delete(partition);
\t\t\t\telse proxyLogins.set(partition, checked.login);
\t\t\t\tconst target = session.fromPartition(partition);
\t\t\t\tawait target.setProxy(proxySettingsOf(checked));
\t\t\t\tawait target.closeAllConnections();
\t\t\t\tawait target.clearAuthCache();
\t\t\t\tproxyApplied.set(partition, key);
\t\t\t\treturn true;
\t\t\t});
\t\t\tproxyQueues.set(partition, run);
\t\t\ttry {
\t\t\t\treturn { applied: await run };
\t\t\t} finally {
\t\t\t\tif (proxyQueues.get(partition) === run) proxyQueues.delete(partition);
\t\t\t}
\t\t});
\t}
`

export const PRELOAD_SNIPPET = `\t\tinput: (lease, commands) => electron.ipcRenderer.invoke("${INPUT_CHANNEL}", lease, commands), /* ${PATCH_MARK} */\n\t\tprofile: (lease, commands) => electron.ipcRenderer.invoke("${PROFILE_CHANNEL}", lease, commands), /* ${PATCH_MARK} */\n\t\tfocus: (lease, enabled) => electron.ipcRenderer.invoke("${FOCUS_CHANNEL}", lease, enabled), /* ${PATCH_MARK} */\n\t\temulate: (lease, commands) => electron.ipcRenderer.invoke("${EMULATION_CHANNEL}", lease, commands), /* ${PATCH_MARK} */\n\t\tearly: (lease, features) => electron.ipcRenderer.invoke("${EARLY_CHANNEL}", lease, features), /* ${PATCH_MARK} */\n\t\tdrag: (lease, plan) => electron.ipcRenderer.invoke("${DRAG_CHANNEL}", lease, plan), /* ${PATCH_MARK} */\n\t\tcookies: (lease, request) => electron.ipcRenderer.invoke("${COOKIES_CHANNEL}", lease, request), /* ${PATCH_MARK} */\n\t\tnetwork: (lease, request) => electron.ipcRenderer.invoke("${NETWORK_CHANNEL}", lease, request), /* ${PATCH_MARK} */\n\t\tfetch: (lease, request) => electron.ipcRenderer.invoke("${FETCH_CHANNEL}", lease, request), /* ${PATCH_MARK} */\n\t\tframes: (lease, request) => electron.ipcRenderer.invoke("${FRAMES_CHANNEL}", lease, request), /* ${PATCH_MARK} */\n\t\tproxy: (lease, plan) => electron.ipcRenderer.invoke("${PROXY_CHANNEL}", lease, plan), /* ${PATCH_MARK} */\n\t\tpatchLevel: ${PATCH_LEVEL}, /* ${PATCH_MARK} */\n`

export class PatchError extends Error {}

/** Parse an asar archive; file offsets in the header are relative to `dataOffset`. */
export function readArchive(buffer) {
  if (buffer.length < 16 || buffer.readUInt32LE(0) !== 4) throw new PatchError('the file is not an asar archive')
  const headerSize = buffer.readUInt32LE(4)
  const jsonSize = buffer.readInt32LE(12)
  if (8 + headerSize > buffer.length || jsonSize < 0 || 16 + jsonSize > 8 + headerSize) throw new PatchError('the asar header is damaged')
  return { header: JSON.parse(buffer.toString('utf8', 16, 16 + jsonSize)), dataOffset: 8 + headerSize }
}

/** Serialize an asar archive: a size pickle, a header pickle, then the file data. */
export function writeArchive(header, data) {
  const json = Buffer.from(JSON.stringify(header), 'utf8')
  const padded = Math.ceil(json.length / 4) * 4
  const head = Buffer.alloc(16 + padded)
  head.writeUInt32LE(4, 0)
  head.writeUInt32LE(8 + padded, 4)
  head.writeUInt32LE(4 + padded, 8)
  head.writeInt32LE(json.length, 12)
  json.copy(head, 16)
  return Buffer.concat([head, data])
}

/** The integrity record @electron/asar stores for a file. */
export function fileIntegrity(content) {
  const sha256 = part => createHash('sha256').update(part).digest('hex')
  const blocks = []
  let at = 0
  for (; at + BLOCK_SIZE <= content.length; at += BLOCK_SIZE) blocks.push(sha256(content.subarray(at, at + BLOCK_SIZE)))
  blocks.push(sha256(content.subarray(at)))
  return { algorithm: 'SHA256', hash: sha256(content), blockSize: BLOCK_SIZE, blocks }
}

function entryOf(header, file) {
  let node = header
  for (const part of file.split('/')) {
    node = node && node.files && Object.hasOwn(node.files, part) ? node.files[part] : undefined
    if (!node) throw new PatchError(`${file} is missing from the archive`)
  }
  if (node.files || node.link || node.unpacked || !Number.isInteger(node.size)) throw new PatchError(`${file} has an unsupported layout in the archive`)
  return node
}

function readEntry(buffer, archive, file) {
  const entry = entryOf(archive.header, file)
  const start = archive.dataOffset + Number(entry.offset)
  if (!Number.isInteger(start) || start + entry.size > buffer.length) throw new PatchError(`${file} lies outside the archive`)
  return buffer.subarray(start, start + entry.size)
}

/** Names the main insertion takes from the module scope of main.js, with the module of each. */
export const MAIN_IMPORTS = Object.freeze([['createHash', 'node:crypto'], ['session', 'electron']])

/** Refuse a main.js that does not import every name of MAIN_IMPORTS under that name. */
export function checkImports(text, file) {
  const imports = [...text.matchAll(/^import\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["'];?\s*$/gm)]
  for (const [name, from] of MAIN_IMPORTS) {
    if (!imports.some(match => match[2] === from && match[1].split(',').some(part => part.trim() === name))) {
      throw new PatchError(`${file}: this DSH version does not import ${name} from ${from}, which the patch uses, so it is not supported by the patch. Nothing was changed`)
    }
  }
}

/** Insert `snippet` right after the only occurrence of `anchor`. */
export function insertAfter(text, anchor, snippet, file) {
  const at = text.indexOf(anchor)
  if (at < 0 || text.indexOf(anchor, at + 1) >= 0) {
    throw new PatchError(`${file}: the expected DSH code was not found, so this DSH version is not supported by the patch. Nothing was changed`)
  }
  const end = at + anchor.length
  return text.slice(0, end) + snippet + text.slice(end)
}

/**
 * Version and patch state of an app.asar buffer: 'clean', 'applied' or 'partial'; `outdated` when
 * the applied inserts are an older version of the patch.
 */
export function inspectArchive(buffer) {
  const archive = readArchive(buffer)
  const pkg = JSON.parse(readEntry(buffer, archive, 'package.json').toString('utf8'))
  if (pkg.name !== PACKAGE_NAME) throw new PatchError(`the archive belongs to ${pkg.name || 'an unknown app'}, not to DSH Desktop`)
  const main = readEntry(buffer, archive, MAIN_FILE).toString('utf8')
  const preload = readEntry(buffer, archive, PRELOAD_FILE).toString('utf8')
  const normalized = [main, preload].map(text => text.replaceAll(PREVIOUS_MARK, PATCH_MARK))
  const marks = normalized.filter(text => text.includes(PATCH_MARK)).length
  const state = marks === 2 ? 'applied' : marks === 0 ? 'clean' : 'partial'
  const outdated = state === 'applied' && !(normalized[0].includes(MAIN_SNIPPET) && normalized[1].includes(PRELOAD_SNIPPET))
  return { archive, version: String(pkg.version), main, preload, state, outdated }
}

/** A patched copy of a clean app.asar buffer; every other file keeps its bytes and offset. */
export function patchArchive(buffer) {
  const current = inspectArchive(buffer)
  if (current.state !== 'clean') throw new PatchError(`the archive is already ${current.state === 'applied' ? 'patched' : 'partially patched'}`)
  checkImports(current.main, MAIN_FILE)
  const files = [
    [MAIN_FILE, insertAfter(current.main, MAIN_ANCHOR, MAIN_SNIPPET, MAIN_FILE)],
    [PRELOAD_FILE, insertAfter(current.preload, PRELOAD_ANCHOR, PRELOAD_SNIPPET, PRELOAD_FILE)],
  ]
  const header = structuredClone(current.archive.header)
  const data = buffer.subarray(current.archive.dataOffset)
  const parts = [data]
  let end = data.length
  for (const [file, text] of files) {
    const content = Buffer.from(text, 'utf8')
    Object.assign(entryOf(header, file), { size: content.length, offset: String(end), integrity: fileIntegrity(content) })
    parts.push(content)
    end += content.length
  }
  const patched = writeArchive(header, Buffer.concat(parts))
  const check = inspectArchive(patched)
  if (check.state !== 'applied' || check.main !== files[0][1] || check.preload !== files[1][1]) throw new PatchError('the patched archive did not read back correctly. Nothing was changed')
  return { buffer: patched, version: current.version }
}

/** The app.asar of a default DSH Desktop install. */
export function defaultArchivePath(platform = process.platform, env = process.env) {
  if (platform === 'win32' && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar')
  if (platform === 'darwin') return '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
  return undefined
}

function busy(error) {
  if (error && ['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
    return new PatchError('app.asar is in use or not writable. Quit DSH completely (tray → Quit) and run the command again')
  }
  return error
}

function backupOf(path, current) {
  const legacy = `${path}.${PREVIOUS_PACKAGE}.bak`
  if (current.main.includes(PREVIOUS_MARK) && existsSync(legacy)) return legacy
  return path + BACKUP_SUFFIX
}

export function status(path) {
  const current = inspectArchive(readFileSync(path))
  return { version: current.version, state: current.state, outdated: current.outdated, backup: existsSync(backupOf(path, current)) }
}

/** Replace an older version of the patch: patch the original kept next to app.asar again. */
function update(path, current) {
  const backup = backupOf(path, current)
  if (!existsSync(backup)) throw new PatchError('an older version of the patch is applied, and there is no backup of the original app.asar; reinstall DSH, then run apply')
  const originalBuffer = readFileSync(backup)
  const original = inspectArchive(originalBuffer)
  if (original.version !== current.version) throw new PatchError(`an older version of the patch is applied, but the backup is of DSH ${original.version}; reinstall DSH, then run apply`)
  if (original.state !== 'clean') throw new PatchError('an older version of the patch is applied, and the backup is patched too; reinstall DSH, then run apply')
  const temp = path + TEMP_SUFFIX
  if (backup !== path + BACKUP_SUFFIX) {
    const destination = path + BACKUP_SUFFIX
    if (!existsSync(destination)) {
      writeFileSync(destination, originalBuffer, { flag: 'wx' })
    } else if (!readFileSync(destination).equals(originalBuffer)) {
      throw new PatchError('the two backups differ; refusing to overwrite either original')
    }
  }
  writeFileSync(temp, patchArchive(originalBuffer).buffer)
  try {
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw busy(error)
  }
  return { version: current.version, changed: true, updated: true }
}

export function apply(path) {
  const buffer = readFileSync(path)
  const current = inspectArchive(buffer)
  if (current.state === 'applied') return current.outdated ? update(path, current) : { version: current.version, changed: false }
  const { buffer: patched } = patchArchive(buffer)
  const temp = path + TEMP_SUFFIX
  const backup = path + BACKUP_SUFFIX
  writeFileSync(temp, patched)
  try {
    rmSync(backup, { force: true })
    renameSync(path, backup)
  } catch (error) {
    rmSync(temp, { force: true })
    throw busy(error)
  }
  try {
    renameSync(temp, path)
  } catch (error) {
    renameSync(backup, path)
    rmSync(temp, { force: true })
    throw busy(error)
  }
  return { version: current.version, changed: true }
}

export function revert(path) {
  const current = inspectArchive(readFileSync(path))
  const backup = backupOf(path, current)
  if (current.state === 'clean') return { version: current.version, changed: false }
  if (!existsSync(backup)) throw new PatchError('there is no backup of the original app.asar; reinstall DSH to restore it')
  const original = inspectArchive(readFileSync(backup))
  if (original.state !== 'clean' || original.version !== current.version) {
    throw new PatchError(`the backup is of DSH ${original.version}, but ${current.version} is installed; reinstall DSH to restore the original`)
  }
  const temp = path + TEMP_SUFFIX
  try {
    renameSync(path, temp)
  } catch (error) {
    throw busy(error)
  }
  try {
    renameSync(backup, path)
  } catch (error) {
    renameSync(temp, path)
    throw busy(error)
  }
  rmSync(temp, { force: true })
  return { version: current.version, changed: true }
}

function main(argv) {
  const [command, ...rest] = argv
  const flag = rest.indexOf('--app')
  const path = flag >= 0 ? rest[flag + 1] : defaultArchivePath()
  if (!['status', 'apply', 'revert'].includes(command) || !path) {
    console.error('Usage: node scripts/dsh-patch.mjs status|apply|revert [--app <path to DSH resources/app.asar>]')
    return 2
  }
  if (!existsSync(path)) {
    console.error(`DSH Desktop was not found at ${path}. Pass the path to resources/app.asar with --app`)
    return 1
  }
  try {
    if (command === 'status') {
      const result = status(path)
      const states = { clean: 'not applied', applied: result.outdated ? 'applied, an older version (run apply to update it)' : 'applied', partial: 'partially applied (run revert or reinstall DSH)' }
      console.log(`DSH Desktop ${result.version}: frame input patch ${states[result.state]}${result.backup ? '; backup found next to app.asar' : ''}`)
      return 0
    }
    const result = command === 'apply' ? apply(path) : revert(path)
    if (!result.changed) console.log(`DSH Desktop ${result.version}: ${command === 'apply' ? 'the patch is already applied' : 'the patch is not applied'}`)
    else console.log(`DSH Desktop ${result.version}: ${command === 'apply' ? (result.updated ? 'patch updated' : 'patch applied') : 'original restored'}. Start DSH again for it to take effect`)
    return 0
  } catch (error) {
    console.error(error instanceof PatchError ? error.message : error.stack || String(error))
    return 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
