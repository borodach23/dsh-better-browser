  /* ---------------- hover / modal state freeze ---------------- */

  /** Copy every `:hover` style rule onto a `[data-dbb-hover]` twin, so the state can be forced. */
  function cloneHoverRules() {
    const chunks = []
    const walk = (rules) => {
      for (const rule of rules) {
        try {
          if (rule.selectorText && rule.selectorText.indexOf(':hover') >= 0) {
            const twin = rule.selectorText.replace(/:hover/g, '[data-dbb-hover]')
            if (twin !== rule.selectorText) chunks.push(`${twin}{${rule.style.cssText}}`)
          } else if (rule.cssRules) {
            walk(rule.cssRules)
          }
        } catch (_) { /* skip a rule we cannot read */ }
      }
    }
    for (const sheet of document.styleSheets) {
      let rules = null
      try { rules = sheet.cssRules } catch (_) { rules = null }
      if (rules) walk(rules)
    }
    if (!chunks.length) return null
    const style = document.createElement('style')
    style.setAttribute('data-dsh-better-browser', 'freeze')
    style.textContent = chunks.join('\n')
    document.documentElement.appendChild(style)
    return style
  }

  function markHoverChain(x, y, f) {
    let nodes = []
    try { nodes = document.elementsFromPoint(x, y) } catch (_) { nodes = [] }
    for (const el of nodes) {
      if (el && el.setAttribute && !el.hasAttribute('data-dsh-better-browser')) {
        el.setAttribute('data-dbb-hover', '')
        f.hovered.push(el)
      }
    }
  }

  function freezeStart(options) {
    if (state.freeze && state.freeze.active) return freezeGet()
    const f = state.freeze = { active: true, styleEl: null, hovered: [], handlers: [], at: Date.now() }
    try { f.styleEl = cloneHoverRules() } catch (_) { /* no rules */ }
    const point = options && options.x !== undefined ? { x: Number(options.x), y: Number(options.y) } : state.lastPointer
    if (point) markHoverChain(point.x, point.y, f)
    const stop = (event) => { if (!ownHosts.has(event.target)) event.stopImmediatePropagation() }
    for (const type of ['mouseout', 'mouseleave', 'pointerout', 'pointerleave', 'focusout']) {
      document.addEventListener(type, stop, true)
      f.handlers.push([type, stop])
    }
    const keyStop = (event) => { if (event.key === 'Escape') stop(event) }
    document.addEventListener('keydown', keyStop, true)
    f.handlers.push(['keydown', keyStop])
    return freezeGet()
  }

  function freezeGet() {
    const f = state.freeze
    return { active: Boolean(f && f.active), forced: f ? f.hovered.length : 0, hasHoverStyles: Boolean(f && f.styleEl) }
  }

  function freezeStop() {
    const f = state.freeze
    if (!f || !f.active) return { active: false }
    for (const [type, fn] of f.handlers) { try { document.removeEventListener(type, fn, true) } catch (_) { /* best effort */ } }
    for (const el of f.hovered) { try { el.removeAttribute('data-dbb-hover') } catch (_) { /* detached */ } }
    if (f.styleEl) { try { f.styleEl.remove() } catch (_) { /* detached */ } }
    state.freeze = null
    return { active: false }
  }

  /* ---------------- user flow recording ---------------- */

  function flowTarget(event) {
    const path = event.composedPath ? event.composedPath() : null
    const el = path && path.length ? path[0] : event.target
    return el && el.nodeType === 1 ? el : (el && el.parentElement) || null
  }

  function flowMask(el) {
    try {
      const type = (el.getAttribute && (el.getAttribute('type') || '') || '').toLowerCase()
      const auto = (el.getAttribute && (el.getAttribute('autocomplete') || '') || '').toLowerCase()
      if (type === 'password' || auto === 'current-password' || auto === 'new-password' || /cc-number|cc-csc/.test(auto) || metaOf(el).card) {
        const len = (el.value || '').length
        return len ? `••••(${len})` : ''
      }
      if (type === 'checkbox' || type === 'radio') return el.checked ? 'checked' : 'unchecked'
      if (el.isContentEditable && el.localName !== 'input' && el.localName !== 'textarea') return clip(String(el.innerText || ''), 2000)
      return clip(String(el.value == null ? '' : el.value), 2000)
    } catch (_) { return '' }
  }

  /** A field the user types text into: its input is kept as one step with the final text. */
  function flowTextual(el) {
    if (!el || el.nodeType !== 1) return false
    if (el.localName === 'textarea') return true
    if (el.localName !== 'input') return Boolean(el.isContentEditable)
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color', 'hidden'].includes((el.getAttribute('type') || 'text').toLowerCase())
  }

  /**
   * Record the user's clicks, typing, choices and keys in this document. Each step carries the
   * locator of its element at that moment (as for the agent's trace) and goes out at once, so a
   * click that leaves the page is not lost; recordGet returns them too, with the same doc and seq.
   */
  function recordStart() {
    if (state.flow && state.flow.active) return recordGet()
    const f = state.flow = { active: true, doc: Math.random().toString(36).slice(2, 12), steps: [], handlers: [], startAt: Date.now(), startUrl: location.href, lastUrl: location.href, pending: null, values: new WeakMap() }
    const push = (step) => {
      if (f.steps.length >= 500) return
      const at = Date.now()
      const entry = { seq: f.steps.length, at, t: at - f.startAt, ...step }
      f.steps.push(entry)
      report('flow', { doc: f.doc, step: entry })
    }
    const describeEl = (el) => {
      if (!el) return {}
      const role = roleOf(el)
      const out = { selector: selectorOf(el), tag: el.localName, role, name: clip(nameOf(el, role) || clip(textOf(el, 60), 60), 100) }
      const expanded = el.getAttribute && el.getAttribute('aria-expanded')
      if (expanded != null) out.expanded = expanded
      try { const c = componentOf(el); if (c) out.component = c.name } catch (_) { /* none */ }
      const located = locate(el).locator
      if (located) out.locator = located
      return out
    }
    const inputStep = (el) => {
      const value = flowMask(el)
      f.values.set(el, value)
      const step = { type: 'input', ...describeEl(el), value }
      if (el.localName === 'input' && /^(checkbox|radio)$/i.test(el.getAttribute('type') || '')) step.checked = Boolean(el.checked)
      if (el.localName === 'select' && el.multiple) step.values = [...el.selectedOptions].map(option => clip(option.value, 200)).slice(0, 50)
      return step
    }
    const flushInput = () => {
      const el = f.pending
      f.pending = null
      if (el && f.values.get(el) !== flowMask(el)) push(inputStep(el))
    }
    const add = (step) => {
      flushInput()
      if (location.href !== f.lastUrl) { push({ type: 'navigate', url: location.href }); f.lastUrl = location.href }
      push(step)
    }
    f.flush = flushInput
    // Interactions with the design overlay are not actions on the recorded site.
    const fromPage = event => event.isTrusted && !ownHosts.has(event.target)
    const onClick = (event) => {
      if (!fromPage(event)) return
      // the click Enter makes on a form's default button (or on a focused button): the key step repeats it
      if (event.detail === 0 && Date.now() - (f.enterAt || 0) < 500) return
      const el = flowTarget(event)
      add({ type: 'click', ...describeEl(el), x: Math.round(event.clientX), y: Math.round(event.clientY) })
    }
    const onInput = (event) => {
      if (!fromPage(event)) return
      const el = flowTarget(event)
      if (!flowTextual(el)) return
      if (f.pending && f.pending !== el) flushInput()
      f.pending = el
    }
    const onChange = (event) => {
      if (!fromPage(event)) return
      const el = flowTarget(event)
      if (!el) return
      if (f.pending === el) { flushInput(); return }
      if (flowTextual(el) && f.values.get(el) === flowMask(el)) return
      add(inputStep(el))
    }
    const onSubmit = (event) => { if (fromPage(event)) add({ type: 'submit', ...describeEl(flowTarget(event)) }) }
    const onKey = (event) => {
      if (!fromPage(event)) return
      if (!['Enter', 'Escape', 'Tab'].includes(event.key) && !event.ctrlKey && !event.metaKey) return
      if (event.key === 'Enter') f.enterAt = Date.now()
      const el = deepActiveElement()
      add({ type: 'key', key: `${event.ctrlKey ? 'Ctrl+' : ''}${event.metaKey ? 'Meta+' : ''}${event.altKey ? 'Alt+' : ''}${event.shiftKey ? 'Shift+' : ''}${event.key}`, ...(el ? describeEl(el) : {}) })
    }
    const onLeave = () => { flushInput() }
    document.addEventListener('click', onClick, true)
    document.addEventListener('input', onInput, true)
    document.addEventListener('change', onChange, true)
    document.addEventListener('submit', onSubmit, true)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('pagehide', onLeave, true)
    f.handlers.push(['click', onClick], ['input', onInput], ['change', onChange], ['submit', onSubmit], ['keydown', onKey])
    f.windowHandlers = [['pagehide', onLeave]]
    return recordGet()
  }

  /** The steps so far; flush also ends the text the user is typing (when the recording stops). */
  function recordGet(options) {
    const f = state.flow
    if (!f) return { active: false, steps: [], count: 0 }
    if (f.active && f.flush && options && options.flush === true) f.flush()
    // Steps are append-only and seq is their index. A cursor from another document covers nothing here.
    const count = f.steps.length
    const from = options && options.doc === f.doc ? options.from : undefined
    const steps = Number.isSafeInteger(from) && from > 0 && from <= count ? f.steps.slice(from) : f.steps
    return { active: f.active, doc: f.doc, startUrl: f.startUrl, url: location.href, durationMs: Date.now() - f.startAt, steps: steps.map(step => ({ ...step })), count }
  }

  function recordStop() {
    const f = state.flow
    if (!f) return { active: false, steps: [], count: 0 }
    const result = recordGet({ flush: true })
    for (const [type, fn] of f.handlers) { try { document.removeEventListener(type, fn, true) } catch (_) { /* best effort */ } }
    for (const [type, fn] of f.windowHandlers || []) { try { window.removeEventListener(type, fn, true) } catch (_) { /* best effort */ } }
    result.active = false
    state.flow = null
    return result
  }

  /* ---------------- keyboard lock ----------------
   * While the agent holds the tab, the panel's overlay blocks the mouse, but keyboard goes straight
   * to the webview once it has the DSH window's focus (the agent's click or the page's autofocus put
   * it there). So the block lives here, in the page: capture-phase listeners swallow key and input
   * events unless the agent has "armed" a short window right before sending its own keystrokes. A
   * swallowed key was meant for DSH: the panel is asked to give the focus back; the key itself is not
   * passed on, as the page could forge it. */

  const LOCK_EVENTS = ['keydown', 'keypress', 'keyup', 'beforeinput', 'paste', 'cut', 'drop', 'contextmenu']
  const MODIFIER_KEY = /^(Shift|Control|Alt|AltGraph|Meta|CapsLock|NumLock|ScrollLock|Fn|FnLock|Hyper|Super|OS)$/

  function lockKeys(options) {
    const l = state.lock
    const on = Boolean(options && options.on)
    if (on === l.on) return { on: l.on }
    l.on = on
    if (state.design.active) {
      if (on) finishInlineEdit(state.design)
      applyDesignTool(state.design)
    }
    if (on) {
      const block = (event) => {
        if (!l.on || l.armed) return
        try { event.preventDefault() } catch (_) { /* some events are not cancelable */ }
        try { event.stopImmediatePropagation() } catch (_) { /* best effort */ }
        if (event.type === 'keydown' && event.isTrusted && !MODIFIER_KEY.test(event.key) && Date.now() - l.reportedAt > 300) {
          l.reportedAt = Date.now()
          report('key', { action: 'blocked' })
        }
      }
      for (const type of LOCK_EVENTS) {
        window.addEventListener(type, block, true)
        l.handlers.push([type, block])
      }
    } else {
      for (const [type, fn] of l.handlers) { try { window.removeEventListener(type, fn, true) } catch (_) { /* best effort */ } }
      l.handlers = []
      l.armed = false
      clearTimeout(l.armTimer)
    }
    return { on: l.on }
  }

  /** Open (or close) the window in which the agent's own keystrokes pass the lock. */
  function armKeys(options) {
    const l = state.lock
    l.armed = Boolean(options && options.on)
    clearTimeout(l.armTimer)
    if (l.armed) l.armTimer = setTimeout(() => { l.armed = false }, 15_000)
    return { armed: l.armed, on: l.on }
  }

  /* ---------------- highlight ---------------- */

  function clearHighlight() {
    if (state.highlight) {
      cancelAnimationFrame(state.highlight.frame)
      clearTimeout(state.highlight.timer)
      state.highlight.host.remove()
      state.highlight = null
    }
  }

  function highlight(options) {
    clearHighlight()
    if (!options.ref && !options.selector) return { cleared: true }
    const el = resolve(options)
    scrollIntoViewIfNeeded(el)
    const host = document.createElement('div')
    host.setAttribute('data-dsh-better-browser', 'highlight')
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647'
    const shadow = ownShadow(host)
    const color = /^#[0-9a-f]{3,8}$|^[a-z]+$/i.test(String(options.color || '')) ? options.color : '#3b82f6'
    shadow.innerHTML = `<style>.box{position:fixed;border:2px solid ${color};background:${color}22;border-radius:4px;box-shadow:0 0 0 4px ${color}33;transition:all .08s}.label{position:fixed;background:${color};color:#fff;font:600 12px/1.4 system-ui,sans-serif;padding:2px 6px;border-radius:4px;white-space:nowrap;max-width:60vw;overflow:hidden;text-overflow:ellipsis}</style><div class="box"></div><div class="label"></div>`
    const box = shadow.querySelector('.box')
    const label = shadow.querySelector('.label')
    label.textContent = options.label || describe(el)
    document.documentElement.appendChild(host)
    const follow = () => {
      if (!el.isConnected) { clearHighlight(); return }
      const b = boxOf(el)
      box.style.left = `${b.x - 3}px`
      box.style.top = `${b.y - 3}px`
      box.style.width = `${b.width + 2}px`
      box.style.height = `${b.height + 2}px`
      label.style.left = `${Math.max(2, b.x - 3)}px`
      label.style.top = `${b.y > 26 ? b.y - 26 : b.y + b.height + 6}px`
      if (state.highlight) state.highlight.frame = requestAnimationFrame(follow)
    }
    state.highlight = { host, frame: 0, timer: 0 }
    follow()
    const duration = Number(options.durationMs)
    if (duration > 0) state.highlight.timer = setTimeout(clearHighlight, duration)
    return { description: describe(el) }
  }
