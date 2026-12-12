  /* ---------------- visual checks ---------------- */

  /** Hold the page still for a shot: finished transitions, stopped infinite animations, no caret. */
  function visualStart(options) {
    visualEnd()
    const style = document.createElement('style')
    style.textContent = '*, *::before, *::after { caret-color: transparent !important; }'
    ;(document.head || document.documentElement).appendChild(style)
    const stopped = []
    let finished = 0
    if (options.stabilize && typeof document.getAnimations === 'function') {
      for (const animation of document.getAnimations()) {
        try {
          if (animation.playState !== 'running') continue
          const timing = animation.effect ? animation.effect.getComputedTiming() : undefined
          if (timing && Number.isFinite(timing.endTime)) {
            animation.finish()
            finished += 1
          } else {
            animation.cancel()
            stopped.push(animation)
          }
        } catch (_) { /* an animation that cannot be finished */ }
      }
    }
    state.visual = { style, stopped }
    return { finished, stopped: stopped.length }
  }

  function visualEnd() {
    const visual = state.visual
    if (!visual) return {}
    state.visual = undefined
    visual.style.remove()
    for (const animation of visual.stopped) {
      try { animation.play() } catch (_) { /* removed meanwhile */ }
    }
    return {}
  }

  function insideFixed(el) {
    for (let node = el; node && node.nodeType === 1;) {
      if (node.ownerDocument.defaultView.getComputedStyle(node).position === 'fixed') return true
      const root = node.getRootNode()
      node = node.parentElement || (root && root.host) || null
    }
    return false
  }

  /** Boxes of the elements to mask, in viewport pixels, or document pixels for a full-page shot. */
  function visualMasks(options) {
    const rects = []
    const missing = []
    for (const selector of (Array.isArray(options.selectors) ? options.selectors : []).slice(0, 20)) {
      const found = selectAll(selector, 50)
      if (found.length === 0) missing.push(selector)
      for (const el of found) {
        const box = boxOf(el)
        if (box.width < 1 || box.height < 1) continue
        if (options.fullPage && !insideFixed(el)) {
          box.x += window.scrollX
          box.y += window.scrollY
        }
        rects.push(box)
      }
    }
    return { rects: rects.slice(0, 300), missing, viewport: { width: window.innerWidth, height: window.innerHeight } }
  }

  /* ---------------- audit ---------------- */

  const AUDIT_ITEMS = 5
  const AUDIT_ELEMENTS = 6000
  const AUDIT_CONTRAST = 1500
  const HTML_NS = 'http://www.w3.org/1999/xhtml'
  const TARGET_SELECTOR = 'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"], [role="slider"], [role="combobox"]'
  const FOCUSABLE_SELECTOR = 'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, iframe, [tabindex], [contenteditable]:not([contenteditable="false"])'
  const MEDIA_TAGS = new Set(['img', 'video', 'canvas', 'picture', 'svg', 'iframe', 'object', 'embed'])
  const auditColors = new Map()
  let auditPaint

  /** A computed CSS color as sRGB channels and alpha; undefined when it cannot be read. */
  function colorOf(value) {
    const key = String(value || '')
    if (auditColors.has(key)) return auditColors.get(key)
    let color
    const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)\s*(?:[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(key.trim())
    if (match) {
      color = { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] === undefined ? 1 : match[5] ? Number(match[4]) / 100 : Number(match[4]) }
    } else if (key) {
      // other color spaces (oklch(), color()): let a canvas convert one pixel to sRGB
      try {
        auditPaint = auditPaint || document.createElement('canvas').getContext('2d', { willReadFrequently: true })
        auditPaint.clearRect(0, 0, 1, 1)
        auditPaint.fillStyle = 'rgba(0, 0, 0, 0)'
        auditPaint.fillStyle = key
        auditPaint.fillRect(0, 0, 1, 1)
        const data = auditPaint.getImageData(0, 0, 1, 1).data
        color = { r: data[0], g: data[1], b: data[2], a: data[3] / 255 }
      } catch (_) {
        color = undefined
      }
    }
    auditColors.set(key, color)
    return color
  }

  const blendOver = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 })
  const hexOf = color => `#${[color.r, color.g, color.b].map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`

  function luminanceOf(color) {
    const channel = (value) => {
      const v = value / 255
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b)
  }

  function contrastOf(first, second) {
    const a = luminanceOf(first)
    const b = luminanceOf(second)
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  }

  const composedParent = (node) => {
    if (node.parentElement) return node.parentElement
    const root = node.getRootNode()
    return root && root.host ? root.host : null
  }

  /** Whether `outer` holds `inner`, across shadow roots. */
  function holds(outer, inner) {
    for (let node = inner; node; node = composedParent(node)) if (node === outer) return true
    return false
  }

  /** The union of the boxes of an element's own text, or undefined when it has none. */
  function ownTextBox(el) {
    let box
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.nodeValue.trim()) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const r = range.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue
      box = box
        ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) }
        : { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    }
    return box && { ...box, width: box.right - box.left, height: box.bottom - box.top }
  }

  const ownText = (el, max) => clip(squash([...el.childNodes].filter(node => node.nodeType === 3).map(node => node.nodeValue).join(' ')), max)

  /** An ancestor (below the page root) that clips or scrolls the element sideways. */
  function clippedSideways(el) {
    for (let node = composedParent(el); node && node !== document.body && node !== document.documentElement; node = composedParent(node)) {
      if (getComputedStyle(node).overflowX !== 'visible') return true
    }
    return false
  }

  /** Whether a point of the element lies outside a clipping or scrolling ancestor, so it is out of sight there. */
  function scrolledAway(el, x, y) {
    for (let node = composedParent(el); node && node !== document.body && node !== document.documentElement; node = composedParent(node)) {
      const style = getComputedStyle(node)
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
      const r = node.getBoundingClientRect()
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) return true
    }
    return false
  }

  function opacityChain(el) {
    let opacity = 1
    for (let node = el, depth = 0; node && depth < 40; node = composedParent(node), depth += 1) opacity *= Number(getComputedStyle(node).opacity)
    return opacity
  }

  /**
   * The opaque color behind an element's text: what is painted under its centre when it is in view,
   * else its ancestors' backgrounds. Undefined behind images, gradients and video.
   */
  function backdropOf(el, rect, media) {
    const layers = []
    const take = (node) => {
      if (MEDIA_TAGS.has(node.localName)) return 'unknown'
      const style = getComputedStyle(node)
      if (style.backgroundImage && style.backgroundImage !== 'none') return 'unknown'
      const color = colorOf(style.backgroundColor)
      if (color && color.a > 0) {
        layers.push(color)
        if (color.a >= 0.999) return 'opaque'
      }
      return ''
    }
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    let stack
    if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) {
      try {
        const root = el.getRootNode()
        stack = (root && typeof root.elementsFromPoint === 'function' ? root : document).elementsFromPoint(x, y)
      } catch (_) {
        stack = undefined
      }
    }
    const at = stack ? stack.indexOf(el) : -1
    if (at >= 0) {
      for (const node of stack.slice(at)) {
        const verdict = take(node)
        if (verdict === 'unknown') return undefined
        if (verdict === 'opaque') break
      }
    } else {
      for (let node = el; node; node = composedParent(node)) {
        const verdict = take(node)
        if (verdict === 'unknown') return undefined
        if (verdict === 'opaque') break
      }
      // out of view, a picture positioned under the text cannot be ruled out otherwise
      if (media.some(box => box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top && !holds(box.el, el))) return undefined
    }
    let color = { r: 255, g: 255, b: 255, a: 1 }
    for (let index = layers.length - 1; index >= 0; index -= 1) color = blendOver(layers[index], color)
    return color
  }

  const distanceToBox = (x, y, r) => Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom))

  /**
   * Layout and accessibility problems of the page as it is now, the way an audit tool reports them:
   * an id, a severity, a sentence and the first few elements with their selectors.
   */
  function audit(options) {
    const groups = new Set(Array.isArray(options.checks) ? options.checks : ['layout', 'a11y', 'errors'])
    const touch = options.touch === true
    const doc = document.documentElement
    const viewport = { width: doc.clientWidth || innerWidth, height: doc.clientHeight || innerHeight }
    const rtl = getComputedStyle(doc).direction === 'rtl'
    const results = []
    const add = (id, severity, message, items) => {
      results.push({ id, severity, message, count: items.length, items: items.slice(0, AUDIT_ITEMS) })
    }
    const itemOf = (el, extra) => ({ selector: clip(selectorOf(el), 300), what: clip(describe(el), 120), ...extra })

    const elements = []
    let truncated = false
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (elements.length >= AUDIT_ELEMENTS) {
          truncated = true
          return
        }
        if (SKIP_TAGS.has(el.localName)) continue
        elements.push(el)
        const shadow = shadowOf(el)
        if (shadow) walk(shadow)
      }
    }
    if (document.body) walk(document.body)
    const boxes = new Map()
    const texts = []
    const media = []
    for (const el of elements) {
      let hidden
      try { hidden = isHiddenByStyle(el) } catch (_) { hidden = true }
      if (hidden) continue
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      boxes.set(el, rect)
      if (el.namespaceURI !== HTML_NS) continue
      if (MEDIA_TAGS.has(el.localName) || getComputedStyle(el).backgroundImage !== 'none') media.push({ el, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom })
      if ([...el.childNodes].some(node => node.nodeType === 3 && node.nodeValue.trim())) texts.push(el)
    }
    const targets = [...boxes.keys()].filter(el => el.matches && el.matches(TARGET_SELECTOR))
    const meta = document.querySelector('meta[name="viewport" i]')
    const metaContent = meta ? String(meta.getAttribute('content') || '').toLowerCase() : ''
    const pageWidth = Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0)

    if (groups.has('layout')) {
      // the page scrolls sideways, or cuts off what sticks out
      const clipsRoot = ['hidden', 'clip'].includes(getComputedStyle(doc).overflowX) || (document.body && ['hidden', 'clip'].includes(getComputedStyle(document.body).overflowX))
      const culprits = []
      const reported = new Set()
      for (const [el, rect] of boxes) {
        const reach = rtl ? -(rect.left + scrollX) : rect.right + scrollX - viewport.width
        if (reach <= 1) continue
        if (insideFixed(el) || clippedSideways(el)) continue
        let parent = composedParent(el)
        while (parent && !reported.has(parent)) parent = composedParent(parent)
        if (parent) continue
        reported.add(el)
        culprits.push({ el, reach })
      }
      culprits.sort((a, b) => b.reach - a.reach)
      const scrolls = pageWidth > viewport.width + 1 && !clipsRoot
      if (scrolls || culprits.length > 0) {
        const widest = Math.round(Math.max(pageWidth, viewport.width + (culprits[0] ? culprits[0].reach : 0)))
        add('overflow-x', scrolls ? 'error' : 'warning', scrolls
          ? `the page scrolls sideways: its content is ${widest} px wide in a ${viewport.width} px viewport`
          : `content reaches ${widest} px, past the ${viewport.width} px viewport, and the page cuts it off there`,
        culprits.map(item => itemOf(item.el, { detail: `sticks out ${Math.round(item.reach)} px` })))
      }

      // text that is cut off by its box or spills out of it
      const cut = []
      const spill = []
      for (const el of texts) {
        const rect = boxes.get(el)
        if (rect.width <= 2 || rect.height <= 2) continue
        const style = getComputedStyle(el)
        if (style.display === 'inline' || style.display === 'contents') continue
        const text = ownTextBox(el)
        if (!text) continue
        const fontSize = parseFloat(style.fontSize) || 16
        const overX = rtl ? rect.left - text.left : text.right - rect.right
        const overY = text.bottom - rect.bottom
        const wide = overX > 2
        const tall = overY > Math.max(3, fontSize * 0.3)
        if (!wide && !tall) continue
        const item = itemOf(el, { text: ownText(el, 60), detail: `${Math.round(text.width)}x${Math.round(text.height)} px of text in a ${Math.round(rect.width)}x${Math.round(rect.height)} px box` })
        const clipsX = style.overflowX === 'hidden' || style.overflowX === 'clip'
        const clipsY = style.overflowY === 'hidden' || style.overflowY === 'clip'
        if (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowY === 'auto' || style.overflowY === 'scroll') continue
        if ((wide && clipsX) || (tall && clipsY)) {
          if (wide && !tall && style.textOverflow === 'ellipsis') continue
          if (tall && style.webkitLineClamp && style.webkitLineClamp !== 'none') continue
          cut.push(item)
        } else {
          spill.push(item)
        }
      }
      if (cut.length) add('text-cut-off', 'warning', `${cut.length} element(s) cut off part of their text`, cut)
      if (spill.length) add('text-spills', 'warning', `${spill.length} element(s) are too small for their text, which spills over what is around them`, spill)

      // controls in view that something else covers
      const covered = []
      for (const el of targets) {
        const rect = boxes.get(el)
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || rect.width < 4 || rect.height < 4) continue
        const style = getComputedStyle(el)
        if (style.pointerEvents === 'none' || opacityChain(el) < 0.05 || scrolledAway(el, x, y)) continue
        let hit
        try {
          const root = el.getRootNode()
          hit = (root && typeof root.elementFromPoint === 'function' ? root : document).elementFromPoint(x, y)
        } catch (_) {
          continue
        }
        if (!hit || holds(el, hit) || holds(hit, el)) continue
        const label = hit.closest && hit.closest('label')
        if (label && (label.control === el || label.contains(el))) continue
        covered.push(itemOf(el, { detail: `under ${clip(describe(hit), 80)} (${clip(selectorOf(hit), 200)})` }))
      }
      if (covered.length) add('covered', 'error', `${covered.length} control(s) in view are covered by another element, which takes the click or tap`, covered)

      // tap targets under 24x24 px without the spacing WCAG 2.5.8 allows instead
      const small = []
      const sized = targets.map((el) => {
        const r = boxes.get(el)
        return { el, rect: r, x: r.left + r.width / 2, y: r.top + r.height / 2, small: r.width < 24 || r.height < 24 }
      })
      for (const target of sized) {
        if (!target.small || isDisabled(target.el)) continue
        const el = target.el
        const parent = el.parentNode
        if (getComputedStyle(el).display === 'inline' && parent && [...parent.childNodes].some(node => node !== el && node.nodeType === 3 && node.nodeValue.trim())) continue
        if ((el.type === 'checkbox' || el.type === 'radio') && el.labels && el.labels.length > 0) continue
        const spaced = sized.every(other => other === target || holds(other.el, el) || holds(el, other.el)
          || (distanceToBox(target.x, target.y, other.rect) >= 12 && (!other.small || Math.hypot(target.x - other.x, target.y - other.y) >= 24)))
        if (spaced) continue
        small.push(itemOf(el, { detail: `${Math.round(target.rect.width)}x${Math.round(target.rect.height)} px` }))
      }
      if (small.length) add('tap-targets', touch ? 'error' : 'warning', `${small.length} tap target(s) are smaller than 24x24 px and close to other targets (WCAG 2.5.8)`, small)

      // images that did not load
      const broken = []
      for (const img of document.images) {
        const src = img.currentSrc || img.getAttribute('src') || ''
        if (!src || !img.complete || img.naturalWidth > 0 || /\.svg(\?|#|$)|^data:image\/svg/i.test(src)) continue
        broken.push(itemOf(img, { detail: clip(src, 200) }))
      }
      if (broken.length) add('broken-images', 'error', `${broken.length} image(s) did not load`, broken)

      if (touch && !meta) add('viewport-meta', 'error', 'the page has no <meta name="viewport">, so phones lay it out 980 px wide and shrink it', [])
      else if (touch && !/width\s*=\s*device-width/.test(metaContent)) add('viewport-meta', 'warning', 'the meta viewport does not set width=device-width, so the layout ignores the device width', [])

      if (touch) {
        const tiny = []
        for (const el of texts) {
          const size = parseFloat(getComputedStyle(el).fontSize)
          if (size < 12) tiny.push(itemOf(el, { text: ownText(el, 60), detail: `${Math.round(size * 10) / 10} px` }))
        }
        if (tiny.length) add('small-text', 'warning', `${tiny.length} of ${texts.length} text element(s) are smaller than 12 px, hard to read on a phone`, tiny)
      }
    }

    if (groups.has('a11y')) {
      const unnamed = []
      for (const el of targets) {
        const role = roleOf(el)
        if (role === 'none' || role === 'presentation' || nameOf(el, role)) continue
        unnamed.push(itemOf(el, { detail: `${role} without a name` }))
      }
      if (unnamed.length) add('names', 'error', `${unnamed.length} control(s) have no accessible name, so screen readers announce only their role`, unnamed)

      const noAlt = []
      for (const el of boxes.keys()) {
        const tag = el.localName
        const role = (el.getAttribute('role') || '').trim()
        if (role === 'presentation' || role === 'none' || el.closest('[aria-hidden="true"]')) continue
        const image = tag === 'img' || tag === 'area' || (tag === 'input' && el.type === 'image') || role === 'img'
        if (!image) continue
        let named
        if (role === 'img') named = Boolean(nameOf(el, 'img'))
        else if (tag === 'img') named = el.hasAttribute('alt') || Boolean(squash(el.getAttribute('aria-label')) || el.getAttribute('aria-labelledby') || squash(el.getAttribute('title')))
        else named = Boolean(squash(el.getAttribute('alt')) || squash(el.getAttribute('aria-label')) || el.getAttribute('aria-labelledby'))
        if (named) continue
        noAlt.push(itemOf(el, { detail: clip(el.currentSrc || el.getAttribute('src') || el.getAttribute('href') || role, 200) }))
      }
      if (noAlt.length) add('image-alt', 'error', `${noAlt.length} image(s) have no alt text (use alt="" for decoration)`, noAlt)

      const low = []
      let checked = 0
      for (const el of texts) {
        if (checked >= AUDIT_CONTRAST) break
        if (isDisabled(el) || (el.closest && el.closest('button[disabled], fieldset[disabled]'))) continue
        const style = getComputedStyle(el)
        const fg = colorOf(style.color)
        if (!fg || fg.a === 0 || opacityChain(el) < 0.999) continue
        const rect = boxes.get(el)
        const bg = backdropOf(el, rect, media)
        checked += 1
        if (!bg) continue
        const color = fg.a < 1 ? blendOver(fg, bg) : fg
        const ratio = contrastOf(color, bg)
        const size = parseFloat(style.fontSize) || 16
        const weight = Number(style.fontWeight) || (style.fontWeight === 'bold' ? 700 : 400)
        const needed = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5
        if (ratio + 0.005 >= needed) continue
        low.push({ ratio, item: itemOf(el, { text: ownText(el, 60), detail: `${(Math.floor(ratio * 100) / 100).toFixed(2)}:1, needs ${needed}:1 (${hexOf(color)} on ${hexOf(bg)})` }) })
      }
      low.sort((a, b) => a.ratio - b.ratio)
      if (low.length) add('contrast', 'error', `${low.length} text element(s) have less contrast than WCAG AA asks`, low.map(entry => entry.item))

      const counts = new Map()
      for (const el of document.querySelectorAll('[id]')) if (el.id) counts.set(el.id, (counts.get(el.id) || 0) + 1)
      const quoted = id => `"${id.replace(/["\\]/g, '\\$&')}"`
      const referenced = (id) => {
        try {
          return Boolean(document.querySelector(`label[for=${quoted(id)}], [aria-labelledby~=${quoted(id)}], [aria-describedby~=${quoted(id)}], [aria-controls~=${quoted(id)}]`))
        } catch (_) {
          return false
        }
      }
      const twins = [...counts].filter(([, count]) => count > 1).map(([id, count]) => ({ id, count, referenced: referenced(id) }))
      if (twins.length) {
        add('duplicate-ids', twins.some(twin => twin.referenced) ? 'error' : 'warning', `${twins.length} id(s) are used by more than one element`, twins.map(twin => ({
          selector: `[id=${quoted(clip(twin.id, 100))}]`, what: `id ${quote(clip(twin.id, 60))}`, detail: `${twin.count} elements${twin.referenced ? '; a label or an ARIA attribute points to it' : ''}`,
        })))
      }

      const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')].filter(el => boxes.has(el))
      const levelOf = el => Number(el.getAttribute('aria-level')) || Number((/^h([1-6])$/.exec(el.localName) || [])[1]) || 2
      if (headings.length === 0) add('headings', 'warning', 'the page has no headings, so screen reader users cannot skim it', [])
      else {
        if (!headings.some(el => levelOf(el) === 1)) add('headings', 'warning', 'the page has no level 1 heading', [])
        const skipped = []
        let previous = 0
        for (const el of headings) {
          const level = levelOf(el)
          if (previous && level > previous + 1) skipped.push(itemOf(el, { detail: `h${previous} then h${level}` }))
          previous = level
        }
        if (skipped.length) add('heading-order', 'warning', `${skipped.length} heading(s) skip a level`, skipped)
      }

      if (!(doc.getAttribute('lang') || '').trim()) add('lang', 'error', 'the <html> element has no lang, so screen readers guess the language', [])
      if (!document.title.trim()) add('title', 'error', 'the page has no title', [])
      if (!document.querySelector('main, [role="main"]')) add('main', 'warning', 'the page has no <main> landmark', [])

      const hiddenFocus = []
      for (const host of document.querySelectorAll('[aria-hidden="true"]')) {
        for (const el of [host, ...host.querySelectorAll(FOCUSABLE_SELECTOR)]) {
          if (!el.matches(FOCUSABLE_SELECTOR) || el.tabIndex < 0 || isDisabled(el) || !boxes.has(el) || el.closest('[inert]')) continue
          hiddenFocus.push(itemOf(el))
        }
      }
      if (hiddenFocus.length) add('aria-hidden-focus', 'error', `${hiddenFocus.length} focusable element(s) are inside aria-hidden="true": the keyboard reaches them, screen readers stay silent`, hiddenFocus)

      const positive = [...document.querySelectorAll('[tabindex]')].filter(el => el.tabIndex > 0)
      if (positive.length) add('tabindex', 'warning', `${positive.length} element(s) have a positive tabindex, which reorders the keyboard path`, positive.map(el => itemOf(el, { detail: `tabindex ${el.tabIndex}` })))

      const maximum = /maximum-scale\s*=\s*([\d.]+)/.exec(metaContent)
      if (meta && (/user-scalable\s*=\s*(no|0)\b/.test(metaContent) || (maximum && Number(maximum[1]) < 2))) add('zoom-disabled', 'error', 'the meta viewport stops pinch zoom (user-scalable=no or maximum-scale under 2)', [])
    }

    let failed
    if (groups.has('errors')) {
      const list = network({ failedOnly: true, limit: 50 })
      failed = { total: list.total, entries: list.entries.slice(-AUDIT_ITEMS).map(entry => ({ method: entry.method, status: entry.status, type: entry.type, url: clip(entry.url, 300), error: entry.error ? clip(entry.error, 200) : undefined })) }
    }

    return {
      url: location.href,
      title: document.title,
      viewport,
      page: { width: pageWidth, height: doc.scrollHeight },
      touch: matchMedia('(pointer: coarse)').matches,
      scanned: elements.length,
      truncated,
      results,
      ...(failed ? { failed } : {}),
    }
  }

  /** The elements axe-core reported, described like the audit's own items; a selector that finds nothing stays as it was. */
  function auditTargets(options) {
    const targets = Array.isArray(options.targets) ? options.targets.slice(0, 500) : []
    return {
      items: targets.map((target) => {
        let el
        try { el = bySelector(String(target)) } catch (_) { el = undefined }
        if (!el) return { selector: clip(String(target), 300) }
        const named = Boolean(nameOf(el, roleOf(el)))
        const text = named ? '' : ownText(el, 60)
        return { selector: clip(selectorOf(el), 300), what: clip(describe(el), 120), ...(text ? { text } : {}) }
      }),
    }
  }
