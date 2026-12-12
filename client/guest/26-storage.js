  /* ---------------- storage ---------------- */

  async function clearStorage() {
    const cleared = []
    try { localStorage.clear(); cleared.push('localStorage') } catch (_) { /* blocked */ }
    try { sessionStorage.clear(); cleared.push('sessionStorage') } catch (_) { /* blocked */ }
    try {
      const names = document.cookie.split(';').map(part => part.split('=')[0].trim()).filter(Boolean)
      const host = location.hostname
      const domains = ['', host, `.${host}`, `.${host.split('.').slice(-2).join('.')}`]
      for (const name of names) {
        for (const domain of domains) {
          document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domain ? `; domain=${domain}` : ''}`
        }
      }
      if (names.length) cleared.push(`${names.length} cookie(s)`)
    } catch (_) { /* blocked */ }
    try {
      if (indexedDB && typeof indexedDB.databases === 'function') {
        const dbs = await indexedDB.databases()
        await Promise.all(dbs.map(db => new Promise((resolveDb) => { const request = indexedDB.deleteDatabase(db.name); request.onsuccess = request.onerror = request.onblocked = () => resolveDb() })))
        if (dbs.length) cleared.push('IndexedDB')
      }
    } catch (_) { /* blocked */ }
    try {
      if (window.caches) {
        const keys = await caches.keys()
        await Promise.all(keys.map(key => caches.delete(key)))
        if (keys.length) cleared.push('Cache Storage')
      }
    } catch (_) { /* blocked */ }
    try {
      if (navigator.serviceWorker) {
        const registrations = await navigator.serviceWorker.getRegistrations()
        await Promise.all(registrations.map(registration => registration.unregister()))
        if (registrations.length) cleared.push('service workers')
      }
    } catch (_) { /* blocked */ }
    return { origin: location.origin, cleared, note: 'HttpOnly cookies cannot be removed from the page; use action "reset" for a fresh session' }
  }

  const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,200}$/
  const STORAGE_AREAS = ['cookies', 'localStorage', 'sessionStorage']

  function readCookies() {
    let raw
    try { raw = document.cookie } catch (_) { throw coded('STORAGE_BLOCKED', 'this page has no cookies (its origin is opaque)') }
    const out = []
    for (const part of String(raw || '').split(';')) {
      const at = part.indexOf('=')
      const name = (at < 0 ? part : part.slice(0, at)).trim()
      if (name) out.push({ name, value: at < 0 ? '' : part.slice(at + 1).trim() })
    }
    return out
  }

  function storageArea(area) {
    try {
      const store = area === 'localStorage' ? window.localStorage : window.sessionStorage
      if (!store) throw new Error('missing')
      return store
    } catch (_) {
      throw coded('STORAGE_BLOCKED', `${area} is not available on this page`)
    }
  }

  function readArea(area) {
    if (area === 'cookies') return readCookies()
    const store = storageArea(area)
    const out = []
    for (let index = 0; index < store.length && out.length < 2000; index += 1) {
      const name = store.key(index)
      if (name !== null) out.push({ name, value: store.getItem(name) ?? '' })
    }
    return out
  }

  /** List, read, write or delete cookies readable by JavaScript, localStorage and sessionStorage. */
  function storage(options) {
    if (options.origin && location.origin !== options.origin) throw coded('PAGE_CHANGED', `the page moved to ${location.origin} before the storage call ran; check the tab and try again`)
    const action = options.action
    const area = options.area
    if (area !== undefined && !STORAGE_AREAS.includes(area)) throw coded('INVALID_ARGS', `unknown storage area ${area}`)
    if (action === 'list') {
      const areas = {}
      for (const name of area ? [area] : STORAGE_AREAS) {
        try {
          const items = readArea(name)
          areas[name] = { count: items.length, items: items.slice(0, 200).map(item => ({ name: clip(item.name, 200), size: item.value.length })) }
        } catch (error) {
          areas[name] = { error: String(error && error.message ? error.message : error) }
        }
      }
      return { origin: location.origin, areas }
    }
    if (!area) throw coded('INVALID_ARGS', `${action} needs area (cookies, localStorage or sessionStorage)`)
    const name = options.name === undefined ? undefined : String(options.name)
    if (action === 'get') {
      const items = readArea(area).filter(item => name === undefined || item.name === name)
      let budget = 60_000
      return {
        origin: location.origin,
        area,
        total: items.length,
        items: items.slice(0, 200).map((item) => {
          const value = clip(item.value, Math.max(200, Math.min(20_000, budget)))
          budget -= value.length
          return { name: clip(item.name, 200), value, size: item.value.length }
        }),
      }
    }
    if (!name) throw coded('INVALID_ARGS', `${action} needs name`)
    const wanted = String(options.value ?? '')
    if (area === 'cookies') {
      if (!COOKIE_NAME.test(name)) throw coded('INVALID_ARGS', 'a cookie name may contain only letters, digits and !#$%&\'*+-.^_`|~')
      const cookie = options.cookie && typeof options.cookie === 'object' ? options.cookie : {}
      const parts = [`path=${typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path.replace(/[;\s]/g, '') : '/'}`]
      if (typeof cookie.domain === 'string' && cookie.domain) parts.push(`domain=${cookie.domain.replace(/[;\s]/g, '')}`)
      if (action === 'delete') {
        document.cookie = `${name}=; max-age=0; ${parts.join('; ')}`
      } else {
        if (/[;\s",\\\u0000-\u001f\u007f]/.test(wanted)) throw coded('INVALID_ARGS', 'a cookie value cannot contain spaces, quotes, commas, semicolons or backslashes; encode it first (for example with encodeURIComponent)')
        if (Number.isFinite(cookie.maxAgeSeconds)) parts.push(`max-age=${Math.round(cookie.maxAgeSeconds)}`)
        if (cookie.sameSite) parts.push(`samesite=${cookie.sameSite}`)
        if (cookie.secure === true || cookie.sameSite === 'none') parts.push('secure')
        document.cookie = `${name}=${wanted}; ${parts.join('; ')}`
      }
      const now = readCookies().find(item => item.name === name)
      const ok = action === 'delete' ? !now : Boolean(now && now.value === wanted)
      const note = ok ? undefined : action === 'delete'
        ? 'the cookie is still there: it may belong to another path or domain (pass cookie.path or cookie.domain), or a cookie with this name is HttpOnly'
        : 'the browser did not keep the cookie: Secure and SameSite=None cookies need https, the domain must match the page, and an HttpOnly cookie with this name cannot be replaced from the page'
      return { origin: location.origin, area, name, action, ok, ...(note ? { note } : {}) }
    }
    const store = storageArea(area)
    try {
      if (action === 'delete') store.removeItem(name)
      else store.setItem(name, wanted)
    } catch (error) {
      throw coded('STORAGE_BLOCKED', `could not change ${area}: ${error && error.message ? error.message : error}`)
    }
    const now = store.getItem(name)
    return { origin: location.origin, area, name, action, ok: action === 'delete' ? now === null : now === wanted }
  }

  /** The page's part of a sign-in to save: cookies readable by JavaScript and localStorage. */
  function stateCollect() {
    let cookies = []
    let values = []
    try { cookies = readCookies() } catch (_) { cookies = [] }
    try { values = readArea('localStorage') } catch (_) { values = [] }
    return { origin: location.origin, host: location.hostname, secure: location.protocol === 'https:', cookies, localStorage: values }
  }

  /** Put a saved sign-in into this page: its localStorage values and the cookies its host may set. */
  function stateApply(options) {
    if (options.origin && location.origin !== options.origin) throw coded('PAGE_CHANGED', `the page moved to ${location.origin} before the sign-in was put in; load it again`)
    const failed = []
    let stored = 0
    const values = Array.isArray(options.localStorage) ? options.localStorage : []
    if (values.length) {
      const store = storageArea('localStorage')
      for (const item of values) {
        try {
          store.setItem(String(item.name), String(item.value))
          stored += 1
        } catch (_) {
          failed.push(clip(String(item.name), 200))
        }
      }
    }
    let cookies = 0
    for (const cookie of Array.isArray(options.cookies) ? options.cookies : []) {
      const name = String(cookie.name)
      const value = String(cookie.value)
      const path = typeof cookie.path === 'string' && cookie.path ? cookie.path : '/'
      if (!COOKIE_NAME.test(name) || /[;\s",\\\u0000-\u001f\u007f]/.test(value) || !path.startsWith('/') || /[;\s]/.test(path)) {
        failed.push(clip(name, 200))
        continue
      }
      const parts = [`path=${path}`]
      const domain = String(cookie.domain || '')
      if (domain.startsWith('.')) parts.push(`domain=${domain.slice(1)}`)
      if (Number(cookie.expires) > 0) parts.push(`expires=${new Date(Number(cookie.expires) * 1000).toUTCString()}`)
      const sameSite = String(cookie.sameSite || 'Lax').toLowerCase()
      if (sameSite === 'strict' || sameSite === 'lax' || sameSite === 'none') parts.push(`samesite=${sameSite}`)
      if (cookie.secure === true || sameSite === 'none') parts.push('secure')
      document.cookie = `${name}=${value}; ${parts.join('; ')}`
      // a cookie of another path is set but not visible here
      const visible = location.pathname === path || location.pathname.startsWith(path.endsWith('/') ? path : `${path}/`)
      if (!visible || readCookies().some(item => item.name === name && item.value === value)) cookies += 1
      else failed.push(clip(name, 200))
    }
    return { origin: location.origin, stored, cookies, failed: failed.slice(0, 50) }
  }

  /* ---------------- downloads ---------------- */

  /** The most one downloadChunk call returns. */
  const DOWNLOAD_CHUNK = 3 * 1024 * 1024
  /** A slow server still gives a piece this often, so the transfer shows it is alive. */
  const DOWNLOAD_PIECE_MS = 2000

  /** Remember blob: URLs and download links the page uses; DSH cancels the browser's own downloads. */
  function installDownloads() {
    try {
      const create = URL.createObjectURL
      URL.createObjectURL = function createObjectURL(object) {
        const url = create.apply(this, arguments)
        try {
          if (object instanceof Blob) {
            state.objectUrls.set(url, object)
            if (state.objectUrls.size > 20) state.objectUrls.delete(state.objectUrls.keys().next().value)
          }
        } catch (_) { /* best effort */ }
        return url
      }
    } catch (_) { /* frozen */ }
    const remember = (anchor, kind) => {
      try {
        state.downloadIntents.push({ url: anchor.href, name: anchor.getAttribute('download') || '', kind, at: Date.now() })
        if (state.downloadIntents.length > 10) state.downloadIntents.shift()
      } catch (_) { /* best effort */ }
    }
    const offersFile = anchor => anchor.hasAttribute('download') || /^(blob|data):/i.test(anchor.href)
    try {
      window.addEventListener('click', (event) => {
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
        const anchor = path.find(node => node && node.localName === 'a' && node.href)
        if (!anchor) return
        if (offersFile(anchor)) { remember(anchor, 'download link'); return }
        let target
        try { target = new URL(anchor.href) } catch (_) { return }
        if (target.origin !== location.origin || (target.pathname === location.pathname && target.search === location.search)) return
        // A plain link that leaves the page alive was most likely a file the server sent as an attachment.
        setTimeout(() => { if (!event.defaultPrevented) remember(anchor, 'link') }, 0)
      }, true)
    } catch (_) { /* best effort */ }
    try {
      const click = HTMLAnchorElement.prototype.click
      HTMLAnchorElement.prototype.click = function () {
        try { if (!this.isConnected && this.href && offersFile(this)) remember(this, 'download link') } catch (_) { /* best effort */ }
        return click.apply(this, arguments)
      }
    } catch (_) { /* frozen */ }
  }

  function dispositionName(header) {
    const value = String(header || '')
    const star = /filename\*\s*=\s*(?:utf-8)?''([^;]+)/i.exec(value)
    if (star) {
      try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')) } catch (_) { /* malformed */ }
    }
    const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(value)
    return plain ? (plain[1] ?? plain[2] ?? '').trim() : ''
  }

  function fileNameOf(url) {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
      return decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '')
    } catch (_) {
      return ''
    }
  }

  async function fetchFile(url, maxBytes) {
    const href = absolute(url)
    let parsed
    try { parsed = new URL(href) } catch (_) { throw coded('INVALID_ARGS', `not a URL: ${clip(url, 200)}`) }
    if (parsed.protocol === 'blob:' && state.objectUrls.has(href)) {
      const blob = state.objectUrls.get(href)
      return { blob, url: href, name: '', mime: blob.type }
    }
    if (!['http:', 'https:', 'blob:', 'data:'].includes(parsed.protocol)) throw coded('INVALID_ARGS', `cannot download ${parsed.protocol} addresses`)
    if (!nativeFetch) throw coded('DOWNLOAD_FAILED', 'this page has no fetch')
    let response
    try {
      response = await nativeFetch(href, { credentials: 'same-origin', redirect: 'follow' })
    } catch (error) {
      const foreign = (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== location.origin
      throw coded('DOWNLOAD_FAILED', foreign
        ? `${parsed.host} does not let this page read its files (CORS); open that address in the tab first, then download it from there`
        : parsed.protocol === 'blob:'
          ? 'the page already released this file (its blob: address was revoked); click the download again, then retry'
          : `could not fetch the file: ${error && error.message ? error.message : error}`)
    }
    if (!response.ok) throw coded('DOWNLOAD_FAILED', `the server answered ${response.status} for ${clip(href, 200)}`)
    const declared = Number(response.headers.get('content-length') || 0)
    if (declared > maxBytes) throw coded('TOO_LARGE', `the file has ${declared} bytes, over the limit of ${maxBytes} (setting maxDownloadBytes)`)
    return { response, url: response.url || href, name: dispositionName(response.headers.get('content-disposition')), mime: response.headers.get('content-type') || '' }
  }

  async function downloadSource(options, maxBytes) {
    if (options.url) return { ...(await fetchFile(options.url, maxBytes)), source: 'url' }
    if (options.ref || options.selector) {
      const el = resolve(options)
      if (el.localName === 'canvas') {
        const blob = await new Promise((resolveBlob, reject) => {
          try {
            el.toBlob(made => (made ? resolveBlob(made) : reject(coded('DOWNLOAD_FAILED', 'the canvas is empty'))), 'image/png')
          } catch (error) {
            reject(coded('DOWNLOAD_FAILED', `the canvas cannot be exported (it shows images from other sites): ${error && error.message ? error.message : error}`))
          }
        })
        return { blob, url: location.href, name: 'canvas.png', mime: 'image/png', source: 'canvas' }
      }
      const link = el.closest('a[href]')
      const media = el.localName === 'video' || el.localName === 'audio' ? el.currentSrc || (el.querySelector('source[src]') || {}).src : ''
      const href = link ? link.href : el.currentSrc || media || el.src || el.getAttribute('href') || ''
      if (!href) throw coded('INVALID_ARGS', `${describe(el)} has no file address (it is not a link, image or media element); click it and call browser_download without ref`)
      const got = await fetchFile(href, maxBytes)
      return { ...got, name: got.name || (link && link.getAttribute('download')) || '', source: link ? 'link' : el.localName }
    }
    const intent = state.downloadIntents[state.downloadIntents.length - 1]
    if (!intent) throw coded('NOTHING_TO_DOWNLOAD', 'nothing on this page has tried to download a file yet; click the download link or button first, or pass ref, selector or url')
    const got = await fetchFile(intent.url, maxBytes)
    return { ...got, name: got.name || intent.name, source: intent.kind }
  }

  /**
   * Find the file and keep it ready: a Blob as it is, a server's answer as its unread stream. The
   * size is exact for a Blob; for a stream it is what Content-Length says, or null.
   */
  async function downloadPrepare(options) {
    const maxBytes = Math.max(1, Number(options.maxBytes) || 32 * 1024 * 1024)
    const got = await downloadSource(options, maxBytes)
    let entry
    if (got.blob) {
      if (got.blob.size > maxBytes) throw coded('TOO_LARGE', `the file has ${got.blob.size} bytes, over the limit of ${maxBytes} (setting maxDownloadBytes)`)
      entry = { blob: got.blob, size: got.blob.size, offset: 0, maxBytes }
    } else {
      const header = String(got.response.headers.get('content-length') || '').trim()
      const declared = /^\d+$/.test(header) ? Number(header) : null
      entry = { reader: got.response.body ? got.response.body.getReader() : null, pending: null, done: false, size: Number.isSafeInteger(declared) ? declared : null, offset: 0, maxBytes }
    }
    const id = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    state.downloads.set(id, entry)
    while (state.downloads.size > 2) downloadDrop({ id: state.downloads.keys().next().value })
    const mime = String(got.mime || (got.blob && got.blob.type) || 'application/octet-stream').split(';')[0].trim().toLowerCase()
    return { id, size: entry.size, exact: Boolean(got.blob), mime, name: clip(got.name || fileNameOf(got.url), 200), url: clip(got.url, 2000), source: got.source }
  }

  /** Up to DOWNLOAD_CHUNK bytes of a stream, fewer when the server is slow; the bytes are read once, in order. */
  async function streamPiece(entry) {
    const out = new Uint8Array(DOWNLOAD_CHUNK)
    const started = Date.now()
    let filled = 0
    while (filled < out.length && !entry.done) {
      let piece = entry.pending
      entry.pending = null
      if (!piece) {
        if (filled > 0 && Date.now() - started > DOWNLOAD_PIECE_MS) break
        let next
        try {
          next = entry.reader ? await entry.reader.read() : { done: true }
        } catch (error) {
          throw coded('DOWNLOAD_FAILED', `the connection broke during the download: ${error && error.message ? error.message : error}`)
        }
        if (next.done) {
          entry.done = true
          break
        }
        piece = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value)
      }
      const take = Math.min(piece.length, out.length - filled)
      out.set(piece.subarray(0, take), filled)
      filled += take
      if (take < piece.length) entry.pending = piece.subarray(take)
    }
    return out.subarray(0, filled)
  }

  async function downloadChunk(options) {
    const id = String(options.id)
    const entry = state.downloads.get(id)
    if (!entry) throw coded('DOWNLOAD_FAILED', 'the prepared file is gone (the page reloaded); download it again')
    if (Number(options.offset) !== entry.offset) throw coded('DOWNLOAD_FAILED', `the download was read out of order (at ${options.offset}, but ${entry.offset} bytes were given); download it again`)
    const bytes = entry.blob
      ? new Uint8Array(await entry.blob.slice(entry.offset, entry.offset + DOWNLOAD_CHUNK).arrayBuffer())
      : await streamPiece(entry)
    entry.offset += bytes.length
    if (entry.offset > entry.maxBytes) {
      downloadDrop({ id })
      throw coded('TOO_LARGE', `the file is larger than the limit of ${entry.maxBytes} bytes (setting maxDownloadBytes)`)
    }
    const done = entry.blob ? entry.offset >= entry.size || bytes.length === 0 : entry.done && !entry.pending
    return { base64: base64Of(bytes), bytes: bytes.length, done }
  }

  function downloadDrop(options) {
    const id = String(options.id)
    const entry = state.downloads.get(id)
    state.downloads.delete(id)
    if (entry && entry.reader) {
      try { entry.reader.cancel().catch(() => {}) } catch (_) { /* already released */ }
    }
    return true
  }

  /* ---------------- evaluate support ---------------- */

  function takeElement(options) {
    const el = resolve(options)
    state.lastElement = el
    return true
  }

  function serialize(value, maxChars) {
    const seen = new WeakSet()
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : value instanceof Element ? 'element' : typeof value
    let json
    try {
      json = JSON.stringify(value, (key, item) => {
        if (item === undefined) return null
        if (typeof item === 'bigint') return `${item}n`
        if (typeof item === 'function') return `ƒ ${item.name || 'anonymous'}`
        if (typeof item === 'symbol') return item.toString()
        if (item instanceof Element) return `<${describe(item)}>`
        if (item instanceof Node) return `#${item.nodeName}`
        if (item instanceof Window) return '[Window]'
        if (item instanceof Error) return { name: item.name, message: item.message }
        if (item instanceof Map) return Object.fromEntries([...item.entries()].slice(0, 200))
        if (item instanceof Set) return [...item].slice(0, 200)
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[Circular]'
          seen.add(item)
        }
        return item
      }, 2)
    } catch (error) {
      json = JSON.stringify(String(error && error.message ? error.message : error))
    }
    if (json === undefined) json = 'undefined'
    const limit = Math.max(1000, Number(maxChars) || 30000)
    return { type, json: json.length > limit ? `${json.slice(0, limit)}… (${json.length - limit} more characters)` : json, truncated: json.length > limit, url: location.href, title: document.title }
  }
