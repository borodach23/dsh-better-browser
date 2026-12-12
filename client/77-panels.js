/* ---------------- geometry ---------------- */

/** The guest element's rectangle relative to a container, plus the page zoom. */
function guestGeometry(tab, container) {
  const element = tab.element
  if (!element || !container) return undefined
  const guest = element.getBoundingClientRect()
  const outer = container.getBoundingClientRect()
  return { left: guest.left - outer.left, top: guest.top - outer.top, width: guest.width, height: guest.height, zoom: pageZoom(tab), guest }
}

/** A page-CSS-pixel box mapped into container coordinates. */
function boxStyle(box, geometry) {
  return {
    left: geometry.left + box.x * geometry.zoom,
    top: geometry.top + box.y * geometry.zoom,
    width: Math.max(1, box.width * geometry.zoom),
    height: Math.max(1, box.height * geometry.zoom),
  }
}

function labelStyle(style, geometry) {
  const above = style.top - geometry.top >= 20
  return { left: Math.max(geometry.left, style.left), top: above ? style.top - 19 : style.top + style.height + 3 }
}

/* ---------------- element picker ---------------- */

function PickOverlay(props) {
  const { tab, onExit } = props
  const ref = useRef(null)
  const [hover, setHover] = useState(null)
  const [picked, setPicked] = useState([])
  const current = useRef(null)
  const busy = useRef(false)
  const queued = useRef(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    try { if (ref.current) ref.current.focus({ preventScroll: true }) } catch (_) { /* best effort */ }
    return () => { alive.current = false }
  }, [])

  const apply = (value) => {
    if (!alive.current) return
    current.current = value
    setHover(value)
  }

  const probe = (args) => {
    if (busy.current) {
      queued.current = args
      return
    }
    busy.current = true
    tab.call('hit', args, { timeoutMs: 3000 })
      .then(apply, noop)
      .finally(() => {
        busy.current = false
        const next = queued.current
        queued.current = null
        if (next && alive.current) probe(next)
      })
  }

  const toPage = (event) => {
    const geometry = guestGeometry(tab, ref.current)
    if (!geometry) return undefined
    const { guest, zoom } = geometry
    if (event.clientX < guest.left || event.clientY < guest.top || event.clientX > guest.right || event.clientY > guest.bottom) return undefined
    return { x: (event.clientX - guest.left) / zoom, y: (event.clientY - guest.top) / zoom, guest }
  }

  const choose = (keep) => {
    const target = current.current
    if (!target) return
    tab.call('pick', { ref: target.ref, maxHtml: 4000 }, { timeoutMs: 8000 })
      .then((value) => {
        if (keep && alive.current) setPicked(list => [...list, value.box])
        void sendElement(tab, value)
        if (!keep) onExit()
      })
      .catch(error => tab.toast(t('failed', { message: errorMessage(error) }), { kind: 'error' }))
  }

  const step = (direction) => {
    const target = current.current
    if (!target) return
    tab.call('hit', { ref: target.ref, step: direction }, { timeoutMs: 3000 }).then(value => value && apply(value), noop)
  }

  const geometry = guestGeometry(tab, ref.current)
  let box = null
  if (hover && hover.box && geometry) {
    const style = boxStyle(hover.box, geometry)
    const size = `${Math.round(hover.box.width)}×${Math.round(hover.box.height)}`
    box = h(Fragment, null,
      h('div', { className: 'dbb-box', style }),
      h('div', { className: 'dbb-box-label', style: labelStyle(style, geometry) },
        hover.label,
        hover.component ? h('em', null, ` <${hover.component}>`) : null,
        h('em', null, ` ${size}`)))
  }

  return h('div', {
    ref,
    className: 'dbb-overlay dbb-picking',
    tabIndex: -1,
    role: 'application',
    'aria-label': t('picker.hint'),
    onMouseMove: (event) => {
      const point = toPage(event)
      if (point) probe({ x: point.x, y: point.y })
    },
    onMouseLeave: () => apply(null),
    onWheel: (event) => {
      const point = toPage(event)
      if (!point) return
      tab.send({
        type: 'mouseWheel',
        x: Math.round(event.clientX - point.guest.left),
        y: Math.round(event.clientY - point.guest.top),
        deltaX: -event.deltaX,
        deltaY: -event.deltaY,
        canScroll: true,
      }).catch(() => tab.call('scroll', { direction: event.deltaY > 0 ? 'down' : 'up', amount: Math.max(40, Math.abs(event.deltaY)) }).catch(noop))
      setTimeout(() => probe({ x: point.x, y: point.y }), 120)
    },
    onMouseDown: event => event.preventDefault(),
    onClick: (event) => {
      event.preventDefault()
      choose(event.shiftKey)
    },
    onContextMenu: (event) => {
      event.preventDefault()
      onExit()
    },
    onKeyDown: (event) => {
      if (event.key === 'Escape') onExit()
      else if (event.key === 'ArrowUp') step('parent')
      else if (event.key === 'ArrowDown') step('child')
      else if (event.key === 'Enter') choose(event.shiftKey)
      else return
      event.preventDefault()
      event.stopPropagation()
    },
  },
  geometry ? picked.map((item, index) => h('div', { key: index, className: 'dbb-box dbb-picked', style: boxStyle(item, geometry) })) : null,
  box,
  h('div', { className: 'dbb-hint' }, t('picker.hint')))
}

/* ---------------- region screenshot ---------------- */

function RegionOverlay(props) {
  const { tab, onExit } = props
  const ref = useRef(null)
  const start = useRef(null)
  const [rect, setRect] = useState(null)

  useEffect(() => {
    try { if (ref.current) ref.current.focus({ preventScroll: true }) } catch (_) { /* best effort */ }
  }, [])

  const local = (event) => {
    const outer = ref.current.getBoundingClientRect()
    return { x: event.clientX - outer.left, y: event.clientY - outer.top }
  }

  const finish = (area) => {
    const geometry = guestGeometry(tab, ref.current)
    onExit()
    if (!geometry) return
    const x0 = Math.max(0, area.x - geometry.left)
    const y0 = Math.max(0, area.y - geometry.top)
    const x1 = Math.min(geometry.width, area.x + area.width - geometry.left)
    const y1 = Math.min(geometry.height, area.y + area.height - geometry.top)
    if (x1 - x0 < 4 || y1 - y0 < 4) return
    const embed = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
    const css = { x: x0 / geometry.zoom, y: y0 / geometry.zoom, width: (x1 - x0) / geometry.zoom, height: (y1 - y0) / geometry.zoom }
    captureVisible(tab, embed)
      .then(canvas => sendRegion(tab, css, canvas))
      .catch(error => tab.toast(t('failed', { message: errorMessage(error) }), { kind: 'error' }))
  }

  return h('div', {
    ref,
    className: 'dbb-overlay dbb-regioning',
    tabIndex: -1,
    role: 'application',
    'aria-label': t('region.hint'),
    onPointerDown: (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      try { event.currentTarget.setPointerCapture(event.pointerId) } catch (_) { /* best effort */ }
      start.current = local(event)
      setRect({ x: start.current.x, y: start.current.y, width: 0, height: 0 })
    },
    onPointerMove: (event) => {
      if (!start.current) return
      const point = local(event)
      const origin = start.current
      setRect({ x: Math.min(origin.x, point.x), y: Math.min(origin.y, point.y), width: Math.abs(point.x - origin.x), height: Math.abs(point.y - origin.y) })
    },
    onPointerUp: () => {
      const area = rect
      start.current = null
      if (!area || area.width < 4 || area.height < 4) {
        setRect(null)
        return
      }
      finish(area)
    },
    onContextMenu: (event) => {
      event.preventDefault()
      onExit()
    },
    onKeyDown: (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onExit()
    },
  },
  rect && rect.width > 0 ? h('div', { className: 'dbb-box dbb-region', style: { left: rect.x, top: rect.y, width: rect.width, height: rect.height } }) : null,
  rect && rect.width > 30 ? h('div', { className: 'dbb-box-label', style: { left: rect.x, top: Math.max(0, rect.y - 19) } }, `${Math.round(rect.width)}×${Math.round(rect.height)}`) : null,
  h('div', { className: 'dbb-hint' }, t('region.hint')))
}

/* ---------------- console and find ---------------- */

function shortSource(source) {
  try {
    const url = new URL(source)
    const name = url.pathname.split('/').filter(Boolean).pop()
    return name || url.host
  } catch (_) {
    return clip(source, 40)
  }
}

function ConsolePanel(props) {
  const { tab, revision, onClose } = props
  const [filter, setFilter] = useState('all')
  const listRef = useRef(null)
  const entries = useMemo(() => {
    const list = tab.console
    const filtered = filter === 'errors'
      ? list.filter(entry => entry.level === 'error')
      : filter === 'warnings' ? list.filter(entry => entry.level === 'warning' || entry.level === 'error') : list
    return filtered.slice(-300)
  }, [tab, revision, filter])
  useLayoutEffect(() => {
    const element = listRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [entries])
  const chip = (id, label) => h('button', { type: 'button', className: 'dbb-chip', 'aria-pressed': filter === id ? 'true' : 'false', onClick: () => setFilter(id) }, label)
  return h('div', { className: 'dbb-console', role: 'region', 'aria-label': t('console.title') },
    h('div', { className: 'dbb-console-head' },
      h('strong', null, t('console.title')),
      chip('all', t('console.all')),
      chip('errors', t('console.errors')),
      chip('warnings', t('console.warnings')),
      h('span', { className: 'dbb-spacer' }),
      h('button', { type: 'button', className: 'dbb-chip', disabled: entries.length === 0, onClick: () => { void sendConsole(tab, entries) } }, t('console.toChat')),
      h('button', { type: 'button', className: 'dbb-chip', onClick: () => tab.clearConsole() }, t('console.clear')),
      h(ToolButton, { icon: 'close', label: t('close'), onClick: onClose })),
    h('div', { className: 'dbb-console-list', ref: listRef },
      entries.length === 0
        ? h('div', { className: 'dbb-console-empty' }, t('console.empty'))
        : entries.map((entry, index) => h('div', { key: `${index}:${entry.at}`, className: cx('dbb-console-entry', `dbb-level-${entry.level}`) },
          entry.count > 1 ? h('b', { className: 'dbb-console-count' }, String(entry.count)) : null,
          h('span', null, entry.text),
          entry.source ? h('small', { title: entry.source }, `${shortSource(entry.source)}${entry.line ? `:${entry.line}` : ''}`) : null))))
}

function FindBar(props) {
  const { tab, find, onClose } = props
  const [text, setText] = useState('')
  const input = useRef(null)
  useEffect(() => {
    try {
      input.current.focus()
      input.current.select()
    } catch (_) { /* best effort */ }
  }, [])
  const close = () => {
    tab.stopFind()
    onClose()
  }
  const count = !text ? '' : find ? (find.total > 0 ? t('find.count', { active: find.active, total: find.total }) : t('find.none')) : ''
  return h('div', { className: 'dbb-find', role: 'search' },
    h('input', {
      ref: input,
      value: text,
      placeholder: t('find.placeholder'),
      'aria-label': t('find.placeholder'),
      onChange: (event) => {
        const value = event.currentTarget.value
        setText(value)
        if (value) tab.find(value, true, false)
        else tab.stopFind()
      },
      onKeyDown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          if (text) tab.find(text, !event.shiftKey, true)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      },
    }),
    h('output', null, count),
    h(ToolButton, { icon: 'up', label: t('find.prev'), disabled: !text, onClick: () => tab.find(text, false, true) }),
    h(ToolButton, { icon: 'down', label: t('find.next'), disabled: !text, onClick: () => tab.find(text, true, true) }),
    h(ToolButton, { icon: 'close', label: t('close'), onClick: close }))
}

/* ---------------- center screens ---------------- */

function StartScreen(props) {
  const primary = primaryKey()
  return h('div', { className: 'dbb-center' },
    h('div', { className: 'dbb-start-icon' }, h(Icon, { name: 'globe' })),
    h('h3', null, t('start.title')),
    h('p', null, t('start.subtitle')),
    h('div', { className: 'dbb-hints' },
      h('span', { className: 'dbb-hint-key' }, h(Icon, { name: 'pick' }), h(Kbd, null, primary), h(Kbd, null, 'Shift'), h(Kbd, null, 'C')),
      h('span', null, t('start.pick')),
      h('span', { className: 'dbb-hint-key' }, h(Icon, { name: 'region' }), h(Kbd, null, primary), h(Kbd, null, 'Shift'), h(Kbd, null, 'S')),
      h('span', null, t('start.region')),
      h('span', { className: 'dbb-hint-key' }, h(Icon, { name: 'quote' })),
      h('span', null, t('start.quote'))),
    h('div', { className: 'dbb-scope' }, t(`scope.${props.scope}`)))
}

function RestoreScreen(props) {
  const { restore, onRestore } = props
  return h('div', { className: 'dbb-center' },
    h('div', { className: 'dbb-start-icon' }, h(Icon, { name: 'reset' })),
    h('p', null, t('restore.previous')),
    h('h3', null, restore.title || hostOf(restore.url)),
    h('p', { className: 'dbb-url' }, clip(restore.url, 300)),
    h('button', { type: 'button', className: 'dbb-btn dbb-primary', onClick: onRestore }, t('restore.action')))
}

function ErrorScreen(props) {
  const { error, onRetry, choice } = props
  // The agent's proxy has its notice above the tab, so the text does not name the proxy of the settings.
  const description = choice ? loadFailureDetail(error.code, error.description) : describeLoadFailure(error.code, error.description).replace(/ \(-?\d+\)$/, '')
  const detail = error.code !== undefined
    ? t('load.failed.detail', { code: String(error.code), description })
    : error.description
  return h('div', { className: 'dbb-center' },
    h('div', { className: 'dbb-start-icon' }, h(Icon, { name: 'warn' })),
    h('h3', null, t('load.failed')),
    detail ? h('p', null, detail) : null,
    error.url ? h('p', { className: 'dbb-url' }, clip(error.url, 300)) : null,
    onRetry ? h('button', { type: 'button', className: 'dbb-btn dbb-primary', onClick: onRetry }, t('load.retry')) : null)
}

/** A tab the proxy keeps from loading: why, and the way back to the user's proxy or to the settings. */
function ProxyScreen(props) {
  const { error, onRetry, choice, onRestore } = props
  const text = proxyText(error)
  return h('div', { className: 'dbb-center', 'data-proxy-problem': error.code },
    h('div', { className: 'dbb-start-icon' }, h(Icon, { name: 'warn' })),
    h('h3', null, t('proxy.title')),
    h('p', null, text),
    error.description && error.description !== text ? h('p', { className: 'dbb-url' }, clip(error.description, 400)) : null,
    h('div', { className: 'dbb-center-actions' },
      choice && onRestore
        ? h('button', { type: 'button', className: 'dbb-btn dbb-primary', onClick: onRestore }, t('proxy.agent.restore'))
        : h('button', { type: 'button', className: 'dbb-btn dbb-primary', onClick: () => { if (!openBrowserSettings()) console.info(LOG, t('settings.openHint')) } }, t('proxy.openSettings')),
      onRetry ? h('button', { type: 'button', className: 'dbb-btn', onClick: onRetry }, t('load.retry')) : null))
}

function CrashScreen(props) {
  return h('div', { className: 'dbb-center' },
    h('div', { className: 'dbb-start-icon' }, h(Icon, { name: 'warn' })),
    h('h3', null, t('crashed')),
    h('button', { type: 'button', className: 'dbb-btn dbb-primary', onClick: props.onRestart }, t('crashed.reload')))
}

/* ---------------- the tab body ---------------- */

function addressError(reason) {
  return t(reason === 'credentials' || reason === 'protocol' || reason === 'app' ? `error.${reason}` : 'error.invalid')
}

function addressIcon(url, policy) {
  if (!isWebUrl(url)) return { icon: 'globe', title: '', warn: false }
  if (!agentDecision(url, policy).allowed) return { icon: 'shield', title: t('address.agentBlocked'), warn: true }
  let host = ''
  try { host = new URL(url).hostname } catch (_) { host = '' }
  if (/^http:/i.test(url) && !isLocalHostname(host)) return { icon: 'warn', title: t('address.insecure'), warn: true }
  return { icon: /^https:/i.test(url) ? 'lock' : 'globe', title: '', warn: false }
}

/* ---------------- design mode ---------------- */

/** Floating bar for design mode: edit text, tweak styles, draw notes and send the result. */
function DesignBar(props) {
  const { tab, onExit } = props
  const state = useStore(tab.store)
  const [info, setInfo] = useState(null)
  const [noteText, setNoteText] = useState('')
  const revision = useRef(0)
  const pending = useRef(0)
  const sending = useRef(false)
  const refresh = useCallback(async (start = false) => {
    const turn = ++revision.current
    const summary = { summary: true }
    let value = start ? null : await tab.call('designGet', summary, { timeoutMs: 3000 })
    if (turn !== revision.current) return
    if (!value?.active) value = await tab.call('designStart', summary, { timeoutMs: 6000 })
    if (turn === revision.current && value) {
      setInfo(current => JSON.stringify(current) === JSON.stringify(value) ? current : value)
    }
  }, [tab])

  useEffect(() => {
    let stopped = false
    let timer
    const poll = async (start = false) => {
      if (start || (tab.visible && !tab.userLocked() && !sending.current && !pending.current)) await refresh(start).catch(noop)
      if (!stopped) timer = setTimeout(poll, 700)
    }
    void poll(true)
    return () => {
      stopped = true
      revision.current += 1
      clearTimeout(timer)
      tab.call('designStop', { revert: true }, { timeoutMs: 6000 }).catch(noop)
    }
  }, [tab, state.url, refresh])

  const tool = info ? info.tool : 'edit'
  const selected = info ? info.selected : null
  const hint = tool === 'edit' ? (selected ? t('design.selected', { tag: selected.tag }) : t('design.hint'))
    : tool === 'freehand' ? t('design.draw') : t(`design.tool.${tool}`)
  const counts = (info && info.counts) || { edits: 0, annotations: 0 }
  const call = async (method, args) => {
    const turn = ++revision.current
    pending.current++
    try {
      await tab.call(method, args || {}, { timeoutMs: 6000 })
      if (revision.current === turn) await refresh().catch(noop)
      return true
    } catch (error) {
      const missingPin = method === 'designNoteText' && error?.code === 'NOT_FOUND'
      if (revision.current === turn) tab.toast(missingPin ? t('design.tool.note') : t('failed', { message: errorMessage(error) }), { kind: 'error' })
      return false
    } finally {
      pending.current--
    }
  }
  const resize = (delta) => {
    if (!selected) { tab.toast(t('design.hint')); return }
    const size = parseFloat(selected.styles.fontSize)
    call('designStyle', { property: 'font-size', value: `${Math.max(6, (Number.isFinite(size) ? size : 16) + delta)}px` })
  }
  const recolor = (value) => { if (!selected) { tab.toast(t('design.hint')); return } call('designStyle', { property: 'color', value }) }
  const applyNote = async () => {
    if (noteText.trim() && await call('designNoteText', { text: noteText })) {
      setNoteText(current => current === noteText ? '' : current)
    }
  }
  const send = async () => {
    if (sending.current) return
    sending.current = true
    try {
      await tab.call('designPrepareCapture', {}, { timeoutMs: 3000 }).catch(noop)
      const result = await tab.call('designGet', {}, { timeoutMs: 3000 })
      const total = result && result.counts ? result.counts.edits + result.counts.annotations : 0
      if (!result || total === 0) { tab.toast(hint); return }
      let frame
      try { frame = await captureVisible(tab) } catch (_) { frame = undefined }
      await sendDesignEdit(tab, result, frame)
      onExit()
    } catch (error) {
      tab.toast(t('failed', { message: errorMessage(error) }), { kind: 'error' })
    } finally {
      sending.current = false
    }
  }

  const toolBtn = (name, icon) => h('button', {
    type: 'button',
    'data-design-tool': name,
    className: cx('dbb-dtool', tool === name && 'dbb-on'),
    title: t(`design.tool.${name}`),
    'aria-label': t(`design.tool.${name}`),
    'aria-pressed': tool === name ? 'true' : 'false',
    onClick: () => call('designSetTool', { tool: name }),
  }, h(Icon, { name: icon }))

  return h('div', { className: 'dbb-designbar', role: 'toolbar', 'aria-label': t('design') },
    h('div', { className: 'dbb-dgroup' }, toolBtn('edit', 'textEdit'), toolBtn('freehand', 'edit'), toolBtn('box', 'box'), toolBtn('arrow', 'arrow'), toolBtn('note', 'note')),
    tool === 'note'
      ? h('input', {
        className: 'dbb-dnote',
        placeholder: t('design.note.prompt'),
        value: noteText,
        onChange: event => setNoteText(event.currentTarget.value),
        onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur() } },
        onBlur: applyNote,
      })
      : tool === 'edit' && selected ? h('div', { className: 'dbb-dgroup' },
        h('button', { type: 'button', className: 'dbb-dtool', title: t('design.smaller'), 'aria-label': t('design.smaller'), onClick: () => resize(-2) }, 'A−'),
        h('button', { type: 'button', className: 'dbb-dtool', title: t('design.bigger'), 'aria-label': t('design.bigger'), onClick: () => resize(2) }, 'A+'),
        h('label', { className: 'dbb-dcolor', title: t('design.color') }, h('input', { type: 'color', 'aria-label': t('design.color'), onChange: event => recolor(event.currentTarget.value) })),
        h('button', { type: 'button', className: 'dbb-dtool', title: t('design.hide'), 'aria-label': t('design.hide'), onClick: () => call('designHide', {}) }, h(Icon, { name: 'close' }))) : null,
    h('span', { className: 'dbb-dsel', title: hint }, hint),
    h('div', { className: 'dbb-dgroup' },
      h('span', { className: 'dbb-dcount' }, t('design.counts', { edits: counts.edits, notes: counts.annotations })),
      h('button', { type: 'button', className: 'dbb-dtool', title: t('design.undo'), 'aria-label': t('design.undo'), onClick: () => call('designUndo', {}) }, h(Icon, { name: 'undo' })),
      h('button', { type: 'button', className: 'dbb-dtool', title: t('design.clear'), 'aria-label': t('design.clear'), onClick: () => call('designClear', {}) }, h(Icon, { name: 'trash' })),
      h('button', { type: 'button', className: 'dbb-dtool dbb-dsend', title: t('design.send'), 'aria-label': t('design.send'), onClick: send }, h(Icon, { name: 'send' })),
      h('button', { type: 'button', className: 'dbb-dtool', title: t('design.exit'), 'aria-label': t('design.exit'), onClick: onExit }, h(Icon, { name: 'close' }))))
}

/** A small chip shown while hover/menus are frozen, with an exit button. */
function FreezeChip(props) {
  const { tab } = props
  useEffect(() => {
    tab.call('freezeStart', {}, { timeoutMs: 6000 }).catch(noop)
    return () => { tab.call('freezeStop', {}, { timeoutMs: 6000 }).catch(noop) }
  }, [tab])
  return h('div', { className: 'dbb-freeze-chip', role: 'status' },
    h(Icon, { name: 'freeze' }),
    h('span', null, t('freeze.on')),
    h('button', { type: 'button', className: 'dbb-chip-x', 'aria-label': t('close'), onClick: () => tab.store.patch({ frozen: false }) }, h(Icon, { name: 'close' })))
}

/** Records a user flow (clicks, input, navigations) across pages, then sends it to the chat. */
function RecordBar(props) {
  const { tab } = props
  const [count, setCount] = useState(0)
  const alive = useRef(true)
  const sending = useRef(false)
  const buffer = useRef([])
  const seen = useRef(new Set())
  const startAt = useRef(0)
  const startUrl = useRef('')
  const lastUrl = useRef('')

  // a step arrives as the page reports it and again with the next poll; doc and seq tell them apart
  const take = useCallback((doc, step) => {
    if (!step || typeof step !== 'object') return
    const key = `${doc}:${step.seq}`
    if (seen.current.has(key)) return
    seen.current.add(key)
    const { seq: _seq, at, ...rest } = step
    const t = Math.max(0, (Number(at) || Date.now()) - startAt.current)
    buffer.current.push({ ...rest, t })
    buffer.current.sort((a, b) => a.t - b.t)
    if (alive.current) setCount(buffer.current.length)
  }, [])

  const drain = useCallback((value) => {
    if (!value) return
    if (!value.active) {
      tab.call('recordStart', {}, { timeoutMs: 6000 }).then((started) => {
        const url = (started && started.url) || tab.state.url
        if (lastUrl.current && url && url !== lastUrl.current) take(`load:${seen.current.size}`, { seq: 0, at: Date.now(), type: 'navigate', url })
        lastUrl.current = url
      }, noop)
      return
    }
    for (const step of Array.isArray(value.steps) ? value.steps : []) take(value.doc, step)
    lastUrl.current = value.url || lastUrl.current
  }, [tab, take])

  useEffect(() => {
    alive.current = true
    startAt.current = Date.now()
    buffer.current = []
    seen.current = new Set()
    startUrl.current = tab.state.url
    lastUrl.current = tab.state.url
    tab.flowListeners.add(take)
    tab.call('recordStart', {}, { timeoutMs: 6000 }).then((value) => { if (value && value.url) { startUrl.current = value.url; lastUrl.current = value.url } }, noop)
    const timer = setInterval(() => { tab.call('recordGet', {}, { timeoutMs: 3000 }).then(drain, noop) }, 800)
    return () => { alive.current = false; clearInterval(timer); tab.flowListeners.delete(take); tab.call('recordStop', {}, { timeoutMs: 6000 }).catch(noop) }
  }, [tab, drain, take])

  const finish = async (deliver) => {
    if (sending.current) return
    sending.current = true
    try {
      if (deliver) {
        const value = await tab.call('recordGet', { flush: true }, { timeoutMs: 3000 }).catch(() => null)
        drain(value)
        let frame
        try { frame = await captureVisible(tab) } catch (_) { frame = undefined }
        await sendFlow(tab, { startUrl: startUrl.current, url: tab.state.url, durationMs: Date.now() - startAt.current, steps: buffer.current }, frame)
      }
    } catch (error) {
      tab.toast(t('failed', { message: errorMessage(error) }), { kind: 'error' })
    } finally {
      sending.current = false
      tab.store.patch({ recording: false })
    }
  }

  return h('div', { className: 'dbb-recordbar', role: 'status' },
    h('span', { className: 'dbb-rec-dot' }),
    h('span', null, t('record.on', { count })),
    h('button', { type: 'button', className: 'dbb-btn dbb-primary', onClick: () => finish(true) }, t('record.stop')),
    h('button', { type: 'button', className: 'dbb-btn', onClick: () => finish(false) }, t('record.discard')))
}
