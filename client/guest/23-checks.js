  /* ---------------- performance ---------------- */

  function freshPerf() {
    return { lcp: 0, cls: 0, clsEntries: 0, inp: 0, longTasks: 0, longTaskMs: 0, longTaskMax: 0, blockingMs: 0 }
  }

  /** Collect Core Web Vitals and long tasks from the moment the tab loads, with light observers. */
  function installPerf() {
    const p = state.perf
    const observe = (init, handle) => {
      try {
        const o = new PerformanceObserver(list => { for (const entry of list.getEntries()) handle(entry) })
        o.observe(init)
        return o
      } catch (_) { return null }
    }
    observe({ type: 'largest-contentful-paint', buffered: true }, (e) => { const v = e.renderTime || e.loadTime || e.startTime || 0; if (v > p.lcp) p.lcp = v })
    observe({ type: 'layout-shift', buffered: true }, (e) => { if (!e.hadRecentInput) { p.cls += e.value || 0; p.clsEntries += 1 } })
    observe({ type: 'longtask', buffered: true }, (e) => { const d = e.duration || 0; p.longTasks += 1; p.longTaskMs += d; p.blockingMs += Math.max(0, d - 50); if (d > p.longTaskMax) p.longTaskMax = d })
    observe({ type: 'event', buffered: true, durationThreshold: 40 }, (e) => { if (e.interactionId && e.duration > p.inp) p.inp = e.duration })
  }

  function performanceReport(options) {
    if (options && options.reset) { state.perf = freshPerf(); return { url: location.href, title: document.title, reset: true } }
    const p = state.perf || (state.perf = freshPerf())
    const round = value => (typeof value === 'number' && isFinite(value) && value >= 0 ? Math.round(value) : undefined)
    const nav = performance.getEntriesByType('navigation')[0] || null
    const paints = performance.getEntriesByType('paint')
    const fp = paints.find(e => e.name === 'first-paint')
    const fcp = paints.find(e => e.name === 'first-contentful-paint')
    const timing = nav ? {
      type: nav.type,
      redirectMs: round(nav.redirectEnd - nav.redirectStart),
      dnsMs: round(nav.domainLookupEnd - nav.domainLookupStart),
      tcpMs: round(nav.connectEnd - nav.connectStart),
      tlsMs: nav.secureConnectionStart ? round(nav.connectEnd - nav.secureConnectionStart) : 0,
      ttfbMs: round(nav.responseStart - nav.requestStart),
      downloadMs: round(nav.responseEnd - nav.responseStart),
      domInteractiveMs: round(nav.domInteractive),
      domContentLoadedMs: round(nav.domContentLoadedEventEnd),
      loadMs: round(nav.loadEventEnd),
      totalMs: round(nav.duration),
      transferSize: nav.transferSize || undefined,
      encodedBodySize: nav.encodedBodySize || undefined,
      decodedBodySize: nav.decodedBodySize || undefined,
    } : null
    const resources = performance.getEntriesByType('resource')
    const byType = {}
    let totalBytes = 0
    for (const r of resources) {
      const key = r.initiatorType || 'other'
      const bytes = r.transferSize || r.encodedBodySize || 0
      const slot = byType[key] || (byType[key] = { count: 0, bytes: 0 })
      slot.count += 1
      slot.bytes += bytes
      totalBytes += bytes
    }
    const vitals = {
      fpMs: round(fp ? fp.startTime : undefined),
      fcpMs: round(fcp ? fcp.startTime : undefined),
      lcpMs: round(p.lcp || undefined),
      cls: Math.round((p.cls || 0) * 1000) / 1000,
      inpMs: round(p.inp || undefined),
      tbtMs: round(p.blockingMs),
    }
    const memory = performance.memory ? {
      usedMB: Math.round(performance.memory.usedJSHeapSize / 1048576),
      totalMB: Math.round(performance.memory.totalJSHeapSize / 1048576),
      limitMB: Math.round(performance.memory.jsHeapSizeLimit / 1048576),
    } : null
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      timing,
      vitals,
      longTasks: { count: p.longTasks, totalMs: round(p.longTaskMs), maxMs: round(p.longTaskMax) },
      resources: { count: resources.length, totalBytes, byType },
      memory,
      note: 'Metrics come from the page Performance APIs. LCP, CLS, long tasks and INP are collected since the tab loaded or the last reset; CLS ignores shifts right after input; INP is the worst interaction so far; TBT sums long-task time above 50 ms; memory is Chromium-only and approximate.',
    }
  }

  /* ---------------- waits ---------------- */

  function visibleText(text) {
    const needle = squash(text).toLowerCase()
    if (!needle) return false
    const body = document.body
    if (!body) return false
    if (!squash(body.innerText).toLowerCase().includes(needle)) return false
    return true
  }

  function check(options) {
    const results = {}
    if (options.text !== undefined) results.text = visibleText(options.text)
    if (options.textGone !== undefined) results.textGone = !visibleText(options.textGone)
    if (options.selector !== undefined) {
      let el = null
      try { el = bySelector(options.selector) } catch (error) { if (error.code === 'INVALID_SELECTOR') throw error }
      const want = options.state || 'visible'
      results.selector = want === 'attached' ? Boolean(el) : want === 'detached' ? !el : want === 'hidden' ? !el || !isVisible(el) : Boolean(el && isVisible(el))
    }
    if (options.url !== undefined) results.url = location.href.includes(options.url)
    if (options.load !== undefined) results.load = options.load === 'load' ? document.readyState === 'complete' : document.readyState !== 'loading'
    if (options.networkIdle) results.networkIdle = state.pending === 0 && Date.now() - state.lastActivity >= 500
    let request
    if (options.request !== undefined || options.requestFailed === true) {
      const failed = options.requestFailed === true
      request = requestsSince(Number(options.since) || 0, options.request || '').find(entry => entry.done && (!failed || entry.failed))
      results[failed ? 'requestFailed' : 'request'] = Boolean(request)
    }
    return { satisfied: Object.values(results).every(Boolean), results, ...(request ? { request: { method: request.method, url: clip(request.url, 500), status: request.status, error: request.error } } : {}), url: location.href, title: document.title }
  }

  /** Requests that started at or after `since` (epoch ms): fetch/XHR hooks plus Resource Timing. */
  function requestsSince(since, filter) {
    const origin = performance.timeOrigin || (Date.now() - performance.now())
    const out = []
    const hooked = new Set()
    for (const entry of state.network) {
      if (origin + entry.start < since - 5) continue
      hooked.add(entry.url)
      if (filter && !entry.url.includes(filter)) continue
      out.push({
        method: entry.method, url: entry.url, status: entry.status, error: entry.error,
        done: entry.durationMs !== undefined, failed: Boolean(entry.error) || (entry.status || 0) >= 400,
      })
    }
    for (const timing of performance.getEntriesByType('resource')) {
      if (origin + timing.startTime < since - 5 || hooked.has(timing.name)) continue
      if (filter && !timing.name.includes(filter)) continue
      const status = timing.responseStatus || undefined
      out.push({ method: 'GET', url: timing.name, status, done: true, failed: (status || 0) >= 400 })
    }
    return out
  }

  /* ---------------- assertions ---------------- */

  const ELEMENT_CHECKS = new Set(['visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked', 'focused', 'editable', 'inViewport', 'value', 'attribute', 'css'])

  /** Compare an actual value with equals / contains / matches / min / max. */
  function compareValue(actual, check, numeric) {
    const ignoreCase = check.ignoreCase === true
    const fold = value => (ignoreCase ? value.toLowerCase() : value)
    const text = actual === null || actual === undefined ? '' : squash(actual)
    if (check.equals !== undefined) {
      if (numeric) return { passed: Number(actual) === Number(check.equals), expected: `= ${check.equals}` }
      return { passed: actual !== null && actual !== undefined && fold(text) === fold(squash(check.equals)), expected: `equals ${quote(check.equals)}` }
    }
    if (check.contains !== undefined) return { passed: actual !== null && actual !== undefined && fold(text).includes(fold(squash(check.contains))), expected: `contains ${quote(check.contains)}` }
    if (check.matches !== undefined) {
      let pattern
      try { pattern = new RegExp(String(check.matches), ignoreCase ? 'iu' : 'u') } catch (_) { throw coded('INVALID_ARGS', `invalid regular expression: ${clip(check.matches, 100)}`) }
      return { passed: actual !== null && actual !== undefined && pattern.test(text), expected: `matches /${clip(check.matches, 100)}/` }
    }
    if (check.min !== undefined || check.max !== undefined) {
      const number = typeof actual === 'number' ? actual : Number.parseFloat(text)
      const low = check.min === undefined ? -Infinity : Number(check.min)
      const high = check.max === undefined ? Infinity : Number(check.max)
      const range = check.min !== undefined && check.max !== undefined ? `between ${check.min} and ${check.max}` : check.min !== undefined ? `≥ ${check.min}` : `≤ ${check.max}`
      return { passed: Number.isFinite(number) && number >= low && number <= high, expected: range }
    }
    return { passed: actual !== null && actual !== undefined && (numeric ? Number(actual) > 0 : text !== ''), expected: numeric ? '> 0' : 'is present' }
  }

  function checkedState(el) {
    if ('checked' in el && (el.type === 'checkbox' || el.type === 'radio')) return el.checked
    const aria = el.getAttribute('aria-checked') || el.getAttribute('aria-pressed') || el.getAttribute('aria-selected')
    return aria === 'true'
  }

  /** Evaluate one assertion against the page right now. */
  function expectOne(check) {
    const what = String(check.what || '')
    const hasTarget = Boolean(check.ref || check.selector)
    const subject = hasTarget ? (check.ref ? `[ref=${check.ref}]` : clip(check.selector, 120)) : ''
    let result
    if (what === 'url') {
      result = { actual: location.href, ...compareValue(location.href, check, false) }
    } else if (what === 'title') {
      result = { actual: document.title, ...compareValue(document.title, check, false) }
    } else if (what === 'count') {
      if (!hasTarget) throw coded('INVALID_ARGS', 'count needs a ref or selector')
      let count = 0
      if (check.ref) {
        try { count = byRef(check.ref) ? 1 : 0 } catch (error) { if (error.code !== 'STALE_REF') throw error }
      } else {
        count = selectAll(check.selector, 10000).length
      }
      result = { actual: count, ...compareValue(count, check, true) }
    } else if (what === 'failedRequests') {
      const cleared = state.networkClearedAt ? (performance.timeOrigin || 0) + state.networkClearedAt : 0
      const failed = requestsSince(cleared, check.contains || '').filter(entry => entry.failed)
      const count = failed.length
      const none = check.equals === undefined && check.min === undefined && check.max === undefined
      result = { actual: count, ...compareValue(count, { ...check, contains: undefined, ...(none ? { max: 0 } : {}) }, true), ...(count ? { sample: failed.slice(-3).map(entry => `${entry.status || entry.error || 'failed'} ${clip(entry.url, 200)}`) } : {}) }
      if (none) result.expected = 'none'
    } else if (what === 'text' && !hasTarget) {
      const body = document.body ? document.body.innerText : ''
      if (check.equals !== undefined) throw coded('INVALID_ARGS', 'page text supports contains or matches; give a ref or selector to compare one element\'s text exactly')
      const outcome = compareValue(body, check, false)
      result = { actual: clip(squash(body), 200), ...outcome }
    } else if (what === 'text' || ELEMENT_CHECKS.has(what)) {
      if (!hasTarget) throw coded('INVALID_ARGS', `${what} needs a ref or selector`)
      let el = null
      try { el = resolve(check) } catch (error) { if (error.code !== 'NOT_FOUND' && error.code !== 'STALE_REF') throw error }
      if (!el) {
        result = what === 'hidden'
          ? { passed: true, actual: 'not on the page', expected: 'hidden' }
          : { passed: false, actual: 'not on the page', expected: what }
      } else {
        const visible = isVisible(el)
        switch (what) {
          case 'visible': result = { passed: visible, actual: visible ? 'visible' : 'hidden', expected: 'visible' }; break
          case 'hidden': result = { passed: !visible, actual: visible ? 'visible' : 'hidden', expected: 'hidden' }; break
          case 'enabled': result = { passed: !isDisabled(el), actual: isDisabled(el) ? 'disabled' : 'enabled', expected: 'enabled' }; break
          case 'disabled': result = { passed: isDisabled(el), actual: isDisabled(el) ? 'disabled' : 'enabled', expected: 'disabled' }; break
          case 'checked': result = { passed: checkedState(el), actual: checkedState(el) ? 'checked' : 'unchecked', expected: 'checked' }; break
          case 'unchecked': result = { passed: !checkedState(el), actual: checkedState(el) ? 'checked' : 'unchecked', expected: 'unchecked' }; break
          case 'focused': {
            const active = deepActiveElement()
            const focused = active === el || (active && el.contains(active))
            result = { passed: Boolean(focused), actual: active ? describe(active) : 'nothing focused', expected: 'focused' }
            break
          }
          case 'editable': result = { passed: isEditable(el), actual: isEditable(el) ? 'editable' : 'not editable', expected: 'editable' }; break
          case 'inViewport': {
            const inside = visible && inViewport(boxOf(el))
            result = { passed: inside, actual: inside ? 'in the viewport' : 'outside the viewport', expected: 'in the viewport' }
            break
          }
          case 'value': {
            const value = 'value' in el && typeof el.value === 'string' ? el.value : el.getAttribute('value')
            const masked = el.localName === 'input' && el.type === 'password'
            result = { ...compareValue(value, check, false), actual: masked ? (value ? '••••' : '') : clip(value == null ? '' : value, 200) }
            break
          }
          case 'attribute': {
            if (!check.name) throw coded('INVALID_ARGS', 'attribute needs name (the attribute name)')
            const value = el.getAttribute(String(check.name))
            result = { ...compareValue(value, check, false), actual: value === null ? 'absent' : clip(value, 200) }
            break
          }
          case 'css': {
            if (!check.name) throw coded('INVALID_ARGS', 'css needs name (the CSS property)')
            const value = getComputedStyle(el).getPropertyValue(String(check.name)).trim()
            result = { ...compareValue(value, check, false), actual: clip(value, 200) }
            break
          }
          default: {
            const value = textOf(el, 5000)
            result = { ...compareValue(value, check, false), actual: clip(value, 200) }
          }
        }
        result.element = describe(el)
      }
    } else {
      throw coded('INVALID_ARGS', `unknown check "${clip(what, 40)}"`)
    }
    const passed = check.not === true ? !result.passed : Boolean(result.passed)
    return { ...result, what, ...(subject ? { target: subject } : {}), ...(check.name ? { name: String(check.name) } : {}), passed, ...(check.not === true ? { expected: `not ${result.expected}` } : {}) }
  }

  function expect(options) {
    const checks = Array.isArray(options.checks) ? options.checks.slice(0, 20) : []
    return { ...pageInfo(), results: checks.map(check => expectOne(check)) }
  }
