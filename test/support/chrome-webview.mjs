/**
 * An Electron <webview> stand-in backed by a real headless Chrome page (puppeteer-core), so the
 * page runtime, the generated scripts and trusted input run against a real engine.
 * Only used by the end-to-end test; skipped when Chrome or puppeteer-core is not installed.
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { FakeElement } from './client-env.mjs'

/** Locate puppeteer-core: DBB_PUPPETEER, the project, or a global npm install. */
export function loadPuppeteer() {
  const appData = process.env.APPDATA || ''
  const candidates = [
    process.env.DBB_PUPPETEER,
    join(process.cwd(), 'node_modules', 'puppeteer-core'),
    join(appData, 'npm', 'node_modules', 'puppeteer-core'),
    join(appData, 'npm', 'node_modules', '@modelcontextprotocol', 'server-puppeteer', 'node_modules', 'puppeteer-core'),
    '/usr/local/lib/node_modules/puppeteer-core',
    '/usr/lib/node_modules/puppeteer-core',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (!existsSync(join(candidate, 'package.json'))) continue
    try {
      return createRequire(join(candidate, 'package.json'))(candidate)
    } catch {
      // try the next one
    }
  }
  return undefined
}

const contexts = new WeakMap()

/**
 * A DSH partition is a cookie jar of its own: one browser context per partition of a client, with
 * downloads denied like in the default context, so nothing lands in the real Downloads folder.
 */
async function partitionContext(browser, env, partition) {
  if (!partition) return browser.defaultBrowserContext()
  let byName = contexts.get(env)
  if (!byName) contexts.set(env, byName = new Map())
  if (!byName.has(partition)) {
    byName.set(partition, (async () => {
      const context = await browser.createBrowserContext()
      if (typeof context.id !== 'string') throw new Error('this puppeteer-core does not expose the browser context id')
      const control = await browser.target().createCDPSession()
      try {
        await control.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: context.id })
      } finally {
        await control.detach().catch(() => {})
      }
      return context
    })())
  }
  return await byName.get(partition)
}

/** Locate a Chromium-based browser: DBB_CHROME or common install paths. */
export function findChrome() {
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const candidates = [
    process.env.DBB_CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    join(home, '.cache', 'puppeteer'),
  ].filter(Boolean)
  return candidates.find(path => existsSync(path) && !path.endsWith('puppeteer'))
}

const MODIFIER_BITS = { alt: 1, control: 2, meta: 4, shift: 8 }
const BUTTON_BITS = { left: 1, right: 2, middle: 4 }
const SPECIAL_KEYS = {
  Enter: ['Enter', 'Enter', 13], Tab: ['Tab', 'Tab', 9], Space: [' ', 'Space', 32], Backspace: ['Backspace', 'Backspace', 8],
  Delete: ['Delete', 'Delete', 46], Escape: ['Escape', 'Escape', 27], Insert: ['Insert', 'Insert', 45],
  Up: ['ArrowUp', 'ArrowUp', 38], Down: ['ArrowDown', 'ArrowDown', 40], Left: ['ArrowLeft', 'ArrowLeft', 37], Right: ['ArrowRight', 'ArrowRight', 39],
  Home: ['Home', 'Home', 36], End: ['End', 'End', 35], PageUp: ['PageUp', 'PageUp', 33], PageDown: ['PageDown', 'PageDown', 34],
}
const NET_ERRORS = { ERR_ABORTED: -3, ERR_CONNECTION_REFUSED: -102, ERR_NAME_NOT_RESOLVED: -105, ERR_CONNECTION_RESET: -101, ERR_TIMED_OUT: -7, ERR_CONNECTION_CLOSED: -100 }
const CONSOLE_LEVELS = { debug: 0, log: 1, info: 1, warn: 2, warning: 2, error: 3 }

function modifierBits(list) {
  return (Array.isArray(list) ? list : []).reduce((bits, name) => bits | (MODIFIER_BITS[String(name).toLowerCase()] || 0), 0)
}

function keyInfo(electronKey, modifiers) {
  if (SPECIAL_KEYS[electronKey]) {
    const [key, code, vk] = SPECIAL_KEYS[electronKey]
    return { key, code, windowsVirtualKeyCode: vk }
  }
  if (/^F\d{1,2}$/.test(electronKey)) return { key: electronKey, code: electronKey, windowsVirtualKeyCode: 111 + Number(electronKey.slice(1)) }
  const char = String(electronKey)
  if (/^[A-Za-z]$/.test(char)) {
    const shift = (modifiers || []).map(name => String(name).toLowerCase()).includes('shift')
    return { key: shift ? char.toUpperCase() : char.toLowerCase(), code: `Key${char.toUpperCase()}`, windowsVirtualKeyCode: char.toUpperCase().charCodeAt(0) }
  }
  if (/^\d$/.test(char)) return { key: char, code: `Digit${char}`, windowsVirtualKeyCode: char.charCodeAt(0) }
  return { key: char, code: '', windowsVirtualKeyCode: char.toUpperCase().charCodeAt(0) }
}

export class ChromeWebview extends FakeElement {
  constructor(env, browser) {
    super('webview', env)
    this.browser = browser
    this.url = 'about:blank'
    this.title = ''
    this.loading = false
    this.navigation = 0
    this.index = 0
    this.count = 1
    this.zoom = 1
    this.closed = false
    this.started = this.init()
  }

  fire(name, props = {}) {
    if (this.closed) return
    const event = new Event(name)
    Object.assign(event, props)
    this.dispatchEvent(event)
  }

  async init() {
    // BrowserTab sets the partition right after creating the element
    await Promise.resolve()
    const page = await (await partitionContext(this.browser, this.env, this.getAttribute('partition'))).newPage()
    this.page = page
    await page.setViewport({ width: 1280, height: 800 })
    // DSH denies every window.open of a guest (the page gets null) and opens http(s) ones as tabs;
    // no window opens for those here either, or its first script would see a real opener
    await page.exposeFunction('__dbbWindowOpen', (url) => {
      const handler = this.env.openHandlers.get(this.getAttribute('name'))
      if (handler && !this.closed) handler(url)
    })
    await page.evaluateOnNewDocument(() => {
      const open = window.open
      window.open = function (url) {
        let href = ''
        try { href = url === undefined || url === '' ? '' : new URL(String(url), document.baseURI).href } catch { href = '' }
        if (/^https?:/.test(href)) {
          window.__dbbWindowOpen(href)
          return null
        }
        const popup = open.apply(this, arguments)
        return popup && popup !== window ? null : popup
      }
    })
    this.cdp = await page.createCDPSession()
    this.userAgent = await this.browser.userAgent()
    await this.cdp.send('Page.enable')
    this.mainFrameId = (await this.cdp.send('Page.getFrameTree')).frameTree.frame.id
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        this.navigation++
        this.loading = true
        this.fire('did-start-loading')
        this.fire('did-start-navigation', { isMainFrame: true, isInPlace: false, url: request.url() })
      }
    })
    this.cdp.on('Page.frameNavigated', async ({ frame }) => {
      if (frame.parentId) return
      this.mainFrameId = frame.id
      this.url = frame.url + (frame.urlFragment || '')
      await this.syncHistory()
      this.fire('did-navigate', { url: this.url })
    })
    this.cdp.on('Page.navigatedWithinDocument', async ({ frameId, url }) => {
      if (frameId !== this.mainFrameId) return
      this.url = url
      await this.syncHistory()
      this.fire('did-navigate-in-page', { isMainFrame: true, url })
    })
    page.on('requestfailed', (request) => {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return
      // Electron ends an aborted navigation (a link that became a download) with did-stop-loading only.
      if (!/ERR_ABORTED/.test(request.failure()?.errorText || '')) return
      this.loading = false
      this.fire('did-stop-loading')
    })
    page.on('domcontentloaded', () => this.fire('dom-ready'))
    page.on('load', async () => {
      // The frameNavigated handler can still be awaiting its CDP reply when load
      // fires. Electron exposes both the title and the history synchronously here.
      const navigation = this.navigation
      await Promise.all([this.syncHistory(), this.syncTitle()])
      if (this.closed || navigation !== this.navigation) return
      this.loading = false
      this.fire('did-stop-loading')
    })
    page.on('console', (message) => {
      const location = message.location() || {}
      this.fire('console-message', { message: message.text(), level: CONSOLE_LEVELS[message.type()] ?? 1, sourceId: location.url || '', line: location.lineNumber })
    })
    page.on('dialog', dialog => dialog.dismiss().catch(() => {}))
    this.browser.on('targetcreated', async (target) => {
      if (this.closed || target.opener() !== page.target()) return
      const url = target.url()
      try { (await target.page())?.close() } catch { /* already gone */ }
      const handler = this.env.openHandlers.get(this.getAttribute('name'))
      if (handler && /^https?:/.test(url)) handler(url)
    })
  }

  onConnected() {
    this.url = this.getAttribute('src') || 'about:blank'
    this.started.then(() => this.fire('dom-ready'))
  }

  remove() {
    super.remove()
    this.closed = true
    this.started.then(() => this.page.close()).catch(() => {})
  }

  /** Electron's getTitle() is synchronous and already current when loadURL resolves. */
  async syncTitle() {
    const navigation = this.navigation
    let title = this.title
    try { title = await this.page.title() } catch { /* navigating */ }
    if (this.closed || navigation !== this.navigation || title === this.title) return
    this.title = title
    this.fire('page-title-updated', { title })
  }

  async loadURL(url) {
    await this.started
    try {
      await this.page.goto(url, { waitUntil: 'load', timeout: 15_000 })
      await Promise.all([this.syncHistory(), this.syncTitle()])
    } catch (error) {
      const name = /net::(ERR_[A-Z_]+)/.exec(String(error.message))?.[1] || 'ERR_FAILED'
      const code = NET_ERRORS[name] ?? -2
      this.loading = false
      this.fire('did-fail-load', { isMainFrame: true, errorCode: code, errorDescription: name, validatedURL: url })
      this.fire('did-stop-loading')
      const failure = new Error(`${name} (${code}) loading '${url}'`)
      failure.errno = code
      throw failure
    }
  }

  getURL() { return this.url }
  getTitle() { return this.title }
  isLoading() { return this.loading }
  canGoBack() { return this.index > 0 }
  canGoForward() { return this.index < this.count - 1 }

  /** Electron answers history questions synchronously; keep a copy current before each event. */
  async syncHistory() {
    const navigation = this.navigation
    try {
      const { currentIndex, entries } = await this.cdp.send('Page.getNavigationHistory')
      if (this.closed || navigation !== this.navigation) return
      this.index = currentIndex
      this.count = entries.length
    } catch { /* the page is closing */ }
  }

  clearHistory() {
    this.index = 0
    this.count = 1
    this.cdp.send('Page.resetNavigationHistory').catch(() => {})
  }

  async step(delta) {
    const { currentIndex, entries } = await this.cdp.send('Page.getNavigationHistory')
    const entry = entries[currentIndex + delta]
    if (entry) await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id })
  }

  goBack() { this.step(-1).catch(() => {}) }
  goForward() { this.step(1).catch(() => {}) }
  reload() { this.cdp.send('Page.reload', {}).catch(() => {}) }
  reloadIgnoringCache() { this.cdp.send('Page.reload', { ignoreCache: true }).catch(() => {}) }
  stop() { this.cdp.send('Page.stopLoading').catch(() => {}) }

  async executeJavaScript(code) {
    await this.started
    return await this.page.evaluate(code)
  }

  async sendInputEvent(event) {
    await this.started
    await this.page.bringToFront()
    const modifiers = modifierBits(event.modifiers)
    const x = Number(event.x) || 0
    const y = Number(event.y) || 0
    switch (event.type) {
      case 'mouseMove': {
        const held = (event.modifiers || []).includes('leftButtonDown')
        return await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers, button: held ? 'left' : 'none', buttons: held ? 1 : 0 })
      }
      case 'mouseDown':
        return await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, modifiers, button: event.button || 'left', buttons: BUTTON_BITS[event.button || 'left'], clickCount: event.clickCount || 1 })
      case 'mouseUp':
        return await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, modifiers, button: event.button || 'left', buttons: 0, clickCount: event.clickCount || 1 })
      case 'mouseWheel':
        return await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, modifiers, deltaX: -(Number(event.deltaX) || 0), deltaY: -(Number(event.deltaY) || 0) })
      case 'keyDown':
        return await this.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers, ...keyInfo(event.keyCode, event.modifiers) })
      case 'char':
        return await this.cdp.send('Input.dispatchKeyEvent', { type: 'char', modifiers, text: event.keyCode, unmodifiedText: event.keyCode })
      case 'keyUp':
        return await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, ...keyInfo(event.keyCode, event.modifiers) })
      default:
        throw new Error(`unsupported input event ${event.type}`)
    }
  }

  async insertText(text) {
    await this.started
    await this.page.bringToFront()
    await this.cdp.send('Input.insertText', { text })
  }

  getZoomFactor() { return this.zoom }
  setZoomFactor(value) { this.zoom = value }
  getUserAgent() { return this.userAgent }
  // Like webContents.setUserAgent the same agent again does nothing: here it is a DevTools override,
  // and a later one takes back the navigator.platform the patch sets for an emulated device.
  setUserAgent(value) {
    if (value === this.userAgent) return
    this.userAgent = value
    this.page.setUserAgent(value).catch(() => {})
  }
  findInPage() { return 1 }
  stopFindInPage() {}
  openDevTools() {}
  isDevToolsOpened() { return false }

  async capturePage() {
    await this.started
    const base64 = await this.page.screenshot({ encoding: 'base64' })
    return { toDataURL: () => `data:image/png;base64,${base64}` }
  }

  async printToPDF(options = {}) {
    await this.started
    return new Uint8Array(await this.page.pdf({ landscape: options.landscape === true, printBackground: options.printBackground !== false }))
  }
}
