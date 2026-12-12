/* ------------------------------------------------------------------ */
/* React UI: the tab body (toolbar, address bar, page area, element   */
/* picker, region selection, menus, console, find bar, banners) and   */
/* the live tab title.                                                */
/* ------------------------------------------------------------------ */

const ICON_PATHS = {
  monitor: ['M3 4h18v13H3z', 'M12 17v3', 'M8 20h8'],
  storage: ['M4 7a8 3 0 1 0 16 0a8 3 0 1 0-16 0', 'M4 7v10c0 4 16 4 16 0V7', 'M4 12c0 4 16 4 16 0'],
  browser: ['M5 4.5h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2z', 'M3 9h18', 'M7 6.8h.2', 'M7 16l3-3 2 2 4-4'],
  back: ['M15 5l-7 7 7 7'],
  forward: ['M9 5l7 7-7 7'],
  reload: ['M19.5 12a7.5 7.5 0 1 1-2.2-5.3', 'M19.5 4.5v4h-4'],
  stop: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  pick: ['M4 9V5a1 1 0 0 1 1-1h4', 'M15 4h4a1 1 0 0 1 1 1v4', 'M4 15v4a1 1 0 0 0 1 1h4', 'M12 12l8 3-3.4 1.3L15.3 20z'],
  region: ['M4 7V5a1 1 0 0 1 1-1h2', 'M11 4h2', 'M17 4h2a1 1 0 0 1 1 1v2', 'M20 11v2', 'M20 17v2a1 1 0 0 1-1 1h-2', 'M13 20h-2', 'M7 20H5a1 1 0 0 1-1-1v-2', 'M4 13v-2'],
  quote: ['M6 8h4v4c0 2.6-1.3 4.3-4 5', 'M14 8h4v4c0 2.6-1.3 4.3-4 5'],
  more: ['M5.5 12h.01', 'M12 12h.01', 'M18.5 12h.01'],
  lock: ['M7.5 11V8.5a4.5 4.5 0 0 1 9 0V11', 'M6 11h12v9H6z'],
  warn: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  shield: ['M12 3.5l7 2.8v5.2c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6.3z', 'M9.5 9.5l5 5', 'M14.5 9.5l-5 5'],
  globe: ['M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17z', 'M3.5 12h17', 'M12 3.5c2.3 2.3 3.5 5.1 3.5 8.5s-1.2 6.2-3.5 8.5c-2.3-2.3-3.5-5.1-3.5-8.5s1.2-6.2 3.5-8.5z'],
  console: ['M4 5h16v14H4z', 'M7.5 9.5l3 2.5-3 2.5', 'M12.5 15h4'],
  find: ['M10.5 4.5a6 6 0 1 0 0 12a6 6 0 1 0 0-12z', 'M15 15l5 5'],
  close: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  device: ['M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z', 'M11 18h2'],
  camera: ['M4 8h3.2l1.6-2.2h6.4L16.8 8H20v11H4z', 'M12 10.5a3 3 0 1 0 0 6a3 3 0 1 0 0-6z'],
  page: ['M7 3.5h7l4 4v13H7z', 'M14 3.5v4h4', 'M9.5 12h6', 'M9.5 15h6'],
  pdf: ['M7 3.5h7l4 4v13H7z', 'M14 3.5v4h4', 'M9.5 14.5h6', 'M12.5 11.5v6'],
  copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
  external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
  tools: ['M8.5 8l-4 4 4 4', 'M15.5 8l4 4-4 4', 'M13.5 5l-3 14'],
  reset: ['M4.5 12a7.5 7.5 0 1 0 2.2-5.3', 'M4.5 4.5v4h4'],
  trash: ['M5 7h14', 'M10 4h4', 'M7 7l1 13h8l1-13'],
  pause: ['M9 6v12', 'M15 6v12'],
  play: ['M8 5.5v13l10-6.5z'],
  zoomIn: ['M10.5 4.5a6 6 0 1 0 0 12a6 6 0 1 0 0-12z', 'M15 15l5 5', 'M10.5 8v5', 'M8 10.5h5'],
  zoomOut: ['M10.5 4.5a6 6 0 1 0 0 12a6 6 0 1 0 0-12z', 'M15 15l5 5', 'M8 10.5h5'],
  up: ['M6 15l6-6 6 6'],
  down: ['M6 9l6 6 6-6'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  bot: ['M7 8h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z', 'M12 4.5V8', 'M9.5 13h.01', 'M14.5 13h.01'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  image: ['M4 5h16v14H4z', 'M4 16l5-5 4 4 3-3 4 4', 'M15.5 8.5h.01'],
  edit: ['M4 20h4L18.5 9.5a2 2 0 0 0-2.8-2.8L5 17v3z', 'M14 7l3 3'],
  textEdit: ['M4.5 8V5h15v3', 'M12 5v14', 'M8.5 19h7'],
  freeze: ['M12 3v18', 'M3 12h18', 'M5.5 5.5l13 13', 'M18.5 5.5l-13 13'],
  record: ['M12 5a7 7 0 1 0 0 14a7 7 0 1 0 0-14z'],
  box: ['M4.5 4.5h15v15h-15z'],
  arrow: ['M4 20L20 4', 'M11 4h9v9'],
  note: ['M5 4.5h14a1 1 0 0 1 1 1V15a1 1 0 0 1-1 1H9l-4 4V5.5a1 1 0 0 1 1-1z'],
  undo: ['M9 7L4 12l5 5', 'M4 12h10a6 6 0 0 1 0 12h-1'],
  send: ['M5 12l15-7-7 15-2.5-5.5z'],
  shieldCheck: ['M12 3.5l7 2.8v5.2c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6.3z', 'M9 12l2.2 2.2L15.5 10'],
  unlock: ['M7.5 11V8.5a4.5 4.5 0 0 1 8.6-1.9', 'M6 11h12v9H6z', 'M12 14.5v2'],
  settings: ['M4 7h10', 'M18 7h2', 'M16 5v4', 'M4 17h4', 'M12 17h8', 'M10 15v4'],
}

function Icon(props) {
  const paths = ICON_PATHS[props.name] || ICON_PATHS.globe
  return h('svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: props.name === 'more' ? 3 : 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, paths.map((d, index) => h('path', { key: index, d })))
}

function ToolButton(props) {
  const { icon, label, onClick, disabled, pressed, badge, warn } = props
  return h('span', { className: 'dbb-tool-wrap', 'data-tool': icon },
    h('button', {
      type: 'button',
      className: cx('dbb-tool', warn && 'dbb-tool-warn'),
      title: label,
      'aria-label': label,
      'aria-haspopup': icon === 'more' ? 'menu' : undefined,
      'aria-expanded': icon === 'more' ? pressed : undefined,
      disabled: Boolean(disabled),
      'aria-pressed': pressed === undefined ? undefined : pressed ? 'true' : 'false',
      onClick,
    }, h(Icon, { name: icon })),
    badge ? h('span', { className: 'dbb-badge-count' }, badge > 99 ? '99+' : String(badge)) : null)
}

function Kbd(props) {
  return h('span', { className: 'dbb-kbd' }, props.children)
}

function primaryKey() {
  return isMacPlatform() ? '⌘' : 'Ctrl'
}

function BrowserBody(props) {
  const info = props.useTabInfo()
  const dock = info.tab
  const session = props.browserSession instanceof SessionBrowser ? props.browserSession : manager.session(props.sessionId)
  const saved = typeof props.useStore === 'function' ? props.useStore(store => (store && store.byTab ? store.byTab[dock.id] : undefined)) : undefined
  const tab = useMemo(() => {
    const fresh = !session.tabs.has(dock.id)
    const created = session.ensureTab(dock.id)
    if (fresh) created.profile = profileName(((dock.navigation && dock.navigation.params) || {}).profile) || profileName(saved && saved.profile)
    return created
  }, [session, dock.id])
  const state = useStore(tab.store)
  const toasts = useStore(tab.toasts)
  const config = useStore(transport.settings)
  const rootRef = useRef(null)
  const contentRef = useRef(null)
  const viewportRef = useRef(null)
  const addressRef = useRef(null)
  const moreRef = useRef(null)
  const [menu, setMenu] = useState(null)
  const [draft, setDraft] = useState(null)
  const [problem, setProblem] = useState('')
  const bridge = desktopBridge()

  useLayoutEffect(() => {
    const content = contentRef.current
    tab.contentRoot = content
    tab.attach(viewportRef.current)
    return () => {
      if (tab.contentRoot === content) tab.contentRoot = undefined
      tab.detach()
    }
  }, [tab])

  useEffect(() => {
    tab.openTabAction = dock.actions ? dock.actions.openTab : undefined
    tab.closeAction = dock.actions ? dock.actions.close : undefined
  }, [tab, dock.actions])

  const visible = dock.visible !== false
  useEffect(() => {
    tab.visible = visible
    if (visible) session.noteVisibleTab(tab)
    manager.changed()
  }, [tab, session, visible])

  useEffect(() => {
    const bind = dock.actions && dock.actions.bindCommands
    return typeof bind === 'function' ? bind({ refresh: () => { if (!tab.userLocked()) tab.reload() } }) : undefined
  }, [tab, dock.actions])

  useEffect(() => {
    const signal = dock.signal
    if (!signal) return undefined
    const onAbort = () => session.closeTab(tab.id, !manager.isTabOpen(session.id, tab.id))
    if (signal.aborted) {
      onAbort()
      return undefined
    }
    signal.addEventListener('abort', onAbort, { once: true })
    return () => signal.removeEventListener('abort', onAbort)
  }, [tab, session, dock.signal])

  const revision = dock.navigation ? Number(dock.navigation.revision) || 0 : 0
  useEffect(() => {
    const params = (dock.navigation && dock.navigation.params) || {}
    if (revision > tab.lastRevision) {
      tab.lastRevision = revision
      if (typeof params.url === 'string' && params.url !== '' && (!tab.userLocked() || session.openWaiters.has(params.open))) {
        const parsed = parseAddress(params.url, settings().searchUrl)
        if (parsed.ok) void tab.navigate(parsed.url)
        else tab.store.patch({ error: { code: undefined, description: addressError(parsed.reason), url: clip(params.url, 300) } })
      }
      if (typeof params.open === 'string') session.resolveOpen(params.open, tab)
      return
    }
    const current = tab.state
    if (!current.started && !current.restore && !tab.pending && saved && isWebUrl(saved.url)) {
      tab.store.patch({ restore: { url: saved.url, title: saved.title || hostOf(saved.url) } })
    }
  }, [tab, session, revision, saved])

  useEffect(() => {
    setDraft(null)
    setMenu(null)
    if (tab.state.frozen) tab.store.patch({ frozen: false })
  }, [tab, state.url])

  const setMode = useCallback(mode => tab.store.patch({ mode, contextMenu: undefined }), [tab])
  const page = isWebUrl(state.url) && state.started && !state.error && !state.crashed
  const lockedNow = tab.userLocked()
  const agentBusy = lockedNow || (Boolean(state.activity || state.turn) && !state.paused && !state.takeover)
  useLayoutEffect(() => {
    if (!lockedNow) return
    setMenu(null)
    setDraft(null)
    setProblem('')
    const current = tab.state
    if (current.findOpen) tab.stopFind()
    if (current.contextMenu || current.consoleOpen || current.findOpen || current.frozen || ['pick', 'region'].includes(current.mode)) {
      tab.store.patch({
        contextMenu: undefined, consoleOpen: false, findOpen: false, frozen: false,
        mode: current.mode === 'design' ? 'design' : 'idle',
      })
    }
  }, [tab, lockedNow])
  const togglePick = useCallback(() => {
    if (!isWebUrl(tab.state.url) || tab.userLocked()) return
    setMode(tab.state.mode === 'pick' ? 'idle' : 'pick')
  }, [tab, setMode])
  const toggleRegion = useCallback(() => {
    if (!isWebUrl(tab.state.url) || tab.userLocked()) return
    setMode(tab.state.mode === 'region' ? 'idle' : 'region')
  }, [tab, setMode])
  const toggleDesign = useCallback(() => {
    if (!isWebUrl(tab.state.url) || tab.userLocked()) return
    setMode(tab.state.mode === 'design' ? 'idle' : 'design')
  }, [tab, setMode])
  const toggleFreeze = useCallback(() => {
    if (!isWebUrl(tab.state.url) || tab.userLocked()) return
    const next = !tab.state.frozen
    const patch = { frozen: next }
    if (next && tab.state.mode === 'idle') patch.mode = 'pick'
    tab.store.patch(patch)
  }, [tab])
  const toggleRecord = useCallback(() => {
    if (!isWebUrl(tab.state.url) || tab.userLocked()) return
    tab.store.patch({ recording: !tab.state.recording })
  }, [tab])
  const focusAddress = useCallback(() => {
    try {
      addressRef.current.focus()
      addressRef.current.select()
    } catch (_) { /* best effort */ }
  }, [])

  useEffect(() => {
    const listener = (action) => {
      if (tab.userLocked()) return
      if (action === 'pick') togglePick()
      else if (action === 'region') toggleRegion()
      else if (action === 'find') tab.store.patch({ findOpen: true })
      else if (action === 'address') focusAddress()
    }
    tab.keyListeners.add(listener)
    return () => tab.keyListeners.delete(listener)
  }, [tab, togglePick, toggleRegion, focusAddress])

  const report = useCallback((error) => {
    tab.toast(t('failed', { message: errorMessage(error) }), { kind: 'error' })
  }, [tab])
  const attempt = fn => async (...args) => {
    try { await fn(...args) } catch (error) { report(error) }
  }

  const onKeyDown = (event) => {
    if (tab.userLocked()) return
    const primary = event.ctrlKey || event.metaKey
    let handled = true
    if (primary && event.shiftKey && !event.altKey && event.code === 'KeyC') togglePick()
    else if (primary && event.shiftKey && !event.altKey && event.code === 'KeyS') toggleRegion()
    else if (primary && !event.shiftKey && !event.altKey && event.code === 'KeyF' && page) tab.store.patch({ findOpen: true })
    else if (primary && !event.shiftKey && !event.altKey && event.code === 'KeyL') focusAddress()
    else if (event.key === 'Escape' && state.mode !== 'idle') setMode('idle')
    else handled = false
    if (handled) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const submitAddress = (event) => {
    event.preventDefault()
    if (tab.userLocked()) return
    const parsed = parseAddress(draft === null ? state.url : draft, config.searchUrl)
    if (!parsed.ok) {
      if (parsed.reason !== 'empty') {
        setProblem(addressError(parsed.reason))
        setTimeout(() => setProblem(''), 3500)
      }
      return
    }
    setProblem('')
    setDraft(null)
    tab.userFlow('goto', parsed.url)
    void tab.navigate(parsed.url)
    try { addressRef.current.blur() } catch (_) { /* best effort */ }
  }

  const closeMenu = useCallback(() => {
    setMenu(null)
  }, [])
  const closeContext = useCallback(() => tab.store.patch({ contextMenu: undefined }), [tab])

  const openMore = () => {
    if (tab.userLocked()) return
    if (menu) {
      closeMenu()
      return
    }
    closeContext()
    const root = rootRef.current
    const button = moreRef.current
    if (!root || !button) return
    const outer = root.getBoundingClientRect()
    const rect = button.getBoundingClientRect()
    setMenu({ x: rect.right - outer.left, y: rect.bottom - outer.top + 4 })
  }

  const shotVisible = attempt(async () => {
    if (!(await tab.reveal())) throw fail('NOT_VISIBLE', t('image.unavailable'))
    await sendScreenshot(tab, await captureVisible(tab), false)
  })
  const shotFull = attempt(async () => {
    if (!(await tab.reveal())) throw fail('NOT_VISIBLE', t('image.unavailable'))
    await sendScreenshot(tab, await captureFullPage(tab), true)
  })
  const quoteSelection = attempt(async () => {
    await sendTextSelection(tab, await tab.call('selection', {}))
  })
  const savePdf = attempt(async () => {
    const element = tab.requireElement()
    const data = await withTimeout(element.printToPDF({ printBackground: true, pageSize: 'A4' }), 60_000, 'PDF_FAILED', 'printing timed out')
    const stored = await postCapture({
      sessionId: session.id,
      kind: 'pdf',
      pdfBase64: base64FromBytes(data instanceof Uint8Array ? data : new Uint8Array(data)),
      fileName: tab.state.title || hostOf(tab.state.url),
    })
    tab.toast(t('pdf.saved', { path: stored.path }), { ttl: 10_000, action: { label: t('ctx.copy'), run: () => { void copyText(stored.path) } } })
  })
  const clearSite = attempt(async () => {
    const value = await tab.call('clearStorage', {}, { timeoutMs: 20_000 })
    tab.toast(t('site.cleared', { what: Array.isArray(value.cleared) ? value.cleared.join(', ') : String(value.cleared || value.origin || '') }))
    tab.reload()
  })
  const resetSession = () => {
    session.reset()
    tab.toast(t('session.resetDone'))
  }
  const openSettings = () => {
    if (!openBrowserSettings()) tab.toast(t('settings.openHint'))
  }
  const chooseDevice = attempt(async key => {
    if (tab.userLocked()) return
    const preset = key ? DEVICES[key] : undefined
    const reload = tab.setEmulation(preset ? { device: key, ...preset } : undefined)
    await tab.syncDevice()
    if (reload && tab.state.url) tab.reload()
  })

  const policy = { allowedHosts: config.allowedHosts, blockedHosts: config.blockedHosts }
  const lead = addressIcon(state.url, policy)
  const contextMenu = !lockedNow && state.contextMenu
  let contextPosition
  if (contextMenu && rootRef.current && tab.element) {
    const outer = rootRef.current.getBoundingClientRect()
    const guest = tab.element.getBoundingClientRect()
    contextPosition = { x: guest.left - outer.left + contextMenu.x, y: guest.top - outer.top + contextMenu.y }
  }

  let center = null
  if (!bridge) center = h('div', { className: 'dbb-center' }, h('div', { className: 'dbb-start-icon' }, h(Icon, { name: 'globe' })), h('p', null, t('desktopOnly')))
  else if (state.crashed) center = h(CrashScreen, { onRestart: () => tab.reload() })
  else if (state.error && isProxyProblem(state.error.code)) center = h(ProxyScreen, { error: state.error, choice: state.proxyChoice, onRestore: () => { void tab.restoreProxy() }, onRetry: isWebUrl(state.error.url || state.url) ? () => tab.reload() : undefined })
  else if (state.error) center = h(ErrorScreen, { error: state.error, choice: state.proxyChoice, onRetry: isWebUrl(state.error.url || state.url) ? () => tab.reload() : undefined })
  else if (!state.started && state.restore) center = h(RestoreScreen, { restore: state.restore, onRestore: () => { void tab.navigate(state.restore.url) } })
  else if (!state.started) center = h(StartScreen, { scope: config.cookieScope })

  const moreMenu = menu && !lockedNow ? h(MoreMenu, {
    tab, page, position: menu, trigger: moreRef, onClose: closeMenu,
    actions: {
      device: chooseDevice, pick: togglePick, region: toggleRegion, design: toggleDesign, freeze: toggleFreeze, record: toggleRecord,
      visible: shotVisible, full: shotFull, quote: quoteSelection, pdf: savePdf,
      clear: clearSite, reset: resetSession, settings: openSettings,
      find: () => tab.store.patch({ findOpen: true }),
      console: () => tab.store.patch({ consoleOpen: !tab.state.consoleOpen }),
      copy: attempt(async () => { if (await copyText(tab.state.url)) tab.toast(t('copied')) }),
      external: () => window.open(tab.state.url, '_blank', 'noopener,noreferrer'),
    },
  }) : null

  const ctxMenu = contextMenu && contextPosition ? h(Popup, { x: contextPosition.x, y: contextPosition.y, onClose: closeContext, label: t('more') },
    contextMenu.selectionText ? h(MenuItem, { icon: 'quote', label: t('ctx.quote'), onClose: closeContext, onSelect: attempt(() => sendTextSelection(tab, { text: contextMenu.selectionText })) }) : null,
    contextMenu.selectionText ? h(MenuItem, { icon: 'copy', label: t('ctx.copy'), onClose: closeContext, onSelect: attempt(() => copyText(contextMenu.selectionText)) }) : null,
    isWebUrl(contextMenu.linkURL) ? h(MenuItem, {
      icon: 'external',
      label: t('ctx.openLink'),
      onClose: closeContext,
      onSelect: () => {
        if (tab.openTabAction) tab.openTabAction(manager.kind, { params: { url: contextMenu.linkURL, ...(tab.profile ? { profile: tab.profile } : {}) }, revealIfOpened: false })
        else {
          tab.userFlow('goto', contextMenu.linkURL)
          void tab.navigate(contextMenu.linkURL)
        }
      },
    }) : null,
    isWebUrl(contextMenu.linkURL) ? h(MenuItem, { icon: 'link', label: t('ctx.copyLink'), onClose: closeContext, onSelect: attempt(async () => { if (await copyText(contextMenu.linkURL)) tab.toast(t('copied')) }) }) : null,
    isWebUrl(contextMenu.srcURL) ? h(MenuItem, { icon: 'image', label: t('ctx.copyImage'), onClose: closeContext, onSelect: attempt(async () => { if (await copyText(contextMenu.srcURL)) tab.toast(t('copied')) }) }) : null,
    h(MenuItem, {
      icon: 'pick',
      label: t('ctx.pick'),
      onClose: closeContext,
      onSelect: attempt(async () => {
        const factor = pageZoom(tab)
        await sendElement(tab, await tab.call('pick', { x: contextMenu.x / factor, y: contextMenu.y / factor, maxHtml: 4000 }, { timeoutMs: 8000 }))
      }),
    }),
    h(MenuItem, { icon: 'camera', label: t('shot.visible'), onClose: closeContext, onSelect: shotVisible })) : null

  return h('div', { ref: rootRef, className: 'dbb-root', 'data-dsh-better-browser': 'tab', 'data-locked': lockedNow, onKeyDown },
    h('div', { className: 'dbb-toolbar', title: lockedNow ? t('lock.controls') : undefined },
      h(ToolButton, { icon: 'back', label: t('back'), disabled: lockedNow || !state.canGoBack, onClick: () => { if (tab.goBack()) tab.userFlow('back') } }),
      h(ToolButton, { icon: 'forward', label: t('forward'), disabled: lockedNow || !state.canGoForward, onClick: () => { if (tab.goForward()) tab.userFlow('forward') } }),
      state.loading
        ? h(ToolButton, { icon: 'stop', label: t('stop'), disabled: lockedNow, onClick: () => tab.stop() })
        : h(ToolButton, { icon: 'reload', label: t('reload'), disabled: lockedNow || (!state.url && !state.restore), onClick: () => { tab.userFlow('reload'); tab.reload() } }),
      h('form', { className: 'dbb-address-box', onSubmit: submitAddress },
        h('span', { className: cx('dbb-address-icon', lead.warn && 'dbb-warn'), title: lead.title || undefined }, h(Icon, { name: lead.icon })),
        h('input', {
          ref: addressRef,
          className: 'dbb-address',
          value: draft === null ? state.url : draft,
          placeholder: t('address.placeholder'),
          'aria-label': t('address.placeholder'),
          spellCheck: false,
          autoComplete: 'off',
          disabled: !bridge || lockedNow,
          onChange: event => setDraft(event.currentTarget.value),
          onFocus: event => event.currentTarget.select(),
          onKeyDown: (event) => {
            if (event.key !== 'Escape') return
            setDraft(null)
            setProblem('')
            event.currentTarget.blur()
          },
        }),
        problem ? h('div', { className: 'dbb-address-error', role: 'alert' }, problem) : null),
      config.securityPreset === 'full' ? h(ToolButton, { icon: 'unlock', label: t('full.badge'), disabled: lockedNow, warn: true, onClick: openSettings }) : null,
      h(ToolButton, { icon: 'pick', label: t('pick'), disabled: !page || lockedNow, pressed: state.mode === 'pick', onClick: togglePick }),
      h(ToolButton, { icon: 'region', label: t('region'), disabled: !page || lockedNow, pressed: state.mode === 'region', onClick: toggleRegion }),
      h(ToolButton, { icon: 'edit', label: t('design'), disabled: !page || lockedNow, pressed: state.mode === 'design', onClick: toggleDesign }),
      h(ToolButton, { icon: 'freeze', label: t('freeze'), disabled: !page || lockedNow, pressed: Boolean(state.frozen), onClick: toggleFreeze }),
      h(ToolButton, { icon: 'record', label: t('record'), disabled: !page || lockedNow, pressed: Boolean(state.recording), onClick: toggleRecord }),
      h(ToolButton, { icon: 'console', label: t('console'), disabled: lockedNow, pressed: state.consoleOpen, badge: state.consoleErrors, onClick: () => tab.store.patch({ consoleOpen: !tab.state.consoleOpen }) }),
      h('span', { ref: moreRef, className: 'dbb-tool-wrap' }, h(ToolButton, { icon: 'more', label: t('more'), disabled: lockedNow, pressed: Boolean(menu) && !lockedNow, onClick: openMore })),
      state.loading ? h('div', { className: 'dbb-progress' }) : null),
    h(TabNotices, { tab, state, locked: lockedNow }),
    agentBusy && !lockedNow ? h(AgentPanel, { tab, state }) : null,
    h('div', { ref: contentRef, className: 'dbb-content' },
      h('div', { ref: viewportRef, className: cx('dbb-viewport', state.emulation && 'dbb-emulated', (state.error || state.crashed) && 'dbb-hidden') }),
      center,
      state.mode === 'pick' && page ? h(PickOverlay, { tab, onExit: () => setMode('idle') }) : null,
      state.mode === 'region' && page ? h(RegionOverlay, { tab, onExit: () => setMode('idle') }) : null,
      page ? h('div', { className: 'dbb-tool-stack' },
        state.mode === 'design' ? h(DesignBar, { tab, onExit: () => setMode('idle') }) : null,
        state.recording ? h(RecordBar, { tab }) : null,
        !lockedNow && state.findOpen ? h(FindBar, { tab, find: state.find, onClose: () => tab.store.patch({ findOpen: false }) }) : null) : null,
      state.frozen && page ? h(FreezeChip, { tab }) : null,
      agentBusy ? h('div', { className: 'dbb-agent-frame', 'aria-hidden': true }) : null,
      lockedNow ? h(ExclusiveControl, { tab, state }) : null,
      config.showAgentCursor && !state.takeover && !state.paused ? h(AgentCursor, { tab }) : null,
      state.linkHover && !center ? h('div', { className: 'dbb-link-status' }, state.linkHover) : null,
      state.emulation ? h('div', { className: 'dbb-emulation-chip' }, `${deviceLabel(state.emulation)} · ${state.emulation.width}×${state.emulation.height}${state.fit < 1 ? ` · ${Math.round(state.fit * 100)}% (${t('emulation.fit')})` : ''}`) : null,
      toasts.length ? h('div', { className: 'dbb-toasts', role: 'status' }, toasts.map(item => h('div', { key: item.id, className: cx('dbb-toast', item.kind === 'error' && 'dbb-error') },
        h('span', null, item.text),
        item.action ? h('button', { type: 'button', onClick: () => { tab.dismissToast(item.id); item.action.run() } }, item.action.label) : null))) : null),
    !lockedNow && state.consoleOpen ? h(ConsolePanel, { tab, revision: state.consoleRevision, onClose: () => tab.store.patch({ consoleOpen: false }) }) : null,
    moreMenu,
    ctxMenu)
}

/* ---------------- tab title ---------------- */

function BrowserTitle(props) {
  const info = props.useTabInfo()
  const dock = info.tab
  useStore(manager.revision)
  useStore(transport.settings)
  const live = manager.findTab(dock.id)
  const state = useStore(live ? live.store : undefined)
  const titleRef = useRef(null)
  const locked = Boolean(live?.userLocked())
  useLayoutEffect(() => {
    if (locked) return guardDock(titleRef.current, live)
  }, [live, locked, info.panel?.id, dock.visible])
  const saved = typeof props.useStore === 'function' ? props.useStore(store => (store && store.byTab ? store.byTab[dock.id] : undefined)) : undefined
  const fallback = typeof dock.title === 'string' && dock.title ? dock.title : t('tab.title')
  const title = (state && (state.title || (state.restore && state.restore.title))) || (saved && saved.title) || fallback
  const profile = (live && live.profile) || profileName(saved && saved.profile)
  return h('span', { ref: titleRef, className: 'dbb-title', 'data-locked': locked, title: locked ? t('lock.controls') : profile ? `${title} — ${t('profile.title', { name: profile })}` : title },
    h('span', { className: 'dbb-title-icon' }, h(Icon, { name: locked ? 'lock' : state && state.loading ? 'reload' : 'browser' })),
    profile ? h('span', { className: 'dbb-title-profile' }, profile) : null,
    h('span', { className: 'dbb-title-text' }, title),
    state && (state.activity || state.turn || state.locked) && !state.paused && !state.takeover ? h('span', { className: 'dbb-title-dot', 'aria-hidden': 'true' }) : null)
}
