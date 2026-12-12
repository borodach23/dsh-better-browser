/**
 * Test harness for the Desktop half: loads the client/ fragments into an isolated VM context
 * with a fake DSH renderer (document, desktop bridge, a mount-like React stand-in) and a
 * scriptable <webview>. Nothing here ships with the plugin.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { webcrypto } from 'node:crypto'
import vm from 'node:vm'

const CLIENT_DIR = new URL('../../client/', import.meta.url)

/** Top-level names of the fragments that tests reach into. */
export const EXPORT_NAMES = [
  'PLUGIN_ID', 'CLIENT_VERSION', 'RUNTIME_VERSION', 'STRINGS', 't', 'currentLocale', 'CSS_TEXT', 'installStyles', 'guestRuntime', 'secretKit',
  'transport', 'settings', 'applySettings', 'startTransport', 'handleMessage', 'dispatchCommand', 'runCommand', 'COMMANDS', 'riskFor', 'approvalFor', 'evalWrapper',
  'activityLabel', 'parseAddress', 'parseKey', 'devtoolsKeyCommands', 'agentDecision', 'matchHostPattern', 'describeLoadFailure', 'fingerprint',
  'cleanRealUserAgent', 'resolveUserAgent', 'canvasBase64', 'environmentCommands', 'NETWORK_PRESETS', 'deviceAgent', 'patchLevel', 'summarizeCoverage', 'fullNetwork',
  'createStore', 'manager', 'SessionBrowser', 'BrowserTab', 'desktopBridge', 'DEVICES', 'composers', 'sendQuote', 'attachImage',
  'sendElement', 'sendTextSelection', 'sendConsole', 'sendDesignEdit', 'sendFlow', 'designEditLines', 'flowStepsText',
  'elementText', 'pageHeader', 'BrowserBody', 'BrowserTitle', 'ComposerSeat', 'ConsolePanel', 'FindBar', 'PickOverlay',
  'RegionOverlay', 'DesignBar', 'RecordBar', 'FreezeChip', 'StartScreen', 'RestoreScreen', 'ErrorScreen', 'CrashScreen', 'ICON_PATHS', 'plugin', 'tabDefinition',
  'createPersistStore',
  'SETTING_DEFAULTS', 'FULL_ACCESS_VALUES', 'SETTING_CHOICES', 'SETTING_LIMITS', 'SETTING_GROUPS', 'settingKind', 'parseSetting', 'amountNote', 'browserNamespace',
  'ownSetting', 'effectiveSetting', 'customizedPermissions', 'resetOperation', 'settingOperation', 'draftOperations', 'settingsPage', 'openBrowserSettings',
  'SettingsSlot', 'SettingsPage', 'PresetSection', 'SettingsForm', 'SettingsGroup', 'SettingRow', 'FullAccessConfirm',
  'ProxyScreen', 'ProxyPassword', 'ProxyStatus', 'proxyTarget', 'proxyRevision', 'proxyPlanOf', 'proxyPlans', 'rememberedProxyMode', 'rememberProxyMode',
  'isProxyProblem', 'proxyText', 'patchCapabilities', 'proxyModeOf', 'proxyBlockedError', 'forgetProxyChoice',
]

export function fragmentNames() {
  return readdirSync(CLIENT_DIR).filter(name => /^\d{2}-[a-z0-9-]+\.js$/.test(name)).sort()
}

export function fragmentSource() {
  return fragmentNames().map(name => readFileSync(new URL(name, CLIENT_DIR), 'utf8')).join('\n\n')
}

/** Cross-realm values → plain JSON for deep comparisons. */
export const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

/* ---------------- renderer DOM ---------------- */

export class FakeElement extends EventTarget {
  constructor(tag, env) {
    super()
    this.env = env
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this.parentNode = null
    this.style = {}
    this.attributes = new Map()
    this.className = ''
    this.textContent = ''
    this.connected = false
    this.rect = undefined
  }

  get isConnected() { return this.connected }
  get clientWidth() { return this.getBoundingClientRect().width }
  get clientHeight() { return this.getBoundingClientRect().height }
  get offsetWidth() { return this.getBoundingClientRect().width }
  get offsetHeight() { return this.getBoundingClientRect().height }
  get offsetParent() { return this.parentNode }

  setAttribute(name, value) { this.attributes.set(name, String(value)) }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }
  removeAttribute(name) { this.attributes.delete(name) }
  hasAttribute(name) { return this.attributes.has(name) }

  appendChild(child) {
    child.parentNode = this
    this.children.push(child)
    if (this.connected) child.setConnected(true)
    return child
  }

  setConnected(value) {
    const was = this.connected
    this.connected = value
    for (const child of this.children) child.setConnected(value)
    if (value && !was) this.onConnected()
  }

  onConnected() {}

  remove() {
    const parent = this.parentNode
    if (!parent) return
    const index = parent.children.indexOf(this)
    if (index >= 0) parent.children.splice(index, 1)
    this.parentNode = null
    this.setConnected(false)
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true
    return false
  }

  getBoundingClientRect() {
    const r = this.rect || (this.parentNode ? this.parentNode.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 })
    return { left: r.left, top: r.top, width: r.width, height: r.height, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height }
  }

  querySelector() { return null }
  querySelectorAll() { return [] }
  closest() { return null }
  matches() { return false }
  focus() { this.env.document.activeElement = this }
  blur() {}
  select() {}
  checkVisibility() { return true }

  /** A <canvas> records its 2D calls in `drawn`; toDataURL answers env.canvasImage. */
  getContext() {
    if (this.tagName !== 'CANVAS') return null
    if (!this.drawn) {
      const drawn = []
      this.drawn = drawn
      this.context = new Proxy({}, {
        get: (target, name) => (name in target ? target[name] : (...args) => { drawn.push([name, ...args]) }),
        set: (target, name, value) => { target[name] = value; drawn.push([`${String(name)}=`, value]); return true },
      })
    }
    return this.context
  }

  toDataURL() { return `data:image/png;base64,${this.env.canvasImage || 'iVBORw0KGgo='}` }
  /** A stream with one track that counts the frames pushed with requestFrame. */
  captureStream() {
    const track = { frames: 0, stopped: false, requestFrame() { this.frames += 1 }, stop() { this.stopped = true } }
    this.stream = { track, getVideoTracks: () => [track], getTracks: () => [track] }
    return this.stream
  }
}

/** A scripted Electron <webview>: navigation events, history, and a page answered by `env.page`. */
export class FakeWebview extends FakeElement {
  constructor(env) {
    super('webview', env)
    this.url = 'about:blank'
    this.title = ''
    this.loading = false
    this.history = []
    this.index = -1
    this.zoom = 1
    this.userAgent = 'FakeChrome/1.0'
    this.inputs = []
    this.inserted = []
    this.executed = []
  }

  fire(name, props = {}) {
    const event = new Event(name)
    Object.assign(event, props)
    this.dispatchEvent(event)
  }

  onConnected() {
    this.url = this.getAttribute('src') || 'about:blank'
    setTimeout(() => {
      this.fire('did-start-loading')
      this.fire('dom-ready')
      this.fire('did-stop-loading')
    }, 1)
  }

  loadURL(url) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        this.loading = true
        this.fire('did-start-loading')
        this.fire('did-start-navigation', { isMainFrame: true, isInPlace: false, url })
        const failure = this.env.loadFailures[url]
        if (failure) {
          this.loading = false
          this.fire('did-fail-load', { isMainFrame: true, errorCode: failure.code, errorDescription: failure.description, validatedURL: url })
          this.fire('did-stop-loading')
          const error = new Error(`${failure.description} (${failure.code}) loading '${url}'`)
          error.errno = failure.code
          reject(error)
          return
        }
        this.history.splice(this.index + 1)
        this.history.push(url)
        this.index = this.history.length - 1
        this.commit(url)
        resolve()
      }, 2)
    })
  }

  commit(url) {
    this.url = url
    this.title = this.env.titles[url] || `Title of ${new URL(url).pathname}`
    this.fire('did-navigate', { url })
    this.fire('dom-ready')
    this.loading = false
    this.fire('page-title-updated')
    this.fire('did-stop-loading')
  }

  getURL() { return this.url }
  getTitle() { return this.title }
  isLoading() { return this.loading }
  canGoBack() { return this.index > 0 }
  canGoForward() { return this.index >= 0 && this.index < this.history.length - 1 }
  clearHistory() { this.history = [this.url]; this.index = 0 }
  /** History steps and reloads start a main-frame navigation like any other in Electron. */
  travel(url) {
    setTimeout(() => {
      this.loading = true
      this.fire('did-start-loading')
      this.fire('did-start-navigation', { isMainFrame: true, isInPlace: false, url })
      this.commit(url)
    }, 1)
  }

  goBack() { if (this.canGoBack()) { this.index -= 1; this.travel(this.history[this.index]) } }
  goForward() { if (this.canGoForward()) { this.index += 1; this.travel(this.history[this.index]) } }
  reload() { this.travel(this.url) }
  reloadIgnoringCache() { this.reload() }
  stop() {}
  executeJavaScript(code) {
    this.executed.push(code)
    return Promise.resolve().then(() => this.env.execute(code, this))
  }
  sendInputEvent(event) { this.inputs.push(event) }
  insertText(text) { this.inserted.push(text) }
  getZoomFactor() { return this.zoom }
  setZoomFactor(value) { this.zoom = value }
  getUserAgent() { return this.userAgent }
  setUserAgent(value) { this.userAgent = value }
  findInPage() { return 1 }
  stopFindInPage() {}
  openDevTools() {}
  isDevToolsOpened() { return false }
  capturePage() { return Promise.resolve({ toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=' }) }
  printToPDF() { return Promise.resolve(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])) }
}

/**
 * Answer the code BrowserTab sends through executeJavaScript: the runtime probe, the
 * installation, and `api.call(method, args)` routed to `page[method](args)`.
 */
export function scriptedPage(page) {
  return (code) => {
    if (code.includes('api.version ===')) return 1
    if (code.includes('api.call("typedSecrets", {})')) return typeof page.typedSecrets === 'function' ? page.typedSecrets() : []
    const match = /return api\.call\(("(?:[^"\\]|\\.)*"), ([\s\S]*)\) \}\)\(\)$/.exec(code)
    if (match) {
      const method = JSON.parse(match[1])
      const args = JSON.parse(match[2])
      const handler = page[method]
      if (typeof handler !== 'function') return { __error: { code: 'UNSUPPORTED', message: `fake page has no ${method}` } }
      return Promise.resolve()
        .then(() => handler(args))
        .then(value => ({ value }), error => ({ __error: { code: error.code || 'PAGE_ERROR', message: error.message } }))
    }
    if (typeof page.__eval === 'function') return page.__eval(code)
    return undefined
  }
}

/* ---------------- React stand-in ---------------- */

/**
 * Enough of React to mount function components once: hooks with initial values (state can be
 * forced per component), refs bound to fake host elements, effects collected for `flush()`.
 */
export function createFakeReact(env) {
  const FRAGMENT = Symbol.for('react.fragment')
  const layoutEffects = []
  const effects = []
  const cleanups = []
  const forcedState = new Map()
  let frame = null

  const React = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      const all = { ...(props || {}) }
      if (children.length === 1) all.children = children[0]
      else if (children.length > 1) all.children = children
      return { type, props: all }
    },
    useState(initial) {
      const index = frame ? frame.state++ : 0
      const forced = frame ? forcedState.get(frame.name) : undefined
      if (forced && Object.prototype.hasOwnProperty.call(forced, index)) return [forced[index], () => {}]
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useRef(initial) { return { current: initial === undefined ? null : initial } },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useEffect(fn) { effects.push(fn) },
    useLayoutEffect(fn) { layoutEffects.push(fn) },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }

  function render(node, out = { elements: [], text: [] }) {
    if (node === null || node === undefined || typeof node === 'boolean') return out
    if (Array.isArray(node)) {
      for (const child of node) render(child, out)
      return out
    }
    if (typeof node === 'string' || typeof node === 'number') {
      out.text.push(String(node))
      return out
    }
    if (typeof node.type === 'function') {
      const previous = frame
      frame = { name: node.type.name, state: 0 }
      try {
        render(node.type(node.props), out)
      } finally {
        frame = previous
      }
      return out
    }
    if (node.type === FRAGMENT) return render(node.props.children, out)
    const element = new FakeElement(node.type, env)
    element.rect = env.viewRect
    element.connected = true
    if (node.props.ref && typeof node.props.ref === 'object') node.props.ref.current = element
    else if (typeof node.props.ref === 'function') node.props.ref(element)
    out.elements.push(node)
    render(node.props.children, out)
    return out
  }

  /** Run collected effects like a commit: layout effects first. */
  function flush() {
    for (const list of [layoutEffects, effects]) {
      for (const fn of list.splice(0)) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
    }
  }

  function unmount() {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  }

  return { React, render, flush, unmount, forcedState }
}

/** Visible text plus labels of a rendered tree. */
export function textOf(out) {
  const parts = [...out.text]
  for (const element of out.elements) {
    for (const key of ['title', 'aria-label', 'placeholder', 'value']) {
      if (typeof element.props[key] === 'string') parts.push(element.props[key])
    }
  }
  return parts.join(' | ')
}

/* ---------------- environment ---------------- */

/**
 * @param {object} [options]
 * @param {boolean} [options.desktop] - install the DSH Desktop browser bridge (default true).
 * @param {(url: string, init: object) => Promise<Response>} [options.fetch]
 * @param {string} [options.lang] - document language (default "en").
 * @param {(env: object) => FakeElement} [options.createWebview]
 * @param {(lease: string, commands: object[]) => Promise<unknown>} [options.frameInput] - `dshDesktop.browser.input`
 *   of a DSH with the frame input patch; absent by default, like in a stock DSH.
 * @param {(lease: string, commands: object[]) => Promise<unknown[]>} [options.frameProfile] - `dshDesktop.browser.profile`
 *   of a patched DSH (read-only Profiler/Performance), returning each command's result; absent by default.
 * @param {(lease: string, enabled: boolean) => Promise<unknown>} [options.frameFocus] - `dshDesktop.browser.focus`
 *   of a patched DSH (Emulation.setFocusEmulationEnabled); absent by default.
 * @param {(lease: string, commands: object[]) => Promise<unknown>} [options.frameEmulate] - `dshDesktop.browser.emulate`
 *   of a patched DSH (media, time zone, locale, touch devices, pixel ratio, CPU and network emulation); absent by default.
 * @param {(lease: string, features: string[]) => Promise<unknown>} [options.frameEarly] - `dshDesktop.browser.early`
 *   of a patched DSH (the early scripts registered for the guest's next documents); absent by default.
 * @param {(lease: string, plan: object) => Promise<{html5: boolean}>} [options.frameDrag] - `dshDesktop.browser.drag`
 *   of a patch of level 2 (real drag-and-drop); absent by default.
 * @param {(lease: string, request: object) => Promise<object>} [options.frameCookies] - `dshDesktop.browser.cookies`
 *   of a patch of level 2 (the guest's cookie jar: get, set, remove); absent by default.
 * @param {(lease: string, request: object) => Promise<object>} [options.frameNetwork] - `dshDesktop.browser.network`
 *   of a patch of level 2 (the guest's network log: start, stop, list, body); absent by default.
 * @param {(lease: string, request: object) => Promise<object>} [options.frameFetch] - `dshDesktop.browser.fetch`
 *   of a patch of level 2 (the guest's fetch rules: set, stats); absent by default.
 * @param {(lease: string, request: object) => Promise<object>} [options.frameFrames] - `dshDesktop.browser.frames`
 *   of a patch of level 2 (reading a frame of another site: read, locate); absent by default.
 * @param {(lease: string, plan: object) => Promise<object>} [options.frameProxy] - `dshDesktop.browser.proxy`
 *   of a patch of level 3 (the proxy of the guest's session); absent by default.
 * @param {number} [options.patchLevel] - `dshDesktop.browser.patchLevel`, which patches of level 2 and later expose.
 * @param {Record<string, string>} [options.storage] - what the window's localStorage holds at the start.
 * @param {Record<string, unknown>} [options.modules] - extra modules `require` answers, such as DSH's design-system primitives.
 */
export function loadClient(options = {}) {
  const env = {
    titles: {},
    loadFailures: {},
    execute: () => undefined,
    viewRect: { left: 0, top: 0, width: 1280, height: 800 },
    leases: [],
    released: [],
    openHandlers: new Map(),
    webviews: [],
    hit: undefined,
    clipboard: [],
    pasted: [],
    logs: [],
    canvases: [],
  }
  const documentTarget = new EventTarget()
  const document = {
    documentElement: { lang: options.lang || 'en' },
    visibilityState: 'visible',
    activeElement: null,
    adoptedStyleSheets: [],
    hasFocus: () => true,
    createElement: (tag) => {
      if (tag === 'webview') {
        const view = options.createWebview ? options.createWebview(env) : new FakeWebview(env)
        env.webviews.push(view)
        return view
      }
      const element = new FakeElement(tag, env)
      if (tag === 'canvas') env.canvases.push(element)
      return element
    },
    addEventListener: documentTarget.addEventListener.bind(documentTarget),
    removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
    dispatchEvent: documentTarget.dispatchEvent.bind(documentTarget),
    elementFromPoint: () => env.hit,
    querySelectorAll: () => [],
    querySelector: () => null,
    execCommand: () => false,
  }
  document.head = new FakeElement('head', env)
  document.body = new FakeElement('body', env)
  document.head.connected = true
  document.body.connected = true
  document.body.dispatchEvent = (event) => {
    env.pasted.push(event)
    return !env.acceptPaste
  }
  env.document = document

  const windowTarget = new EventTarget()
  const fakeReact = createFakeReact(env)
  const storeModule = {
    defineStore: definition => ({ definition }),
  }
  const modules = { react: fakeReact.React, '@deepseek-ai/dsh-client-store': storeModule, ...(options.modules || {}) }
  const require = (id) => {
    if (id in modules) return modules[id]
    throw new Error(`module ${id} is not available`)
  }

  class FakeStyleSheet {
    replaceSync(text) { this.text = text }
  }
  class FakeDataTransfer {
    constructor() { this.items = { files: [], add: file => this.items.files.push(file) } }
  }
  class FakeClipboardEvent extends Event {
    constructor(type, init = {}) {
      super(type, init)
      this.clipboardData = init.clipboardData
    }
  }

  const globals = {
    console: {
      log: (...args) => env.logs.push(['log', ...args]),
      info: (...args) => env.logs.push(['info', ...args]),
      warn: (...args) => env.logs.push(['warn', ...args]),
      error: (...args) => {
        env.logs.push(['error', ...args])
        if (process.env.DBB_DEBUG) process.stderr.write(`[client error] ${args.map(String).join(' ')}\n`)
      },
      debug: () => {},
    },
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, structuredClone,
    URL, URLSearchParams, AbortController, AbortSignal, Event, EventTarget, TextEncoder, TextDecoder,
    Blob, File, Response, Request, Headers, atob, btoa, performance,
    crypto: webcrypto,
    fetch: options.fetch || (() => Promise.reject(new Error('no host in this test'))),
    navigator: {
      platform: 'Win32',
      language: options.lang || 'en',
      clipboard: { writeText: async (text) => { env.clipboard.push(text) } },
    },
    location: { origin: 'dsh-app://app', href: 'dsh-app://app/' },
    document,
    innerWidth: 1600,
    innerHeight: 1000,
    addEventListener: windowTarget.addEventListener.bind(windowTarget),
    removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
    open: (...args) => { env.opened = args; return null },
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    ResizeObserver: class { observe() {} disconnect() {} },
    CSSStyleSheet: FakeStyleSheet,
    DataTransfer: FakeDataTransfer,
    ClipboardEvent: FakeClipboardEvent,
    Image: class { set src(_value) { setTimeout(() => this.onerror && this.onerror(), 0) } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  }
  if (options.desktop !== false) {
    let seq = 0
    // like DSH: one partition, so one cookie jar, per storage key
    const partitions = new Map()
    globals.dshDesktop = {
      protocolVersion: 1,
      browser: {
        acquire: async (key) => {
          seq += 1
          env.leases.push(key)
          if (!partitions.has(key)) partitions.set(key, `dsh-browser-${partitions.size + 1}`)
          return { lease: `lease-${seq}`, partition: partitions.get(key) }
        },
        release: async (lease) => { env.released.push(lease) },
        onOpenRequested: (lease, callback) => {
          env.openHandlers.set(lease, callback)
          return () => env.openHandlers.delete(lease)
        },
        ...(options.frameInput ? { input: options.frameInput } : {}),
        ...(options.frameProfile ? { profile: options.frameProfile } : {}),
        ...(options.frameFocus ? { focus: options.frameFocus } : {}),
        ...(options.frameEmulate ? { emulate: options.frameEmulate } : {}),
        ...(options.frameEarly ? { early: options.frameEarly } : {}),
        ...(options.frameDrag ? { drag: options.frameDrag } : {}),
        ...(options.frameCookies ? { cookies: options.frameCookies } : {}),
        ...(options.frameNetwork ? { network: options.frameNetwork } : {}),
        ...(options.frameFetch ? { fetch: options.frameFetch } : {}),
        ...(options.frameFrames ? { frames: options.frameFrames } : {}),
        ...(options.frameProxy ? { proxy: options.frameProxy } : {}),
        ...(options.patchLevel ? { patchLevel: options.patchLevel } : {}),
      },
    }
  }
  const stored = new Map(Object.entries(options.storage || {}))
  env.storage = stored
  globals.localStorage = {
    getItem: key => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => { stored.set(key, String(value)) },
    removeItem: (key) => { stored.delete(key) },
  }
  globals.window = globals
  const context = vm.createContext(globals)
  const source = `(function (require) {\n'use strict'\n${fragmentSource()}\nreturn { ${EXPORT_NAMES.join(', ')} }\n})`
  const factory = vm.runInContext(source, context, { filename: 'client-fragments.js' })
  const api = factory(require)
  return { api, env, react: fakeReact, globals, storeModule }
}

/* ---------------- DSH sidebar stand-in ---------------- */

/**
 * The parts of the right sidebar the plugin uses: opening a tab mounts BrowserBody for it the
 * way DSH does (dock tab record, persisted store, actions), and closing aborts its signal.
 */
export function createSidebar(client, sessionId = 's1') {
  const { api, react } = client
  const records = []
  const mounted = new Map()
  const persisted = { byTab: {} }
  const listeners = new Set()
  let seq = 0
  const storeActions = {
    remember: (tabId, entry) => { persisted.byTab[tabId] = { url: entry.url, title: entry.title, at: entry.at, ...(entry.profile ? { profile: entry.profile } : {}) } },
    forget: (tabId) => { delete persisted.byTab[tabId] },
  }
  const sidebar = {
    opened: [],
    focused: [],
    expanded: true,
    mounted: {
      getSnapshot: () => sessionId,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    },
    openTabs: { getSnapshot: () => records.map(record => ({ ...record })) },
    isExpanded: () => sidebar.expanded,
    toggleExpanded: () => { sidebar.expanded = !sidebar.expanded },
    focus: (id) => { sidebar.focused.push(id) },
    commandTarget: () => ({ sessionId }),
    openTabFromTarget: (kind, _target) => sidebar.openTab(kind, {}),
    openTab(kind, options = {}) {
      seq += 1
      const id = `dock-${seq}`
      sidebar.opened.push({ kind, options })
      records.push({ tabId: id, sessionId, kind })
      mount(id, options.params || {}, 1)
      return id
    },
    close(id) {
      const index = records.findIndex(record => record.tabId === id)
      if (index >= 0) records.splice(index, 1)
      const entry = mounted.get(id)
      if (entry) {
        mounted.delete(id)
        entry.controller.abort()
      }
    },
  }
  function mount(id, params, revision) {
    const controller = new AbortController()
    const dock = {
      id,
      visible: true,
      navigation: { params, revision },
      signal: controller.signal,
      actions: {
        openTab: (kind, options) => sidebar.openTab(kind, options),
        openResource: () => {},
        close: () => sidebar.close(id),
        bindCommands: () => () => {},
      },
    }
    const session = api.manager.session(sessionId)
    session.actions = storeActions
    const props = {
      sessionId,
      browserSession: session,
      useTabInfo: () => ({ sidebar: {}, panel: {}, tab: dock }),
      useStore: selector => selector(persisted),
    }
    const out = react.render(react.React.createElement(api.BrowserBody, props))
    react.flush()
    mounted.set(id, { dock, controller, out })
    return out
  }
  return { sidebar, records, persisted, mounted, mount, notify: () => { for (const listener of listeners) listener() } }
}
