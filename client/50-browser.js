/* ---------------- one tab ---------------- */

const WAIT_RANK = { commit: 1, domcontentloaded: 2, load: 3 }
/** How long a popup tab DSH opened and the handle the page got may arrive apart to be matched. */
const POPUP_MATCH_MS = 5000
/** The JSON text of one message between a page and its popup tab, at most (the runtime refuses more). */
const POPUP_MESSAGE_CHARS = 262_144
/** Messages that wait for the user to allow two origins to talk, per pair. */
const POPUP_HELD = 20

/** The origin of an http(s) address, '' for anything else. */
function webOrigin(url) {
  try {
    const parsed = new URL(url)
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : ''
  } catch (_) {
    return ''
  }
}

/** How long a loaded sign-in waits for a tab to open one of its other sites. */
const PENDING_STATE_MS = 30 * 60_000

/** The open web tabs that share the cookie jar of this one, the tab first. */
function jarTabs(session, tab) {
  const others = [...session.tabs.values()].filter(other => other !== tab && !other.disposed && other.storageKeyInUse === tab.storageKeyInUse && isWebUrl(other.state.url))
  return [tab, ...others].filter(item => isWebUrl(item.state.url))
}

/** A cookie domain of a storageState file: ".example.com" for the domain and its subdomains, "example.com" for that host only. */
function cookieDomainMatches(domain, host) {
  const value = String(domain || '').toLowerCase()
  if (!value.startsWith('.')) return value === host
  const bare = value.slice(1)
  return host === bare || host.endsWith(`.${bare}`)
}

/** What a loaded sign-in still has to put into pages: the cookies a page may set and the localStorage of origins. */
function pendingState(tab, state) {
  const now = Date.now() / 1000
  const cookies = (Array.isArray(state.cookies) ? state.cookies : []).filter(cookie => cookie && typeof cookie.name === 'string' && typeof cookie.domain === 'string')
  const live = cookies.filter(cookie => !(Number(cookie.expires) > 0 && Number(cookie.expires) < now))
  return {
    key: tab.storageKeyInUse,
    cookies: live.filter(cookie => cookie.httpOnly !== true),
    origins: (Array.isArray(state.origins) ? state.origins : []).filter(entry => entry && isWebUrl(entry.origin) && Array.isArray(entry.localStorage) && entry.localStorage.length > 0),
    httpOnly: live.filter(cookie => cookie.httpOnly === true).length,
    expired: cookies.length - live.length,
    until: Date.now() + PENDING_STATE_MS,
  }
}

/** Take out of a pending sign-in what a page at this address takes: undefined when nothing fits it. */
function takeStatePart(pending, url) {
  let page
  try { page = new URL(url) } catch (_) { return undefined }
  if (page.protocol !== 'http:' && page.protocol !== 'https:') return undefined
  const host = page.hostname.toLowerCase()
  const secure = page.protocol === 'https:' || host === 'localhost' || host === '127.0.0.1'
  const cookies = []
  pending.cookies = pending.cookies.filter((cookie) => {
    const fits = cookieDomainMatches(cookie.domain, host) && (cookie.secure !== true || secure)
    if (fits) cookies.push(cookie)
    return !fits
  })
  const index = pending.origins.findIndex(entry => entry.origin === page.origin)
  const values = index >= 0 ? pending.origins.splice(index, 1)[0].localStorage : []
  return cookies.length || values.length ? { origin: page.origin, cookies, localStorage: values } : undefined
}

/** Hosts and origins a pending sign-in still waits for. */
function pendingSummary(pending) {
  return {
    hosts: [...new Set(pending.cookies.map(cookie => String(cookie.domain).replace(/^\./, '')))].sort(),
    origins: pending.origins.map(entry => entry.origin),
  }
}

/** What a cookie of the tab's jar (the patch's cookie channel, Electron's fields) shows besides its value. */
function jarCookieAttributes(cookie) {
  let expires = 'session'
  if (cookie.session !== true && typeof cookie.expirationDate === 'number') {
    try { expires = new Date(cookie.expirationDate * 1000).toISOString() } catch (_) { expires = 'session' }
  }
  const sameSite = cookie.sameSite === 'strict' ? 'Strict' : cookie.sameSite === 'lax' ? 'Lax' : cookie.sameSite === 'no_restriction' ? 'None' : 'unset'
  return { domain: clip(String(cookie.domain || ''), 253), path: clip(String(cookie.path || '/'), 500), httpOnly: cookie.httpOnly === true, secure: cookie.secure === true, sameSite, expires }
}

/** A cookie of the tab's jar as a storageState cookie: ".host" for a domain cookie, "host" for a host-only one. */
function stateCookieOf(cookie) {
  const host = String(cookie.domain || '').toLowerCase().replace(/^\./, '')
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.hostOnly === true ? host : `.${host}`,
    path: cookie.path || '/',
    expires: cookie.session === true || typeof cookie.expirationDate !== 'number' ? -1 : cookie.expirationDate,
    httpOnly: cookie.httpOnly === true,
    secure: cookie.secure === true,
    sameSite: cookie.sameSite === 'strict' ? 'Strict' : cookie.sameSite === 'no_restriction' ? 'None' : 'Lax',
  }
}

/** Cookie names and texts the cookie channel takes. */
const JAR_COOKIE_NAME = /^[\x21-\x3a\x3c\x3e-\x7e]{1,4096}$/
const JAR_COOKIE_TEXT = /[\u0000-\u001f\u007f;]/
const JAR_COOKIE_HOST = /^\.?(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+)$/

/** The address the cookie channel reads a page's cookies for: origin and path, never the query; '' for a host it does not take. */
function jarAddress(url) {
  let parsed
  try { parsed = new URL(url) } catch (_) { return '' }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return ''
  if (parsed.hostname.length > 253 || !JAR_COOKIE_HOST.test(parsed.hostname)) return ''
  const address = `${parsed.origin}${parsed.pathname}`
  return address.length <= 4096 ? address : `${parsed.origin}/`
}

/** Whether the cookie channel takes this storageState cookie; it refuses a whole batch for one it does not. */
function jarCookieFits(cookie) {
  const path = cookie.path === undefined ? '/' : cookie.path
  return JAR_COOKIE_NAME.test(String(cookie.name)) && typeof cookie.value === 'string' && cookie.value.length <= 16_384 && !JAR_COOKIE_TEXT.test(cookie.value)
    && JAR_COOKIE_HOST.test(String(cookie.domain).toLowerCase()) && String(cookie.domain).length <= 253
    && typeof path === 'string' && path.startsWith('/') && path.length <= 1024 && !JAR_COOKIE_TEXT.test(path)
    && !(Number(cookie.expires) > 1e11)
}

/** A storageState cookie as the cookie channel sets it: the address it belongs to and Electron's fields. */
function jarCookieOf(cookie) {
  const host = String(cookie.domain).toLowerCase().replace(/^\./, '')
  const path = typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/'
  return {
    url: new URL(path, `${cookie.secure === true ? 'https' : 'http'}://${host}`).href,
    name: cookie.name,
    value: cookie.value,
    ...(String(cookie.domain).startsWith('.') ? { domain: `.${host}` } : {}),
    path,
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    ...(Number(cookie.expires) > 0 ? { expirationDate: Number(cookie.expires) } : {}),
    sameSite: cookie.sameSite === 'Strict' ? 'strict' : cookie.sameSite === 'None' ? 'no_restriction' : 'lax',
  }
}

/** Whether the agent may touch the cookies of `host`: the host of a tab it may use, or a site it may open. */
function cookieHostAllowed(host, policy, tabs) {
  const bare = String(host || '').toLowerCase().replace(/^\./, '')
  if (!bare) return false
  for (const item of tabs) {
    try {
      const url = new URL(item.state.url)
      if (url.hostname === bare && agentDecision(url.href, policy).allowed) return true
    } catch (_) { /* no address */ }
  }
  return agentDecision(`https://${bare}/`, policy).allowed || agentDecision(`http://${bare}/`, policy).allowed
}

/** The domain a site pattern of save_state names, as the cookie channel takes it; '' for none. */
function patternDomain(pattern) {
  const bare = String(pattern || '').trim().toLowerCase().replace(/^=/, '').replace(/^\*\./, '').replace(/:\d+$/, '')
  return JAR_COOKIE_HOST.test(bare) && !bare.startsWith('.') ? bare : ''
}

/** How long a tab stays the agent's after its last command when no turn-end notice arrives. */
const TURN_FALLBACK_MS = 3 * 60_000
/** The same for a host that does not report turn ends. */
const TURN_FALLBACK_LEGACY_MS = 30_000
const USER_PAUSED_MESSAGE = 'the user took control of this browser tab and paused the agent in it, so actions are refused there; reading tools (snapshot, find, viewport screenshots, console, network, expect) still work without disturbing them. Do not work around it with other tabs or tools: tell the user what is left to do there, or wait for them with browser_wait_for resumed:true'

const WINDOW_HIDDEN_HINT = 'ask the user to open DSH with browser_request_user_action (DSH asks them in the chat, and a notification plugin tells them while DSH is hidden), or read the page with browser_snapshot, which works in the background'

function consoleLevel(level) {
  if (typeof level === 'number') return ['debug', 'info', 'warning', 'error'][Math.max(0, Math.min(3, level))]
  const value = String(level || '').toLowerCase()
  if (value === 'verbose' || value === 'debug') return 'debug'
  if (value === 'warning' || value === 'warn') return 'warning'
  if (value === 'error') return 'error'
  return 'info'
}

function errnoOf(error) {
  if (error && Number.isFinite(error.errno)) return error.errno
  const match = /\((-\d+)\)/.exec(String(error && error.message ? error.message : error))
  return match ? Number(match[1]) : undefined
}

class BrowserTab {
  constructor(session, dockTabId) {
    this.session = session
    this.id = dockTabId
    this.handle = session.allocateHandle()
    this.createdAt = Date.now()
    this.store = createStore({
      url: '',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
      crashed: false,
      started: false,
      zoom: 1,
      fit: 1,
      emulation: undefined,
      mode: 'idle',
      locked: undefined,
      takeover: undefined,
      paused: false,
      activity: undefined,
      turn: undefined,
      linkHover: '',
      find: undefined,
      findOpen: false,
      consoleOpen: false,
      restore: undefined,
      contextMenu: undefined,
      consoleCount: 0,
      consoleErrors: 0,
      consoleRevision: 0,
      dialogsAlways: false,
      mocks: 0,
      mockHits: 0,
      environment: undefined,
    })
    this.toasts = createStore([])
    this.pointer = new BrowserPointer(this)
    this.cursor = this.pointer.store
    this.agentCommands = new Map()
    this.turnTimer = undefined
    this.consoleLog = new TabConsole(this.store)
    this.element = undefined
    this.lease = undefined
    this.container = undefined
    this.contentRoot = undefined
    this.keyGuardOn = false
    this.ready = false
    this.pending = undefined
    this.pendingNav = undefined
    this.firstDocument = true
    this.guestAbort = undefined
    this.nonce = randomId()
    this.waiters = new Set()
    this.lastRevision = 0
    /** Named profile with its own cookie jar; '' is the chat's default jar. Fixed before the guest exists. */
    this.profile = ''
    /** Request mocks of this tab (browser_mock); every new document gets them when the runtime installs. */
    this.mocks = []
    this.mockSeq = 0
    /**
     * The page environment the agent emulates (browser_emulate). DevTools settings last as long as the
     * guest, so a new guest gets them again before its first page loads; geolocation goes to every
     * new document with the runtime.
     */
    this.environment = {}
    this.environmentLease = undefined
    /** Device metrics last sent to the guest (patch): lease, what was sent, its scale and whether it is a touch device. */
    this.metrics = undefined
    /** The lease whose guest refused touch-device metrics; that guest keeps the zoomed desktop view. */
    this.metricsRefused = undefined
    this.deviceTimer = undefined
    /** The lease and early scripts last registered with the guest (patch), and the queue of changes. */
    this.earlyKey = undefined
    this.earlyChain = Promise.resolve()
    /** The lease and capture of the guest's network log (patch), its queue, and the lease and last entry of the latest clear. */
    this.networkKey = undefined
    this.networkChain = Promise.resolve()
    this.networkCleared = undefined
    /** The lease and rule ids last set in the guest's fetch channel (patch), its queue, and whether the guest lost them. */
    this.fetchKey = undefined
    this.fetchChain = Promise.resolve()
    this.fetchLost = false
    /**
     * `lease|revision` of the proxy settings on the guest's session, the run putting them there,
     * and the problem of a session that could neither take them nor be blocked.
     */
    this.proxyApplied = undefined
    this.proxyRun = undefined
    this.proxyHeld = undefined
    /** Refs of elements inside frames of other sites (f<frame>e<element>, frames channel of the patch), by ref, and the numbers behind them. */
    this.frameRefs = new Map()
    this.frameNumbers = new Map()
    this.frameSeq = 0
    /** What the user typed into password, code and card fields of this tab's pages, to mask it in the network log. */
    this.typedSecrets = []
    this.navPromise = undefined
    this.openTabAction = undefined
    this.closeAction = undefined
    this.lastOpenRequest = undefined
    /** Tabs this page opened with window.open, by the id its runtime gave the handle, and the other way round. */
    this.popupLinks = new Map()
    this.openerLink = undefined
    /** Popup tabs and runtime handles of the last seconds that still wait for their other half. */
    this.popupWaits = []
    this.visible = false
    this.userAgent = undefined
    this.defaultUserAgent = undefined
    this.resizeObserver = undefined
    this.keyListeners = new Set()
    /** Steps of the user's flow recording, as the page reports them. */
    this.flowListeners = new Set()
    this.panelSeq = 0
    this.disposed = false
    this.toastSeq = 0
    this.toastTimers = new Map()
    this.navSeq = 0
    this.heldPointer = undefined
    this.focusTaken = undefined
    this.focusDue = false
    this.keyHold = 0
    this.focusWanted = false
    this.focusEmulated = false
    watchHostFocus()
  }

  get state() {
    return this.store.get()
  }

  /* ----- lifetime ----- */

  attach(container) {
    if (this.disposed || this.container === container) return
    if (this.container) this.detach()
    this.container = container
    try {
      this.resizeObserver = new ResizeObserver(() => this.layoutEmulation())
      this.resizeObserver.observe(container)
    } catch (_) { /* layout falls back to the initial size */ }
    const url = this.state.url
    if (!this.pending && url) this.pending = url
    if (this.pending) {
      this.store.patch({ loading: true, error: undefined, crashed: false })
      void this.ensureGuest()
    }
  }

  detach() {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
      this.resizeObserver = undefined
    }
    if (this.element && this.state.url) this.pending = this.state.url
    this.dropGuest()
    this.container = undefined
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.releaseHeldPointer()
    this.agentCommands.clear()
    this.detach()
    this.contentRoot = undefined
    this.openTabAction = undefined
    this.closeAction = undefined
    this.keyListeners.clear()
    this.flowListeners.clear()
    for (const timer of this.toastTimers.values()) clearTimeout(timer)
    this.toastTimers.clear()
    this.toasts.set([])
    this.consoleLog.dispose()
    clearTimeout(this.turnTimer)
    this.hideCursor()
    clearTimeout(this.deviceTimer)
    this.typedSecrets = []
    this.failNavigation('TAB_CLOSED', 'the tab was closed')
    const takeover = this.state.takeover
    if (takeover && takeover.resolve) takeover.resolve('closed')
    this.unlinkPopups()
  }

  /** A lifecycle failure invalidates even waiters for a navigation that never started. */
  failNavigation(code, description) {
    const result = { ok: false, code, description }
    this.pendingNav?.resolve(result)
    for (const waiter of this.waiters) waiter.finish(result)
  }

  async ensureGuest() {
    // One controller covers both the reservation and the mounted element.
    // A detach can start a new reservation before the old acquire() resolves.
    if (this.disposed || this.guestAbort || !this.container) return
    const bridge = desktopBridge()
    if (!bridge) {
      const description = t('desktopOnly')
      this.store.patch({ loading: false, error: { code: undefined, description } })
      this.failNavigation('UNAVAILABLE', description)
      return
    }
    this.guestAbort = new AbortController()
    const { signal } = this.guestAbort
    const container = this.container
    try {
      const key = await this.session.storageKey(this, signal)
      if (signal.aborted) return
      const reservation = await bridge.acquire(key)
      if (signal.aborted || this.container !== container) {
        await bridge.release(reservation.lease)
        return
      }
      this.lease = reservation.lease
      this.storageKeyInUse = key
      const element = document.createElement('webview')
      element.className = 'dbb-webview'
      element.setAttribute('data-dsh-better-browser', 'guest')
      element.setAttribute('name', reservation.lease)
      element.setAttribute('partition', reservation.partition)
      element.setAttribute('allowpopups', '')
      element.setAttribute('src', `about:blank#${reservation.lease}`)
      this.element = element
      this.ready = false
      this.firstDocument = true
      const unsubscribe = bridge.onOpenRequested(reservation.lease, (url) => {
        if (this.element === element) this.openRequested(url)
      })
      signal.addEventListener('abort', () => { try { unsubscribe() } catch (_) { /* ignore */ } }, { once: true })
      this.wire(element, signal)
      container.appendChild(element)
      this.layoutEmulation()
    } catch (error) {
      if (!signal.aborted) {
        console.error(LOG, 'browser guest creation failed', error)
        this.dropGuest()
        const description = errorMessage(error)
        this.store.patch({ loading: false, error: { code: undefined, description } })
        this.failNavigation('UNAVAILABLE', description)
      }
    }
  }

  dropGuest() {
    if (this.guestAbort) this.guestAbort.abort()
    this.guestAbort = undefined
    const element = this.element
    this.element = undefined
    this.ready = false
    this.focusWanted = false
    this.focusEmulated = false
    this.environmentLease = undefined
    this.proxyApplied = undefined
    this.proxyRun = undefined
    this.proxyHeld = undefined
    if (element) {
      try { element.remove() } catch (_) { /* detached */ }
    }
    const lease = this.lease
    this.lease = undefined
    const bridge = desktopBridge()
    if (lease && bridge) bridge.release(lease).catch(error => console.warn(LOG, 'guest release failed', error))
  }

  /** New cookie jar: replace the guest and reload the current address. */
  recreate() {
    const url = this.state.url
    this.dropGuest()
    if (url) this.pending = url
    if (this.state.proxyChoice) this.store.patch({ proxyChoice: undefined })
    if (this.pending && this.container) {
      this.store.patch({ loading: true, error: undefined, crashed: false })
      void this.ensureGuest()
    }
  }

  wire(element, signal) {
    const on = (name, handler) => element.addEventListener(name, (event) => {
      try { handler(event) } catch (error) { console.error(LOG, `webview ${name} handler failed`, error) }
    }, { signal })
    on('dom-ready', () => {
      this.ready = true
      // Set the user agent before loadPending, so the real page loads under it, not the Electron one.
      try {
        if (this.defaultUserAgent === undefined) this.defaultUserAgent = element.getUserAgent()
        const ua = this.userAgent || resolveUserAgent(this.defaultUserAgent)
        if (ua && ua !== this.defaultUserAgent) element.setUserAgent(ua)
      } catch (_) { /* best effort */ }
      this.observe(this.state.started && !this.pending)
      const restoring = this.restoreEnvironment()
      if (restoring) restoring.finally(() => { if (this.element === element) this.loadPending() })
      else this.loadPending()
      this.applyZoom()
      let url = ''
      try { url = element.getURL() } catch (_) { url = '' }
      if (isWebUrl(url)) {
        this.notify('domcontentloaded')
        this.ensureRuntime().then(() => this.session.applyPendingState(this)).catch(noop)
        // settings such as networkCapture may have changed what the next document needs
        if (!restoring && this.earlyPatched()) void this.syncEarly()
      }
    })
    on('did-navigate', (event) => {
      this.observe(true)
      this.notify('commit')
      this.applyZoom()
      this.session.traceEvent('navigations', this, { url: clip(typeof event.url === 'string' ? event.url : this.state.url, 2000) })
      this.tellOpener()
    })
    on('did-navigate-in-page', (event) => {
      if (!event.isMainFrame) return
      this.observe(true)
      this.notify('same-document')
      this.session.traceEvent('navigations', this, { url: clip(typeof event.url === 'string' ? event.url : this.state.url, 2000), sameDocument: true })
      this.tellOpener()
    })
    // Electron's word for window.close() in the guest
    on('close', () => this.onCloseSelf())
    on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isInPlace) {
        // a sign-in form is about to go away with what was typed into it, which the request may carry
        if (this.canFullNetwork()) void this.rememberTypedSecrets()
        this.navSeq += 1
        // The document that held a staged drag is gone; drop the hold without sending a stray mouseup.
        this.heldPointer = undefined
        this.markCursor({ pressed: false })
        this.store.patch({ loading: true, error: undefined, contextMenu: undefined })
      }
    })
    on('did-start-loading', () => this.observe(false))
    on('did-stop-loading', () => {
      this.observe(false)
      let url = ''
      try { url = element.getURL() } catch (_) { url = '' }
      if (isWebUrl(url) || this.state.error) this.notify('load')
    })
    on('page-title-updated', () => this.observe(true))
    on('did-fail-load', (event) => {
      if (!event.isMainFrame || event.errorCode === -3) return
      const error = { code: event.errorCode, description: event.errorDescription, url: event.validatedURL }
      this.store.patch({ loading: false, error })
      this.notify('fail', error)
      this.session.traceEvent('navigations', this, { url: clip(String(event.validatedURL || ''), 2000), error: describeLoadFailure(event.errorCode, event.errorDescription, undefined, this.state.proxyChoice) })
    })
    const gone = () => {
      if (this.element !== element) return
      this.session.traceEvent('navigations', this, { url: clip(this.state.url, 2000), error: 'the page process stopped' })
      this.store.patch({ loading: false, crashed: true })
      if (this.state.url) this.pending = this.state.url
      this.dropGuest()
      this.failNavigation('CRASHED', 'the page process stopped')
    }
    on('render-process-gone', gone)
    on('destroyed', gone)
    on('console-message', event => this.onConsole(event))
    on('found-in-page', (event) => {
      const result = event.result || {}
      this.store.patch({ find: { active: result.activeMatchOrdinal || 0, total: result.matches || 0 } })
    })
    on('update-target-url', event => this.store.patch({ linkHover: typeof event.url === 'string' ? event.url : '' }))
    on('context-menu', (event) => {
      if (this.userLocked()) { event.preventDefault?.(); return }
      const params = event.params || event
      this.store.patch({
        contextMenu: {
          x: Number(params.x) || 0,
          y: Number(params.y) || 0,
          linkURL: typeof params.linkURL === 'string' ? params.linkURL : '',
          srcURL: typeof params.srcURL === 'string' ? params.srcURL : '',
          selectionText: typeof params.selectionText === 'string' ? params.selectionText : '',
          isEditable: params.isEditable === true,
        },
      })
    })
    on('focus', () => {
      this.session.noteVisibleTab(this)
      this.onGuestFocus()
    })
  }

  observe(committed) {
    const element = this.element
    if (!this.ready || !element || this.disposed) return
    let url = ''
    let title = ''
    let loading = false
    let canGoBack = false
    let canGoForward = false
    try {
      url = element.getURL()
      title = element.getTitle()
      loading = element.isLoading()
      canGoBack = element.canGoBack()
      canGoForward = element.canGoForward()
    } catch (_) {
      return
    }
    const web = isWebUrl(url)
    if (committed && web && this.firstDocument) {
      try { element.clearHistory() } catch (_) { /* best effort */ }
      this.firstDocument = false
      canGoBack = false
    }
    const next = { loading: this.state.error === undefined && (loading || Boolean(this.pending)), canGoBack, canGoForward }
    if (committed && web) {
      next.url = url
      next.title = title || hostOf(url)
      next.started = true
      next.restore = undefined
    }
    if (this.store.patch(next) && committed && web) {
      this.session.persist(this.id, { url, title: next.title, at: Date.now(), profile: this.profile })
    }
  }

  /* ----- navigation ----- */

  navigate(url) {
    if (this.disposed) return Promise.resolve({ ok: false, code: 'TAB_CLOSED', description: 'the tab was closed' })
    this.store.patch({ url, title: this.state.url === url ? this.state.title : hostOf(url), error: undefined, crashed: false, loading: true, started: true, restore: undefined, contextMenu: undefined })
    if (this.pendingNav) this.pendingNav.resolve({ ok: true, superseded: true })
    let resolve
    const promise = new Promise((done) => { resolve = done })
    const nav = { resolve: (value) => { if (this.pendingNav === nav) this.pendingNav = undefined; resolve(value) } }
    this.pendingNav = nav
    this.navPromise = promise
    this.pending = url
    if (this.ready && this.element) this.loadPending()
    else void this.ensureGuest()
    return promise
  }

  /** Load the address waiting for the guest, once the proxy of the settings is on its session. */
  loadPending() {
    const url = this.pending
    if (!url || !this.ready || !this.element) return
    const element = this.element
    if (this.proxyApplied === `${this.lease}|${proxyRevision()}`) {
      this.pending = undefined
      this.loadNow(url)
      return
    }
    void this.ensureProxy().then((problem) => {
      if (this.element !== element || this.pending !== url) return
      if (problem) {
        this.proxyBlocked(problem)
        return
      }
      this.pending = undefined
      this.loadNow(url)
    })
  }

  /**
   * Put the proxy of the tab's cookie jar (the agent's choice for it, or the proxy of the settings)
   * on this guest's session. Resolves to undefined once the tab may load, or to the problem that
   * keeps it from loading; meanwhile the session fails every request rather than send it past the
   * proxy the jar should use.
   */
  ensureProxy() {
    const lease = this.lease
    const revision = proxyRevision()
    const run = this.proxyRun
    if (run && run.lease === lease && run.revision === revision) return run.promise
    const promise = this.applyProxy(lease).then((problem) => {
      if (this.lease === lease) {
        this.proxyApplied = problem ? undefined : `${lease}|${revision}`
        this.proxyHeld = problem && problem.unguarded ? problem : undefined
      }
      if (this.proxyRun && this.proxyRun.promise === promise) this.proxyRun = undefined
      return problem
    })
    this.proxyRun = { lease, revision, promise }
    return promise
  }

  async applyProxy(lease) {
    if (!lease || !this.element) return { code: 'TAB_CLOSED', description: 'the tab was closed' }
    const target = await proxyTarget(this.storageKeyInUse)
    if (this.lease !== lease) return { code: 'TAB_CLOSED', description: 'the page was replaced' }
    if (proxyChoiceKey(this.state.proxyChoice) !== proxyChoiceKey(target.choice)) this.store.patch({ proxyChoice: target.choice })
    const bridge = desktopBridge()
    const channel = hasProxyChannel()
    const send = plan => withTimeout(Promise.resolve().then(() => bridge.proxy(lease, plan)), 15_000, 'PROXY_FAILED', 'DSH did not apply the proxy settings in time')
    // A session DSH could not block keeps its old proxy, so the tab itself must hold back.
    const blocked = async problem => (channel && await send({ mode: 'blocked' }).then(() => true, () => false) ? problem : { ...problem, unguarded: true })
    if (target.problem) return target.problem.wait && !channel ? { ...target.problem, unguarded: true } : await blocked(target.problem)
    if (!channel) return target.plan.mode === 'system' ? undefined : needsPatchProblem(target.plan.mode)
    try {
      await send(target.plan)
    } catch (error) {
      return await blocked({ code: 'PROXY_FAILED', description: `DSH did not apply the proxy settings: ${errorMessage(error)}` })
    }
    return undefined
  }

  /**
   * Without the proxy channel of the patch the session keeps the system proxy, and nothing holds
   * back what loads there: the problem while the settings ask for another proxy, or undefined.
   * With the channel, the problem of a session DSH could neither set nor block. History steps
   * and reloads, which go to the guest directly, check it first.
   */
  unguardedProblem() {
    if (hasProxyChannel() || this.proxyHeld) return this.proxyHeld
    if (!transport.settingsKnown) {
      if (rememberedProxyMode() === 'system') return undefined
      return { code: 'PROXY_WAITING', wait: true, unguarded: true, description: 'the plugin host has not said yet which proxy the tabs use' }
    }
    const mode = settings().proxyMode
    return mode === 'system' ? undefined : needsPatchProblem(mode)
  }

  /** The proxy settings may have changed: put them on the session, and load what they held back. */
  syncProxy() {
    if (this.disposed || !this.element || !this.ready) return
    if (this.proxyApplied === `${this.lease}|${proxyRevision()}`) return
    const element = this.element
    void this.ensureProxy().then((problem) => {
      if (this.element !== element) return
      if (problem) this.proxyBlocked(problem)
      else if (this.pending) this.loadPending()
      else if (this.state.error && isProxyProblem(this.state.error.code)) this.reload()
    })
  }

  /** The proxy keeps this tab from loading: say why, and end the navigation an agent waits for. */
  proxyBlocked(problem) {
    if (problem.code === 'TAB_CLOSED') return
    if (problem.wait) {
      this.store.patch({ loading: true, error: undefined })
      return
    }
    const page = !this.pending && isWebUrl(this.state.url) && !this.state.error && !this.state.crashed
    // A blocked session fails whatever the page asks for, so the page may stay in sight. One
    // that could not be blocked would load past the proxy: the page stops and is covered.
    if (page && !problem.unguarded) {
      this.toast(t(this.state.proxyChoice ? 'proxy.blockedChoice' : 'proxy.blockedPage', { reason: proxyText(problem) }), { kind: 'error', ttl: 10_000 })
      return
    }
    if (page) {
      try { this.element.stop() } catch (_) { /* nothing loads */ }
    }
    const error = { code: problem.code, description: problem.description, url: this.pending || this.state.url }
    this.store.patch({ loading: false, error })
    if (this.pendingNav) this.pendingNav.resolve({ ok: false, code: problem.code, description: problem.description })
    this.notify('fail', error)
  }

  loadNow(url) {
    const element = this.element
    const nav = this.pendingNav
    const current = () => this.element === element && this.pendingNav === nav
    Promise.resolve()
      .then(() => current() && element.loadURL(url))
      .then(() => { if (current()) nav?.resolve({ ok: true }) }, (error) => {
        if (!current()) return
        const code = errnoOf(error)
        if (code === -3 || /ERR_ABORTED/.test(String(error && error.message))) {
          if (nav) nav.resolve({ ok: true, aborted: true })
          return
        }
        if (nav) nav.resolve({ ok: false, code, description: errorMessage(error) })
      })
  }

  /** Whether the proxy lets a history step or reload go to the guest now; if not, the tab says why. */
  proxyAllows() {
    const problem = this.unguardedProblem()
    if (problem) this.proxyBlocked(problem)
    return problem === undefined
  }

  goBack() { return this.stepHistory(true) }
  goForward() { return this.stepHistory(false) }

  stepHistory(back) {
    const element = this.element
    if (!element || !this.ready || !this.proxyAllows()) return false
    try {
      // The cached toolbar state may still describe the preceding history entry.
      if (!(back ? element.canGoBack() : element.canGoForward())) return false
      this.store.patch({ loading: true, error: undefined })
      if (back) element.goBack()
      else element.goForward()
      return true
    } catch (error) {
      this.store.patch({ loading: false })
      console.warn(LOG, error)
      return false
    }
  }

  reload(ignoreCache) {
    const state = this.state
    if (state.restore && !state.url) {
      void this.navigate(state.restore.url)
      return
    }
    if (!state.url) return
    if (!this.element || !this.ready || state.error || state.crashed) {
      void this.navigate(state.url)
      return
    }
    if (!this.proxyAllows()) return
    this.store.patch({ loading: true, error: undefined })
    try {
      if (ignoreCache) this.element.reloadIgnoringCache()
      else this.element.reload()
    } catch (error) {
      console.warn(LOG, error)
    }
  }

  /** A step the user took with the panel's own controls (address bar, back, forward, reload), for a flow being recorded. */
  userFlow(type, url) {
    if (this.flowListeners.size === 0) return
    this.panelSeq += 1
    const step = { seq: this.panelSeq, at: Date.now(), type, ...(typeof url === 'string' && url ? { url: clip(url, 2000) } : {}) }
    for (const listener of [...this.flowListeners]) {
      try { listener('panel', step) } catch (error) { console.error(LOG, error) }
    }
  }

  stop() {
    try { if (this.element) this.element.stop() } catch (_) { /* ignore */ }
  }

  /**
   * Resolve when the page reaches `kind` (commit, domcontentloaded, load) or fails. With
   * `sameDocument`, an in-page navigation (history.pushState, hash) also counts: it never loads.
   * With `fresh`, only a navigation started after this call (or after navigation number `since`)
   * counts, so the late load of the page being replaced cannot end the wait.
   */
  waitFor(kind, timeoutMs, signal, options = {}) {
    if (this.disposed) return Promise.resolve({ ok: false, code: 'TAB_CLOSED', description: 'the tab was closed' })
    if (signal?.aborted) return Promise.reject(abortReason(signal))
    return new Promise((resolve, reject) => {
      const since = Number.isInteger(options.since) ? options.since : undefined
      const waiter = {
        kind,
        sameDocument: options.sameDocument === true,
        fresh: options.fresh === true || since !== undefined,
        navSeq: since !== undefined ? since : this.navSeq,
        finish: (value) => {
          if (!this.waiters.delete(waiter)) return
          clearTimeout(timer)
          if (signal) signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
      }
      const onAbort = () => {
        if (!this.waiters.delete(waiter)) return
        clearTimeout(timer)
        reject(abortReason(signal))
      }
      const timer = setTimeout(() => waiter.finish({ ok: true, timedOut: true }), Math.max(0, timeoutMs))
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.add(waiter)
    })
  }

  notify(kind, error) {
    for (const waiter of [...this.waiters]) {
      const stale = waiter.fresh && waiter.navSeq === this.navSeq
      if (kind === 'fail') {
        if (!stale || (error && error.code === 'CRASHED')) waiter.finish({ ok: false, code: error && error.code, description: error && error.description })
      } else if (kind === 'same-document') {
        if (waiter.sameDocument && !this.isLoading()) waiter.finish({ ok: true, sameDocument: true })
      } else if (!stale && WAIT_RANK[kind] >= WAIT_RANK[waiter.kind]) waiter.finish({ ok: true })
    }
  }

  isLoading() {
    try {
      return this.element ? this.element.isLoading() : this.state.loading
    } catch (_) {
      return this.state.loading
    }
  }

  /** Wait briefly for a navigation an action may have started. */
  async settle(signal, maxMs = 5000) {
    await sleep(150, signal)
    if (this.isLoading()) await this.waitFor('domcontentloaded', maxMs, signal)
  }

  openRequested(url) {
    this.lastOpenRequest = { url, at: Date.now() }
    void this.openPopupTab(url).then((tab) => { if (tab) this.popupTabOpened(url, tab) })
  }

  /** A new tab of this chat for a page's window.open, with the sign-in of this tab; undefined when none opened. */
  async openPopupTab(url) {
    if (this.disposed) return
    const signal = this.guestAbort?.signal
    try {
      return await this.session.openNewTab(url, signal, this.profile, this.openTabAction || null)
    } catch (error) {
      if (signal?.aborted || this.disposed) return
      console.warn(LOG, 'cannot open the popup in a new tab', error)
      this.toast(t('newTab.blocked'), { kind: 'error' })
    }
  }

  /* ----- popups: a page and the tab it opened with window.open ----- */

  /** DSH opened a tab for this page's window.open: link it to the handle the runtime reported for that address. */
  popupTabOpened(url, tab) {
    const now = Date.now()
    this.popupWaits = this.popupWaits.filter(item => now - item.at < POPUP_MATCH_MS)
    const index = this.popupWaits.findIndex(item => item.id && item.url === url)
    if (index >= 0) this.linkPopup(this.popupWaits.splice(index, 1)[0].id, tab)
    else this.popupWaits.push({ tab, url, at: now })
  }

  /** The runtime gave the page a handle for its window.open; DSH opens no tab for a blank one until the page sends it somewhere. */
  onPopup(payload) {
    const id = String(payload.id || '')
    const url = typeof payload.url === 'string' ? payload.url : ''
    if (!id || this.popupLinks.has(id)) return
    if (url === 'about:blank') {
      this.popupLinks.set(id, { tab: undefined, blank: true })
      return
    }
    const now = Date.now()
    this.popupWaits = this.popupWaits.filter(item => now - item.at < POPUP_MATCH_MS)
    const index = this.popupWaits.findIndex(item => item.tab && item.url === url)
    if (index >= 0) this.linkPopup(id, this.popupWaits.splice(index, 1)[0].tab)
    else this.popupWaits.push({ id, url, at: now })
  }

  linkPopup(id, tab) {
    if (tab === this || tab.disposed || this.disposed || tab.openerLink) return
    this.popupLinks.set(id, { tab })
    tab.openerLink = { tab: this, id }
    // before the tab has a page the runtime gets the opener when it is installed
    void tab.call('openerState', { install: true, url: this.state.url || '' }).catch(noop)
    if (tab.earlyPatched()) void tab.syncEarly()
    tab.tellOpener()
  }

  /** Tell the page that opened this tab where its popup is now. */
  tellOpener(closed) {
    const link = this.openerLink
    if (!link || link.tab.disposed) return
    void link.tab.call('popupState', closed ? { id: link.id, closed: true } : { id: link.id, url: this.state.url || 'about:blank' }).catch(noop)
  }

  /** The page set its popup's location. A browser lets it; the plugin while the popup shows nothing yet or a page of the opener's own origin. */
  onPopupGo(payload) {
    const id = String(payload.id || '')
    const link = this.popupLinks.get(id)
    const url = typeof payload.url === 'string' ? payload.url : ''
    if (!link || !isWebUrl(url)) return
    if (link.tab) {
      if (link.tab.disposed) return
      const shown = webOrigin(link.tab.state.url)
      if (shown && shown !== webOrigin(this.state.url)) return
      void link.tab.navigate(url).catch(noop)
      return
    }
    if (link.opening) return
    link.opening = true
    void this.openPopupTab(url).then((tab) => {
      link.opening = false
      if (tab && this.popupLinks.get(id) === link) {
        this.popupLinks.delete(id)
        this.linkPopup(id, tab)
      }
    })
  }

  onPopupPost(payload) {
    const link = this.popupLinks.get(String(payload.id || ''))
    const popup = link && link.tab
    if (!popup || popup.disposed) return
    this.relayMessage(popup, payload, (data, origin) => popup.call('openerMessage', { data, origin }))
  }

  onOpenerPost(payload) {
    const link = this.openerLink
    if (!link || link.tab.disposed) return
    this.relayMessage(link.tab, payload, (data, origin) => link.tab.call('popupMessage', { id: link.id, data, origin }))
  }

  /** The popup sent its opener to an address or reloaded it, as a sign-in window does when it is done; only within one origin. */
  onOpenerGo(payload) {
    const link = this.openerLink
    if (!link || link.tab.disposed) return
    const opener = link.tab
    const origin = webOrigin(opener.state.url)
    if (!origin || (origin !== webOrigin(this.state.url) && settings().popupLink !== 'always')) return
    if (payload.reload === true) opener.reload()
    else if (typeof payload.url === 'string' && isWebUrl(payload.url)) void opener.navigate(payload.url).catch(noop)
  }

  /**
   * Hand a message to the other page the way a browser would: only to the target origin it names, with
   * the origin the sender really has. Between different origins the user allows it once for the chat.
   */
  relayMessage(to, payload, send) {
    const sender = webOrigin(this.state.url)
    const receiver = webOrigin(to.state.url)
    const target = String(payload.target || '/')
    const data = typeof payload.data === 'string' ? payload.data : 'null'
    if (!isWebUrl(this.state.url) || !isWebUrl(to.state.url) || data.length > POPUP_MESSAGE_CHARS) return
    if (target === '/' ? receiver !== sender : target !== '*' && target !== receiver) return
    const go = () => { void send(data, sender).catch(noop) }
    if (sender === receiver || settings().popupLink === 'always') go()
    else this.session.allowPopupMessages(sender, receiver, this.openerLink && this.openerLink.tab === to ? [to, this] : [this, to], go)
  }

  onPopupClose(payload) {
    const link = this.popupLinks.get(String(payload.id || ''))
    if (link && link.tab && !link.tab.disposed) link.tab.closeTab()
  }

  /** The popup page called window.close(); a browser closes a window a script opened. */
  onCloseSelf() {
    if (this.openerLink) this.closeTab()
  }

  closeTab() {
    try {
      if (this.closeAction) this.closeAction(this.id)
      else if (manager.mountedSession() === this.session.id) manager.ctx.sidebarRight.close(this.id)
    } catch (error) {
      console.warn(LOG, 'cannot close the popup tab', error)
    }
  }

  /** On close: the opener sees its popup closed, and the popups see their opener closed. */
  unlinkPopups() {
    const link = this.openerLink
    this.openerLink = undefined
    if (link && !link.tab.disposed) {
      link.tab.popupLinks.delete(link.id)
      void link.tab.call('popupState', { id: link.id, closed: true }).catch(noop)
    }
    for (const { tab } of this.popupLinks.values()) {
      if (!tab || tab.disposed || !tab.openerLink || tab.openerLink.tab !== this) continue
      tab.openerLink = undefined
      void tab.call('openerState', { closed: true }).catch(noop)
    }
    this.popupLinks.clear()
    this.popupWaits = []
  }

  /* ----- page runtime ----- */

  requireElement() {
    if (this.disposed) throw fail('TAB_CLOSED', 'the tab was closed')
    if (!this.element || !this.ready) {
      if (this.state.crashed) throw fail('PAGE_CRASHED', 'the page process stopped; reload the tab')
      if (!this.container) throw fail('SESSION_NOT_VISIBLE', 'this chat\'s browser tab is not on screen (it pauses while the chat is switched away); switch DSH to this chat and retry')
      throw fail('NOT_READY', 'the tab is still starting; retry in a moment')
    }
    return this.element
  }

  async exec(code, timeoutMs, what) {
    const element = this.requireElement()
    return await withTimeout(element.executeJavaScript(code, true), timeoutMs, 'PAGE_BUSY', `the page did not answer ${what} in time (it may be busy, frozen, or navigating)`)
  }

  /** A probe can outlive its command or webview. Never continue in a replacement guest. */
  checkGuest(element, signal) {
    if (signal?.aborted) throw abortReason(signal)
    if (this.element !== element) throw fail('TAB_CLOSED', 'the browser view was replaced')
  }

  async ensureRuntime(signal) {
    const element = this.element
    const probe = `(() => { try { const api = window.__dshBetterBrowser; return api && api.version === ${JSON.stringify(RUNTIME_VERSION)} ? 1 : 0 } catch (_) { return 0 } })()`
    const ok = await this.exec(probe, 5000, 'the runtime probe')
    this.checkGuest(element, signal)
    if (ok === 1) return
    const options = {
      networkCapture: settings().networkCapture || 'off',
      touch: Boolean(this.state.emulation && this.state.emulation.touch),
      ...(this.pageMocks().length ? { mocks: this.pageMocks().map(mockPayload) } : {}),
      ...(this.session.trace ? { trace: true } : {}),
      ...(this.environment.geolocation ? { geo: this.environment.geolocation } : {}),
      ...(this.environment.permissions || typeof this.environment.clipboard === 'string' ? { permissions: this.permissionState() } : {}),
      ...(settings().popupLink === 'off' ? { popups: false } : {}),
      ...(this.openerLink && !this.openerLink.tab.disposed ? { opener: { url: this.openerLink.tab.state.url || '' } } : {}),
    }
    const source = `(${guestRuntime.toString()})(${JSON.stringify(this.nonce)}, ${JSON.stringify(RUNTIME_VERSION)}, ${JSON.stringify(options)}, ${secretKit.toString()})`
    await this.exec(source, 10_000, 'the runtime installation')
    this.checkGuest(element, signal)
  }

  /** Call a page runtime method; coded errors from the page are rethrown. */
  async call(method, args, options = {}) {
    if (options.signal?.aborted) throw abortReason(options.signal)
    if (args && typeof args.ref === 'string' && FRAME_REF.test(args.ref)) {
      throw fail('FRAME_REF', `ref ${args.ref} is inside a frame of another site: browser_click, browser_hover and browser_type take it, other tools do not reach into that frame (use browser_mouse_click_xy at a point from a screenshot, or ask the user)`)
    }
    let url = ''
    try { url = this.element ? this.element.getURL() : '' } catch (_) { url = '' }
    if (!isWebUrl(url)) {
      if (this.isLoading()) await this.waitFor('domcontentloaded', 8000, options.signal)
      try { url = this.element ? this.element.getURL() : '' } catch (_) { url = '' }
      if (!isWebUrl(url)) throw fail('NO_PAGE', 'the tab has no web page loaded; open one with browser_navigate')
    }
    const element = this.element
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await this.ensureRuntime(options.signal)
      this.checkGuest(element, options.signal)
      const code = `(() => { const api = window.__dshBetterBrowser; if (!api) return { __error: { code: 'RUNTIME_MISSING', message: 'the page runtime is missing' } }; return api.call(${JSON.stringify(method)}, ${JSON.stringify(args || {})}) })()`
      const result = await this.exec(code, options.timeoutMs || 15_000, method)
      this.checkGuest(element, options.signal)
      if (result && result.__error) {
        if (result.__error.code === 'RUNTIME_MISSING' && attempt === 0) continue
        throw fail(result.__error.code || 'PAGE_ERROR', result.__error.message || `${method} failed in the page`)
      }
      if (!result || typeof result !== 'object' || !('value' in result)) {
        if (attempt === 0) continue
        throw fail('PAGE_ERROR', `unexpected answer from the page for ${method}`)
      }
      return result.value
    }
    throw fail('PAGE_ERROR', `the page runtime did not respond to ${method}`)
  }

  /* ----- visibility, input, capture ----- */

  isPresented() {
    const element = this.element
    if (!element || !element.isConnected || !this.ready) return false
    if (document.visibilityState !== 'visible') return false
    const rect = element.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) return false
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= window.innerWidth || rect.top >= window.innerHeight) return false
    try {
      if (typeof element.checkVisibility === 'function' && !element.checkVisibility({ visibilityProperty: true })) return false
    } catch (_) { /* older engines */ }
    const x = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2))
    const y = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2))
    const hit = document.elementFromPoint(x, y)
    return hit === element || Boolean(this.contentRoot && hit && this.contentRoot.contains(hit))
  }

  /** Bring the tab on screen when its chat is mounted; returns whether it is painted. */
  async reveal(signal) {
    if (this.isPresented()) return true
    const ctx = manager.ctx
    if (!ctx || !this.container || manager.mountedSession() !== this.session.id || document.visibilityState !== 'visible') return false
    // expanding the sidebar focuses its pane: the user typing in the chat keeps the keyboard
    const spot = typingSpot()
    try {
      try {
        if (typeof ctx.sidebarRight.isExpanded === 'function' && ctx.sidebarRight.isExpanded() === false) ctx.sidebarRight.toggleExpanded()
      } catch (_) { /* optional */ }
      try { ctx.sidebarRight.focus(this.id) } catch (_) { /* optional */ }
      backToTyping(spot)
      const deadline = Date.now() + 2500
      while (Date.now() < deadline) {
        if (this.isPresented()) return true
        await sleep(80, signal)
      }
      return this.isPresented()
    } finally {
      backToTyping(spot)
    }
  }

  /**
   * Bring the tab on screen now, and again whenever the user comes back to DSH or to this chat
   * while it is off screen: a window hidden in the tray or another chat on screen cannot show it.
   * In between the user may put the sidebar away.
   * @returns {() => void} stops watching.
   */
  revealOnReturn(signal) {
    const shown = () => document.visibilityState === 'visible' && manager.mountedSession() === this.session.id
    let was = shown()
    const check = () => {
      const now = shown()
      if (now && !was && !this.isPresented()) void this.reveal(signal).catch(noop)
      was = now
    }
    if (!this.isPresented()) void this.reveal(signal).catch(noop)
    const timer = setInterval(check, 400)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }

  /** CSS-pixel → guest DIP factor (zoom and emulation scaling). */
  inputScale(viewportWidth) {
    const element = this.requireElement()
    const rect = element.getBoundingClientRect()
    return viewportWidth > 0 && rect.width > 0 ? rect.width / viewportWidth : 1
  }

  /** inputScale that never throws; 1 when the tab is not laid out (minimized or occluded). */
  safeInputScale(viewportWidth) {
    try {
      return this.inputScale(viewportWidth)
    } catch (_) {
      return 1
    }
  }

  async send(event) {
    const element = this.requireElement()
    await withTimeout(Promise.resolve(element.sendInputEvent(event)), 5000, 'INPUT_FAILED', 'the input event did not settle')
  }

  /** Real input on the agent's behalf; refused once the user has taken the tab. */
  async agentSend(event) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    await this.send(event)
  }

  async nativeClick(x, y, scale, options = {}) {
    const px = Math.round(x * scale)
    const py = Math.round(y * scale)
    const modifiers = (options.modifiers || []).map(name => String(name).toLowerCase())
    const button = options.button || 'left'
    const count = Math.max(1, Math.min(3, options.clickCount || 1))
    const hold = Math.max(0, Math.min(Number(options.holdDurationMs) || 0, 10_000))
    await this.agentSend({ type: 'mouseMove', x: px, y: py, modifiers })
    this.ripple(px, py)
    this.pulseCursor()
    if (hold > 0 && count === 1) {
      await this.agentSend({ type: 'mouseDown', x: px, y: py, button, clickCount: 1, modifiers })
      await new Promise(resolve => setTimeout(resolve, hold))
      await this.agentSend({ type: 'mouseUp', x: px, y: py, button, clickCount: 1, modifiers })
      return
    }
    for (let index = 1; index <= count; index += 1) {
      await this.agentSend({ type: 'mouseDown', x: px, y: py, button, clickCount: index, modifiers })
      await this.agentSend({ type: 'mouseUp', x: px, y: py, button, clickCount: index, modifiers })
    }
  }

  async nativeMove(x, y, scale, modifiers = []) {
    await this.agentSend({ type: 'mouseMove', x: Math.round(x * scale), y: Math.round(y * scale), modifiers })
  }

  async nativeKey(key, modifiers) {
    await this.beginKeyInput()
    try {
      const keyCode = ELECTRON_KEYS[key] || (key.length === 1 ? key.toUpperCase() : key)
      await this.agentSend({ type: 'keyDown', keyCode, modifiers })
      const text = KEY_TEXT[key] !== undefined ? KEY_TEXT[key] : key.length === 1 ? key : undefined
      if (text !== undefined && !modifiers.includes('control') && !modifiers.includes('meta') && !modifiers.includes('alt')) {
        await this.agentSend({ type: 'char', keyCode: text, modifiers })
      }
      await this.agentSend({ type: 'keyUp', keyCode, modifiers })
    } finally {
      await this.endKeyInput()
    }
  }

  async insertText(text) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    const element = this.requireElement()
    await this.beginKeyInput()
    try {
      await withTimeout(Promise.resolve(element.insertText(text)), 10_000, 'INPUT_FAILED', 'text input did not settle')
    } finally {
      await this.endKeyInput()
    }
  }

  /**
   * The user's keyboard is blocked in the page while the agent holds the tab. Keys reach a focused
   * webview past the overlay, so the block lives in the page runtime; the agent opens a short window
   * around its own keystrokes with beginKeyInput/endKeyInput, and a swallowed key hands the focus
   * back to DSH (onBlockedKey). Paired with the lock overlay.
   */
  async guardPageKeys(on) {
    const next = Boolean(on)
    this.keyGuardOn = next
    try { await this.call('lockKeys', { on: next }, { timeoutMs: 4000 }) } catch (_) { /* the page may be navigating */ }
  }

  async beginKeyInput() {
    if (!this.keyGuardOn) return
    try { await this.call('armKeys', { on: true }, { timeoutMs: 4000 }) } catch (_) { /* best effort */ }
  }

  async endKeyInput() {
    if (!this.keyGuardOn) return
    try { await this.call('armKeys', { on: false }, { timeoutMs: 4000 }) } catch (_) { /* best effort */ }
  }

  /** Whether DSH carries the frame input patch (scripts/dsh-patch.mjs) for this tab's guest. */
  canFrameInput() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.input === 'function' && this.lease && this.element && this.ready)
  }

  /** Whether DSH carries the patch's read-only CPU-profiling channel for this tab's guest. */
  canProfile() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.profile === 'function' && this.lease && this.element && this.ready)
  }

  /** Whether DSH carries the patch's focus-emulation switch for this tab's guest. */
  canEmulateFocus() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.focus === 'function' && this.lease && this.element && this.ready)
  }

  /**
   * With the patch, the page acts as focused (focus events, :focus, document.hasFocus()) whatever holds
   * the DSH focus. On for the agent's turn: the tab then hands the keyboard back to the user at once
   * and borrows it only while DevTools keys go out, and the page does not notice either move.
   */
  async emulateFocus(on) {
    const next = Boolean(on)
    if (next === this.focusWanted) return
    this.focusWanted = next
    this.focusEmulated = false
    if (!this.canEmulateFocus()) {
      this.focusWanted = false
      return
    }
    const lease = this.lease
    try {
      await withTimeout(Promise.resolve().then(() => desktopBridge().focus(lease, next)), 5000, 'INPUT_FAILED', 'DSH did not switch the focus emulation in time')
      if (this.focusWanted === next && this.lease === lease) this.focusEmulated = next
    } catch (_) {
      // the page keeps its real focus state; the next command tries again
      if (this.focusWanted === next) this.focusWanted = false
    }
  }

  /**
   * Whether the DSH window's focus rests on this tab's webview, so the patch will accept keyboard
   * commands. True once the agent has clicked in the page, and it survives the DSH window losing
   * focus or being minimized; false while the user types in the DSH chat. Mirrors the patch's check.
   */
  hasGuestFocus() {
    const el = deepActiveElement()
    return Boolean(el) && el === this.element
  }

  /** The webview took the DSH keyboard focus; while the agent works here, remember from which field. */
  onGuestFocus() {
    const state = this.state
    if (state.paused || state.takeover || !(state.activity || this.agentCommands.size > 0 || this.userLocked())) {
      this.focusTaken = undefined
      return
    }
    this.noteFocusTaken()
    if (this.focusEmulated || userTypesInDsh()) this.returnFocus()
  }

  noteFocusTaken() {
    if (this.focusTaken) return
    this.focusTaken = typingSpot() || { field: hostFocus.field, caret: hostFocus.caret }
  }

  /**
   * Hand the DSH keyboard focus back from the page to the field the agent took it from (the chat's
   * composer when that is gone), or at least out of the page. Waits while DevTools keys are in
   * flight; leaves the focus alone once the user has put it elsewhere or taken the tab.
   */
  returnFocus() {
    const taken = this.focusTaken
    if (!taken) return false
    if (this.keyHold > 0) {
      this.focusDue = true
      return false
    }
    this.focusTaken = undefined
    this.focusDue = false
    const state = this.state
    if (state.paused || state.takeover || !this.hasGuestFocus()) return false
    if (focusField(taken.field, taken.caret)) return true
    if (focusField(chatComposer(this.session.id), null)) return true
    try { this.element.blur() } catch (_) { /* best effort */ }
    return false
  }

  /** The page lock swallowed a key: the user typed for DSH while the page held the focus. */
  onBlockedKey() {
    if (!this.userLocked() || !this.hasGuestFocus()) return
    hostFocus.blockedAt = Date.now()
    this.noteFocusTaken()
    this.returnFocus()
  }

  /**
   * Run DevTools keyboard input. The patch takes it only while the DSH window's focus is on this
   * webview, so handing the focus back waits for the keys. `borrow` focuses the webview for them when
   * the focus is in DSH: keys for a frame of another site have no other way in, and with focus
   * emulation the page does not notice the focus coming and going.
   */
  async holdKeyboard(fn, options = {}) {
    this.keyHold += 1
    try {
      if (options.borrow && this.element && !this.hasGuestFocus()) {
        this.noteFocusTaken()
        if (this.focusEmulated || userTypesInDsh()) this.focusDue = true
        try { this.element.focus() } catch (_) { /* the patch refuses the keys then */ }
      }
      return await fn()
    } finally {
      this.keyHold -= 1
      if (this.keyHold === 0 && this.focusDue) this.returnFocus()
    }
  }

  /**
   * DevTools Input.* commands through the frame input patch. Unlike sendInputEvent they reach
   * frames of other sites; coordinates are page CSS pixels. DSH refuses keyboard commands while
   * the focus of its window is outside this tab's webview.
   */
  async frameInput(commands) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    this.requireElement()
    if (!this.canFrameInput()) throw fail('FRAME_UNREACHABLE', 'DSH has no frame input patch for this tab')
    const bridge = desktopBridge()
    const points = scaledInput(commands, this.devtoolsScale())
    try {
      await withTimeout(Promise.resolve().then(() => bridge.input(this.lease, points)), 15_000, 'INPUT_FAILED', 'DSH did not confirm the input in time')
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').replace(/^desktop browser: /, '')
      if (/keyboard focus is not in this browser tab/.test(reason)) {
        throw fail('FOCUS_ELSEWHERE', 'the keyboard focus of the DSH window is outside this browser tab (the user may be typing in DSH), so no keys were sent; click the field in the page, then retry')
      }
      if (/in time/.test(reason) && document.visibilityState !== 'visible') {
        throw fail('INPUT_FAILED', `DSH did not deliver the input: ${reason}, because the DSH window is not on screen (hidden in the tray or minimized), where the page draws no frames and real input waits; ${WINDOW_HIDDEN_HINT}`)
      }
      throw fail('INPUT_FAILED', `DSH did not deliver the input: ${reason}`)
    }
  }

  async frameClick(x, y, scale, options = {}) {
    const button = options.button || 'left'
    const modifiers = devtoolsModifiers(options.modifiers)
    const count = Math.max(1, Math.min(3, options.clickCount || 1))
    const hold = Math.max(0, Math.min(Number(options.holdDurationMs) || 0, 10_000))
    this.ripple(Math.round(x * scale), Math.round(y * scale))
    this.pulseCursor()
    if (hold > 0 && count === 1) {
      const buttons = DEVTOOLS_BUTTONS[button] || 0
      await this.frameInput([
        { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, modifiers } },
        { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x, y, button, buttons, clickCount: 1, modifiers } },
      ])
      await new Promise(resolve => setTimeout(resolve, hold))
      await this.frameInput([{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1, modifiers } }])
      return
    }
    const commands = [{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, modifiers } }]
    for (let index = 1; index <= count; index += 1) {
      commands.push({ method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x, y, button, buttons: DEVTOOLS_BUTTONS[button] || 0, clickCount: index, modifiers } })
      commands.push({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: index, modifiers } })
    }
    await this.frameInput(commands)
  }

  async frameMove(x, y, modifiers = []) {
    await this.frameInput([{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, modifiers: devtoolsModifiers(modifiers) } }])
  }

  /**
   * A real mouse wheel at (x, y) — the page's wheel/onWheel handlers fire, so map and canvas zoom,
   * wheel-driven carousels and lazy-load react, unlike a programmatic scroll. deltaX/deltaY use the
   * page convention (right/down positive). Over the frame input patch it reaches cross-site frames;
   * otherwise it goes through sendInputEvent, whose wheel delta is inverted, so we flip the sign.
   */
  async frameWheel(x, y, deltaX, deltaY, modifiers = []) {
    await this.frameInput([{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x, y, deltaX, deltaY, modifiers: devtoolsModifiers(modifiers) } }])
  }

  async nativeWheel(x, y, deltaX, deltaY, scale, modifiers = []) {
    const names = (modifiers || []).map(name => String(name).toLowerCase())
    await this.agentSend({ type: 'mouseWheel', x: Math.round(x * scale), y: Math.round(y * scale), deltaX: -Math.round(deltaX), deltaY: -Math.round(deltaY), canScroll: true, modifiers: names })
  }

  async wheelAt(x, y, deltaX, deltaY, scale, modifiers = []) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    this.requireElement()
    this.ripple(Math.round(x * (scale || 1)), Math.round(y * (scale || 1)))
    this.pulseCursor()
    if (this.canFrameInput()) await this.frameWheel(x, y, deltaX, deltaY, modifiers)
    else await this.nativeWheel(x, y, deltaX, deltaY, scale || 1, modifiers)
  }

  /**
   * One phase of a real (isTrusted) touch gesture over the frame input patch. Coordinates are page
   * CSS pixels. Touch has no sendInputEvent equivalent, so it needs the patch — there is no background
   * fallback. touchEnd/touchCancel carry an empty touchPoints list (all fingers lifted).
   */
  async frameTouch(type, points, modifiers = []) {
    const touchPoints = (points || []).map(point => ({ x: point.x, y: point.y }))
    await this.frameInput([{ method: 'Input.dispatchTouchEvent', params: { type, touchPoints, modifiers: devtoolsModifiers(modifiers) } }])
  }

  /** A real finger tap at (x, y) — fires touchstart/touchend (and the compatibility click). */
  async tap(x, y, scale, modifiers = []) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    if (!this.canFrameInput()) throw fail('FRAME_UNREACHABLE', 'a real finger tap needs the DSH frame input patch; it cannot be sent over sendInputEvent')
    this.ripple(Math.round(x * (scale || 1)), Math.round(y * (scale || 1)))
    this.pulseCursor()
    await this.frameTouch('touchStart', [{ x, y }], modifiers)
    await this.frameTouch('touchEnd', [], modifiers)
  }

  /** A real finger swipe along CSS-pixel points (start → moves → end), e.g. a carousel or drawer. */
  async swipe(points, scale, options = {}) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    if (!this.canFrameInput()) throw fail('FRAME_UNREACHABLE', 'a real finger swipe needs the DSH frame input patch; it cannot be sent over sendInputEvent')
    if (!Array.isArray(points) || points.length < 2) throw fail('NO_DRAG', 'a swipe needs at least a start and an end point')
    const modifiers = options.modifiers || []
    const stepPause = Math.max(0, Math.min(Number(options.stepMs) || 16, 200))
    const first = points[0]
    this.ripple(Math.round(first.x * (scale || 1)), Math.round(first.y * (scale || 1)))
    this.pulseCursor()
    await this.frameTouch('touchStart', [{ x: first.x, y: first.y }], modifiers)
    for (let index = 1; index < points.length; index += 1) {
      await this.frameTouch('touchMove', [{ x: points[index].x, y: points[index].y }], modifiers)
      if (stepPause) await new Promise(resolve => setTimeout(resolve, stepPause))
    }
    await this.frameTouch('touchEnd', [], modifiers)
  }

  /**
   * Read-only CPU profiling over the patch's profile channel: only Profiler.* and
   * Performance.getMetrics pass, they return telemetry (no page content, cookies or script results)
   * and need no window focus. Without the patch there is no fallback — profiling needs the debugger.
   */
  async frameProfile(commands) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    this.requireElement()
    if (!this.canProfile()) throw fail('PROFILE_UNREACHABLE', 'CPU profiling needs the DSH frame input patch (scripts/dsh-patch.mjs)')
    const bridge = desktopBridge()
    try {
      return await withTimeout(Promise.resolve().then(() => bridge.profile(this.lease, commands)), 15_000, 'PROFILE_FAILED', 'DSH did not return the profile in time')
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').replace(/^desktop browser: /, '')
      throw fail('PROFILE_FAILED', `DSH did not run the profiler: ${reason}`)
    }
  }

  /** Begin a CPU sampling profile; returns the sampling interval actually used (µs). */
  async profileStart(intervalUs) {
    const interval = Math.max(100, Math.min(Math.round(Number(intervalUs) || 1000), 100_000))
    await this.frameProfile([
      { method: 'Profiler.enable', params: {} },
      { method: 'Profiler.setSamplingInterval', params: { interval } },
      { method: 'Profiler.start', params: {} },
    ])
    return interval
  }

  /** Stop sampling and reduce the profile to the hottest functions by self time. */
  async profileStop(top) {
    const [stopped] = await this.frameProfile([{ method: 'Profiler.stop', params: {} }])
    // turning the profiler off would end a coverage run too
    if (!this.coverageRun()) this.frameProfile([{ method: 'Profiler.disable', params: {} }]).catch(noop)
    return summarizeCpuProfile(stopped && stopped.profile, top)
  }

  /** Whether the patch takes precise coverage commands on its profile channel. */
  canCoverage() {
    return this.canProfile() && patchLevel() >= 2
  }

  /** The coverage run of this guest, if one is going. */
  coverageRun() {
    return this.coverage && this.coverage.lease === this.lease ? this.coverage : undefined
  }

  /** Start counting which JavaScript of the page runs, at block level (V8 precise coverage). */
  async coverageStart() {
    if (!this.canCoverage()) throw fail('PROFILE_UNREACHABLE', 'JavaScript coverage needs the DSH patch of plugin 1.7 or later (npm run dsh:patch with DSH closed)')
    await this.frameProfile([
      { method: 'Profiler.enable', params: {} },
      { method: 'Profiler.startPreciseCoverage', params: { callCount: false, detailed: true } },
    ])
    this.coverage = { lease: this.lease, startedAt: Date.now() }
  }

  /** Stop counting and sum up what ran: bytes per script and the largest functions that never ran. */
  async coverageStop(top) {
    const run = this.coverageRun()
    const lost = this.coverage && !run
    this.coverage = undefined
    if (!run) throw fail('NOT_FOUND', lost ? 'the coverage run ended: the tab got a new page process (a session reset or a crash); start it again' : 'no coverage run in this tab; start one with coverage "start"')
    const [taken] = await this.frameProfile([
      { method: 'Profiler.takePreciseCoverage', params: {} },
      { method: 'Profiler.stopPreciseCoverage', params: {} },
    ])
    this.frameProfile([{ method: 'Profiler.disable', params: {} }]).catch(noop)
    return { ...summarizeCoverage(taken && taken.result, top), durationMs: Date.now() - run.startedAt }
  }

  /** Whether the agent may look for memory leaks in this tab: the setting memoryProfiling with the profile channel of the DSH patch of plugin 1.7. */
  canMemory() {
    return this.canProfile() && patchLevel() >= 2 && settings().memoryProfiling === true
  }

  /** The memory run of this guest, if one is going. */
  memoryRun() {
    return this.memory && this.memory.lease === this.lease ? this.memory : undefined
  }

  /** The JS heap, DOM nodes, event listeners and documents of the page process right after a garbage collection. */
  async heapState() {
    const [, , result] = await this.frameProfile([
      { method: 'HeapProfiler.collectGarbage', params: {} },
      { method: 'Performance.enable', params: {} },
      { method: 'Performance.getMetrics', params: {} },
    ])
    const list = result && Array.isArray(result.metrics) ? result.metrics : []
    const value = (name) => {
      const found = list.find(item => item && item.name === name)
      return found && Number.isFinite(found.value) ? Math.round(found.value) : undefined
    }
    return { heapBytes: value('JSHeapUsedSize'), nodes: value('Nodes'), listeners: value('JSEventListeners'), documents: value('Documents') }
  }

  /** Collect garbage, note what the page holds, and start sampling the allocations from here on. */
  async memoryStart() {
    if (!this.canMemory()) {
      const why = settings().memoryProfiling === true ? 'needs the DSH patch of plugin 1.7 or later (npm run dsh:patch with DSH closed)' : 'is off: the user turns on the setting memoryProfiling (with the DSH patch of plugin 1.7 or later)'
      throw fail('PROFILE_UNREACHABLE', `memory profiling ${why}`)
    }
    this.memory = undefined
    // a sampling left running by a run that never stopped would keep its old samples
    await this.frameProfile([{ method: 'HeapProfiler.stopSampling', params: {} }]).catch(noop)
    const before = await this.heapState()
    await this.frameProfile([
      { method: 'HeapProfiler.enable', params: {} },
      { method: 'HeapProfiler.startSampling', params: { samplingInterval: 16384 } },
    ])
    this.memory = { lease: this.lease, startedAt: Date.now(), before }
    return before
  }

  /** Collect garbage again and sum up what grew and which functions allocated the memory still held. */
  async memoryStop(top) {
    const run = this.memoryRun()
    const lost = this.memory && !run
    this.memory = undefined
    const ended = 'the memory run ended: the tab got a new page process (another site, a session reset or a crash); start it again'
    if (!run) throw fail('NOT_FOUND', lost ? ended : 'no memory run in this tab; start one with memory "start"')
    const after = await this.heapState()
    let stopped
    try {
      [stopped] = await this.frameProfile([{ method: 'HeapProfiler.stopSampling', params: {} }])
    } catch (error) {
      if (error instanceof ClientError && /not started|not enabled/i.test(error.message)) throw fail('NOT_FOUND', ended)
      throw error
    }
    this.frameProfile([{ method: 'HeapProfiler.disable', params: {} }]).catch(noop)
    return { ...summarizeHeapProfile(stopped && stopped.profile, top), before: run.before, after, durationMs: Date.now() - run.startedAt }
  }

  /** Whether the agent works on this tab's cookie jar itself: the patch's cookie channel while the setting httpOnlyCookies is on. */
  canJarCookies() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.cookies === 'function' && settings().httpOnlyCookies === true && this.lease)
  }

  /** One request of the patch's cookie channel on this tab's cookie jar (see dsh-patch.mjs). */
  async jarCookies(request) {
    if (!this.canJarCookies()) throw fail('COOKIES_UNREACHABLE', 'the cookie jar needs the setting httpOnlyCookies and the DSH patch of plugin 1.7 or later (npm run dsh:patch with DSH closed)')
    try {
      return await withTimeout(Promise.resolve().then(() => desktopBridge().cookies(this.lease, request)), 60_000, 'COOKIES_FAILED', 'DSH did not answer about the cookies in time')
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').replace(/^desktop browser: /, '')
      throw fail('COOKIES_FAILED', `DSH did not handle the cookies: ${reason}`)
    }
  }

  /** Whether the patch's network channel logs this tab's requests: the setting fullNetwork with the DSH patch of plugin 1.7. */
  canFullNetwork() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.network === 'function' && settings().fullNetwork === true && this.lease)
  }

  /** One request of the patch's network channel for this tab's guest (see dsh-patch.mjs). */
  async networkRequest(request) {
    const lease = this.lease
    const bridge = desktopBridge()
    if (!lease || !bridge || typeof bridge.network !== 'function') throw fail('NETWORK_UNREACHABLE', 'the full network log needs the setting fullNetwork and the DSH patch of plugin 1.7 or later (npm run dsh:patch with DSH closed)')
    try {
      return await withTimeout(Promise.resolve().then(() => bridge.network(lease, request)), 15_000, 'NETWORK_FAILED', 'DSH did not answer about the network in time')
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').replace(/^desktop browser: /, '')
      throw fail('NETWORK_FAILED', `DSH did not handle the network log: ${reason}`)
    }
  }

  /**
   * Keep the patch's network log of the guest in step with the settings fullNetwork and
   * networkCapture: started for a new guest before its first page loads, changed with the capture,
   * stopped when fullNetwork goes off; `again` starts a log the guest lost. Resolves whether it runs.
   */
  syncNetworkLog(again = false) {
    const run = async () => {
      const lease = this.lease
      const bridge = desktopBridge()
      if (!lease || !bridge || typeof bridge.network !== 'function') return false
      const capture = settings().networkCapture
      const on = settings().fullNetwork === true
      const key = on ? `${lease}:${capture}` : undefined
      if (this.networkKey === key && !again) return on
      const running = typeof this.networkKey === 'string' && this.networkKey.startsWith(`${lease}:`)
      try {
        if (on) await this.networkRequest({ action: 'start', headers: capture !== 'off', bodies: capture === 'bodies' })
        else if (running) await this.networkRequest({ action: 'stop' })
      } catch (error) {
        console.warn(LOG, 'network log failed', error)
        this.networkKey = undefined
        return false
      }
      this.networkKey = key
      return on
    }
    this.networkChain = this.networkChain.then(run, run)
    return this.networkChain
  }

  /** The patch's network log of this tab's guest; a log the guest lost (its debugger went away) starts again, empty. */
  async networkLog() {
    const unreachable = () => fail('NETWORK_UNREACHABLE', 'the network log of the DSH patch did not start for this tab; reload the tab or turn the setting fullNetwork off and on')
    if (!(await this.syncNetworkLog())) throw unreachable()
    const log = await this.networkRequest({ action: 'list' })
    if (log && log.active === true) return log
    if (!(await this.syncNetworkLog(true))) throw unreachable()
    this.networkCleared = undefined
    return { ...(await this.networkRequest({ action: 'list' })), restarted: true }
  }

  /**
   * Remember what was typed into the password, one-time code and card fields of the current page (at
   * most 50 values), also while it is going away: it asks the runtime there is, without waiting.
   */
  async rememberTypedSecrets() {
    const code = '(() => { try { const api = window.__dshBetterBrowser; const answer = api && api.call("typedSecrets", {}); return answer && Array.isArray(answer.value) ? answer.value : [] } catch (_) { return [] } })()'
    const typed = this.element && this.ready ? await this.exec(code, 3000, 'about typed secrets').catch(() => []) : []
    for (const value of Array.isArray(typed) ? typed : []) {
      if (typeof value === 'string' && value.length >= 3 && !this.typedSecrets.includes(value)) this.typedSecrets.push(value)
    }
    if (this.typedSecrets.length > 50) this.typedSecrets.splice(0, this.typedSecrets.length - 50)
    return this.typedSecrets
  }

  /** Whether the patch's fetch channel answers this tab's page loads and resources: the setting fullMocks with the DSH patch of plugin 1.7. */
  canFullMocks() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.fetch === 'function' && settings().fullMocks === true && this.lease)
  }

  /** Whether the patch's frames channel shows what this tab's frames of other sites hold: the setting crossSiteFrames with the DSH patch of plugin 1.7. */
  canReadFrames() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.frames === 'function' && settings().crossSiteFrames === true && this.lease)
  }

  /** One request of the patch's frames channel for a frame of this tab's guest (see dsh-patch.mjs). */
  async framesRequest(request) {
    const lease = this.lease
    const bridge = desktopBridge()
    if (!lease || !bridge || typeof bridge.frames !== 'function') throw fail('FRAMES_UNREACHABLE', 'frames of other sites are read with the setting crossSiteFrames and the DSH patch of plugin 1.7 or later (npm run dsh:patch with DSH closed)')
    try {
      return await withTimeout(Promise.resolve().then(() => bridge.frames(lease, request)), 10_000, 'FRAMES_FAILED', 'the frame did not answer in time')
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').replace(/^desktop browser: /, '')
      throw fail('FRAMES_FAILED', `the frame could not be read: ${reason}`)
    }
  }

  /** The mocks the page runtime answers: fetch/XHR, sendBeacon and WebSocket rules, not those with types. */
  pageMocks() {
    return this.mocks.filter(rule => !rule.types)
  }

  /** One request of the patch's fetch channel for this tab's guest (see dsh-patch.mjs). */
  async fetchRequest(request) {
    const lease = this.lease
    const bridge = desktopBridge()
    if (!lease || !bridge || typeof bridge.fetch !== 'function') throw fail('MOCK_UNREACHABLE', 'mocks with types need the setting fullMocks and the DSH patch of plugin 1.7 or later (npm run dsh:patch with DSH closed)')
    try {
      return await withTimeout(Promise.resolve().then(() => bridge.fetch(lease, request)), 15_000, 'MOCK_FAILED', 'DSH did not answer about the mocks in time')
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').replace(/^desktop browser: /, '')
      throw fail('MOCK_FAILED', `DSH did not take the mocks: ${reason}`)
    }
  }

  /**
   * Keep the patch's fetch rules of the guest in step with this tab's mocks that have types: set for a
   * new guest before its first page loads and after every change, cleared when fullMocks goes off.
   * Rejects when DSH refuses them.
   */
  syncFetchRules() {
    const run = async () => {
      const lease = this.lease
      const bridge = desktopBridge()
      if (!lease || !bridge || typeof bridge.fetch !== 'function') return false
      const rules = settings().fullMocks === true ? this.mocks.filter(rule => rule.types) : []
      const key = `${lease}:${rules.map(rule => rule.id).join(',')}`
      const known = typeof this.fetchKey === 'string' && this.fetchKey.startsWith(`${lease}:`)
      if (this.fetchKey === key && !this.fetchLost) return true
      if (rules.length === 0 && (!known || this.fetchKey === `${lease}:`)) {
        this.fetchKey = key
        return true
      }
      // a new guest or one that lost its rules counts again from zero
      if (!known || this.fetchLost) for (const rule of rules) rule.seenHits = 0
      const answer = await this.fetchRequest({ action: 'set', rules: rules.map(fetchPayload) })
      this.fetchKey = key
      this.fetchLost = false
      this.applyFetchStats(answer)
      return true
    }
    const done = this.fetchChain.then(run, run)
    this.fetchChain = done.catch(noop)
    return done
  }

  /** Take what the fetch channel counted: the hits of each rule with types since it was set, and what is left of a limited one. */
  applyFetchStats(answer) {
    let added = 0
    for (const stat of answer && Array.isArray(answer.rules) ? answer.rules : []) {
      const rule = this.mocks.find(item => item.id === stat.id && item.types)
      if (!rule || !Number.isInteger(stat.hits)) continue
      const fresh = Math.max(0, stat.hits - (rule.seenHits || 0))
      rule.seenHits = stat.hits
      rule.hits += fresh
      added += fresh
      if (Number.isInteger(stat.left)) rule.left = stat.left
    }
    if (added > 0) this.store.patch({ mockHits: this.state.mockHits + added })
  }

  /** Bring the hits of the rules with types up to date; rules the guest lost (its debugger went away) are set again. */
  async refreshFetchHits() {
    if (!this.canFullMocks() || !this.mocks.some(rule => rule.types)) return
    const answer = await this.fetchRequest({ action: 'stats' })
    if (answer && answer.active === true) {
      this.applyFetchStats(answer)
      return
    }
    this.fetchLost = true
    await this.syncFetchRules()
  }

  /** Whether the patch performs real drag-and-drop for this tab's guest. */
  canPatchDrag() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.drag === 'function' && this.lease && this.element && this.ready)
  }

  /**
   * A left-button drag through the patch (page CSS pixels): an HTML5 drag the page starts drops its
   * own data at the end, as in a browser; other drags just move and release. Works in the background.
   */
  async patchDrag(from, to, steps) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    this.requireElement()
    const scale = this.devtoolsScale()
    const point = value => ({ x: Math.round(value.x * scale * 100) / 100, y: Math.round(value.y * scale * 100) / 100 })
    try {
      const result = await withTimeout(Promise.resolve().then(() => desktopBridge().drag(this.lease, { from: point(from), to: point(to), steps: Math.max(1, Math.min(50, Math.round(steps) || 10)) })), 20_000, 'INPUT_FAILED', 'DSH did not finish the drag in time')
      return { html5: Boolean(result && result.html5) }
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').replace(/^desktop browser: /, '')
      throw fail('INPUT_FAILED', `DSH did not drag: ${reason}`)
    }
  }

  /** Cumulative engine timings and counters (Performance.getMetrics), in ms/MB where applicable. */
  async engineMetrics() {
    const [, result] = await this.frameProfile([
      { method: 'Performance.enable', params: {} },
      { method: 'Performance.getMetrics', params: {} },
    ])
    const list = result && Array.isArray(result.metrics) ? result.metrics : []
    const value = (name) => { const found = list.find(item => item && item.name === name); return found ? found.value : undefined }
    const ms = (seconds) => (seconds === undefined ? undefined : Math.round(seconds * 1000))
    const mb = (bytes) => (bytes === undefined ? undefined : Math.round(bytes / 1048576))
    return {
      scriptMs: ms(value('ScriptDuration')),
      layoutMs: ms(value('LayoutDuration')),
      recalcStyleMs: ms(value('RecalcStyleDuration')),
      taskMs: ms(value('TaskDuration')),
      layoutCount: value('LayoutCount'),
      recalcStyleCount: value('RecalcStyleCount'),
      nodes: value('Nodes'),
      jsEventListeners: value('JSEventListeners'),
      jsHeapUsedMB: mb(value('JSHeapUsedSize')),
    }
  }

  /** `options.borrow`: see holdKeyboard. */
  async frameKey(key, modifiers, options = {}) {
    await this.holdKeyboard(async () => {
      await this.beginKeyInput()
      try {
        await this.frameInput(devtoolsKeyCommands(key, modifiers))
      } finally {
        await this.endKeyInput()
      }
    }, options)
  }

  /** Text at the caret of the focused field, in pieces DSH accepts. */
  async frameText(text, options = {}) {
    const chars = [...String(text)]
    const commands = []
    for (let at = 0; at < chars.length; at += 4000) commands.push({ method: 'Input.insertText', params: { text: chars.slice(at, at + 4000).join('') } })
    await this.holdKeyboard(async () => {
      await this.beginKeyInput()
      try {
        for (let at = 0; at < commands.length; at += 16) await this.frameInput(commands.slice(at, at + 16))
      } finally {
        await this.endKeyInput()
      }
    }, options)
  }

  /** A left-button drag along a straight path through the patch; reaches frames and runs in the background. */
  async frameDrag(from, to, steps) {
    const move = (x, y, buttons) => ({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, buttons } })
    const button = (type, x, y, buttons) => ({ method: 'Input.dispatchMouseEvent', params: { type, x, y, button: 'left', buttons, clickCount: 1 } })
    await this.frameInput([move(from.x, from.y, 0), button('mousePressed', from.x, from.y, 1)])
    const count = Math.max(1, steps)
    for (let step = 1; step <= count; step += 1) {
      await this.frameInput([move(from.x + ((to.x - from.x) * step) / count, from.y + ((to.y - from.y) * step) / count, 1)])
    }
    await this.frameInput([button('mouseReleased', to.x, to.y, 0)])
  }

  /* ----- staged press-and-hold drag -----
   * A drag split across commands so the agent can read the page between steps and release only
   * when the target (a slider, a canvas handle) is where it should be. The pressed button lives in
   * Chromium between commands, like Puppeteer's mouse.down/move/up. Through the patch it goes over
   * DevTools (works in the background and in cross-site frames); otherwise over sendInputEvent,
   * which needs the tab on screen. releaseHeldPointer() is the fail-safe that always lets go. */

  /** Press and hold a button at a CSS-pixel point; a previous hold is released first. */
  async holdPress(point, options = {}) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    if (this.heldPointer) this.releaseHeldPointer()
    const button = options.button === 'right' || options.button === 'middle' ? options.button : 'left'
    const x = point.x
    const y = point.y
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw fail('NOT_FOUND', 'the press point could not be resolved')
    if (this.canFrameInput()) {
      const buttons = DEVTOOLS_BUTTONS[button] || 1
      await this.frameInput([
        { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, buttons: 0 } },
        { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x, y, button, buttons, clickCount: 1 } },
      ])
      this.heldPointer = { x, y, button, buttons, via: 'devtools', scale: 1 }
    } else if (this.isPresented() || await this.reveal()) {
      const scale = this.inputScale(point.viewport ? point.viewport.width : 0)
      const mod = button === 'right' ? 'rightButtonDown' : button === 'middle' ? 'middleButtonDown' : 'leftButtonDown'
      await this.agentSend({ type: 'mouseMove', x: Math.round(x * scale), y: Math.round(y * scale) })
      await this.agentSend({ type: 'mouseDown', x: Math.round(x * scale), y: Math.round(y * scale), button, clickCount: 1 })
      this.heldPointer = { x, y, button, mod, via: 'native', scale }
    } else {
      throw fail('NOT_VISIBLE', 'a press-and-hold drag needs the DSH tab on screen or the DSH frame input patch; it cannot be emulated in the background')
    }
    return this.heldPointer.via
  }

  /** Drag the held button to a CSS-pixel point along a short path. */
  async holdMoveTo(point) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    const held = this.heldPointer
    if (!held) throw fail('NO_DRAG', 'no drag is being held; start one with drag action "press"')
    const to = { x: point.x, y: point.y }
    if (!Number.isFinite(to.x) || !Number.isFinite(to.y)) throw fail('NOT_FOUND', 'the move point could not be resolved')
    const from = { x: held.x, y: held.y }
    const steps = 8
    for (let step = 1; step <= steps; step += 1) {
      const x = from.x + ((to.x - from.x) * step) / steps
      const y = from.y + ((to.y - from.y) * step) / steps
      if (held.via === 'devtools') await this.frameInput([{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, buttons: held.buttons } }])
      else await this.agentSend({ type: 'mouseMove', x: Math.round(x * held.scale), y: Math.round(y * held.scale), modifiers: [held.mod] })
    }
    held.x = to.x
    held.y = to.y
    return held.via
  }

  /** Release the held button, optionally after a last move. */
  async holdRelease(point) {
    if (this.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    const held = this.heldPointer
    if (!held) throw fail('NO_DRAG', 'no drag is being held; start one with drag action "press"')
    if (point) await this.holdMoveTo(point)
    const h = this.heldPointer
    if (h.via === 'devtools') await this.frameInput([{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: h.x, y: h.y, button: h.button, buttons: 0, clickCount: 1 } }])
    else await this.agentSend({ type: 'mouseUp', x: Math.round(h.x * h.scale), y: Math.round(h.y * h.scale), button: h.button, clickCount: 1 })
    this.heldPointer = undefined
    return h.via
  }

  /** Abort a held drag: press Escape where supported, then let go. */
  async holdCancel() {
    if (!this.heldPointer) return false
    try {
      if (this.heldPointer.via === 'devtools') await this.frameKey('Escape', [])
      else if (this.isPresented()) await this.nativeKey('Escape', [])
    } catch (_) { /* Escape is best effort */ }
    try {
      await this.holdRelease()
    } catch (_) {
      this.releaseHeldPointer()
    }
    return true
  }

  /** Fail-safe: let go of a held button without the paused/ready guards, ignoring errors. */
  releaseHeldPointer() {
    const h = this.heldPointer
    if (!h) return
    this.heldPointer = undefined
    try {
      if (h.via === 'devtools') {
        const bridge = desktopBridge()
        if (bridge && typeof bridge.input === 'function' && this.lease) {
          const release = [{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: h.x, y: h.y, button: h.button, buttons: 0, clickCount: 1 } }]
          Promise.resolve(bridge.input(this.lease, scaledInput(release, this.devtoolsScale()))).catch(noop)
        }
      } else if (this.element) {
        Promise.resolve(this.element.sendInputEvent({ type: 'mouseUp', x: Math.round(h.x * h.scale), y: Math.round(h.y * h.scale), button: h.button, clickCount: 1 })).catch(noop)
      }
    } catch (_) { /* best effort */ }
  }

  ripple(px, py) {
    try {
      const root = this.contentRoot
      const element = this.element
      if (!root || !element) return
      const outer = root.getBoundingClientRect()
      const inner = element.getBoundingClientRect()
      const dot = document.createElement('div')
      dot.className = 'dbb-ripple'
      dot.style.left = `${inner.left - outer.left + px}px`
      dot.style.top = `${inner.top - outer.top + py}px`
      root.appendChild(dot)
      setTimeout(() => dot.remove(), 700)
    } catch (_) { /* cosmetic */ }
  }

  /* ----- the agent's cursor ----- */

  /**
   * Show the agent's pointer travelling to a page point and outline the target. Purely visual: the
   * input is sent separately. Resolves once the pointer has arrived; at once (false) when the
   * cursor is turned off or the tab is not on screen.
   * @param {{x?: number, y?: number, box?: {x: number, y: number, width: number, height: number}, viewport?: {width: number}, center?: boolean}} target - page CSS pixels, or the middle of the page.
   * @param {{kind?: string, label?: string, key?: string, direction?: string, pressed?: boolean, duration?: number, signal?: AbortSignal}} [options]
   */
  pointTo(target, options) { return this.pointer.move(target, options) }
  markCursor(patch) { this.pointer.mark(patch) }
  pulseCursor() { this.pointer.mark({ pressed: false, seq: this.cursor.get().seq + 1 }) }
  settleCursor() { this.pointer.settle() }
  hideCursor() { this.pointer.hide() }

  /** Capture the painted frame as an image; throws NOT_VISIBLE when nothing is painted. */
  async captureFrame() {
    const element = this.requireElement()
    // capturePage forces a frame even when DSH is unfocused or minimized; a window hidden to the
    // system tray paints nothing, where this hangs until the timeout or fails in the compositor.
    let native
    try {
      native = await withTimeout(element.capturePage(), 6_000, 'NOT_VISIBLE', 'the browser frame could not be captured (the DSH window is hidden to the tray); restore DSH, or read the page with browser_snapshot, which works in the background')
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = clip(errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, ''), 200)
      if (document.visibilityState !== 'visible') throw fail('NOT_VISIBLE', `the browser frame could not be captured (${reason}): the DSH window is not on screen (hidden in the tray or minimized), so it paints nothing; ${WINDOW_HIDDEN_HINT}`)
      throw fail('CAPTURE_FAILED', `the browser frame could not be captured: ${reason}`)
    }
    const dataUrl = encodeCapture(native)
    if (!dataUrl) throw fail('CAPTURE_FAILED', 'the capture could not be encoded in this renderer')
    const image = await decodeImage(dataUrl)
    if ((image.naturalWidth || image.width) < 2 || (image.naturalHeight || image.height) < 2) throw fail('NOT_VISIBLE', 'the captured frame is empty (the DSH window is hidden to the tray); restore DSH, or read the page with browser_snapshot, which works in the background')
    if (isTransparentCapture(image)) throw fail('NOT_VISIBLE', 'the browser frame is not painted (the DSH window is hidden to the tray); the agent can still act and read with browser_snapshot; a screenshot needs DSH at least minimized, not hidden')
    return image
  }

  /* ----- view state ----- */

  applyZoom() {
    const element = this.element
    if (!element || !this.ready) return
    const state = this.state
    // A touch device in the mobile viewport ignores zoom; its metrics carry the scale instead.
    const factor = state.emulation ? (this.deviceMetrics() ? 1 : state.fit) : state.zoom
    try {
      if (Math.abs(element.getZoomFactor() - factor) > 0.001) element.setZoomFactor(factor)
    } catch (_) { /* not ready */ }
  }

  setZoom(value) {
    const zoom = Math.max(0.25, Math.min(5, Math.round(Number(value) * 100) / 100 || 1))
    this.store.patch({ zoom })
    this.applyZoom()
    return zoom
  }

  layoutEmulation() {
    const element = this.element
    const host = this.container
    const emulation = this.state.emulation
    if (!element || !host) return
    if (!emulation) {
      element.style.width = ''
      element.style.height = ''
      element.style.marginTop = ''
      if (this.state.fit !== 1) this.store.patch({ fit: 1 })
      this.applyZoom()
      return
    }
    const availableWidth = Math.max(80, host.clientWidth - 24)
    const availableHeight = Math.max(80, host.clientHeight - 24)
    const fit = Math.max(0.1, Math.min(1, availableWidth / emulation.width, availableHeight / emulation.height))
    element.style.width = `${Math.floor(emulation.width * fit)}px`
    element.style.height = `${Math.floor(emulation.height * fit)}px`
    element.style.marginTop = '12px'
    if (Math.abs(fit - this.state.fit) > 0.001) this.store.patch({ fit })
    this.applyZoom()
    if (this.deviceMetrics()) {
      clearTimeout(this.deviceTimer)
      this.deviceTimer = setTimeout(() => { void this.syncDevice() }, 120)
    }
  }

  /** Apply or clear device emulation; returns whether a reload is needed for the user agent. */
  setEmulation(next) {
    const previousAgent = this.userAgent
    if (!next) {
      this.store.patch({ emulation: undefined })
      this.userAgent = undefined
    } else {
      this.store.patch({ emulation: { device: next.device, label: next.label, width: next.width, height: next.height, userAgent: next.userAgent, touch: Boolean(next.touch) } })
      this.userAgent = next.userAgent || undefined
    }
    this.layoutEmulation()
    if (previousAgent === this.userAgent) return false
    const element = this.element
    if (element && this.ready) {
      try {
        if (this.defaultUserAgent === undefined) this.defaultUserAgent = element.getUserAgent()
        element.setUserAgent(this.userAgent || resolveUserAgent(this.defaultUserAgent) || this.defaultUserAgent || '')
      } catch (_) { /* applied on the next guest */ }
    }
    return true
  }

  /** Whether DSH carries the patch's emulation channel at all. */
  emulationPatched() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.emulate === 'function')
  }

  canEmulateEnvironment() {
    return this.emulationPatched() && Boolean(this.lease && this.element && this.ready)
  }

  /**
   * Whether the patch takes mobile device metrics and touch emulation. They came with the early
   * channel, so an older patch, which refuses them, is not asked.
   */
  touchDevicePatched() {
    return this.emulationPatched() && this.earlyPatched()
  }

  /**
   * The emulated touch device as DevTools metrics (patch): its size and the scale that fits it into
   * the panel. Undefined for desktop sizes, without the patch, or when this guest refused them.
   */
  deviceMetrics() {
    const emulation = this.state.emulation
    if (!emulation || !emulation.touch || !this.touchDevicePatched()) return undefined
    if (this.metricsRefused !== undefined && this.metricsRefused === this.lease) return undefined
    return { width: emulation.width, height: emulation.height, scale: Math.max(0.1, Math.min(1, Math.round(this.state.fit * 1000) / 1000)) }
  }

  /** Whether the guest runs as a touch device right now: mobile viewport, coarse pointer, touch events. */
  touchEmulated() {
    const metrics = this.metrics
    return Boolean(metrics && metrics.lease === this.lease && metrics.mobile)
  }

  /** DevTools input points per page CSS pixel: the scale of a touch device fitted into the panel, else 1. */
  devtoolsScale() {
    const metrics = this.metrics
    return metrics && metrics.lease === this.lease ? metrics.scale : 1
  }

  /**
   * Bring the guest's metrics and touch support to the emulated device (patch), without a reload.
   * When the guest refuses, it keeps the zoomed desktop view with the touch shim, and a toast says so.
   */
  async syncDevice() {
    clearTimeout(this.deviceTimer)
    if (!this.canEmulateEnvironment()) return false
    const device = this.deviceMetrics()
    const sent = this.metrics && this.metrics.lease === this.lease ? this.metrics.key : JSON.stringify([null, 0])
    if (sent === JSON.stringify([device || null, this.environment.deviceScaleFactor || 0])) return true
    try {
      await this.sendEnvironment(this.environment, new Set(['scale']))
      return true
    } catch (error) {
      if (device) {
        this.metricsRefused = this.lease
        // back to the plain view that zoom fits; what the guest shows is unknown when that fails too
        await this.sendEnvironment(this.environment, new Set(['scale'])).catch(() => { this.metrics = undefined })
        this.layoutEmulation()
      }
      this.toast(t(device ? 'env.device' : 'env.lost', { reason: errorMessage(error) }), { kind: 'error', ttl: 8000 })
      return false
    }
  }

  async sendEnvironment(env, groups) {
    const device = groups.has('scale') ? this.deviceMetrics() : undefined
    const hints = patchLevel() >= 2 ? { agent: this.deviceMetrics() ? deviceAgent(this.state.emulation) : undefined } : undefined
    const commands = environmentCommands(env, groups, device, this.touchEmulated(), hints)
    if (commands.length === 0) return
    const lease = this.lease
    try {
      await withTimeout(Promise.resolve().then(() => desktopBridge().emulate(lease, commands)), 10_000, 'EMULATION_FAILED', 'DSH did not apply the emulation in time')
    } catch (error) {
      if (error instanceof ClientError) throw error
      const reason = errorMessage(error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').replace(/^desktop browser: /, '')
      throw fail('EMULATION_FAILED', `the browser refused the emulation (${reason})`)
    }
    if (groups.has('scale')) {
      this.metrics = { lease, key: JSON.stringify([device || null, env.deviceScaleFactor || 0]), scale: device ? device.scale : 1, mobile: Boolean(device) }
    }
  }

  /** Whether DSH carries the patch's early-script channel. */
  earlyPatched() {
    const bridge = desktopBridge()
    return Boolean(bridge && typeof bridge.early === 'function')
  }

  /**
   * The patch's early scripts this tab's next documents need: the request hold while request mocks are
   * set, the position hold while a position is emulated, and with a patch of level 2 the socket hold
   * while socket mocks are set or the network is captured, the closed shadow roots, and the opener of
   * a popup tab.
   */
  earlyFeatures() {
    const level = patchLevel()
    const sockets = this.mocks.some(rule => rule.socket) || settings().networkCapture !== 'off'
    return [
      ...(this.pageMocks().some(rule => !rule.socket) ? ['network'] : []),
      ...(this.environment.geolocation ? ['geolocation'] : []),
      ...(level >= 2 && sockets ? ['sockets'] : []),
      ...(level >= 2 ? ['shadow'] : []),
      ...(level >= 2 && this.openerLink && settings().popupLink !== 'off' ? ['opener'] : []),
    ]
  }

  /** Whether the early script `feature` is registered for this guest's next documents. */
  earlyHas(feature) {
    const prefix = `${this.lease}:`
    return typeof this.earlyKey === 'string' && this.earlyKey.startsWith(prefix) && this.earlyKey.slice(prefix.length).split(',').includes(feature)
  }

  /**
   * Keep the patch's early scripts registered for the guest's next documents while they matter (see
   * earlyFeatures). Best effort: without them mocks and the position apply from DOMContentLoaded.
   * Resolves whether they are in place.
   */
  syncEarly() {
    const run = async () => {
      const lease = this.lease
      if (!lease || !this.earlyPatched()) return false
      const features = this.earlyFeatures()
      const key = `${lease}:${features.join(',')}`
      if (this.earlyKey === key) return true
      const registered = typeof this.earlyKey === 'string' && this.earlyKey.startsWith(`${lease}:`)
      if (features.length > 0 || registered) {
        try {
          await withTimeout(Promise.resolve().then(() => desktopBridge().early(lease, features)), 10_000, 'EMULATION_FAILED', 'DSH did not register the early scripts in time')
        } catch (error) {
          console.warn(LOG, 'early scripts failed', error)
          return false
        }
      }
      this.earlyKey = key
      return true
    }
    this.earlyChain = this.earlyChain.then(run, run)
    return this.earlyChain
  }

  /**
   * Make `next` the emulated environment. DevTools settings go out at once when the guest is ready and
   * otherwise when it is; nothing changes when DSH has no emulation channel or the browser refuses.
   */
  async setEnvironment(next) {
    const previous = this.environment
    const changed = environmentChanges(previous, next)
    const devtools = new Set([...changed].filter(group => !PAGE_GROUPS.has(group)))
    if (devtools.size > 0 && [...environmentGroups(next)].some(group => !PAGE_GROUPS.has(group)) && !this.emulationPatched()) {
      throw fail('EMULATION_UNREACHABLE', 'color scheme, media, time zone, locale, pixel ratio, CPU and network emulation need the DSH patch (run "npm run dsh:patch" in the plugin folder with DSH closed); device size, user agent, zoom, touch, geolocation, permissions and the clipboard work without it')
    }
    if (devtools.size > 0 && this.canEmulateEnvironment()) {
      try {
        await this.sendEnvironment(next, devtools)
      } catch (error) {
        await this.sendEnvironment(previous, devtools).catch(noop)
        throw error
      }
      this.environmentLease = this.lease
    }
    this.environment = next
    this.publishEnvironment()
    if (changed.has('geo')) {
      await this.syncGeo()
      await this.syncEarly()
    }
    if (changed.has('perm')) await this.syncPermissions()
  }

  /**
   * On the first document of a new guest: the DevTools part of the environment, the touch device
   * and the early scripts again, before the page loads.
   */
  restoreEnvironment() {
    if (this.environmentLease === this.lease) return undefined
    this.environmentLease = this.lease
    const groups = new Set([...environmentGroups(this.environment)].filter(group => !PAGE_GROUPS.has(group)))
    if (this.deviceMetrics()) groups.add('scale')
    const waits = []
    if (this.earlyPatched() && this.earlyFeatures().length > 0) waits.push(this.syncEarly())
    if (this.canFullNetwork()) waits.push(this.syncNetworkLog())
    if (this.canFullMocks() && this.mocks.some(rule => rule.types)) {
      waits.push(this.syncFetchRules().catch((error) => {
        console.warn(LOG, 'fetch rules failed', error)
        return false
      }))
    }
    const early = waits.length > 1 ? Promise.all(waits) : waits[0]
    if (groups.size === 0 || !this.canEmulateEnvironment()) return early
    const environment = this.sendEnvironment(this.environment, groups).catch((error) => {
      const kept = this.environment.geolocation ? { geolocation: this.environment.geolocation } : {}
      this.environment = kept
      this.publishEnvironment()
      if (this.deviceMetrics()) {
        this.metricsRefused = this.lease
        this.layoutEmulation()
      }
      this.toast(t('env.lost', { reason: errorMessage(error) }), { kind: 'error', ttl: 8000 })
    })
    return early ? Promise.all([environment, early]) : environment
  }

  publishEnvironment() {
    this.store.patch({ environment: Object.keys(this.environment).length > 0 ? { ...this.environment } : undefined })
  }

  /** Tell the current document which position navigator.geolocation reports. */
  async syncGeo() {
    let url = ''
    try { url = this.element ? this.element.getURL() : '' } catch (_) { url = '' }
    if (!this.ready || !isWebUrl(url)) return
    await this.call('geoSet', { geo: this.environment.geolocation || null }, { timeoutMs: 5000 }).catch(noop)
  }

  /** The permission answers and the clipboard the page runtime emulates, as it takes them. */
  permissionState() {
    return { states: { ...(this.environment.permissions || {}) }, ...(typeof this.environment.clipboard === 'string' ? { clipboard: this.environment.clipboard } : {}) }
  }

  /** Tell the current document how its permission requests are answered and what the clipboard holds. */
  async syncPermissions() {
    let url = ''
    try { url = this.element ? this.element.getURL() : '' } catch (_) { url = '' }
    if (!this.ready || !isWebUrl(url)) return
    await this.call('permSet', this.permissionState(), { timeoutMs: 5000 }).catch(noop)
  }

  async clearEnvironment() {
    try {
      await this.setEnvironment({})
    } catch (error) {
      this.toast(errorMessage(error), { kind: 'error', ttl: 6000 })
    }
  }

  find(text, forward, again) {
    const element = this.element
    if (!element || !this.ready) return
    if (!text) {
      this.stopFind()
      return
    }
    try { element.findInPage(text, { forward: forward !== false, findNext: !again }) } catch (_) { /* unsupported */ }
  }

  stopFind() {
    try { if (this.element) this.element.stopFindInPage('clearSelection') } catch (_) { /* ignore */ }
    this.store.patch({ find: undefined })
  }

  openDevTools() {
    const element = this.element
    if (!element || !this.ready) return
    try { element.openDevTools() } catch (_) { /* disabled in packaged builds */ }
    setTimeout(() => {
      let open = false
      try { open = element.isDevToolsOpened() } catch (_) { open = false }
      if (!open) this.toast(t('devtools.unavailable'))
    }, 700)
  }

  /* ----- console ----- */

  onConsole(event) {
    const message = typeof event.message === 'string' ? event.message : ''
    if (message.startsWith('__dshbb:')) {
      const prefix = `__dshbb:${this.nonce}:`
      if (!message.startsWith(prefix)) return
      const rest = message.slice(prefix.length)
      const colon = rest.indexOf(':')
      const type = rest.slice(0, colon)
      let payload
      try { payload = JSON.parse(rest.slice(colon + 1)) } catch (_) { payload = undefined }
      if (type === 'dialog' && payload) this.onDialog(payload)
      else if (type === 'mock' && payload) this.onMockHit(payload.id)
      else if (type === 'net' && payload) this.session.traceEvent('requests', this, traceRequest(payload))
      else if (type === 'key' && payload && payload.action === 'blocked') this.onBlockedKey()
      else if (type === 'flow' && payload && payload.step && typeof payload.doc === 'string') {
        for (const listener of [...this.flowListeners]) {
          try { listener(payload.doc, payload.step) } catch (error) { console.error(LOG, error) }
        }
      }
      else if (type === 'key' && payload && typeof payload.action === 'string') {
        for (const listener of [...this.keyListeners]) {
          try { listener(payload.action) } catch (error) { console.error(LOG, error) }
        }
      } else if (type === 'permission' && payload) this.onPermissionEvent(payload)
      else if (type === 'popup' && payload) this.onPopup(payload)
      else if (type === 'popupGo' && payload) this.onPopupGo(payload)
      else if (type === 'popupPost' && payload) this.onPopupPost(payload)
      else if (type === 'popupClose' && payload) this.onPopupClose(payload)
      else if (type === 'openerPost' && payload) this.onOpenerPost(payload)
      else if (type === 'openerGo' && payload) this.onOpenerGo(payload)
      else if (type === 'closeSelf') this.onCloseSelf()
      return
    }
    this.addConsole(consoleLevel(event.level), message, typeof event.sourceId === 'string' ? event.sourceId : '', Number(event.line) || undefined)
  }

  /**
   * What the page did with an emulated permission, as a console line: a notification it showed, the
   * synthetic camera or microphone it opened, the text it copied (the emulated clipboard keeps it).
   */
  onPermissionEvent(payload) {
    const source = this.state.url || ''
    if (payload.kind === 'notification') {
      this.addConsole('info', `[browser] the page showed a notification: ${JSON.stringify(clip(String(payload.title || ''), 300))}${payload.body ? ` — ${JSON.stringify(clip(String(payload.body), 1000))}` : ''}`, source)
    } else if (payload.kind === 'media') {
      this.addConsole('info', `[browser] the page opened the synthetic ${[payload.video ? 'camera' : '', payload.audio ? 'microphone' : ''].filter(Boolean).join(' and ')} stream`, source)
    } else if (payload.kind === 'clipboard' && typeof payload.text === 'string' && typeof this.environment.clipboard === 'string') {
      this.environment = { ...this.environment, clipboard: clip(payload.text, 10_000) }
      this.publishEnvironment()
      this.addConsole('info', `[browser] the page ${payload.how === 'copy' ? 'copied' : 'wrote'} ${[...payload.text].length} character(s) to the clipboard: ${JSON.stringify(clip(payload.text, 1000))}`, source)
    } else if (payload.kind === 'denied' && typeof payload.what === 'string') {
      this.addConsole('info', `[browser] the page asked for ${clip(payload.what, 40)}, and the emulated answer was ${payload.state === 'prompt' ? 'dismissed' : 'denied'}`, source)
    }
  }

  get console() { return this.consoleLog.entries }

  addConsole(level, message, source, line) {
    if (this.disposed) return
    this.session.traceEvent('console', this, { level, text: clip(message, 2000), source: clip(source, 500), line })
    this.consoleLog.append(level, message, source, line)
  }

  clearConsole() { this.consoleLog.clear() }

  onDialog(entry) {
    const type = ['alert', 'confirm', 'prompt'].includes(entry.type) ? entry.type : 'dialog'
    const answer = entry.accepted ? t('dialog.accepted') : t('dialog.dismissed')
    const text = t('dialog.notice', { type, message: clip(String(entry.message || ''), 160), answer })
    const action = type !== 'alert' && !this.state.dialogsAlways
      ? { label: t('dialog.acceptAlways'), run: () => { void this.acceptDialogsAlways() } }
      : undefined
    this.toast(text, { action, ttl: 8000 })
    this.session.traceEvent('dialogs', this, { type, message: clip(String(entry.message || ''), 500), accepted: entry.accepted === true })
  }

  /** Tell the current document whether to report its requests to the trace. */
  syncTrace() {
    let url = ''
    try { url = this.element ? this.element.getURL() : '' } catch (_) { url = '' }
    if (!this.ready || !isWebUrl(url)) return
    this.call('traceSet', { on: Boolean(this.session.trace) }, { timeoutMs: 5000 }).catch(noop)
  }

  onMockHit(id) {
    const rule = this.mocks.find(item => item.id === id)
    if (!rule) return
    rule.hits += 1
    if (Number.isFinite(rule.left)) rule.left = Math.max(0, rule.left - 1)
    this.store.patch({ mockHits: this.state.mockHits + 1 })
  }

  /**
   * Push the tab's mocks into the current document; later documents get them at runtime install,
   * and with the patch their first requests wait for them. Rules with types go to the patch's fetch
   * channel, which answers in the browser itself.
   */
  async syncMocks() {
    this.store.patch({ mocks: this.mocks.length, ...(this.mocks.length ? {} : { mockHits: 0 }) })
    await this.syncEarly()
    await this.syncFetchRules()
    let url = ''
    try { url = this.element ? this.element.getURL() : '' } catch (_) { url = '' }
    if (!this.ready || !isWebUrl(url)) return
    await this.call('mockSet', { rules: this.pageMocks().map(mockPayload) }, { timeoutMs: 5000 })
  }

  async clearMocks() {
    this.mocks = []
    try {
      await this.syncMocks()
    } catch (error) {
      this.toast(t('failed', { message: errorMessage(error) }), { kind: 'error' })
    }
  }

  async acceptDialogsAlways() {
    this.store.patch({ dialogsAlways: true })
    try {
      await this.call('dialog', { mode: 'always', accept: true })
    } catch (error) {
      this.toast(t('failed', { message: errorMessage(error) }), { kind: 'error' })
    }
  }

  /* ----- user interface helpers ----- */

  toast(text, options = {}) {
    if (this.disposed) return 0
    this.toastSeq += 1
    const id = this.toastSeq
    const item = { id, text: clip(text, 400), kind: options.kind || 'info', action: options.action }
    const list = this.toasts.get()
    if (list.length === 4) {
      clearTimeout(this.toastTimers.get(list[0].id))
      this.toastTimers.delete(list[0].id)
    }
    this.toastTimers.set(id, setTimeout(() => this.dismissToast(id), options.ttl || 4500))
    this.toasts.set([...list.slice(-3), item])
    return id
  }

  dismissToast(id) {
    if (!this.toastTimers.has(id)) return
    clearTimeout(this.toastTimers.get(id))
    this.toastTimers.delete(id)
    this.toasts.set(list => list.filter(item => item.id !== id))
  }

  /* ----- the agent at work ----- */

  /**
   * One agent command on this tab. The tab stays the agent's after it — locked, with the cursor
   * shown — until the turn ends, the user takes control, or no command comes for a while.
   * @param {string} label - what the agent is doing ("clicks «Save»").
   * @param {string} [done] - the same in the past tense, shown between commands.
   * @param {string} [commandId] - stopped when the user takes control.
   * @returns {() => void} call when the command is over.
   */
  beginActivity(label, done, commandId) {
    const token = commandId || Symbol('activity')
    clearTimeout(this.turnTimer)
    const activity = { label, token }
    this.agentCommands.set(token, activity)
    const turn = this.state.turn
    this.store.patch({
      activity,
      turn: { since: turn?.since ?? Date.now(), last: turn?.last || '', unlocked: turn?.unlocked ?? false },
    })
    return () => {
      // Concurrent reads can complete out of order. Do not report the tab
      // as idle, or resurrect a turn the user already took over.
      if (this.agentCommands.get(token) !== activity) return
      this.agentCommands.delete(token)
      const pending = [...this.agentCommands.values()].at(-1)
      this.store.patch({
        activity: pending,
        turn: this.state.turn && { ...this.state.turn, last: done || label },
      })
      if (pending) return
      this.settleCursor()
      this.armTurnFallback()
      // without the lock nothing keeps the user's keys out of the page between commands
      if (!this.userLocked()) this.returnFocus()
    }
  }

  /** Keep the tab the agent's (browser_lock), without a running command. */
  touchTurn(patch = {}) {
    const turn = this.state.turn
    this.store.patch({ turn: { since: turn ? turn.since : Date.now(), last: turn ? turn.last : '', unlocked: turn ? turn.unlocked : false, ...patch } })
    if (!this.state.activity) this.armTurnFallback()
  }

  armTurnFallback() {
    clearTimeout(this.turnTimer)
    this.turnTimer = undefined
    if (this.disposed || !this.state.turn) return
    this.turnTimer = setTimeout(() => {
      this.turnTimer = undefined
      if (!this.state.activity) this.endAgentTurn()
    }, transport.turnEvents ? TURN_FALLBACK_MS : TURN_FALLBACK_LEGACY_MS)
  }

  /** The agent's turn is over: release the lock, let go of any held drag, hide the cursor and give the keyboard back. */
  endAgentTurn() {
    clearTimeout(this.turnTimer)
    this.turnTimer = undefined
    this.releaseHeldPointer()
    const state = this.state
    this.agentCommands.clear()
    if (state.turn || state.locked || state.activity) this.store.patch({ turn: undefined, locked: undefined, activity: undefined })
    this.hideCursor()
    this.returnFocus()
    void this.emulateFocus(false)
  }

  /** The user takes the tab: the agent is paused here and its running command stops. */
  takeControl() {
    const ids = [...this.agentCommands.keys()]
    this.store.patch({ paused: true, locked: undefined })
    this.endAgentTurn()
    for (const id of ids) {
      const running = transport.running.get(id)
      if (running) running.abort(fail('USER_PAUSED', USER_PAUSED_MESSAGE))
    }
  }

  /** Give the tab back to the agent. */
  resumeAgent() {
    if (this.state.paused) this.store.patch({ paused: false })
  }

  /** The user works in the tab next to the agent: the lock lifts for the rest of this turn, the agent keeps going. */
  shareControl() {
    this.store.patch({ locked: undefined })
    this.touchTurn({ unlocked: true })
  }

  /** Whether the user's input is held off the page right now. */
  userLocked() {
    const state = this.state
    if (state.paused || state.takeover) return false
    if (state.locked) return true
    return Boolean(state.turn && !state.turn.unlocked && settings().autoLock)
  }

  /** Hand the tab to the user and wait for Done / Cancel. */
  requestUser(message, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const finish = (outcome) => {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        if (this.state.takeover && this.state.takeover.resolve === done) this.store.patch({ takeover: undefined })
        resolve(outcome)
      }
      const done = outcome => finish(outcome)
      const onAbort = () => {
        clearTimeout(timer)
        if (this.state.takeover && this.state.takeover.resolve === done) this.store.patch({ takeover: undefined })
        reject(abortReason(signal))
      }
      const timer = setTimeout(() => finish('timeout'), timeoutMs)
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const previous = this.state.takeover
      if (previous && previous.resolve) previous.resolve('superseded')
      // The step is the user's: a captcha must see their real focus and pointer, not the agent's
      // emulated focus; the agent's next command turns the emulation on again.
      this.releaseHeldPointer()
      this.hideCursor()
      void this.emulateFocus(false)
      this.store.patch({ takeover: { message: clip(message, 500), resolve: done }, locked: undefined })
    })
  }

  summary() {
    const state = this.state
    return {
      tabId: this.handle,
      url: state.url,
      title: state.title,
      loading: state.loading,
      visible: this.visible,
      active: this.session.activeTab() === this,
      ...(this.profile ? { profile: this.profile } : {}),
      ...(this.openerLink && !this.openerLink.tab.disposed ? { openedBy: this.openerLink.tab.handle } : {}),
      ...(state.proxyChoice ? { proxy: proxyChoiceText(state.proxyChoice) } : {}),
    }
  }

  /** Put the tabs of this tab's cookie jar back on the proxy of the settings. */
  async restoreProxy() {
    const key = this.storageKeyInUse
    if (!key) return
    try {
      await forgetProxyChoice(key)
    } catch (error) {
      this.toast(t('proxy.agent.restoreFailed', { reason: errorMessage(error) }), { kind: 'error', ttl: 8000 })
    }
  }
}

/** What the page runtime needs of a mock rule; `left` is the remaining count of a limited rule. */
function mockPayload(rule) {
  return {
    id: rule.id,
    url: rule.url,
    method: rule.method,
    status: rule.status,
    body: rule.body,
    contentType: rule.contentType,
    headers: rule.headers,
    delayMs: rule.delayMs,
    block: rule.block === true,
    ...(rule.socket ? { socket: rule.socket } : {}),
    ...(Number.isFinite(rule.left) ? { left: rule.left } : {}),
  }
}

/** What the patch's fetch channel takes of a mock rule with types (exactly the fields it checks). */
function fetchPayload(rule) {
  return {
    id: rule.id,
    url: rule.url,
    types: [...rule.types],
    ...(rule.method ? { method: rule.method } : {}),
    ...(rule.block ? { block: true } : {
      status: rule.status || 200,
      body: String(rule.body ?? ''),
      ...(rule.base64 ? { base64: true } : {}),
      ...(rule.contentType ? { contentType: rule.contentType } : {}),
      ...(Array.isArray(rule.headers) && rule.headers.length ? { headers: rule.headers.map(header => ({ name: header.name, value: header.value })) } : {}),
    }),
    ...(rule.delayMs ? { delayMs: rule.delayMs } : {}),
    ...(Number.isFinite(rule.left) ? { left: rule.left } : {}),
  }
}

/** A named profile from tab params or the saved tab: letters, digits, - and _, lowercased; '' otherwise. */
function profileName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value.toLowerCase() : ''
}
