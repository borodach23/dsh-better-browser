  /**
   * Wrap fetch, XMLHttpRequest and sendBeacon for the network log and request mocks. With `early`
   * (the patch's early script) the wrappers go around the browser's own functions and the early
   * script hands them the requests it held and every later call it still receives.
   */
  function installNetwork(early) {
    try { performance.setResourceTimingBufferSize(3000) } catch (_) { /* unsupported */ }
    try {
      new PerformanceObserver(() => { state.lastActivity = Date.now() }).observe({ type: 'resource', buffered: false })
    } catch (_) { /* unsupported */ }
    const originalFetch = early ? early.fetch : window.fetch
    let fetchHook
    if (typeof originalFetch === 'function') {
      fetchHook = function fetch(input, init) {
        const started = performance.now()
        let method = 'GET'
        let url = ''
        try {
          method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
          url = absolute(input && input.url ? input.url : input)
        } catch (_) { /* odd input */ }
        const entry = track({ method, url, type: 'fetch', start: started })
        if (state.netBodies) {
          try {
            if (init && init.body !== undefined && init.body !== null) entry.reqBody = requestBody(init.body)
            else if (typeof Request === 'function' && input instanceof Request && input.body && !input.bodyUsed) input.clone().text().then((text) => { entry.reqBody = requestBody(text) }, () => {})
          } catch (_) { /* an unreadable body */ }
        }
        state.pending += 1
        const done = () => { state.pending = Math.max(0, state.pending - 1); entry.durationMs = performance.now() - started; state.lastActivity = Date.now(); traceNet(entry) }
        const rule = state.mocks.length ? takeMock(method, url) : undefined
        if (rule) {
          entry.mocked = rule.id
          return mockFetch(rule, url, (init && init.signal) || (input && input.signal) || undefined, entry, done)
        }
        return originalFetch.apply(this, arguments).then((response) => {
          entry.status = response.status
          try {
            if (state.netHeaders) entry.resHeaders = headerObject(response.headers)
            if (state.netBodies) {
              const type = response.headers.get('content-type') || ''
              const length = Number(response.headers.get('content-length') || 0)
              if (TEXT_BODY.test(type) && (!length || length <= 262144)) response.clone().text().then((body) => { entry.body = clip(maskText(body), MAX_BODY) }, () => {})
            }
          } catch (_) { /* opaque or already-read response */ }
          done()
          return response
        }, (error) => { entry.error = String(error && error.message ? error.message : error); done(); throw error })
      }
      if (!early) window.fetch = fetchHook
    }
    const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype
    let openHook
    let sendHook
    if (proto) {
      const open = early && early.open ? early.open : proto.open
      const send = early && early.send ? early.send : proto.send
      openHook = function (method, url) {
        unmockXhr(this)
        try { this.__dshbb = { method: String(method || 'GET').toUpperCase(), url: absolute(url) } } catch (_) { /* odd input */ }
        return open.apply(this, arguments)
      }
      sendHook = function (body) {
        let meta = this.__dshbb
        const opened = !meta && early ? early.opened(this) : undefined
        if (opened) {
          // opened before the runtime arrived, through the early script
          try { meta = this.__dshbb = { method: String(opened.method || 'GET').toUpperCase(), url: absolute(opened.url) } } catch (_) { /* odd input */ }
        }
        const sent = meta && state.netBodies ? requestBody(body) : undefined
        const rule = meta && state.mocks.length ? takeMock(meta.method, meta.url) : undefined
        if (rule) {
          mockXhr(this, rule, meta, sent)
          return undefined
        }
        if (meta) {
          const started = performance.now()
          const entry = track({ method: meta.method, url: meta.url, type: 'xhr', start: started, ...(sent === undefined ? {} : { reqBody: sent }) })
          state.pending += 1
          this.addEventListener('loadend', () => {
            state.pending = Math.max(0, state.pending - 1)
            entry.durationMs = performance.now() - started
            entry.status = this.status || undefined
            if (this.status === 0) entry.error = 'network error or aborted'
            try {
              if (state.netHeaders) entry.resHeaders = parseHeaderString(this.getAllResponseHeaders())
              if (state.netBodies && (this.responseType === '' || this.responseType === 'text') && typeof this.responseText === 'string') entry.body = clip(maskText(this.responseText), MAX_BODY)
            } catch (_) { /* blocked by responseType */ }
            state.lastActivity = Date.now()
            traceNet(entry)
          }, { once: true })
        }
        return send.apply(this, arguments)
      }
      if (!early) {
        proto.open = openHook
        proto.send = sendHook
      }
    }
    if (navigator.sendBeacon) {
      const beacon = navigator.sendBeacon
      navigator.sendBeacon = function sendBeacon(url, data) {
        const href = absolute(url)
        const rule = state.mocks.length ? takeMock('POST', href) : undefined
        if (!rule) return beacon.apply(this, arguments)
        const sent = state.netBodies ? requestBody(data) : undefined
        track({ method: 'POST', url: href, type: 'beacon', start: performance.now(), durationMs: 0, mocked: rule.id, ...(sent === undefined ? {} : { reqBody: sent }), ...(rule.block ? { error: 'blocked by browser_mock' } : { status: rule.status || 200 }) })
        return true
      }
    }
    if (early) early.handOver({ fetch: fetchHook, open: openHook, send: sendHook })
  }

  /**
   * The page's view of its requests. `pageOnly` (the network log of the DSH patch has the rest):
   * just the requests browser_mock answered and the WebSocket connections, each with `at`, its
   * start in epoch milliseconds.
   */
  function network(options) {
    const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 1000)
    const since = state.networkClearedAt
    const pageOnly = options.pageOnly === true
    const hooked = state.network.filter(entry => entry.start >= since && (!pageOnly || entry.mocked))
    const entries = hooked.map(entry => ({ ...entry }))
    const timings = pageOnly ? [] : performance.getEntriesByType('resource').filter(entry => entry.startTime >= since)
    for (const timing of timings) {
      const twin = entries.find(entry => entry.url === timing.name && Math.abs(entry.start - timing.startTime) < 100 && entry.size === undefined)
      if (twin) {
        twin.size = timing.transferSize || timing.encodedBodySize || undefined
        continue
      }
      entries.push({
        method: 'GET',
        url: timing.name,
        type: timing.initiatorType === 'xmlhttprequest' ? 'xhr' : timing.initiatorType === 'link' || timing.initiatorType === 'css' ? (/\.css(\?|$)/.test(timing.name) ? 'stylesheet' : timing.initiatorType) : timing.initiatorType === 'img' ? 'image' : timing.initiatorType,
        status: timing.responseStatus || undefined,
        durationMs: timing.duration,
        size: timing.transferSize || timing.encodedBodySize || undefined,
        start: timing.startTime,
      })
    }
    const nav = pageOnly ? undefined : performance.getEntriesByType('navigation')[0]
    if (nav && since === 0) entries.push({ method: 'GET', url: nav.name, type: 'document', status: nav.responseStatus || undefined, durationMs: nav.duration, size: nav.transferSize || undefined, start: 0 })
    for (const record of state.sockets) {
      if (record.start < since && record.state === 'closed') continue
      const view = socketView(record, 10, '')
      entries.push({
        method: 'GET',
        url: record.url,
        type: 'websocket',
        status: record.openMs === undefined ? undefined : 101,
        durationMs: view.durationMs,
        start: record.start,
        ...(record.mocked ? { mocked: record.mocked } : {}),
        ...(record.error ? { error: record.error } : {}),
        socket: { id: record.id, state: record.state, sent: record.sent, received: record.received, ...(record.closed ? { closed: record.closed } : {}), ...(record.late ? { late: true } : {}) },
        ...(view.messages.length ? { messages: view.messages } : {}),
      })
    }
    let list = entries.sort((a, b) => a.start - b.start)
    if (options.filter) list = list.filter(entry => entry.url.includes(options.filter))
    if (options.failedOnly) list = list.filter(entry => entry.error || (entry.status && entry.status >= 400))
    if (options.type && options.type !== 'all') {
      list = list.filter((entry) => {
        if (options.type === 'other') return !['fetch', 'xhr', 'document', 'script', 'stylesheet', 'image', 'font', 'websocket'].includes(entry.type)
        if (options.type === 'stylesheet') return entry.type === 'stylesheet' || /\.css(\?|$)/.test(entry.url)
        if (options.type === 'font') return /\.(woff2?|ttf|otf|eot)(\?|$)/.test(entry.url)
        return entry.type === options.type
      })
    }
    const total = list.length
    const result = list.slice(-limit).map((entry) => {
      const out = { ...entry, start: undefined, url: clip(entry.url, 1000), ...(pageOnly ? { at: Math.round(performance.timeOrigin + entry.start) } : {}) }
      if (!options.includeHeaders) delete out.resHeaders
      if (!options.includeBodies) {
        delete out.body
        delete out.reqBody
        delete out.messages
      }
      return out
    })
    if (options.clear) {
      state.networkClearedAt = performance.now()
      state.network = []
      state.sockets = state.sockets.filter(record => record.state !== 'closed')
      for (const record of state.sockets) record.messages = []
    }
    const captured = state.netBodies ? 'headers and bodies' : state.netHeaders ? 'headers' : 'off'
    return { url: location.href, title: document.title, entries: result, total, capture: captured, note: `Resource Timing lists every resource; method, status and failures come from fetch/XHR hooks, WebSocket connections from a WebSocket hook. Capture is "${captured}" (setting networkCapture): headers and bodies exist only for fetch/XHR, not documents, images or styles, and cross-origin ones can be missing; request bodies and WebSocket message texts need "bodies". Secret fields (passwords, tokens, card numbers) and what was typed into password fields show as ••••.` }
  }
