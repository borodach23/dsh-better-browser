  /* ---------------- dialogs ---------------- */

  function answerDialog(type, message, defaultValue) {
    const policy = state.dialogPolicy
    let accept = false
    let value
    if (policy.mode === 'next' || policy.mode === 'always') {
      accept = policy.accept
      value = policy.promptText
      if (policy.mode === 'next') state.dialogPolicy = { mode: 'default', accept: false, promptText: undefined }
    }
    if (type === 'alert') accept = true
    const entry = { type, message: clip(message, 2000), accepted: accept, at: Date.now() }
    state.dialogs.push(entry)
    state.dialogsSinceSnapshot += 1
    if (state.dialogs.length > 50) state.dialogs.shift()
    report('dialog', entry)
    if (type === 'confirm') return accept
    if (type === 'prompt') return accept ? String(value ?? defaultValue ?? '') : null
    return undefined
  }

  function installDialogs(win) {
    try {
      win.alert = function alert(message) { answerDialog('alert', message) }
      win.confirm = function confirm(message) { return answerDialog('confirm', message) }
      win.prompt = function prompt(message, defaultValue) { return answerDialog('prompt', message, defaultValue) }
    } catch (_) { /* frozen globals */ }
  }

  function dialog(options) {
    if (options.mode === 'reset') state.dialogPolicy = { mode: 'default', accept: false, promptText: undefined }
    else if (options.mode) state.dialogPolicy = { mode: options.mode, accept: options.accept === true, promptText: options.promptText }
    return { policy: { ...state.dialogPolicy }, recent: state.dialogs.slice(-10), url: location.href }
  }

  /* ---------------- network ---------------- */

  function absolute(url) {
    try { return new URL(url, location.href).href } catch (_) { return String(url) }
  }

  const MAX_BODY = 4000
  const TEXT_BODY = /\b(?:text\/|application\/(?:json|xml|javascript|x-www-form-urlencoded)|\+json|\+xml)/i

  /** A small, lowercased header map from fetch Headers pairs. */
  function headerObject(pairs) {
    const out = {}
    let count = 0
    for (const [key, value] of pairs) {
      if (++count > 40) break
      out[String(key).toLowerCase()] = clip(String(value), 300)
    }
    return out
  }

  /** Parse XMLHttpRequest.getAllResponseHeaders() into the same shape. */
  function parseHeaderString(raw) {
    const out = {}
    for (const line of String(raw || '').split(/\r?\n/)) {
      const at = line.indexOf(':')
      if (at > 0) out[line.slice(0, at).trim().toLowerCase()] = clip(line.slice(at + 1).trim(), 300)
    }
    return out
  }

  const secrets = SECRETS()
  const { secretField, MASK } = secrets

  /** What the user typed into the password, one-time code and card fields of the page, to take out of captured text. */
  function typedSecrets() {
    const out = []
    try {
      for (const el of document.querySelectorAll('input')) {
        const value = el.value
        if (typeof value !== 'string' || value.length < 3) continue
        const auto = (el.getAttribute('autocomplete') || '').toLowerCase()
        const named = `${el.name || ''} ${el.id || ''}`.toLowerCase()
        if (el.type === 'password' || /current-password|new-password|one-time-code|cc-/.test(auto) || /card.?number|cardnum|cvc|cvv|security.?code/.test(named)) out.push(value)
      }
    } catch (_) { /* best effort */ }
    return out
  }

  const withoutTyped = text => secrets.withoutTyped(text, typedSecrets())

  /** Captured text with secret fields (JSON or form fields) and typed passwords taken out. */
  const maskText = text => secrets.maskText(text, typedSecrets())

  /** A request body as the network log shows it, secrets taken out; undefined when there is none. */
  function requestBody(body) {
    if (body === undefined || body === null) return undefined
    try {
      if (typeof body === 'string') return clip(maskText(body), MAX_BODY)
      if (body instanceof URLSearchParams) return clip(maskText(body.toString()), MAX_BODY)
      if (typeof FormData === 'function' && body instanceof FormData) {
        const parts = []
        for (const [key, value] of body) parts.push(`${key}=${typeof value === 'string' ? (secretField(key) && value ? MASK : value) : `‹file ${value.name || 'blob'}, ${value.size} bytes›`}`)
        return clip(withoutTyped(parts.join('&')), MAX_BODY)
      }
      if (typeof Blob === 'function' && body instanceof Blob) return `‹${body.type || 'binary'}, ${body.size} bytes›`
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `‹binary, ${body.byteLength} bytes›`
      if (typeof ReadableStream === 'function' && body instanceof ReadableStream) return '‹stream›'
      if (typeof Document === 'function' && body instanceof Document) return '‹document›'
      return clip(maskText(String(body)), MAX_BODY)
    } catch (_) {
      return undefined
    }
  }

  /** Turn network response capture on or off for later requests (headers only, or headers and bodies). */
  function netConfig(options) {
    if (options && typeof options.mode === 'string') {
      state.netHeaders = options.mode === 'headers' || options.mode === 'bodies'
      state.netBodies = options.mode === 'bodies'
    } else if (options) {
      if (options.headers !== undefined) state.netHeaders = options.headers === true
      if (options.bodies !== undefined) state.netBodies = options.bodies === true
    }
    return { headers: state.netHeaders, bodies: state.netBodies }
  }

  function track(entry) {
    state.network.push(entry)
    if (state.network.length > 1000) state.network.shift()
    state.lastActivity = Date.now()
    return entry
  }

  /** A finished fetch/XHR for the agent's trace, while one is recording. */
  function traceNet(entry) {
    if (!state.tracing) return
    report('net', {
      method: entry.method,
      url: clip(entry.url, 2000),
      type: entry.type,
      status: entry.status,
      error: entry.error,
      durationMs: Math.round(entry.durationMs || 0),
      mocked: entry.mocked,
    })
  }

  function traceSet(options) {
    state.tracing = options.on === true
    return { tracing: state.tracing }
  }

  /* ---------------- request mocks ---------------- */

  /** A mock rule from the client; `url` matches anywhere in the URL, or with * over the whole URL. */
  function mockRule(rule) {
    const pattern = String(rule.url || '')
    const regex = pattern.includes('*')
      ? new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
      : undefined
    return { ...rule, test: url => (regex ? regex.test(url) : url.includes(pattern)), left: Number.isInteger(rule.left) ? rule.left : Infinity }
  }

  /** The rule that answers this request (its hit is counted), or undefined when the request goes out. */
  function takeMock(method, url) {
    for (const rule of state.mocks) {
      if (rule.left <= 0 || (rule.method && rule.method !== method) || !rule.test(url)) continue
      rule.left -= 1
      report('mock', { id: rule.id })
      return rule
    }
    return undefined
  }

  function mockHeaders(rule) {
    const headers = new Headers()
    for (const item of rule.headers || []) {
      try { headers.append(item.name, item.value) } catch (_) { /* invalid header */ }
    }
    if (rule.contentType && !headers.has('content-type')) headers.set('content-type', rule.contentType)
    return headers
  }

  const NULL_BODY = new Set([204, 205, 304])

  function mockFetch(rule, url, signal, entry, done) {
    return new Promise((resolve, reject) => {
      let timer
      const abort = () => {
        clearTimeout(timer)
        entry.error = 'aborted'
        done()
        reject(signal.reason !== undefined ? signal.reason : new DOMException('signal is aborted without reason', 'AbortError'))
      }
      if (signal && signal.aborted) {
        abort()
        return
      }
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', abort)
        if (rule.block) {
          entry.error = 'blocked by browser_mock'
          done()
          reject(new TypeError('Failed to fetch'))
          return
        }
        const status = rule.status || 200
        const response = new Response(NULL_BODY.has(status) ? null : String(rule.body ?? ''), { status, headers: mockHeaders(rule) })
        try { Object.defineProperty(response, 'url', { value: url }) } catch (_) { /* read-only */ }
        entry.status = status
        done()
        resolve(response)
      }, Math.max(0, Number(rule.delayMs) || 0))
      if (signal) signal.addEventListener('abort', abort, { once: true })
    })
  }

  /** What a mocked answer puts on an XMLHttpRequest; open() removes it so the object can be reused. */
  const XHR_MOCKED = ['readyState', 'status', 'statusText', 'responseURL', 'response', 'responseText', 'getResponseHeader', 'getAllResponseHeaders', 'abort']

  function unmockXhr(xhr) {
    for (const name of XHR_MOCKED) {
      if (Object.prototype.hasOwnProperty.call(xhr, name)) delete xhr[name]
    }
  }

  /** Answer an XMLHttpRequest from a rule without sending it. */
  function mockXhr(xhr, rule, meta, sent) {
    const started = performance.now()
    const entry = track({ method: meta.method, url: meta.url, type: 'xhr', start: started, mocked: rule.id, ...(sent === undefined ? {} : { reqBody: sent }) })
    state.pending += 1
    const define = (name, value) => {
      try { Object.defineProperty(xhr, name, { value, configurable: true }) } catch (_) { /* sealed */ }
    }
    const fire = (type) => {
      try { xhr.dispatchEvent(new ProgressEvent(type)) } catch (_) { /* best effort */ }
    }
    let settled = false
    let timer
    const finish = () => {
      settled = true
      clearTimeout(timer)
      state.pending = Math.max(0, state.pending - 1)
      entry.durationMs = performance.now() - started
      state.lastActivity = Date.now()
      define('abort', () => {})
    }
    define('abort', () => {
      if (settled) return
      finish()
      entry.error = 'aborted'
      traceNet(entry)
      define('readyState', 4)
      define('status', 0)
      fire('readystatechange')
      fire('abort')
      fire('loadend')
      define('readyState', 0)
    })
    fire('loadstart')
    if (settled) return
    timer = setTimeout(() => {
      if (settled) return
      finish()
      define('readyState', 4)
      if (rule.block) {
        entry.error = 'blocked by browser_mock'
        traceNet(entry)
        define('status', 0)
        fire('readystatechange')
        fire('error')
        fire('loadend')
        return
      }
      const body = String(rule.body ?? '')
      const headers = mockHeaders(rule)
      const kind = xhr.responseType
      let response = body
      if (kind === 'json') {
        try { response = JSON.parse(body) } catch (_) { response = null }
      } else if (kind === 'blob') {
        response = new Blob([body], { type: headers.get('content-type') || '' })
      } else if (kind === 'arraybuffer') {
        response = new TextEncoder().encode(body).buffer
      } else if (kind === 'document') {
        response = null
      }
      entry.status = rule.status || 200
      traceNet(entry)
      define('status', entry.status)
      define('statusText', '')
      define('responseURL', meta.url)
      define('response', response)
      if (kind === '' || kind === 'text') define('responseText', body)
      define('getResponseHeader', name => headers.get(String(name)))
      define('getAllResponseHeaders', () => [...headers].map(([name, value]) => `${name}: ${value}\r\n`).join(''))
      fire('readystatechange')
      fire('load')
      fire('loadend')
    }, Math.max(0, Number(rule.delayMs) || 0))
  }

  function mockSet(options) {
    const rules = Array.isArray(options.rules) ? options.rules.map(mockRule) : []
    state.mocks = rules.filter(rule => !rule.socket)
    state.socketMocks = rules.filter(rule => rule.socket)
    return { count: rules.length }
  }
