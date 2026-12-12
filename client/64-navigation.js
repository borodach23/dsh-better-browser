const NAVIGATION_COMMANDS = {
  async open(c) {
    const url = String(c.args.url || '')
    if (!isWebUrl(url)) throw fail('INVALID_URL', 'only http(s) addresses can be opened')
    assertAgentAllowed(url, c.policy)
    let tab
    let created = false
    if (c.args.newTab || c.args.profile || (!c.args.tabId && c.session.tabs.size === 0)) {
      tab = await c.session.openNewTab(url, c.signal, profileName(c.args.profile))
      created = true
    } else {
      tab = c.session.resolveTab(c.args.tabId)
      if (tab.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
    }
    c.session.activeId = tab.id
    const end = tab.beginActivity(activityLabel('open', c.args), activityLabel('open', c.args, 'did'), c.command.id)
    try {
      const since = created ? 0 : tab.navSeq
      const navPromise = created && tab.navPromise ? tab.navPromise : tab.navigate(url)
      const result = await waitNavigation(tab, c.args.waitUntil || 'load', c, navPromise, since)
      if (result && result.ok === false) {
        if (isProxyProblem(result.code)) throw proxyBlockedError(result, tab.state.proxyChoice)
        throw fail(result.code === 'TAB_CLOSED' ? 'TAB_CLOSED' : 'NAVIGATION_FAILED', describeLoadFailure(result.code, result.description, url, tab.state.proxyChoice))
      }
      tab.reveal(c.signal).catch(noop)
      return { ...pageOf(tab), loading: tab.isLoading(), newTab: created }
    } finally {
      end()
    }
  },

  async history(c) {
    return await onTab(c, async (tab) => {
      const back = c.args.direction === 'back'
      const held = tab.unguardedProblem()
      if (held) throw proxyBlockedError(held, tab.state.proxyChoice)
      const since = tab.navSeq
      const moved = back ? tab.goBack() : tab.goForward()
      if (!moved) return { ...pageOf(tab), moved: false }
      await tab.waitFor('load', commandBudget(c, 5000), c.signal, { sameDocument: true, since })
      return { ...pageOf(tab), moved: true, loading: tab.isLoading() }
    }, { checkPolicy: false })
  },

  async reload(c) {
    return await onTab(c, async (tab) => {
      const held = tab.unguardedProblem()
      if (held) throw proxyBlockedError(held, tab.state.proxyChoice)
      const wait = tab.waitFor('load', commandBudget(c, 5000), c.signal, { fresh: true })
      tab.reload(c.args.ignoreCache === true)
      await wait
      return { ...pageOf(tab), loading: tab.isLoading() }
    }, { checkPolicy: false })
  },

  async tabs(c) {
    const session = c.session
    const action = c.args.action
    if (action === 'new') {
      const tab = await session.openNewTab(c.args.url, c.signal, profileName(c.args.profile))
      session.activeId = tab.id
      if (c.args.url && tab.navPromise) await raceNavigation(tab.navPromise, commandBudget(c, 5000), c.signal)
    } else if (action === 'select') {
      const tab = session.resolveTab(c.args.tabId)
      session.activeId = tab.id
      try {
        if (manager.mountedSession() === session.id) manager.ctx.sidebarRight.focus(tab.id)
      } catch (_) { /* selection still applies to the agent */ }
    } else if (action === 'close') {
      const tab = session.resolveTab(c.args.tabId)
      if (tab.state.paused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
      let closed = false
      try {
        if (tab.closeAction) {
          tab.closeAction(tab.id)
          closed = true
        } else if (manager.mountedSession() === session.id) {
          manager.ctx.sidebarRight.close(tab.id)
          closed = true
        }
      } catch (error) {
        throw fail('SESSION_NOT_VISIBLE', `the tab could not be closed: ${errorMessage(error)}`)
      }
      if (!closed) throw fail('SESSION_NOT_VISIBLE', 'tabs can be closed only while this chat is on screen')
      const deadline = Date.now() + 1500
      while (session.tabs.has(tab.id) && Date.now() < deadline) await sleep(50, c.signal)
    }
    return { tabs: session.list().map(item => ({ ...item, ...safePageOf(session.tabByHandle(item.tabId), c.policy) })) }
  },

  async wait(c) {
    return await onTab(c, async (tab) => {
      const args = c.args
      const started = Date.now()
      // requests and console messages count from the agent's last action here, which started them
      const since = Math.min(started, tab.lastActionAt || started)
      if (args.timeMs) await sleep(Math.min(Number(args.timeMs), 30_000), c.signal)
      const condition = {}
      for (const key of ['text', 'textGone', 'selector', 'state', 'url', 'load', 'request']) if (args[key] !== undefined) condition[key] = args[key]
      if (args.networkIdle) condition.networkIdle = true
      if (args.requestFailed === true) condition.requestFailed = true
      if (condition.request !== undefined || condition.requestFailed) condition.since = since
      const pageKeys = Object.keys(condition).filter(key => key !== 'state' && key !== 'since')
      const consoleKey = args.consoleText !== undefined ? 'consoleText' : args.consoleError === true ? 'consoleError' : undefined
      const resumed = args.resumed === true
      if (pageKeys.length === 0 && !consoleKey && !resumed) return { ...pageOf(tab), waitedMs: Date.now() - started }
      const timeoutMs = Math.min(Number(args.timeoutMs) || (resumed ? 600_000 : 10_000), resumed ? 1_800_000 : 60_000)
      const deadline = Date.now() + timeoutMs
      let results = {}
      let request
      let message
      for (;;) {
        results = {}
        if (resumed) results.resumed = !tab.state.paused && !tab.state.takeover
        if (consoleKey) {
          message = consoleSince(tab, since, args)
          results[consoleKey] = Boolean(message)
        }
        if (pageKeys.length > 0) {
          let last
          try {
            last = await tab.call('check', condition, { timeoutMs: 5000, signal: c.signal })
          } catch (error) {
            if (error && (error.code === 'INVALID_SELECTOR' || error.code === 'NO_PAGE')) throw error
          }
          for (const key of pageKeys) results[key] = Boolean(last && last.results && last.results[key])
          if (last && last.request) request = last.request
        }
        if (Object.values(results).every(Boolean)) break
        if (Date.now() >= deadline) {
          const unmet = Object.keys(results).filter(key => !results[key]).join(', ') || 'unknown'
          throw fail('TIMEOUT', `the condition did not hold within ${timeoutMs} ms (unmet: ${unmet})`)
        }
        await sleep(250, c.signal)
      }
      assertAgentAllowed(tab.state.url, c.policy)
      return {
        ...pageOf(tab),
        waitedMs: Date.now() - started,
        results,
        ...(request ? { request } : {}),
        ...(message ? { console: { level: message.level, text: clip(message.text, 1000) } } : {}),
      }
    }, READS)
  },

  async expect(c) {
    return await onTab(c, async (tab) => {
      const checks = Array.isArray(c.args.checks) ? c.args.checks.slice(0, 20) : []
      const pageChecks = checks.filter(check => check.what !== 'consoleErrors')
      const timeoutMs = Math.max(0, Math.min(Number(c.args.timeoutMs ?? 5000) || 0, 30_000))
      const started = Date.now()
      const deadline = started + timeoutMs
      let results = []
      let attempts = 0
      for (;;) {
        attempts += 1
        let pageResults
        if (pageChecks.length > 0) {
          try {
            pageResults = (await tab.call('expect', { checks: pageChecks }, { timeoutMs: 10_000, signal: c.signal })).results
          } catch (error) {
            if (error && (error.code === 'INVALID_ARGS' || error.code === 'INVALID_SELECTOR')) throw error
            pageResults = pageChecks.map(check => ({ what: check.what, passed: false, actual: `the page could not be checked (${clip(errorMessage(error), 120)})`, expected: check.what }))
          }
        }
        let next = 0
        results = checks.map(check => (check.what === 'consoleErrors' ? consoleCheck(tab, check) : pageResults[next++]))
        if (results.every(result => result && result.passed) || Date.now() >= deadline) break
        await sleep(Math.min(250, Math.max(0, deadline - Date.now())), c.signal)
      }
      assertAgentAllowed(tab.state.url, c.policy)
      const locators = await locatorsOf(tab, c, checks.map((check) => {
        if (!(check.ref || check.selector) || (check.what === 'count' && !check.ref)) return null
        return { ...targetArgs(check), ...(check.what === 'text' ? { avoidText: true } : {}) }
      }))
      return withLocator({ ...pageOf(tab), passed: results.every(result => result && result.passed), results, waitedMs: Date.now() - started, attempts }, locators)
    }, READS)
  },
}
