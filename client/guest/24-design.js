  /* ---------------- design mode (direct edit + annotations) ---------------- */

  function freshDesign() {
    return {
      active: false, tool: 'edit', edits: [], annotations: [], history: [], selected: null,
      editing: null, host: null, outline: null, canvas: null, handlers: [], drawing: null,
      pins: null, noteViews: new Map(), noteEditor: null,
    }
  }

  function designInfo(el) {
    const role = roleOf(el)
    let component
    try { component = componentOf(el) } catch (_) { component = undefined }
    const cs = getComputedStyle(el)
    return {
      selector: selectorOf(el),
      tag: el.localName,
      role,
      name: clip(nameOf(el, role) || '', 120),
      text: clip(textOf(el, 200), 200),
      ...(component ? { component } : {}),
      styles: { color: cs.color, backgroundColor: cs.backgroundColor, fontSize: cs.fontSize, fontWeight: cs.fontWeight, display: cs.display },
      box: boxOf(el),
    }
  }

  function requireDesign() {
    const d = state.design || (state.design = freshDesign())
    if (!d.active) throw coded('NOT_ACTIVE', 'design mode is off; call designStart first')
    return d
  }

  function designTargetFor(options) {
    const d = state.design
    if (options && (options.ref || options.selector)) return resolve(options)
    if (options && options.x !== undefined && options.y !== undefined) {
      const el = deepElementFromPoint(Number(options.x), Number(options.y))
      if (!el) throw coded('NOT_FOUND', 'no element at that point')
      return el
    }
    if (d && d.selected && d.selected.isConnected) return d.selected
    throw coded('NO_SELECTION', 'select an element first')
  }

  /** The nearest ancestor (incl. el) that directly holds visible text — the natural text-edit target. */
  function textLeaf(el) {
    // Clearing a selected leaf must not redirect its next edit to the parent.
    if (el === state.design.selected && !el.textContent.trim()) return el
    let node = el
    for (let guard = 0; node && guard < 4; guard += 1) {
      const direct = [...node.childNodes].some(child => child.nodeType === 3 && child.nodeValue && child.nodeValue.trim())
      if (direct) return node
      node = node.parentElement
    }
    return el
  }

  // Keep the actual nodes (including their listeners). Unlike a textContent assignment,
  // browser editing can also modify descendant lists and text nodes in place.
  function captureDesignText(el, inline = false) {
    const branches = []
    const texts = []
    for (const parent of inline ? [el, ...el.querySelectorAll('*')] : [el]) {
      const children = [...parent.childNodes]
      branches.push([parent, children])
      if (inline) {
        for (const child of children) if (child.nodeType === 3) texts.push([child, child.data])
      }
    }
    const restore = () => {
      for (const [node, data] of texts) if (node.data !== data) node.data = data
      for (const [parent, children] of branches) {
        const current = parent.childNodes
        if (current.length !== children.length || children.some((child, i) => current[i] !== child)) {
          parent.replaceChildren(...children)
        }
      }
    }
    return { el, before: el.textContent, restore }
  }

  function recordTextEdit(d, { el, before, restore }) {
    const next = el.textContent
    // Retyping the same text can still have removed formatting.
    if (before === next) { restore(); return }
    const record = { kind: 'text', selector: selectorOf(el), tag: el.localName, before: clip(before, 2000), after: clip(next, 2000) }
    try { const c = componentOf(el); if (c) record.component = c } catch (_) { /* no framework */ }
    d.edits.push(record)
    d.history.push(() => { try { restore() } finally { d.edits.pop() } })
  }

  function designEnsureHost(d) {
    if (d.host && d.host.isConnected) return d
    const host = document.createElement('div')
    host.setAttribute('data-dsh-better-browser', 'design')
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645'
    const shadow = ownShadow(host)
    shadow.innerHTML = '<style>'
      + '.outline{position:fixed;border:2px solid #22c55e;border-radius:3px;box-shadow:0 0 0 3px #22c55e33;pointer-events:none;transition:left .06s,top .06s,width .06s,height .06s}'
      + 'canvas{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;touch-action:none;cursor:crosshair}'
      + NOTE_STYLES
      + '</style><canvas></canvas><div class="outline" hidden></div><div class="pins"></div>'
    document.documentElement.appendChild(host)
    const canvas = shadow.querySelector('canvas')
    d.host = host
    d.canvas = canvas
    d.outline = shadow.querySelector('.outline')
    d.pins = shadow.querySelector('.pins')
    // A pin can appear between pointerdown and pointerup, making the host
    // itself the click target. Contain both those clicks and the editor events.
    const contain = event => event.stopPropagation()
    for (const type of ['pointerdown', 'pointerup', 'click', 'dblclick', 'keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'change', 'paste', 'cut']) {
      host.addEventListener(type, contain)
    }
    d.noteViews.clear()
    sizeNoteLayer(d)
    for (const item of d.annotations) if (item.kind === 'note') appendPin(d, item)
    sizeDesignCanvas(d)
    const onResize = () => { sizeNoteLayer(d); sizeDesignCanvas(d); drawAnnotations(d); placeOutline(d) }
    // Annotations are in viewport coordinates. Scrolling only moves the selected element.
    const onScroll = () => {
      if (!d.selected || d.outline.hidden || d.outlineFrame != null) return
      d.outlineFrame = requestAnimationFrame(() => {
        d.outlineFrame = null
        if (!d.outline.hidden) placeOutline(d)
      })
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    d.handlers.push(['window', 'resize', onResize, false], ['window', 'scroll', onScroll, true])
    installDesignGestures(d)
    return d
  }

  function sizeDesignCanvas(d) {
    if (!d.canvas) return
    const dpr = window.devicePixelRatio || 1
    const width = Math.max(1, Math.round(window.innerWidth * dpr))
    const height = Math.max(1, Math.round(window.innerHeight * dpr))
    if (d.canvas.width !== width) d.canvas.width = width
    if (d.canvas.height !== height) d.canvas.height = height
  }

  function placeOutline(d) {
    if (!d.outline) return
    const el = d.selected
    if (state.lock.on || d.tool !== 'edit' || !el || !el.isConnected) { d.outline.hidden = true; return }
    const b = boxOf(el)
    d.outline.hidden = false
    d.outline.style.left = `${b.x - 2}px`
    d.outline.style.top = `${b.y - 2}px`
    d.outline.style.width = `${Math.max(0, b.width)}px`
    d.outline.style.height = `${Math.max(0, b.height)}px`
  }

  function drawAnnotations(d) {
    if (d.frame != null) { cancelAnimationFrame(d.frame); d.frame = null }
    if (!d.canvas) return
    const ctx = d.canvas.getContext('2d')
    const dpr = window.devicePixelRatio || 1
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight)
    ctx.lineWidth = 2
    ctx.strokeStyle = '#ef4444'
    ctx.fillStyle = 'rgba(239,68,68,0.12)'
    ctx.font = '600 12px system-ui, sans-serif'
    for (const a of d.annotations) {
      if (a.kind === 'box' && a.rect) {
        ctx.fillRect(a.rect.x, a.rect.y, a.rect.width, a.rect.height)
        ctx.strokeRect(a.rect.x, a.rect.y, a.rect.width, a.rect.height)
        if (a.text) { ctx.fillStyle = '#ef4444'; ctx.fillText(clip(a.text, 60), a.rect.x + 2, Math.max(12, a.rect.y - 4)); ctx.fillStyle = 'rgba(239,68,68,0.12)' }
      } else if (a.kind === 'arrow' && a.from && a.to) {
        drawArrow(ctx, a.from.x, a.from.y, a.to.x, a.to.y)
      } else if (a.kind === 'freehand') drawStroke(ctx, a.path)
    }
    // preview of the in-progress gesture
    const g = d.drawing
    if (g) {
      if (g.tool === 'box') { ctx.fillRect(g.x0, g.y0, g.x1 - g.x0, g.y1 - g.y0); ctx.strokeRect(g.x0, g.y0, g.x1 - g.x0, g.y1 - g.y0) }
      else if (g.tool === 'arrow') drawArrow(ctx, g.x0, g.y0, g.x1, g.y1)
      else if (g.tool === 'freehand') drawStroke(ctx, g.path)
    }
  }

  function drawStroke(ctx, path) {
    ctx.save()
    ctx.lineJoin = ctx.lineCap = 'round'
    ctx.lineWidth = 5
    ctx.strokeStyle = 'rgba(255,255,255,.85)'
    ctx.stroke(path)
    ctx.lineWidth = 3
    ctx.strokeStyle = '#e63245'
    ctx.stroke(path)
    ctx.restore()
  }

  function extendStroke(g, event) {
    const x = Math.round(event.clientX)
    const y = Math.round(event.clientY)
    if (x === g.x1 && y === g.y1) return
    g.path.lineTo(x, y)
    g.x1 = x
    g.y1 = y
    g.left = Math.min(g.left, x)
    g.top = Math.min(g.top, y)
    g.right = Math.max(g.right, x)
    g.bottom = Math.max(g.bottom, y)
  }

  function drawArrow(ctx, x0, y0, x1, y1) {
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke()
    const angle = Math.atan2(y1 - y0, x1 - x0)
    const head = 10
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x1 - head * Math.cos(angle - Math.PI / 6), y1 - head * Math.sin(angle - Math.PI / 6))
    ctx.lineTo(x1 - head * Math.cos(angle + Math.PI / 6), y1 - head * Math.sin(angle + Math.PI / 6))
    ctx.closePath(); ctx.fillStyle = '#ef4444'; ctx.fill(); ctx.fillStyle = 'rgba(239,68,68,0.12)'
  }

  function cancelDrawing(d) {
    const g = d.drawing
    if (!g) return
    d.drawing = null
    if (d.canvas.hasPointerCapture(g.id)) d.canvas.releasePointerCapture(g.id)
    drawAnnotations(d)
  }

  function installDesignGestures(d) {
    const canvas = d.canvas
    const down = (event) => {
      if (state.lock.on || d.tool === 'edit' || d.drawing || event.button !== 0 || !event.isPrimary) return
      event.preventDefault()
      if (d.tool === 'note') {
        if (d.noteEditor) finishNote(d)
        else startNoteEditor(d, designNoteAt(d, event.clientX, event.clientY), true)
        return
      }
      const x = Math.round(event.clientX)
      const y = Math.round(event.clientY)
      const g = d.drawing = { tool: d.tool, id: event.pointerId, x0: x, y0: y, x1: x, y1: y }
      if (g.tool === 'freehand') {
        g.path = new Path2D()
        g.path.moveTo(x, y)
        g.left = g.right = x
        g.top = g.bottom = y
      }
      try { canvas.setPointerCapture(event.pointerId) } catch (_) { /* best effort */ }
    }
    const move = (event) => {
      const g = d.drawing
      if (!g || g.id !== event.pointerId) return
      if (g.tool === 'freehand') {
        for (const sample of event.getCoalescedEvents?.() || []) extendStroke(g, sample)
        extendStroke(g, event)
      } else {
        g.x1 = event.clientX
        g.y1 = event.clientY
      }
      if (d.frame == null) d.frame = requestAnimationFrame(() => drawAnnotations(d))
    }
    const up = (event) => {
      const g = d.drawing
      if (!g || g.id !== event.pointerId) return
      d.drawing = null
      if (g.tool === 'freehand') {
        extendStroke(g, event)
        const rect = { x: g.left, y: g.top, width: g.right - g.left, height: g.bottom - g.top }
        if (rect.width || rect.height) return saveAnnotation(d, { kind: 'freehand', rect, path: g.path })
      } else if (g.tool === 'box') {
        const rect = { x: Math.min(g.x0, event.clientX), y: Math.min(g.y0, event.clientY), width: Math.abs(event.clientX - g.x0), height: Math.abs(event.clientY - g.y0) }
        if (rect.width >= 4 && rect.height >= 4) return designAnnotate({ kind: 'box', rect })
      } else if (g.tool === 'arrow') {
        if (Math.abs(event.clientX - g.x0) + Math.abs(event.clientY - g.y0) >= 8) return designAnnotate({ kind: 'arrow', from: { x: g.x0, y: g.y0 }, to: { x: event.clientX, y: event.clientY } })
      }
      drawAnnotations(d)
    }
    const cancel = event => { if (d.drawing?.id === event.pointerId) cancelDrawing(d) }
    for (const [type, handler] of Object.entries({ pointerdown: down, pointermove: move, pointerup: up, pointercancel: cancel, lostpointercapture: cancel })) {
      canvas.addEventListener(type, handler)
      d.handlers.push(['node', canvas, type, handler])
    }
  }

  function applyDesignTool(d) {
    if (!d.canvas) return
    cancelDrawing(d)
    const notesEnabled = !state.lock.on && d.tool === 'note'
    if (!notesEnabled) finishNote(d)
    d.pins.inert = !notesEnabled
    d.canvas.style.pointerEvents = state.lock.on || d.tool === 'edit' ? 'none' : 'auto'
    placeOutline(d)
  }

  function designClickToEdit(event) {
    const d = state.design
    if (state.lock.on || !d || !d.active || d.tool !== 'edit') return
    const path = event.composedPath ? event.composedPath() : [event.target]
    const raw = path.find(node => node && node.nodeType === 1 && node.getRootNode && node.getRootNode().host !== d.host)
      || (event.target && event.target.nodeType === 1 ? event.target : null)
    if (!raw || (raw.closest && raw.closest('[data-dsh-better-browser]'))) return
    const el = textLeaf(raw)
    if (!el || !el.isConnected) return
    event.preventDefault()
    event.stopPropagation()
    startInlineEdit(d, el)
  }

  function startInlineEdit(d, el) {
    finishInlineEdit(d)
    d.selected = el
    placeOutline(d)
    const edit = captureDesignText(el, true)
    edit.attributes = ['contenteditable', 'data-dbb-editing'].map(name => [name, el.getAttribute(name)])
    el.setAttribute('data-dbb-editing', '')
    if (!el.isContentEditable) el.setAttribute('contenteditable', 'true')
    try { el.focus() } catch (_) { /* best effort */ }
    try {
      const range = document.createRange()
      range.selectNodeContents(el)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
    } catch (_) { /* no selection */ }
    d.editing = edit
  }

  function finishInlineEdit(d) {
    const edit = d.editing
    d.editing = null
    if (!edit || !edit.el) return
    const el = edit.el
    for (const [name, value] of edit.attributes) {
      if (value === null) el.removeAttribute(name)
      else if (el.getAttribute(name) !== value) el.setAttribute(name, value)
    }
    recordTextEdit(d, edit)
  }

  function designStart(options) {
    const d = state.design || (state.design = freshDesign())
    d.active = true
    if (options?.noteLabels) d.noteLabels = options.noteLabels
    designEnsureHost(d)
    if (options?.noteInset != null) designLayout(options)
    designSetTool({ tool: options?.tool || d.tool })
    if (!d._docHandlers) {
      const onClick = (event) => { if (event.isTrusted) designClickToEdit(event) }
      const onBlur = () => finishInlineEdit(d)
      document.addEventListener('dblclick', onClick, true)
      document.addEventListener('focusout', onBlur, true)
      d._docHandlers = [['dblclick', onClick], ['focusout', onBlur]]
      for (const [type, fn] of d._docHandlers) d.handlers.push(['doc', type, fn, true])
    }
    drawAnnotations(d)
    placeOutline(d)
    return designGet(options)
  }

  function designSetTool(options) {
    const d = requireDesign()
    const tool = String(options && options.tool || 'edit')
    d.tool = ['edit', 'freehand', 'box', 'arrow', 'note'].includes(tool) ? tool : 'edit'
    if (d.tool !== 'edit') finishInlineEdit(d)
    applyDesignTool(d)
    return { tool: d.tool }
  }

  function designSelect(options) {
    const d = requireDesign()
    const el = designTargetFor(options)
    d.selected = el
    placeOutline(d)
    return designInfo(el)
  }

  function designText(options) {
    const d = requireDesign()
    finishInlineEdit(d)
    const el = textLeaf(designTargetFor(options))
    const next = String(options && options.text != null ? options.text : '')
    if (el.textContent !== next) {
      const edit = captureDesignText(el)
      el.textContent = next
      recordTextEdit(d, edit)
    }
    d.selected = el
    placeOutline(d)
    return { ok: true, selector: selectorOf(el) }
  }

  function designStyle(options) {
    const d = requireDesign()
    const el = designTargetFor(options)
    const property = String(options && options.property || '').trim()
    if (!property) throw coded('INVALID_ARGS', 'property is required')
    const beforeInline = el.style.getPropertyValue(property)
    const beforePriority = el.style.getPropertyPriority(property)
    const before = getComputedStyle(el).getPropertyValue(property)
    el.style.setProperty(property, String(options.value == null ? '' : options.value), options.important ? 'important' : '')
    const after = getComputedStyle(el).getPropertyValue(property)
    const record = { kind: 'style', selector: selectorOf(el), tag: el.localName, property, before: clip(before, 200), after: clip(after, 200) }
    try { const c = componentOf(el); if (c) record.component = c } catch (_) { /* none */ }
    d.edits.push(record)
    d.history.push(() => { try { el.style.setProperty(property, beforeInline, beforePriority) } catch (_) { /* detached */ } ; d.edits.pop() })
    d.selected = el
    placeOutline(d)
    return { ok: true, property, before, after }
  }

  function designHide(options) {
    const d = requireDesign()
    const el = designTargetFor(options)
    const beforeInline = el.style.getPropertyValue('display')
    const beforePriority = el.style.getPropertyPriority('display')
    el.style.setProperty('display', 'none', 'important')
    const record = { kind: 'hide', selector: selectorOf(el), tag: el.localName, before: beforeInline || '(default)', after: 'none' }
    d.edits.push(record)
    d.history.push(() => { try { el.style.setProperty('display', beforeInline, beforePriority) } catch (_) { /* detached */ } ; d.edits.pop() })
    return { ok: true }
  }

  function designSelectorAt(d, x, y) {
    const previous = d.canvas.style.pointerEvents
    const inert = d.pins.inert
    d.pins.inert = true
    d.canvas.style.pointerEvents = 'none'
    try {
      const el = deepElementFromPoint(x, y)
      return el ? selectorOf(el) : ''
    } finally {
      d.canvas.style.pointerEvents = previous
      d.pins.inert = inert
    }
  }

  function designNoteAt(d, left, top, text = '') {
    const x = Math.round(Number(left) || 0)
    const y = Math.round(Number(top) || 0)
    return { kind: 'note', point: { x, y }, selector: designSelectorAt(d, x, y), text: clip(text, NOTE_LIMIT) }
  }

  function designAnnotate(options) {
    const d = requireDesign()
    finishNote(d)
    const kind = String(options && options.kind || 'box')
    let ann
    if (kind === 'note') {
      ann = designNoteAt(d, options.x, options.y, options.text)
    } else if (kind === 'arrow') {
      ann = { kind: 'arrow', from: { x: Math.round(options.from.x), y: Math.round(options.from.y) }, to: { x: Math.round(options.to.x), y: Math.round(options.to.y) }, text: clip(String(options.text || ''), 300) }
    } else {
      const r = options.rect || {}
      const rect = { x: Math.round(r.x || 0), y: Math.round(r.y || 0), width: Math.round(r.width || 0), height: Math.round(r.height || 0) }
      ann = { kind: 'box', rect, text: clip(String(options.text || ''), 300) }
    }
    return saveAnnotation(d, ann)
  }

  function saveAnnotation(d, ann) {
    const r = ann.rect
    if (r) ann.selector = designSelectorAt(d, r.x + r.width / 2, r.y + r.height / 2)
    d.annotations.push(ann)
    d.history.push(() => {
      d.annotations.pop()
      if (ann.kind === 'note') removePin(d, ann)
    })
    if (ann.kind === 'note') {
      if (!d.noteViews.has(ann)) appendPin(d, ann)
    } else drawAnnotations(d)
    return { ok: true, index: d.annotations.length - 1, count: d.annotations.length }
  }

  function designNoteText(options) {
    const d = requireDesign()
    const index = options?.index == null ? d.annotations.findLastIndex(item => item.kind === 'note') : Number(options.index)
    const note = d.annotations[index]
    if (!note || note.kind !== 'note') throw coded('NOT_FOUND', 'no note at that index')
    setNoteText(d, note, options.text)
    return { ok: true }
  }

  function designUndo() {
    const d = requireDesign()
    if (d.drawing || d.noteEditor) {
      cancelDrawing(d)
      finishNote(d, false)
      return { ok: true, edits: d.edits.length, annotations: d.annotations.length }
    }
    finishInlineEdit(d)
    const revert = d.history.pop()
    if (!revert) return { ok: false }
    try { revert() } catch (_) { /* best effort */ }
    drawAnnotations(d)
    placeOutline(d)
    return { ok: true, edits: d.edits.length, annotations: d.annotations.length }
  }

  function revertDesign(d) {
    while (d.history.length) { try { d.history.pop()() } catch (_) { /* best effort */ } }
    d.edits = []
    d.annotations = []
    d.selected = null
  }

  function designClear() {
    const d = requireDesign()
    cancelDrawing(d)
    finishNote(d, false)
    finishInlineEdit(d)
    revertDesign(d)
    if (d.outline) d.outline.hidden = true
    drawAnnotations(d)
    return { ok: true }
  }

  function designGet(options) {
    const d = state.design || (state.design = freshDesign())
    const el = d.selected?.isConnected ? d.selected : null
    const summary = {
      active: d.active, tool: d.tool,
      counts: { edits: d.edits.length, annotations: d.annotations.length },
    }
    // The toolbar polls this small projection. Transfer the full history only on send.
    if (options?.summary) {
      return {
        ...summary,
        selected: el && d.tool === 'edit' ? { tag: el.localName, styles: { fontSize: getComputedStyle(el).fontSize } } : null,
      }
    }
    return {
      ...summary,
      selected: el ? designInfo(el) : null,
      edits: d.edits.map(edit => ({ ...edit })),
      // Keep Path2D in the guest. The screenshot carries the stroke; chat gets its bounds.
      annotations: d.annotations.map(({ path, ...annotation }) => annotation),
      url: location.href,
      title: document.title,
    }
  }

  /** Keep committed shapes, pins and captions on the screenshot, not editing controls. */
  function designPrepareCapture() {
    const d = state.design
    if (!d) return { ok: true }
    cancelDrawing(d)
    finishNote(d)
    finishInlineEdit(d)
    if (d.outline) d.outline.hidden = true
    return { ok: true }
  }

  function designStop(options) {
    const d = state.design
    if (!d || !d.active) return { active: false }
    cancelDrawing(d)
    finishNote(d, !options?.revert)
    finishInlineEdit(d)
    if (options?.revert) revertDesign(d)
    if (d.outlineFrame != null) cancelAnimationFrame(d.outlineFrame)
    for (const handler of d.handlers) {
      try {
        if (handler[0] === 'window') window.removeEventListener(handler[1], handler[2], handler[3])
        else if (handler[0] === 'doc') document.removeEventListener(handler[1], handler[2], handler[3])
        else if (handler[0] === 'node') handler[1].removeEventListener(handler[2], handler[3])
      } catch (_) { /* best effort */ }
    }
    d.handlers = []
    d._docHandlers = null
    if (d.host) { try { d.host.remove() } catch (_) { /* detached */ } }
    const result = { active: false, edits: d.edits.length, annotations: d.annotations.length }
    state.design = freshDesign()
    return result
  }
