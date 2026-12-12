  /* ---------------- input fallbacks ---------------- */

  function nativeSetter(el, value) {
    const proto = el.localName === 'textarea' ? HTMLTextAreaElement.prototype : el.localName === 'select' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
    if (descriptor && descriptor.set) descriptor.set.call(el, value)
    else el.value = value
  }

  function fireInput(el, data, inputType) {
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: data == null ? null : String(data), inputType: inputType || 'insertText' }))
    } catch (_) {
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }

  function focusElement(el) {
    try { el.focus({ preventScroll: true }) } catch (_) { el.focus() }
    return el.ownerDocument.activeElement === el || el.contains(el.ownerDocument.activeElement)
  }

  function currentValue(el) {
    return el.isContentEditable ? el.innerText : String(el.value ?? '')
  }

  function setText(options) {
    const el = resolve(options)
    if (!isEditable(el)) throw coded('NOT_EDITABLE', `${describe(el)} is not an editable field`)
    focusElement(el)
    const text = String(options.text ?? '')
    const before = currentValue(el)
    const expected = options.append ? before + text : text
    const doc = el.ownerDocument
    if (!options.append) {
      if (el.isContentEditable) {
        const range = doc.createRange()
        range.selectNodeContents(el)
        const sel = doc.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
      } else if (typeof el.select === 'function') {
        el.select()
      }
    } else if (!el.isContentEditable && typeof el.setSelectionRange === 'function') {
      try { el.setSelectionRange(before.length, before.length) } catch (_) { /* email/number inputs */ }
    }
    let method = 'execCommand'
    let ok = false
    try {
      ok = text === '' ? doc.execCommand('delete', false) : doc.execCommand('insertText', false, text)
    } catch (_) {
      ok = false
    }
    if (!ok || squash(currentValue(el)) !== squash(expected)) {
      method = 'setter'
      if (el.isContentEditable) {
        el.textContent = expected
        fireInput(el, text, 'insertText')
      } else {
        nativeSetter(el, expected)
        fireInput(el, text, 'insertText')
      }
    }
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ...pageInfo(), description: describe(el), length: text.length, method, verified: squash(currentValue(el)) === squash(expected) }
  }

  function selectOptions(options) {
    const el = resolve(options)
    if (el.localName !== 'select') throw coded('NOT_A_SELECT', `${describe(el)} is not a <select>; open it with browser_click and click the option instead`)
    if (isDisabled(el)) throw coded('DISABLED', `${describe(el)} is disabled`)
    const wanted = (options.values || []).map(String)
    const all = [...el.options]
    const chosen = []
    for (const value of wanted) {
      const exact = all.find(option => option.value === value || squash(option.label) === squash(value) || squash(option.text) === squash(value))
      const loose = exact || all.find(option => squash(option.label || option.text).toLowerCase() === squash(value).toLowerCase())
      if (!loose) throw coded('OPTION_NOT_FOUND', `no option "${clip(value, 80)}" in ${describe(el)}; available: ${all.slice(0, 20).map(option => `"${clip(squash(option.label || option.text), 40)}"`).join(', ')}`)
      chosen.push(loose)
    }
    if (!el.multiple && chosen.length > 1) throw coded('INVALID_ARGS', `${describe(el)} accepts a single option`)
    for (const option of all) option.selected = chosen.includes(option)
    if (!el.multiple && chosen[0]) nativeSetter(el, chosen[0].value)
    fireInput(el, null, 'insertReplacementText')
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ...pageInfo(), description: describe(el), selected: chosen.map(option => squash(option.label || option.text)) }
  }

  function setChecked(options) {
    const el = resolve(options)
    const want = String(options.value).toLowerCase() === 'true' || options.value === true
    const role = roleOf(el)
    const checked = () => el.checked === true || el.getAttribute('aria-checked') === 'true'
    if (checked() !== want) {
      if (role === 'radio' && !want) throw coded('INVALID_ARGS', `a radio button cannot be unchecked directly; select another option instead (${describe(el)})`)
      el.click()
    }
    return { description: describe(el), ok: checked() === want }
  }

  function setRange(options) {
    const el = resolve(options)
    nativeSetter(el, String(options.value))
    fireInput(el, String(options.value), 'insertReplacementText')
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { description: describe(el), ok: String(el.value) === String(options.value) }
  }

  function fieldKind(el) {
    const role = roleOf(el)
    if (role === 'checkbox' || role === 'switch') return 'checkbox'
    if (role === 'radio') return 'radio'
    if (el.localName === 'select') return 'combobox'
    if (el.localName === 'input' && el.type === 'range') return 'slider'
    return 'textbox'
  }

  function fillField(options) {
    const el = resolve(options)
    const kind = options.type || fieldKind(el)
    if (kind === 'checkbox' || kind === 'radio') return setChecked(options)
    if (kind === 'combobox') return { ...selectOptions({ ...options, values: [options.value] }), ok: true }
    if (kind === 'slider') return setRange(options)
    const result = setText({ ...options, text: options.value, append: false })
    return { description: result.description, ok: result.verified !== false }
  }

  function syntheticPointer(el, x, y, options) {
    const offset = frameOffset(el)
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x - offset.x, clientY: y - offset.y, button: options.button === 'right' ? 2 : options.button === 'middle' ? 1 : 0, detail: options.clickCount || 1, ctrlKey: (options.modifiers || []).includes('Control'), shiftKey: (options.modifiers || []).includes('Shift'), altKey: (options.modifiers || []).includes('Alt'), metaKey: (options.modifiers || []).includes('Meta') }
    const target = hitElement(el, x, y) || el
    const fire = (Type, type, extra) => { try { target.dispatchEvent(new Type(type, { ...init, ...extra })) } catch (_) { target.dispatchEvent(new MouseEvent(type, init)) } }
    fire(PointerEvent, 'pointerover', { pointerType: 'mouse' })
    fire(MouseEvent, 'mouseover')
    fire(PointerEvent, 'pointermove', { pointerType: 'mouse' })
    fire(MouseEvent, 'mousemove')
    if (options.hoverOnly) return
    fire(PointerEvent, 'pointerdown', { pointerType: 'mouse', buttons: 1 })
    fire(MouseEvent, 'mousedown', { buttons: 1 })
    focusElement(el.closest('a, button, input, select, textarea, [tabindex]') || el)
    fire(PointerEvent, 'pointerup', { pointerType: 'mouse' })
    fire(MouseEvent, 'mouseup')
    if (init.button === 2) { fire(MouseEvent, 'contextmenu'); return }
    if (typeof target.click === 'function' && init.button === 0) target.click()
    else fire(MouseEvent, 'click')
    if ((options.clickCount || 1) > 1) fire(MouseEvent, 'dblclick', { detail: 2 })
  }

  function syntheticClick(options) {
    const el = state.lastElement && state.lastElement.isConnected && !options.ref && !options.selector ? state.lastElement : resolve(options)
    const point = options.x !== undefined ? { x: Number(options.x), y: Number(options.y) } : clickPoint(el)
    syntheticPointer(el, point.x, point.y, options)
    return { description: describe(el) }
  }

  const KEY_CODES = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32 }

  function focusables(doc) {
    return [...doc.querySelectorAll('a[href], button, input, select, textarea, [tabindex], [contenteditable=true]')]
      .filter(el => !el.disabled && el.getAttribute('tabindex') !== '-1' && isVisible(el))
  }

  function syntheticKey(options) {
    if (options.ref || options.selector) focusElement(resolve(options))
    const active = deepActiveElement() || document.body
    const doc = active.ownerDocument || document
    const key = options.key
    const init = { key, code: options.code || key, keyCode: KEY_CODES[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0), bubbles: true, cancelable: true, composed: true, ctrlKey: options.modifiers.includes('control'), shiftKey: options.modifiers.includes('shift'), altKey: options.modifiers.includes('alt'), metaKey: options.modifiers.includes('meta') }
    const proceed = active.dispatchEvent(new KeyboardEvent('keydown', init))
    if (proceed && key.length === 1 && !init.ctrlKey && !init.metaKey) {
      active.dispatchEvent(new KeyboardEvent('keypress', init))
      if (isEditable(active)) doc.execCommand('insertText', false, key)
    }
    if (proceed && !init.ctrlKey && !init.metaKey && !init.altKey) {
      if (key === 'Enter' && active.form && active.localName === 'input') {
        if (typeof active.form.requestSubmit === 'function') active.form.requestSubmit()
        else active.form.submit()
      } else if (key === 'Enter' && (active.localName === 'a' || active.localName === 'button')) {
        active.click()
      } else if (key === 'Tab') {
        const list = focusables(doc)
        const index = list.indexOf(active)
        const next = list[(index + (init.shiftKey ? -1 : 1) + list.length) % list.length]
        if (next) focusElement(next)
      } else if (key === 'Backspace' && isEditable(active)) {
        doc.execCommand('delete', false)
      } else if (key === 'Delete' && isEditable(active)) {
        doc.execCommand('forwardDelete', false)
      } else if (key === ' ' && (active.localName === 'button' || (active.localName === 'input' && (active.type === 'checkbox' || active.type === 'radio')))) {
        active.click()
      }
    }
    active.dispatchEvent(new KeyboardEvent('keyup', init))
    return { description: active === doc.body ? '' : describe(active) }
  }

  function focusTarget(options) {
    const el = resolve(options)
    const located = options.locate ? locate(el) : {}
    const ok = focusElement(el)
    if (isEditable(el) && !el.isContentEditable && typeof el.setSelectionRange === 'function' && options.caretEnd) {
      try { el.setSelectionRange(el.value.length, el.value.length) } catch (_) { /* unsupported type */ }
    }
    return { description: describe(el), focused: ok, meta: metaOf(el), ...visibleBox(el), ...foreignFrameOf(el), ...located }
  }

  /** Whether the focus is on the target or inside it, a frame of another site included. */
  function focusIn(options) {
    const el = resolve(options)
    const focused = deepActiveElement()
    return { focused: Boolean(focused && (focused === el || el.contains(focused))) }
  }

  /** The focused element through shadow roots and same-origin frames; a cross-origin frame ends the walk. */
  function deepActiveElement() {
    let el = document.activeElement
    for (let guard = 0; el && guard < 16; guard += 1) {
      for (let shadow = shadowOf(el); shadow && shadow.activeElement; shadow = shadowOf(el)) el = shadow.activeElement
      if (el.localName !== 'iframe' && el.localName !== 'frame') break
      let inner = null
      try { inner = el.contentDocument && el.contentDocument.activeElement } catch (_) { inner = null }
      if (!inner) break
      el = inner
    }
    return el
  }

  function active() {
    const el = deepActiveElement()
    if (!el || el === document.body || el === document.documentElement) return { meta: null, description: '' }
    return { meta: metaOf(el), description: describe(el), ...visibleBox(el), ...foreignFrameOf(el) }
  }

  function clearField(options) {
    const el = resolve(options)
    focusElement(el)
    if (el.isContentEditable) {
      const range = el.ownerDocument.createRange()
      range.selectNodeContents(el)
      const sel = el.ownerDocument.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      el.ownerDocument.execCommand('delete', false)
    } else {
      if (typeof el.select === 'function') el.select()
      if (!el.ownerDocument.execCommand('delete', false) || el.value !== '') {
        nativeSetter(el, '')
        fireInput(el, null, 'deleteContentBackward')
      }
    }
    return { cleared: currentValue(el) === '' }
  }

  function readValue(options) {
    const el = resolve(options)
    return { value: currentValue(el), description: describe(el) }
  }

  /* ---------------- scroll, drag, upload ---------------- */

  function scrollableAncestor(el) {
    let node = el
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node)
      if (/(auto|scroll|overlay)/.test(style.overflowY + style.overflowX) && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)) return node
      node = node.parentElement
    }
    return null
  }

  function scroll(options) {
    const target = options.ref || options.selector ? resolve(options) : null
    if (target && !options.direction && !options.to) {
      try { target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }) } catch (_) { target.scrollIntoView() }
    } else {
      const container = target ? (scrollableAncestor(target) || target) : null
      const scroller = container && container !== document.body ? container : (document.scrollingElement || document.documentElement)
      const vertical = options.direction !== 'left' && options.direction !== 'right'
      const span = vertical ? (container ? container.clientHeight : window.innerHeight) : (container ? container.clientWidth : window.innerWidth)
      const amount = Number(options.amount) || Math.round(span * 0.8)
      const hasDelta = options.deltaX !== undefined || options.deltaY !== undefined
      if (options.to === 'top') scroller.scrollTo({ top: 0, left: scroller.scrollLeft, behavior: 'instant' })
      else if (options.to === 'bottom') scroller.scrollTo({ top: scroller.scrollHeight, left: scroller.scrollLeft, behavior: 'instant' })
      else if (hasDelta) scroller.scrollBy({ left: Number(options.deltaX) || 0, top: Number(options.deltaY) || 0, behavior: 'instant' })
      else {
        const dx = options.direction === 'left' ? -amount : options.direction === 'right' ? amount : 0
        const dy = options.direction === 'up' ? -amount : options.direction === 'down' || !options.direction ? amount : 0
        scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' })
      }
    }
    const scroller = document.scrollingElement || document.documentElement
    return {
      ...pageInfo(),
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      scrollWidth: scroller.scrollWidth,
      scrollHeight: scroller.scrollHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      atEnd: window.scrollY + window.innerHeight >= scroller.scrollHeight - 2,
    }
  }

  function dragInfo(options) {
    const source = resolve({ ref: options.startRef, selector: options.startSelector })
    const fromLocator = options.locate ? locate(source).locator : undefined
    scrollIntoViewIfNeeded(source)
    const from = clickPoint(source)
    const draggable = Boolean(source.closest('[draggable="true"]'))
    if (options.endRef || options.endSelector) {
      const target = resolve({ ref: options.endRef, selector: options.endSelector })
      const targetBox = boxOf(target)
      const to = { x: targetBox.x + targetBox.width / 2, y: targetBox.y + targetBox.height / 2 }
      const toLocator = options.locate ? locate(target).locator : undefined
      return { from, to, draggable, fromDescription: describe(source), toDescription: describe(target), sourceMeta: metaOf(source), targetMeta: metaOf(target), toVisible: inViewport(targetBox), viewport: viewportOf(window), fromLocator, toLocator }
    }
    const to = { x: Number(options.endX), y: Number(options.endY) }
    const toVisible = to.x >= 0 && to.y >= 0 && to.x <= window.innerWidth && to.y <= window.innerHeight
    return { from, to, draggable, fromDescription: describe(source), toDescription: `(${Math.round(to.x)}, ${Math.round(to.y)})`, sourceMeta: metaOf(source), targetMeta: null, toVisible, viewport: viewportOf(window), fromLocator }
  }

  function scrollToPoint(options) {
    window.scrollTo({ left: Number(options.x) || 0, top: Number(options.y) || 0, behavior: 'instant' })
    return { x: window.scrollX, y: window.scrollY }
  }

  /** Hide fixed and sticky elements while a full page is stitched, so they appear once. */
  function hideFixed(options) {
    const marker = 'data-dsh-better-browser-fixed'
    if (!options.hide) {
      for (const el of document.querySelectorAll(`[${marker}]`)) {
        el.style.removeProperty('visibility')
        const previous = el.getAttribute(marker)
        if (previous) el.style.setProperty('visibility', previous)
        el.removeAttribute(marker)
      }
      return { restored: true }
    }
    let count = 0
    let scanned = 0
    for (const el of walkElements(document.body || document.documentElement, 8000)) {
      if (++scanned > 8000) break
      if (el.hasAttribute(marker) || el.hasAttribute('data-dsh-better-browser')) continue
      const position = getComputedStyle(el).position
      if (position !== 'fixed' && position !== 'sticky') continue
      el.setAttribute(marker, el.style.getPropertyValue('visibility') || '')
      el.style.setProperty('visibility', 'hidden', 'important')
      count += 1
    }
    return { hidden: count }
  }

  /* ---------------- input delivery probe ---------------- */

  const PROBE_EVENTS = [['pointerdown', 'down'], ['mousedown', 'down'], ['pointerup', 'up'], ['mouseup', 'up'], ['click', 'click'], ['keydown', 'key'], ['keyup', 'key']]
  const probedDocuments = new WeakSet()

  /**
   * Watch one document for trusted input. Input aimed into a frame is dispatched in that frame's
   * document only, so every reachable frame needs its own listeners. Input that lands on the element
   * of a cross-origin frame stayed in the embedding page: the frame itself never received it.
   */
  function probeWindow(win) {
    let doc = null
    try { doc = win.document } catch (_) { return }
    if (!doc || probedDocuments.has(doc)) return
    probedDocuments.add(doc)
    const mark = name => (event) => {
      if (!state.probe || !event.isTrusted) return
      const path = typeof event.composedPath === 'function' ? event.composedPath() : []
      if (isForeignFrame(path[0] || event.target)) state.probe.foreignFrame = true
      else state.probe[name] = true
    }
    for (const [type, name] of PROBE_EVENTS) {
      try { win.addEventListener(type, mark(name), true) } catch (_) { /* best effort */ }
    }
  }

  function probeFrames(win, depth) {
    probeWindow(win)
    if (depth >= 8) return
    let count = 0
    try { count = win.frames.length } catch (_) { count = 0 }
    for (let index = 0; index < count; index += 1) {
      let child = null
      try { child = win.frames[index] } catch (_) { child = null }
      if (child) probeFrames(child, depth + 1)
    }
  }

  function installProbe() {
    probeWindow(window)
  }

  /**
   * While a touch device is emulated, make the page detect touch support so it wires up its touch
   * handlers (swipe carousels, drawers). The agent's taps and swipes are real isTrusted touch events
   * (over the frame input patch); this only fixes the feature-detection a plain viewport resize misses.
   */
  function installTouch() {
    try {
      if (!('maxTouchPoints' in navigator) || navigator.maxTouchPoints < 1) {
        Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true })
      }
      if (!('ontouchstart' in window)) {
        Object.defineProperty(window, 'ontouchstart', { value: null, writable: true, configurable: true })
      }
    } catch (_) { /* some engines lock these down; the trusted touch events still fire */ }
  }
