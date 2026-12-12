/* ---------------- one chat ---------------- */

class SessionBrowser {
  constructor(id) {
    this.id = id
    this.disposed = false
    this.tabs = new Map()
    this.handleSeq = 0
    this.generation = 1
    this.actions = undefined
    this.activeId = undefined
    this.openWaiters = new Map()
    /** Pairs of origins the user let talk between a page and its popup tab in this chat, and the ones being asked. */
    this.popupPairs = new Set()
    this.popupAsks = new Map()
    /** Loaded sign-ins waiting for a tab of their jar to open their other sites. */
    this.pendingStates = []
    /** The agent's trace while browser_trace records; the finished video waits in traceVideo for the host. */
    this.trace = undefined
    this.traceVideo = undefined
    this.finishingVideo = undefined
  }

  startTrace(options) {
    this.discardTrace()
    this.trace = {
      since: Date.now(),
      screenshots: options.screenshots !== false,
      console: [],
      navigations: [],
      requests: [],
      dialogs: [],
      dropped: 0,
      video: options.video ? new TraceVideo(this) : undefined,
    }
    if (this.trace.video) this.trace.video.start()
    for (const tab of this.tabs.values()) tab.syncTrace()
    return this.trace
  }

  traceEvent(kind, tab, entry) {
    const trace = this.trace
    if (!trace) return
    const list = trace[kind]
    if (list.length >= TRACE_LIMITS[kind]) {
      trace.dropped += 1
      return
    }
    list.push({ at: Date.now() - trace.since, tabId: tab.handle, ...entry })
  }

  async stopTrace() {
    const trace = this.trace
    if (!trace) return undefined
    this.trace = undefined
    for (const tab of this.tabs.values()) tab.syncTrace()
    let video
    if (trace.video) {
      this.finishingVideo = trace.video
      let recorded
      try {
        recorded = await trace.video.stop()
        // A new recording or session disposal invalidates the unflushed file.
        if (this.finishingVideo !== trace.video) return undefined
      } finally {
        if (this.finishingVideo === trace.video) this.finishingVideo = undefined
      }
      if (recorded.blob && recorded.blob.size > 0) {
        this.traceVideo = { id: randomId(), blob: recorded.blob }
        video = { id: this.traceVideo.id, size: recorded.blob.size, mime: recorded.blob.type || 'video/webm', frames: recorded.frames, ...(recorded.truncated ? { truncated: true } : {}) }
      } else {
        video = { error: recorded.error || 'no frame could be captured (the DSH window was hidden or the tab was not on screen)' }
      }
    }
    return {
      durationMs: Date.now() - trace.since,
      console: trace.console,
      navigations: trace.navigations,
      requests: trace.requests,
      dialogs: trace.dialogs,
      dropped: trace.dropped,
      ...(video ? { video } : {}),
    }
  }

  discardTrace() {
    this.trace?.video?.cancel()
    this.finishingVideo?.cancel()
    this.finishingVideo = undefined
    this.trace = undefined
    this.traceVideo = undefined
  }

  allocateHandle() {
    this.handleSeq += 1
    return `t${this.handleSeq}`
  }

  ensureTab(dockTabId) {
    let tab = this.tabs.get(dockTabId)
    if (!tab) {
      tab = new BrowserTab(this, dockTabId)
      this.tabs.set(dockTabId, tab)
      if (this.activeId === undefined) this.activeId = dockTabId
      manager.changed()
    }
    return tab
  }

  closeTab(dockTabId, forget) {
    const tab = this.tabs.get(dockTabId)
    if (!tab) return
    tab.dispose()
    this.tabs.delete(dockTabId)
    if (this.activeId === dockTabId) this.activeId = undefined
    if (forget) {
      try { if (this.actions) this.actions.forget(dockTabId) } catch (_) { /* store gone */ }
    }
    manager.changed()
  }

  tabByHandle(handle) {
    for (const tab of this.tabs.values()) if (tab.handle === handle || tab.id === handle) return tab
    return undefined
  }

  // Dock focus is a user preference, not a request to redirect the agent's next command.
  // Explicit browser_tabs selection and navigation still set activeId directly.
  noteVisibleTab(tab) {
    const current = this.tabs.get(this.activeId)
    if (!current || current.disposed || !current.userLocked()) this.activeId = tab.id
  }

  activeTab() {
    const active = this.activeId === undefined ? undefined : this.tabs.get(this.activeId)
    if (active && !active.disposed) return active
    let latest
    for (const tab of this.tabs.values()) {
      if (tab.visible) return tab
      if (!latest || tab.createdAt > latest.createdAt) latest = tab
    }
    return latest
  }

  resolveTab(handle) {
    if (handle) {
      const tab = this.tabByHandle(String(handle))
      if (!tab) throw fail('NO_TAB', `tab ${handle} does not exist in this chat; use browser_tabs to list tabs`)
      return tab
    }
    const tab = this.activeTab()
    if (!tab) throw fail('NO_TAB', 'this chat has no browser tab; open one with browser_navigate')
    return tab
  }

  list() {
    return [...this.tabs.values()].sort((a, b) => a.createdAt - b.createdAt).map(tab => tab.summary())
  }

  /** Tabs with the same named profile share one jar within the scope (the chat for cookieScope tab). */
  async storageKey(tab, signal) {
    const scope = settings().cookieScope
    const generation = this.generation
    const profile = tab.profile
    if (scope === 'workspace') {
      const key = await manager.workspaceKey(this.id, signal)
      if (key) {
        const named = profile ? `${key}#${PLUGIN_ID}-p-${profile}` : key
        return generation > 1 ? `${named}#${PLUGIN_ID}-g${generation}` : named
      }
    }
    if (profile) return `${PLUGIN_ID}:chat:${this.id}:p:${profile}:g${generation}`
    if (scope === 'tab') return `${PLUGIN_ID}:tab:${this.id}:${tab.id}:g${generation}`
    return `${PLUGIN_ID}:chat:${this.id}:g${generation}`
  }

  scopeNote() {
    const scope = settings().cookieScope
    if (scope === 'tab') return 'every tab has its own cookie jar'
    if (scope === 'workspace') return 'tabs of chats in the same workspace folder share cookies'
    return 'this chat has its own cookie jar, separate from other chats'
  }

  persist(dockTabId, entry) {
    try { if (this.actions) this.actions.remember(dockTabId, entry) } catch (_) { /* store gone */ }
  }

  /** The tab-opening action bound to this chat, if the chat can open tabs now. */
  openAction() {
    for (const tab of this.tabs.values()) if (tab.openTabAction && tab.container) return tab.openTabAction
    if (manager.ctx && manager.mountedSession() === this.id) {
      return (kind, options) => manager.ctx.sidebarRight.openTab(kind, options)
    }
    return undefined
  }

  /** Reserve a slot before asking the dock: it may mount asynchronously, or
   * synchronously call resolveOpen from inside the opening action. */
  async openNewTab(url, signal, profile, open = this.openAction()) {
    if (signal?.aborted) throw abortReason(signal)
    if (this.disposed) throw fail('UNAVAILABLE', 'the browser session was closed')
    const occupied = this.tabs.size + this.openWaiters.size
    if (occupied >= Math.max(1, Number(settings().maxTabs) || 8)) {
      throw fail('TOO_MANY_TABS', `this chat already has ${occupied} browser tabs open or opening (maxTabs); close one with browser_tabs`)
    }
    if (!open) throw fail('SESSION_NOT_VISIBLE', 'new browser tabs can be opened only while this chat is on screen in DSH Desktop; switch to the chat and retry')
    const token = randomId().slice(0, 16)
    const appeared = this.waitOpen(token, signal)
    const refused = error => this.openWaiters.get(token)?.(undefined, fail('SESSION_NOT_VISIBLE', `the sidebar refused to open a tab: ${errorMessage(error)}`))
    try {
      const params = { ...(url ? { url } : {}), open: token, ...(profile ? { profile } : {}) }
      Promise.resolve(open(manager.kind, { params, revealIfOpened: false })).catch(refused)
    } catch (error) {
      refused(error)
    }
    const tab = await appeared
    if (signal?.aborted) throw abortReason(signal)
    if (this.disposed) throw fail('UNAVAILABLE', 'the browser session was closed')
    if (!tab || tab.disposed) throw fail('SESSION_NOT_VISIBLE', 'the new tab did not appear; keep this chat on screen with the right sidebar available and retry')
    return tab
  }

  resolveOpen(token, tab) {
    this.openWaiters.get(token)?.(tab)
  }

  /** A delayed dock mount must not replay a cancelled request or a previous session's URL. */
  navigationParams(dock) {
    const params = dock.navigation?.params
    if (typeof params?.open === 'string' && !this.openWaiters.has(params.open)) return undefined
    return params
  }

  waitOpen(token, signal) {
    return new Promise((resolve, reject) => {
      const finish = (tab, error) => {
        if (!this.openWaiters.delete(token)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (error) reject(error)
        else resolve(tab)
      }
      const cancel = () => finish(undefined, abortReason(signal))
      const timer = setTimeout(finish, 8000)
      this.openWaiters.set(token, finish)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  /**
   * A message between two origins, a page and its popup tab: it goes once the user allows the pair for
   * this chat; until then it waits, and it is dropped when the question goes unanswered. The question
   * stays on the opener, since a sign-in popup closes right after it sends, and shows on the popup too
   * while the user looks at it.
   */
  allowPopupMessages(sender, receiver, [opener, popup], go) {
    const key = [sender, receiver].sort().join(' ')
    if (this.popupPairs.has(key)) {
      go()
      return
    }
    let ask = this.popupAsks.get(key)
    if (!ask) {
      const ttl = 60_000
      ask = { held: [], shown: [], timer: setTimeout(() => { if (this.popupAsks.get(key) === ask) this.popupAsks.delete(key) }, ttl) }
      this.popupAsks.set(key, ask)
      const allow = () => {
        if (this.popupAsks.get(key) !== ask) return
        clearTimeout(ask.timer)
        this.popupAsks.delete(key)
        this.popupPairs.add(key)
        for (const [tab, id] of ask.shown) tab.dismissToast(id)
        for (const send of ask.held.splice(0)) send()
      }
      const text = t('popup.ask', { a: hostOf(sender), b: hostOf(receiver) })
      for (const tab of [opener, popup.visible ? popup : undefined]) {
        if (tab && !tab.disposed) ask.shown.push([tab, tab.toast(text, { ttl, action: { label: t('popup.allow'), run: allow } })])
      }
    }
    if (ask.held.length < POPUP_HELD) ask.held.push(go)
  }

  /** Keep what a loaded sign-in has not put anywhere yet, replacing an older one of the same jar. */
  keepPendingState(pending) {
    const now = Date.now()
    this.pendingStates = this.pendingStates.filter(item => item.key !== pending.key && item.until > now)
    if (pending.cookies.length || pending.origins.length) this.pendingStates.push(pending)
  }

  /** A tab of a jar with a pending sign-in opened one of its sites: put that part in and reload once. */
  async applyPendingState(tab) {
    if (this.pendingStates.length === 0 || tab.disposed || !isWebUrl(tab.state.url)) return
    const pending = this.pendingStates.find(item => item.key === tab.storageKeyInUse && item.until > Date.now())
    if (!pending || !agentDecision(tab.state.url).allowed) return
    const part = takeStatePart(pending, tab.state.url)
    if (!part) return
    if (!pending.cookies.length && !pending.origins.length) this.pendingStates = this.pendingStates.filter(item => item !== pending)
    try {
      await tab.call('stateApply', part, { timeoutMs: 10_000 })
      tab.reload()
    } catch (_) {
      // the page went away meanwhile; the agent can load the sign-in again
    }
  }

  reset() {
    this.pendingStates = []
    this.generation += 1
    let reloaded = 0
    for (const tab of this.tabs.values()) {
      if (tab.state.url) reloaded += 1
      tab.recreate()
    }
    return reloaded
  }

  endAgentTurn() {
    for (const tab of this.tabs.values()) tab.endAgentTurn()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const finish of this.openWaiters.values()) finish()
    for (const ask of this.popupAsks.values()) clearTimeout(ask.timer)
    this.popupAsks.clear()
    this.popupPairs.clear()
    this.pendingStates = []
    this.discardTrace()
    for (const tab of this.tabs.values()) tab.dispose()
    this.tabs.clear()
    this.actions = undefined
  }
}

/* ---------------- all chats ---------------- */

const manager = {
  ctx: undefined,
  kind: TAB_KIND,
  workspaces: undefined,
  sessions: new Map(),
  revision: createStore(0),

  session(id) {
    const key = typeof id === 'string' && id !== '' ? id : 'default'
    let session = this.sessions.get(key)
    if (!session) {
      session = new SessionBrowser(key)
      this.sessions.set(key, session)
    }
    return session
  },

  peek(id) {
    return this.sessions.get(id)
  },

  sessionIds() {
    const ids = []
    for (const session of this.sessions.values()) if (session.tabs.size > 0) ids.push(session.id)
    return ids
  },

  mountedSession() {
    try {
      const value = this.ctx && this.ctx.sidebarRight && this.ctx.sidebarRight.mounted && this.ctx.sidebarRight.mounted.getSnapshot()
      if (typeof value === 'string' && value !== '') return value
      if (value && typeof value.sessionId === 'string' && value.sessionId !== '') return value.sessionId
    } catch (_) { /* no surface */ }
    return undefined
  },

  isTabOpen(sessionId, dockTabId) {
    try {
      const records = this.ctx.sidebarRight.openTabs.getSnapshot()
      if (!Array.isArray(records)) return true
      return records.some(record => (record.tabId ?? record.id) === dockTabId && (record.sessionId === undefined || record.sessionId === sessionId))
    } catch (_) {
      return true
    }
  },

  findTab(dockTabId, sessionId) {
    if (sessionId) return this.peek(sessionId)?.tabs.get(dockTabId)
    for (const session of this.sessions.values()) {
      const tab = session.tabs.get(dockTabId)
      if (tab) return tab
    }
    return undefined
  },

  async workspaceKey(sessionId, signal) {
    if (signal?.aborted) throw abortReason(signal)
    const source = this.workspaces
    if (!source || typeof source.getSnapshot !== 'function') return undefined
    try {
      if (source.getSnapshot().phase !== 'ready') {
        let timer, stop, cancel
        try {
          await new Promise((resolve, reject) => {
            const check = () => {
              try { if (source.getSnapshot().phase === 'ready') resolve() } catch (error) { reject(error) }
            }
            timer = setTimeout(resolve, 4000)
            cancel = () => reject(abortReason(signal))
            signal?.addEventListener('abort', cancel, { once: true })
            stop = source.subscribe(check)
            check()
          })
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener('abort', cancel)
          stop?.()
        }
      }
      if (signal?.aborted) throw abortReason(signal)
      const snapshot = source.getSnapshot()
      if (snapshot.phase !== 'ready') return undefined
      const item = (snapshot.items || []).find(entry => Array.isArray(entry.sessionIds) && entry.sessionIds.some(id => id === sessionId))
      return item ? `cwd:${item.path}` : `session:${sessionId}`
    } catch (error) {
      if (signal && signal.aborted) throw error
      return undefined
    }
  },

  changed() {
    this.revision.set(value => value + 1)
    nudgeTransport()
  },

  /** The host restarted and forgot every turn: release all tabs. */
  endAgentTurns() {
    for (const session of this.sessions.values()) session.endAgentTurn()
  },

  /** The settings fullNetwork or networkCapture changed: start, change or stop the network log of each tab's guest. */
  syncNetworkLogs() {
    for (const session of this.sessions.values()) {
      for (const tab of session.tabs.values()) if (tab.lease) void tab.syncNetworkLog()
    }
  },

  /** The proxy settings changed or a host gave them: every guest takes them, and tabs they held back load. */
  syncProxy() {
    for (const session of this.sessions.values()) {
      for (const tab of session.tabs.values()) tab.syncProxy()
    }
  },

  /** The setting fullMocks went off: the mocks with types leave every tab, and their guests stop pausing requests. */
  dropFetchMocks() {
    for (const session of this.sessions.values()) {
      for (const tab of session.tabs.values()) {
        if (!tab.mocks.some(rule => rule.types)) continue
        tab.mocks = tab.mocks.filter(rule => !rule.types)
        void tab.syncMocks().catch(error => console.warn(LOG, 'fetch rules failed', error))
      }
    }
  },

  dispose() {
    for (const session of this.sessions.values()) session.dispose()
    this.sessions.clear()
    if (hostFocus.stop) hostFocus.stop()
  },
}
