  /* ---------------- geometry ---------------- */

  function frameOffset(el) {
    let x = 0
    let y = 0
    let win = el.ownerDocument.defaultView
    while (win && win !== window && win.frameElement) {
      const frame = win.frameElement
      const rect = frame.getBoundingClientRect()
      const style = getComputedStyle(frame)
      x += rect.left + (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0)
      y += rect.top + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0)
      win = frame.ownerDocument.defaultView
    }
    return { x, y }
  }

  function boxOf(el) {
    const rect = el.getBoundingClientRect()
    const offset = frameOffset(el)
    return { x: rect.left + offset.x, y: rect.top + offset.y, width: rect.width, height: rect.height }
  }

  function hitElement(el, x, y) {
    const offset = frameOffset(el)
    const root = el.getRootNode && el.getRootNode()
    const surface = root && typeof root.elementFromPoint === 'function' ? root : el.ownerDocument
    return surface.elementFromPoint(x - offset.x, y - offset.y)
  }

  function interceptor(el, x, y) {
    const hit = hitElement(el, x, y)
    if (!hit) return 'nothing (the point is outside the page)'
    if (hit === el || el.contains(hit)) return ''
    if (hit.contains && hit.contains(el) && hit.localName === 'label') return ''
    if (el.labels && [...el.labels].some(label => label === hit || label.contains(hit))) return ''
    return describe(hit)
  }

  function inViewport(box) {
    return box.x + box.width > 0 && box.y + box.height > 0 && box.x < window.innerWidth && box.y < window.innerHeight
  }

  /** The element's box for the agent's cursor, when it is on screen. */
  function visibleBox(el) {
    try {
      const box = boxOf(el)
      if (!isVisible(el) || !inViewport(box)) return {}
      return { box, viewport: viewportOf(window) }
    } catch (_) {
      return {}
    }
  }

  function scrollIntoViewIfNeeded(el) {
    const box = boxOf(el)
    const fully = box.x >= 0 && box.y >= 0 && box.x + box.width <= window.innerWidth && box.y + box.height <= window.innerHeight
    if (!fully) {
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }) } catch (_) { el.scrollIntoView() }
    }
  }

  function clickPoint(el) {
    const rects = [...el.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
    const offset = frameOffset(el)
    const vw = window.innerWidth
    const vh = window.innerHeight
    for (const rect of rects.length ? rects : [el.getBoundingClientRect()]) {
      const left = Math.max(rect.left + offset.x, 0)
      const top = Math.max(rect.top + offset.y, 0)
      const right = Math.min(rect.right + offset.x, vw)
      const bottom = Math.min(rect.bottom + offset.y, vh)
      if (right > left && bottom > top) return { x: (left + right) / 2, y: (top + bottom) / 2 }
    }
    const box = boxOf(el)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }

  /* ---------------- guard metadata ---------------- */

  function metaOf(el) {
    const role = roleOf(el)
    const type = el.localName === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : ''
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase()
    const fieldName = `${el.getAttribute('name') || ''} ${el.id || ''} ${el.getAttribute('placeholder') || ''}`.toLowerCase()
    const form = el.form || (el.closest && el.closest('form'))
    let submitLabel = ''
    if (form) {
      const submit = form.querySelector('button[type=submit], input[type=submit], button:not([type])')
      if (submit) submitLabel = nameOf(submit, 'button')
    }
    const clickTarget = el.closest && el.closest('a[href], button, [role=button], [role=link], input[type=submit], input[type=button]')
    const source = clickTarget || el
    return {
      role,
      tag: el.localName,
      type,
      name: nameOf(source, roleOf(source)),
      text: textOf(source, 200),
      password: type === 'password' || autocomplete === 'current-password' || autocomplete === 'new-password',
      card: /^cc-/.test(autocomplete) || /\b(card.?number|cardnum|cvc|cvv|security.?code)\b/.test(fieldName),
      submitLabel,
      editable: isEditable(el),
      disabled: isDisabled(el),
      description: describe(el),
    }
  }

  function prepare(options) {
    const el = resolve(options)
    const located = options.locate ? locate(el) : {}
    if (!isVisible(el)) {
      if (options.allowHidden) return { meta: metaOf(el), visible: false, description: describe(el), ...located }
      throw coded('NOT_VISIBLE', `${describe(el)} is not visible (hidden or zero-size); open the menu or section that contains it first`)
    }
    if (options.scroll !== false) scrollIntoViewIfNeeded(el)
    const box = boxOf(el)
    const point = clickPoint(el)
    const obscuredBy = options.force ? '' : interceptor(el, point.x, point.y)
    state.lastElement = el
    return {
      ...point,
      box,
      inViewport: inViewport(box),
      visible: true,
      obscuredBy,
      meta: metaOf(el),
      description: describe(el),
      viewport: viewportOf(window),
      ...foreignFrameOf(el),
      ...located,
    }
  }

  function pointInfo(options) {
    const el = deepElementFromPoint(Number(options.x), Number(options.y))
    if (!el) throw coded('NOT_FOUND', `nothing is at (${options.x}, ${options.y}); the point is outside the page`)
    state.lastElement = el
    return { meta: metaOf(el), description: describe(el), viewport: viewportOf(window), x: Number(options.x), y: Number(options.y), box: boxOf(el), ...foreignFrameOf(el) }
  }

  /** A frame element whose document is out of reach: another site, or a sandbox without same-origin. */
  function isForeignFrame(el) {
    if (!el || (el.localName !== 'iframe' && el.localName !== 'frame')) return false
    try { return !el.contentDocument } catch (_) { return true }
  }

  function foreignSite(el) {
    try { return new URL(el.getAttribute('src') || '', el.ownerDocument.baseURI).host || 'another site' } catch (_) { return 'another site' }
  }

  function foreignFrameOf(el) {
    return isForeignFrame(el) ? { foreignFrame: foreignSite(el) } : {}
  }

  /** The window.frames indexes from the top window down to the frame element's window, as the patch walks the frame tree. */
  function framePathOf(el) {
    const path = []
    let frame = el
    for (let guard = 0; frame && guard < 8; guard += 1) {
      const owner = frame.ownerDocument.defaultView
      if (!owner) return undefined
      let index = -1
      for (let i = 0; i < owner.length; i += 1) {
        if (owner[i] === frame.contentWindow) {
          index = i
          break
        }
      }
      if (index < 0) return undefined
      path.unshift(index)
      if (owner === window) return path
      frame = owner.frameElement
    }
    return undefined
  }

  /** The frame element's content box in its own CSS pixels: the size of the viewport inside it. */
  function frameLayoutOf(el) {
    const style = getComputedStyle(el)
    return {
      width: el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0),
      height: el.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0),
    }
  }

  /**
   * Where a frame of another site shows its content, for acting inside it through the frames channel
   * of the patch: the content box in page coordinates and its CSS transform scale, the window.frames
   * path, and the Playwright frame selectors down to it. `probe` tells what covers a point, if anything.
   */
  function frameBox(options) {
    const el = byRef(options.ref)
    if (!isForeignFrame(el)) throw coded('STALE_REF', `ref ${options.ref} is no longer a frame of another site; take a new browser_snapshot`)
    if (!isVisible(el)) throw coded('NOT_VISIBLE', `${describe(el)} is not visible (hidden or zero-size); open the section that contains it first`)
    if (options.scroll === true) scrollIntoViewIfNeeded(el)
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    const offset = frameOffset(el)
    const scale = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1
    const layout = frameLayoutOf(el)
    const selectors = []
    for (let doc = el.ownerDocument, guard = 0; doc && doc !== document && guard < 8; guard += 1) {
      const outer = doc.defaultView && doc.defaultView.frameElement
      if (!outer) break
      selectors.unshift(cssChainOf(outer).join(' '))
      doc = outer.ownerDocument
    }
    selectors.push(cssChainOf(el).join(' '))
    let obscuredBy
    if (options.probe && Number.isFinite(Number(options.probe.x)) && Number.isFinite(Number(options.probe.y))) {
      const hit = deepElementFromPoint(Number(options.probe.x), Number(options.probe.y))
      obscuredBy = !hit ? 'nothing (the point is outside the page)' : hit === el || el.contains(hit) ? '' : describe(hit)
    }
    return {
      x: rect.left + offset.x + ((parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0)) * scale,
      y: rect.top + offset.y + ((parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0)) * scale,
      width: layout.width * scale,
      height: layout.height * scale,
      scale,
      layout,
      viewport: viewportOf(window),
      site: foreignSite(el),
      path: framePathOf(el) || null,
      selectors,
      description: describe(el),
      ...(obscuredBy === undefined ? {} : { obscuredBy }),
    }
  }

  function bbox(options) {
    const el = resolve(options)
    const box = boxOf(el)
    const visible = isVisible(el)
    const point = clickPoint(el)
    return {
      ...pageInfo(),
      description: describe(el),
      box,
      visible,
      inViewport: inViewport(box),
      obscuredBy: visible && inViewport(box) ? interceptor(el, point.x, point.y) || undefined : undefined,
    }
  }

  function deepElementFromPoint(x, y) {
    let doc = document
    let offsetX = 0
    let offsetY = 0
    let el = doc.elementFromPoint(x, y)
    for (let guard = 0; el && guard < 16; guard += 1) {
      const shadow = shadowOf(el)
      if (shadow) {
        const inner = shadow.elementFromPoint(x - offsetX, y - offsetY)
        if (inner && inner !== el) { el = inner; continue }
      }
      if (el.localName === 'iframe' || el.localName === 'frame') {
        let inner = null
        try { inner = el.contentDocument } catch (_) { inner = null }
        if (inner) {
          const rect = el.getBoundingClientRect()
          const style = getComputedStyle(el)
          offsetX += rect.left + (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0)
          offsetY += rect.top + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0)
          doc = inner
          const next = doc.elementFromPoint(x - offsetX, y - offsetY)
          if (next) { el = next; continue }
        }
      }
      break
    }
    while (el && el.hasAttribute && el.hasAttribute('data-dsh-better-browser')) el = el.parentElement
    return el
  }
