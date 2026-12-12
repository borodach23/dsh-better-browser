  /* ---------------- popups ---------------- */

  const POPUP_MESSAGE = 262144
  const popupRecords = new Map()
  let popupSeq = 0
  let fakeOpener
  let openerUrl = ''
  let openerClosed = false

  const originOfUrl = (url) => {
    try { return new URL(url).origin } catch (_) { return '' }
  }
  const crossOrigin = () => new DOMException(`Blocked a frame with origin "${location.origin}" from accessing a cross-origin frame.`, 'SecurityError')

  /** A message as the relay carries it, its JSON text: what JSON cannot hold is refused like what a browser cannot clone. */
  function relayed(message) {
    let text
    try { text = JSON.stringify(message === undefined ? null : message) } catch (_) { text = undefined }
    if (typeof text !== 'string') throw new DOMException('Failed to execute \'postMessage\': the message could not be cloned; between a page and its popup tab the browser plugin carries what JSON holds.', 'DataCloneError')
    if (text.length > POPUP_MESSAGE) throw new DOMException(`Failed to execute 'postMessage': the message is over ${POPUP_MESSAGE / 1024} KB, more than the browser plugin carries between a page and its popup tab.`, 'DataCloneError')
    return text
  }

  /** The targetOrigin of postMessage: "*", "/" (the sender's own origin) or an origin. */
  function targetOriginOf(value) {
    const raw = value !== null && typeof value === 'object' ? value.targetOrigin : value
    if (raw === undefined) return '/'
    const text = String(raw)
    if (text === '*' || text === '/') return text
    const origin = originOfUrl(text)
    if (!origin || origin === 'null') throw new DOMException(`Failed to execute 'postMessage' on 'Window': Invalid target origin '${clip(text, 200)}' in a call to 'postMessage'.`, 'SyntaxError')
    return origin
  }

  /** Fire a relayed message at this page, from the window it came from. */
  function deliverMessage(data, origin, source) {
    let value = null
    try { value = JSON.parse(String(data)) } catch (_) { value = null }
    const event = new MessageEvent('message', { data: value, origin: String(origin || '') })
    // MessageEvent takes only a real window as its source
    if (source) Object.defineProperty(event, 'source', { value: source })
    window.dispatchEvent(event)
  }

  /** A location of another window: readable only on the page's own origin, and setting it navigates that window. */
  function remoteLocation(current, go, reload) {
    const read = (part) => {
      const url = current()
      if (url !== 'about:blank' && originOfUrl(url) !== location.origin) throw crossOrigin()
      return part === 'href' ? url : new URL(url)[part]
    }
    const place = {}
    for (const part of ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
      Object.defineProperty(place, part, { enumerable: true, get: () => read(part), ...(part === 'href' ? { set: go } : {}) })
    }
    Object.defineProperties(place, {
      assign: { value: go },
      replace: { value: go },
      reload: { value: () => { read('href'); if (reload) reload() } },
      toString: { value: () => read('href') },
    })
    return Object.freeze(place)
  }

  /** The address another window is sent to, resolved the way a browser does: against this page. */
  function remoteHref(value) {
    try {
      return new URL(String(value), document.baseURI || location.href).href
    } catch (_) {
      throw new DOMException(`Failed to set the 'href' property on 'Location': '${clip(String(value), 200)}' is not a valid URL.`, 'SyntaxError')
    }
  }

  /** What window.open gives the page for a popup tab: the parts of a window a page may use across origins. */
  function popupHandle(record) {
    const go = (value) => {
      const href = remoteHref(value)
      if (!record.closed) report('popupGo', { id: record.id, url: href })
    }
    const place = remoteLocation(() => record.url, go)
    const handle = {}
    const self = { get: () => handle }
    Object.defineProperties(handle, {
      closed: { enumerable: true, get: () => record.closed },
      name: { enumerable: true, get: () => record.name },
      location: { enumerable: true, get: () => place, set: go },
      opener: { enumerable: true, get: () => window },
      window: self,
      self,
      frames: self,
      top: self,
      parent: self,
      length: { get: () => 0 },
      close: { value: () => { if (!record.closed) report('popupClose', { id: record.id }) } },
      focus: { value: () => {} },
      blur: { value: () => {} },
      postMessage: {
        value: (message, targetOrigin) => {
          const target = targetOriginOf(targetOrigin)
          const data = relayed(message)
          if (!record.closed) report('popupPost', { id: record.id, data, target })
        },
      },
    })
    return Object.freeze(handle)
  }

  /**
   * In DSH window.open gives the page null and opens the address in a new tab. Give the page a handle
   * to that tab instead, the way a browser gives one to the window it opened: the plugin links them.
   */
  function installPopups() {
    const nativeOpen = window.open
    if (typeof nativeOpen !== 'function') return
    function open(url, target, features) {
      const activation = navigator.userActivation
      const active = !activation || activation.isActive
      const result = nativeOpen.apply(this, arguments)
      if (result || !active || popupRecords.size >= 20) return result
      const name = target === undefined || target === null ? '' : String(target)
      if (/^_(?:self|parent|top)$/i.test(name)) return result
      if (/(?:^|[\s,])no(?:opener|referrer)(?:\s*=\s*(?:1|yes|true))?\s*(?:,|$)/i.test(String(features || ''))) return result
      let href = 'about:blank'
      if (url !== undefined && url !== null && String(url) !== '') {
        try { href = new URL(String(url), document.baseURI || location.href).href } catch (_) { return result }
      }
      if (href !== 'about:blank' && !/^https?:/i.test(href)) return result
      popupSeq += 1
      const record = { id: `p${popupSeq}`, url: href, name: name === '_blank' ? '' : clip(name, 200), closed: false }
      record.handle = popupHandle(record)
      popupRecords.set(record.id, record)
      report('popup', { id: record.id, url: href })
      return record.handle
    }
    try {
      Object.defineProperty(window, 'open', { value: open, writable: true, configurable: true, enumerable: true })
    } catch (_) {
      window.open = open
    }
  }

  /** In a tab a page opened with window.open: window.opener stands for that page, and window.close() closes the tab. */
  function installOpener(options) {
    if (fakeOpener) return
    if (typeof options.url === 'string') openerUrl = options.url
    // the patch's early stand-in, which held what the page posted before the runtime came
    let early
    try { early = window.__dshEarlyOpener } catch (_) { early = undefined }
    let present = null
    try { present = window.opener } catch (_) { present = null }
    if (present && !early) return
    const go = (value) => {
      const href = remoteHref(value)
      if (!openerClosed) report('openerGo', { url: href })
    }
    const place = remoteLocation(() => openerUrl || 'about:blank', go, () => { if (!openerClosed) report('openerGo', { reload: true }) })
    const opener = {}
    const self = { get: () => opener }
    Object.defineProperties(opener, {
      closed: { enumerable: true, get: () => openerClosed },
      location: { enumerable: true, get: () => place, set: go },
      opener: { get: () => null },
      window: self,
      self,
      frames: self,
      top: self,
      parent: self,
      length: { get: () => 0 },
      close: { value: () => {} },
      focus: { value: () => {} },
      blur: { value: () => {} },
      postMessage: {
        value: (message, targetOrigin) => {
          const target = targetOriginOf(targetOrigin)
          const data = relayed(message)
          if (!openerClosed) report('openerPost', { data, target })
        },
      },
    })
    fakeOpener = Object.freeze(opener)
    try {
      Object.defineProperty(window, 'opener', { configurable: true, enumerable: true, get: () => fakeOpener, set: () => {} })
      Object.defineProperty(window, 'close', { configurable: true, writable: true, enumerable: true, value: function close() { report('closeSelf', {}) } })
    } catch (_) { /* the page made them its own */ }
    let taken
    try { taken = early ? early.take(fakeOpener) : undefined } catch (_) { taken = undefined }
    for (const item of (taken && Array.isArray(taken.messages) && taken.messages) || []) {
      try { fakeOpener.postMessage(item.message, item.options) } catch (_) { /* a target origin the page got wrong */ }
    }
    if (taken && taken.close === true) report('closeSelf', {})
  }

  /** The address of a popup tab, or that it closed, as the plugin saw it. */
  function popupState(options) {
    const record = popupRecords.get(String(options.id))
    if (!record) return { known: false }
    if (typeof options.url === 'string' && options.url !== '') record.url = clip(options.url, 4000)
    if (options.closed === true) record.closed = true
    return { known: true }
  }

  function popupMessage(options) {
    const record = popupRecords.get(String(options.id))
    deliverMessage(options.data, options.origin, record ? record.handle : null)
    return { delivered: true }
  }

  /** The page that opened this tab: its address, or that it closed; `install` when the link came after the runtime. */
  function openerState(options) {
    if (options.install === true) installOpener({ url: options.url })
    if (typeof options.url === 'string') openerUrl = clip(options.url, 4000)
    if (options.closed === true) openerClosed = true
    return { opener: Boolean(fakeOpener) }
  }

  function openerMessage(options) {
    deliverMessage(options.data, options.origin, fakeOpener || null)
    return { delivered: true }
  }
