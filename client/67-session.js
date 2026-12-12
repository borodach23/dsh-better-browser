const SESSION_COMMANDS = {
  async highlight(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('highlight', { ...targetArgs(c.args), label: c.args.label, durationMs: c.args.durationMs })
      return { ...pageOf(tab), ...value }
    })
  },

  async emulate(c) {
    return await onTab(c, async (tab) => {
      const args = c.args
      const clear = Array.isArray(args.clear) ? args.clear.filter(key => Object.hasOwn(ENVIRONMENT_GROUPS, key)) : []
      await tab.setEnvironment(args.reset ? {} : nextEnvironment(tab.environment, environmentInput(args.environment || {}), clear))
      let reload = false
      if (args.reset) {
        reload = tab.setEmulation(undefined)
        tab.setZoom(1)
      } else if (args.device === 'none') {
        // the plain pane again; unlike reset, the environment and zoom stay
        reload = tab.setEmulation(undefined)
      } else {
        if (args.device || args.width || args.height || args.userAgent || typeof args.touch === 'boolean') {
          const preset = args.device ? DEVICES[args.device] : undefined
          const current = tab.state.emulation
          const width = Number(args.width) || (preset && preset.width) || (current && current.width) || 1280
          const height = Number(args.height) || (preset && preset.height) || (current && current.height) || 800
          const userAgent = args.userAgent || (preset ? preset.userAgent : current && current.userAgent)
          const touch = typeof args.touch === 'boolean' ? args.touch : preset ? Boolean(preset.touch) : Boolean(current && current.touch)
          const onlyTouch = current && !args.device && !args.width && !args.height && !args.userAgent
          const device = args.device || (onlyTouch ? current.device : 'custom')
          const label = preset ? preset.label : onlyTouch ? current.label : `${width}×${height}`
          reload = tab.setEmulation({ device, label, width, height, userAgent, touch })
        }
        if (args.zoom !== undefined) tab.setZoom(args.zoom)
      }
      await tab.syncDevice()
      if (reload && tab.state.url) {
        const wait = tab.waitFor('load', commandBudget(c, 5000), c.signal, { fresh: true })
        tab.reload()
        await wait
      }
      await sleep(150, c.signal)
      const state = tab.state
      return {
        ...safePageOf(tab, c.policy),
        emulation: state.emulation ? { active: true, ...state.emulation } : { active: false },
        environment: { ...tab.environment },
        patched: tab.emulationPatched(),
        touchPatched: tab.touchDevicePatched(),
        // a guest that is not ready yet gets the device when its first page loads
        touchDevice: tab.touchEmulated() || (Boolean(tab.deviceMetrics()) && !tab.canEmulateEnvironment()),
        zoom: state.emulation ? Math.round(state.fit * 100) / 100 : state.zoom,
        fitted: Boolean(state.emulation) && state.fit < 1,
        reloaded: reload,
      }
    }, { checkPolicy: false })
  },

  async pdf(c) {
    return await onTab(c, async (tab) => {
      const element = tab.requireElement()
      const data = await withTimeout(element.printToPDF({
        landscape: c.args.landscape === true,
        printBackground: c.args.printBackground !== false,
        pageSize: c.args.pageSize || 'A4',
      }), 60_000, 'PDF_FAILED', 'printing to PDF timed out')
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
      if (bytes.length === 0) throw fail('PDF_FAILED', 'the page printed to an empty PDF')
      return { ...pageOf(tab), pdfBase64: base64FromBytes(bytes) }
    })
  },

  async mock(c) {
    const action = c.args.action
    if (action === 'add') {
      return await onTab(c, async (tab) => {
        const spec = c.args.rule && typeof c.args.rule === 'object' ? c.args.rule : {}
        if (!spec.url) throw fail('INVALID_ARGS', 'add needs url')
        const typed = Array.isArray(spec.types)
        if (typed && !tab.canFullMocks()) {
          const bridge = desktopBridge()
          const patched = Boolean(bridge && typeof bridge.fetch === 'function')
          throw fail('INVALID_ARGS', `types need ${patched ? '' : 'the DSH patch of plugin 1.7 or later (npm run dsh:patch with DSH closed) and '}the setting fullMocks; without them a rule answers fetch/XHR and sendBeacon only`)
        }
        const answers = spec.socket ? [...(spec.socket.greeting || []), ...(spec.socket.replies || []).flatMap(reply => [].concat(reply.send))].join(' | ') : spec.base64 ? '' : spec.body
        const kinds = typed ? spec.types.slice(0, -1).join(', ') + (spec.types.length > 1 ? ' and ' : '') + spec.types[spec.types.length - 1] : ''
        const what = spec.socket ? 'answer the page\'s WebSocket in its place' : typed ? `replace the page's ${kinds} requests` : 'replace responses of the page\'s requests'
        const approval = scriptApproval(c, tab, what, `${mockSummary(spec)}${answers ? `: ${answers}` : ''}`)
        if (approval) return approval
        if (tab.mocks.length >= MAX_MOCKS) throw fail('TOO_MANY_MOCKS', `this tab already has ${MAX_MOCKS} mock rules; remove some with action "remove" or "clear"`)
        tab.mockSeq += 1
        const rule = { ...spec, id: `m${tab.mockSeq}`, hits: 0, left: Number.isInteger(spec.times) ? spec.times : Infinity }
        tab.mocks.push(rule)
        try {
          await tab.syncMocks()
        } catch (error) {
          if (!typed) throw error
          tab.mocks = tab.mocks.filter(item => item !== rule)
          await tab.syncMocks().catch(noop)
          throw error
        }
        return { ...pageOf(tab), action, mock: publicMock(rule), mocks: tab.mocks.map(publicMock), fromFirstRequest: typed || tab.earlyHas(rule.socket ? 'sockets' : 'network'), ...(typed ? { inBrowser: true } : {}) }
      })
    }
    return await onTab(c, async (tab) => {
      const before = tab.mocks.length
      if (action === 'remove') {
        tab.mocks = tab.mocks.filter(rule => rule.id !== c.args.id)
        if (tab.mocks.length === before) throw fail('NOT_FOUND', `tab ${tab.handle} has no mock ${c.args.id}; use action "list"`)
      } else if (action === 'clear') {
        tab.mocks = []
      }
      if (tab.mocks.length !== before) await tab.syncMocks().catch(noop)
      else await tab.refreshFetchHits().catch(noop)
      return { ...pageOf(tab), action, removed: before - tab.mocks.length, mocks: tab.mocks.map(publicMock) }
    }, { allowPaused: true, checkPolicy: false })
  },

  async websocket(c) {
    const action = c.args.action
    const read = (tab, id, limit) => tab.call('sockets', { id, limit, search: c.args.search, clear: action === 'messages' && c.args.clear === true })
    if (action === 'list' || action === 'messages') {
      return await onTab(c, async (tab) => ({ ...(await read(tab, c.args.socket, c.args.limit ?? (action === 'list' ? 3 : 100))), tabId: tab.handle, action }), READS)
    }
    return await onTab(c, async (tab) => {
      const method = action === 'send' ? 'socketPush' : 'socketClose'
      if (action === 'send') {
        const { sockets } = await read(tab, c.args.socket, 1)
        const open = sockets.filter(socket => socket.state === 'open')
        const target = c.args.socket ? sockets[0] : open.length === 1 ? open[0] : undefined
        if (target && !target.mocked) {
          const approval = scriptApproval(c, tab, 'send the page a WebSocket message as if its server did', `${target.url}: ${c.args.data}`)
          if (approval) return approval
        }
      }
      const done = await tab.call(method, { id: c.args.socket, data: c.args.data, code: c.args.code, reason: c.args.reason })
      if (action === 'close') await sleep(50)
      return { ...(await read(tab, done.id, 5)), tabId: tab.handle, action, socketId: done.id }
    })
  },

  async storage(c) {
    const action = c.args.action
    return await onTab(c, async (tab) => {
      const jarred = tab.canJarCookies() && Boolean(jarAddress(tab.state.url)) && (c.args.area === 'cookies' || (action === 'list' && !c.args.area))
      if (!jarred && action === 'set' && c.args.area === 'cookies' && c.args.cookie && c.args.cookie.httpOnly === true) {
        throw fail('COOKIES_UNREACHABLE', tab.canJarCookies()
          ? 'the cookie jar takes sites with a dotted name, localhost or an IPv4 address; here only the cookies a page can set are reachable, and a page cannot set an HttpOnly cookie'
          : 'a page cannot set an HttpOnly cookie; that needs the cookie jar: the setting httpOnlyCookies with the DSH patch of plugin 1.7 or later')
      }
      if (action !== 'list') {
        const what = action === 'get' ? 'read stored values of the site' : action === 'set' ? 'write a stored value of the site' : 'delete a stored value of the site'
        const detail = action === 'set' ? `${c.args.area} "${c.args.name}" = ${c.args.value ?? ''}` : `${c.args.area} ${c.args.name ? `"${c.args.name}"` : '(every value)'}`
        const approval = scriptApproval(c, tab, what, detail)
        if (approval) return approval
      }
      if (jarred) return await jarStorage(c, tab, action)
      const value = await tab.call('storage', { action, area: c.args.area, name: c.args.name, value: c.args.value, cookie: c.args.cookie, origin: scriptOrigin(tab) }, { timeoutMs: 10_000 })
      return { ...pageOf(tab), ...value }
    }, action === 'list' || action === 'get' ? READS : {})
  },

  /** Phases: prepare (find the file, the default), pull (send it to the host) and drop (let it go). */
  async download(c) {
    const phase = c.args.phase === 'pull' || c.args.phase === 'drop' ? c.args.phase : 'prepare'
    return await onTab(c, async (tab) => {
      const id = String(c.args.id || '')
      if (phase === 'drop') {
        await tab.call('downloadDrop', { id }, { timeoutMs: 5000 }).catch(noop)
        return { ...pageOf(tab), dropped: true }
      }
      if (phase === 'pull') return await pullDownload(c, tab, id)
      if (c.args.url) {
        let target
        try { target = new URL(String(c.args.url), tab.state.url) } catch (_) { throw fail('INVALID_ARGS', `not a URL: ${clip(String(c.args.url), 200)}`) }
        if (isWebUrl(target.href)) assertAgentAllowed(target.href, c.policy)
      }
      const maxBytes = Math.max(1, Math.min(Number(c.args.maxBytes) || DOWNLOAD_MAX_BYTES, DOWNLOAD_MAX_BYTES))
      const file = await tab.call('downloadPrepare', { ...targetArgs(c.args), url: c.args.url, maxBytes }, { timeoutMs: 90_000, signal: c.signal })
      return { ...pageOf(tab), file: { id: file.id, name: file.name, mime: file.mime, size: file.size, exact: file.exact === true, url: file.url, source: file.source } }
    }, READS)
  },

  async trace(c) {
    const action = c.args.action
    const session = c.session
    if (action === 'start') {
      const trace = session.startTrace({ screenshots: c.args.screenshots !== false, video: c.args.video === true })
      const video = trace.video ? (trace.video.error ? { error: trace.video.error } : { recording: true }) : undefined
      return { action, tabs: session.tabs.size, ...(video ? { video } : {}) }
    }
    if (action === 'stop') {
      const result = await session.stopTrace()
      return result ? { action, active: true, ...result } : { action, active: false }
    }
    if (action === 'video') {
      const video = session.traceVideo
      if (!video || video.id !== c.args.id) throw fail('NOT_FOUND', 'the trace video is no longer in the browser')
      const offset = Math.max(0, Number(c.args.offset) || 0)
      const bytes = new Uint8Array(await video.blob.slice(offset, offset + TRACE_CHUNK).arrayBuffer())
      return { base64: base64FromBytes(bytes), bytes: bytes.length }
    }
    if (action === 'drop') {
      session.traceVideo = undefined
      return { action }
    }
    throw fail('INVALID_ARGS', `unknown trace action "${action}"`)
  },

  async lock(c) {
    const tab = c.session.resolveTab(c.args.tabId)
    if (tab.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    const locked = c.args.action === 'lock'
    tab.store.patch({ locked: locked ? { message: clip(c.args.message || '', 200) } : undefined })
    tab.touchTurn({ unlocked: !locked })
    if (!locked) tab.returnFocus()
    return { tabId: tab.handle, locked }
  },

  async takeover(c) {
    const tab = c.session.resolveTab(c.args.tabId)
    const timeoutMs = Math.max(10_000, Number(c.args.timeoutMs) || 600_000)
    const stop = tab.revealOnReturn(c.signal)
    try {
      const outcome = await tab.requestUser(String(c.args.message || ''), timeoutMs, c.signal)
      return { ...safePageOf(tab, c.policy), outcome }
    } finally {
      stop()
    }
  },

  /** The sign-in of the tab's site and the sites the host named, from every tab of its cookie jar. */
  async stateCollect(c) {
    return await onTab(c, async (tab) => {
      if (!isWebUrl(tab.state.url)) throw fail('NO_PAGE', 'the tab has no web page; open the site whose sign-in to save first')
      const patterns = Array.isArray(c.args.sites) && c.args.sites.length ? c.args.sites.map(String) : [new URL(tab.state.url).hostname.replace(/^www\./, '')]
      const jar = tab.canJarCookies()
      const cookies = new Map()
      const origins = new Map()
      const skipped = []
      const used = []
      for (const other of jarTabs(c.session, tab)) {
        const url = new URL(other.state.url)
        if (!patterns.some(pattern => matchHostPattern(pattern, url))) continue
        if (!agentDecision(url.href, c.policy).allowed) {
          skipped.push({ tabId: other.handle, reason: 'outside the site policy' })
          continue
        }
        let found
        try {
          found = await other.call('stateCollect', {}, { timeoutMs: 10_000, signal: c.signal })
        } catch (error) {
          skipped.push({ tabId: other.handle, reason: clip(errorMessage(error), 200) })
          continue
        }
        used.push(other)
        // the page sees neither the domain, the path nor the expiry of a cookie
        if (!jar || !jarAddress(other.state.url)) {
          for (const item of Array.isArray(found.cookies) ? found.cookies : []) {
            cookies.set(`${item.name}\n${found.host}`, { name: item.name, value: item.value, domain: found.host, path: '/', expires: -1, httpOnly: false, secure: found.secure === true, sameSite: 'Lax' })
          }
        }
        if (Array.isArray(found.localStorage) && found.localStorage.length) origins.set(found.origin, { origin: found.origin, localStorage: found.localStorage })
      }
      if (jar) {
        // what the used tabs get, and what the jar holds for the sites named, within the site policy
        const urls = [...new Set(used.map(other => jarAddress(other.state.url)).filter(Boolean))].slice(0, 20)
        const domains = [...new Set(patterns.map(patternDomain).filter(Boolean))].slice(0, 20)
        const sent = urls.length ? (await tab.jarCookies({ action: 'get', urls })).cookies || [] : []
        const held = domains.length ? (await tab.jarCookies({ action: 'get', domains })).cookies || [] : []
        const named = (item) => {
          const host = String(item.domain || '').replace(/^\./, '')
          let url
          try { url = new URL(`https://${host}/`) } catch (_) { return false }
          return patterns.some(pattern => matchHostPattern(pattern, url)) && cookieHostAllowed(host, c.policy, used)
        }
        for (const item of [...sent, ...held.filter(named)]) {
          const cookie = stateCookieOf(item)
          cookies.set(`${cookie.name}\n${cookie.domain}\n${cookie.path}`, cookie)
        }
      }
      return { ...pageOf(tab), ...(tab.profile ? { profile: tab.profile } : {}), tabs: used.length, skipped, jar, state: { cookies: [...cookies.values()], origins: [...origins.values()] } }
    }, READS)
  },

  /** Put a saved sign-in into the tab's cookie jar: open tabs of its sites now, the others when a tab opens them. */
  async stateApply(c) {
    return await onTab(c, async (tab) => {
      const bytes = await fetchBlob(String(c.args.token || ''), c.signal)
      let state
      try {
        state = JSON.parse(new TextDecoder().decode(bytes))
      } catch (_) {
        throw fail('INVALID_ARGS', 'the saved sign-in did not arrive as JSON')
      }
      const pending = pendingState(tab, state)
      const tabs = jarTabs(c.session, tab)
      // with the cookie channel the cookies go straight into the jar, HttpOnly ones too; pages get their localStorage
      // and the cookies of hosts the channel does not take
      let jar
      let placed = []
      if (tab.canJarCookies()) {
        const now = Date.now() / 1000
        const live = (Array.isArray(state.cookies) ? state.cookies : []).filter(cookie => cookie && typeof cookie.name === 'string' && typeof cookie.domain === 'string' && !(Number(cookie.expires) > 0 && Number(cookie.expires) < now))
        const allowed = live.filter(cookie => cookieHostAllowed(cookie.domain, c.policy, tabs))
        const fitting = allowed.filter(jarCookieFits)
        const done = fitting.length ? await tab.jarCookies({ action: 'set', cookies: fitting.map(jarCookieOf) }) : { set: 0, failed: [] }
        const failed = new Set((Array.isArray(done.failed) ? done.failed : []).map(item => item.index))
        placed = fitting.filter((_cookie, index) => !failed.has(index))
        const set = Number(done.set) || 0
        jar = { set, refused: fitting.length - set, outside: live.length - allowed.length }
        pending.cookies = pending.cookies.filter(cookie => !jarCookieFits(cookie))
        pending.httpOnly = live.filter(cookie => cookie.httpOnly === true && !jarCookieFits(cookie)).length
      }
      const applied = []
      for (const other of tabs) {
        if (!agentDecision(other.state.url, c.policy).allowed) continue
        const part = takeStatePart(pending, other.state.url)
        const page = new URL(other.state.url)
        const inJar = placed.filter(cookie => cookieDomainMatches(cookie.domain, page.hostname.toLowerCase())).length
        if (!part && !inJar) continue
        try {
          const done = part ? await other.call('stateApply', part, { timeoutMs: 10_000, signal: c.signal }) : { origin: page.origin, cookies: 0, stored: 0, failed: [] }
          applied.push({ tabId: other.handle, origin: done.origin, cookies: done.cookies + inJar, values: done.stored, refused: Array.isArray(done.failed) ? done.failed.length : 0 })
          other.reload()
        } catch (error) {
          applied.push({ tabId: other.handle, origin: part ? part.origin : page.origin, error: clip(errorMessage(error), 200) })
        }
      }
      c.session.keepPendingState(pending)
      return { ...pageOf(tab), applied, waiting: pendingSummary(pending), httpOnly: pending.httpOnly, expired: pending.expired, ...(jar ? { jar } : {}) }
    })
  },

  async session(c) {
    const session = c.session
    const action = c.args.action
    if (action === 'reset') {
      const reloaded = session.reset()
      return { generation: session.generation, reloaded }
    }
    if (action === 'clear_storage') {
      return await onTab(c, async (tab) => {
        const value = await tab.call('clearStorage', {}, { timeoutMs: 20_000 })
        tab.reload()
        return { ...value, tabId: tab.handle }
      })
    }
    return {
      cookieScope: settings().cookieScope,
      scopeNote: session.scopeNote(),
      generation: session.generation,
      tabs: session.list().map(item => ({ ...item, ...safePageOf(session.tabByHandle(item.tabId), c.policy) })),
      mounted: manager.mountedSession() === session.id,
      visible: document.visibilityState === 'visible',
      capabilities: patchCapabilities(),
    }
  },

  async proxy(c) {
    if (c.args.action === 'jar') return await proxyJar(c)
    if (c.args.action === 'wait') return await proxyWait(c)
    throw fail('INVALID_ARGS', 'the proxy command takes action jar or wait')
  },
}
