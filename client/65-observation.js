const OBSERVATION_COMMANDS = {
  async snapshot(c) {
    return await onTab(c, async (tab) => {
      const frameRead = tab.canReadFrames()
      const taken = await tab.call('snapshot', { ...targetArgs(c.args), interactiveOnly: c.args.interactiveOnly === true, compact: c.args.compact === true, maxDepth: c.args.maxDepth, maxChars: c.args.maxChars, frameInput: tab.canFrameInput(), frameRead }, { timeoutMs: 25_000, signal: c.signal })
      const { frames, ...value } = frameRead && Array.isArray(taken.frames) ? await fillFrames(tab, c, taken) : taken
      return { ...value, tabId: tab.handle, tabCount: c.session.tabs.size, ...(userHasTab(tab) ? { userHasTab: true } : {}) }
    }, READS)
  },

  async screenshot(c) {
    return await onTab(c, async (tab) => {
      if (userHasTab(tab) && c.args.fullPage) {
        throw fail('USER_PAUSED', 'the user is working in this tab, and a full-page screenshot scrolls it; take a viewport, region or element screenshot meanwhile, or wait with browser_wait_for resumed:true')
      }
      // Try to bring the tab on screen (a live frame and the agent cursor), but do not insist: a
      // minimized or background window still yields a frame through capturePage. captureFrame throws
      // NOT_VISIBLE only when nothing is painted at all (the window is hidden to the system tray).
      if (!userHasTab(tab)) await tab.reveal(c.signal)
      const maxEdge = Math.max(200, Math.min(Number(c.args.maxEdge) || settings().screenshotMaxEdge || 1600, 4096))
      const mediaType = c.args.type === 'jpeg' ? 'image/jpeg' : 'image/png'
      const quality = Number(c.args.quality)
      return c.args.fullPage ? await fullPageShot(tab, c, maxEdge, mediaType, quality) : await visibleShot(tab, c, maxEdge, mediaType, quality)
    }, READS)
  },

  async visual(c) {
    return await onTab(c, async (tab) => {
      const fullPage = c.args.fullPage === true
      if (userHasTab(tab) && fullPage) {
        throw fail('USER_PAUSED', 'the user is working in this tab, and a full-page shot scrolls it; check the viewport or an element meanwhile, or wait with browser_wait_for resumed:true')
      }
      if (!userHasTab(tab)) await tab.reveal(c.signal)
      const stabilize = c.args.stabilize !== false
      await tab.call('visualStart', { stabilize }, { timeoutMs: 10_000, signal: c.signal })
      try {
        if (stabilize) await sleep(120, c.signal)
        const shot = fullPage ? await stitchFullPage(tab, c.signal) : await visibleCanvas(tab, c)
        const found = await tab.call('visualMasks', { selectors: Array.isArray(c.args.mask) ? c.args.mask : [], fullPage }, { timeoutMs: 10_000, signal: c.signal })
        const masked = paintMasks(shot.canvas, found.rects, shot.origin || { x: 0, y: 0 }, shot.scale || 1)
        const target = targetArgs(c.args)
        const locators = await locatorsOf(tab, c, [target.ref || target.selector ? target : null])
        return withLocator({
          ...pageOf(tab),
          imageBase64: canvasBase64(shot.canvas, 'image/png'),
          width: shot.canvas.width,
          height: shot.canvas.height,
          viewport: found.viewport,
          masked,
          missing: found.missing,
          clipped: shot.clipped,
          ...(fullPage ? { fullPage: true } : {}),
        }, locators && locators[0])
      } finally {
        await tab.call('visualEnd', {}).catch(noop)
      }
    }, READS)
  },

  async audit(c) {
    return await onTab(c, async (tab) => {
      const groups = ['layout', 'a11y', 'errors'].filter(name => !Array.isArray(c.args.checks) || c.args.checks.includes(name))
      const settleMs = Math.max(0, Math.min(Number(c.args.settleMs) || 0, 10_000))
      if (settleMs > 0) await sleep(settleMs, c.signal)
      const emulation = tab.state.emulation
      let axe
      const spec = c.args.axe
      if (groups.includes('a11y') && spec && typeof spec.token === 'string') {
        try {
          const source = await axeSource(spec, c.signal)
          // the layout group measures tap targets itself
          const rules = groups.includes('layout') ? { 'target-size': { enabled: false } } : {}
          const found = await tab.exec(axeCode(source, { tags: AXE_TAGS, rules, items: AXE_ITEMS }), 60_000, 'the accessibility check')
          if (!found || found.error || !Array.isArray(found.violations)) throw fail('AXE_FAILED', (found && found.error) || 'axe-core gave no answer')
          axe = found
        } catch (error) {
          if (c.signal && c.signal.aborted) throw error
          axe = { error: clip(errorMessage(error), 200) }
        }
      }
      const byAxe = Boolean(axe && !axe.error)
      const page = await tab.call('audit', { checks: groups, touch: Boolean(emulation && emulation.touch) }, { timeoutMs: 30_000, signal: c.signal })
      const results = (Array.isArray(page.results) ? page.results : []).filter(result => !(byAxe && AXE_COVERS.has(result.id)))
      if (byAxe) results.push(...await axeResults(tab, axe, c))
      if (groups.includes('errors')) {
        const since = Number(c.args.since) || 0
        const errors = tab.console.filter(entry => entry.level === 'error' && entry.at >= since)
        if (errors.length > 0) {
          results.push({
            id: 'console-errors',
            severity: 'error',
            message: `${errors.length} console error(s) since the page started loading`,
            count: errors.length,
            items: errors.slice(0, 5).map(entry => ({ text: clip(entry.text, 300), ...(entry.source ? { detail: `${clip(entry.source, 200)}${entry.line ? `:${entry.line}` : ''}` } : {}) })),
          })
        }
        const failed = page.failed
        if (failed && failed.total > 0) {
          results.push({
            id: 'failed-requests',
            severity: 'error',
            message: `${failed.total} request(s) failed`,
            count: failed.total,
            items: failed.entries.map(entry => ({ what: `${entry.method || 'GET'} ${entry.status || 'failed'}${entry.type ? ` ${entry.type}` : ''}`, detail: `${entry.url}${entry.error ? ` — ${entry.error}` : ''}` })),
          })
        }
      }
      let shot
      if (c.args.shot !== false) {
        try {
          if (!userHasTab(tab)) await tab.reveal(c.signal)
          await tab.call('visualStart', { stabilize: true }, { timeoutMs: 10_000, signal: c.signal })
          try {
            await sleep(120, c.signal)
            const { canvas } = await visibleCanvas(tab, c)
            shot = { imageBase64: canvasBase64(canvas, 'image/png'), width: canvas.width, height: canvas.height }
          } finally {
            await tab.call('visualEnd', {}).catch(noop)
          }
        } catch (error) {
          if (c.signal && c.signal.aborted) throw error
          shot = { shotError: clip(errorMessage(error), 200) }
        }
      }
      return {
        ...pageOf(tab),
        device: emulation ? { name: emulation.device, label: emulation.label, width: emulation.width, height: emulation.height, touch: Boolean(emulation.touch) } : undefined,
        touchDevice: tab.touchEmulated(),
        viewport: page.viewport,
        pageSize: page.page,
        coarsePointer: page.touch,
        scanned: page.scanned,
        truncated: page.truncated,
        results,
        ...(groups.includes('a11y') ? {
          a11y: byAxe ? { engine: 'axe-core', version: axe.version, review: axe.review.slice(0, 30) }
            : { engine: 'built-in', ...(axe ? { axeError: axe.error } : {}) },
        } : {}),
        ...shot,
      }
    }, READS)
  },

  async content(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('content', { ...targetArgs(c.args), format: c.args.format, maxChars: c.args.maxChars }, { timeoutMs: 25_000, signal: c.signal })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async find(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('find', { text: c.args.text, role: c.args.role, name: c.args.name, selector: c.args.selector, exact: c.args.exact === true, limit: c.args.limit, offset: c.args.offset, attributes: c.args.attributes }, { timeoutMs: 20_000, signal: c.signal })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async bbox(c) {
    return await onTab(c, async tab => ({ ...(await tab.call('bbox', targetArgs(c.args))), tabId: tab.handle }), READS)
  },

  async inspect(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('inspect', { ...targetArgs(c.args), styles: c.args.styles, includeHtml: c.args.includeHtml !== false }, { timeoutMs: 20_000, signal: c.signal })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async console(c) {
    return await onTab(c, async (tab) => {
      const order = { debug: 0, info: 1, warning: 2, error: 3 }
      const min = c.args.level === 'all' ? 0 : (order[c.args.level] ?? 1)
      const search = typeof c.args.search === 'string' ? c.args.search.toLowerCase() : ''
      let list = tab.console.filter(entry => order[entry.level] >= min)
      if (search) list = list.filter(entry => entry.text.toLowerCase().includes(search))
      const total = list.length
      const limit = Math.max(1, Math.min(Number(c.args.limit) || 100, 1000))
      const entries = list.slice(-limit).map(entry => ({
        level: entry.level,
        text: entry.text,
        ...(entry.source ? { source: entry.source } : {}),
        ...(entry.line ? { line: entry.line } : {}),
        ...(entry.count > 1 ? { count: entry.count } : {}),
        at: new Date(entry.at).toISOString(),
      }))
      if (c.args.clear) tab.clearConsole()
      return { ...pageOf(tab), entries, total }
    }, READS)
  },

  async network(c) {
    return await onTab(c, async (tab) => {
      if (tab.canFullNetwork()) return { ...(await fullNetwork(c, tab)), tabId: tab.handle }
      if (c.args.id !== undefined) throw fail('INVALID_ARGS', 'id needs the full network log: the setting fullNetwork with the DSH patch of plugin 1.7 or later')
      const value = await tab.call('network', { filter: c.args.filter, failedOnly: c.args.failedOnly === true, type: c.args.type, limit: c.args.limit, clear: c.args.clear === true, includeHeaders: c.args.includeHeaders === true, includeBodies: c.args.includeBodies === true })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async performance(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('performance', { reset: c.args.reset === true }, { timeoutMs: 20_000, signal: c.signal })
      return { ...value, tabId: tab.handle }
    }, READS)
  },

  async profile(c) {
    return await onTab(c, async (tab) => {
      if (c.args.coverage === 'start') {
        await tab.coverageStart()
        if (c.args.reload === true) {
          const wait = tab.waitFor('load', commandBudget(c, 15_000), c.signal, { fresh: true })
          tab.reload()
          await wait
        }
        return { ...safePageOf(tab, c.policy), coverage: 'started', reloaded: c.args.reload === true, tabId: tab.handle }
      }
      if (c.args.coverage === 'stop') {
        const summary = await tab.coverageStop(c.args.top)
        return { ...safePageOf(tab, c.policy), coverage: 'stopped', ...summary, tabId: tab.handle }
      }
      if (c.args.memory === 'start') {
        const before = await tab.memoryStart()
        return { ...safePageOf(tab, c.policy), memory: 'started', before, tabId: tab.handle }
      }
      if (c.args.memory === 'stop') {
        const summary = await tab.memoryStop(c.args.top)
        return { ...safePageOf(tab, c.policy), memory: 'stopped', ...summary, tabId: tab.handle }
      }
      if (!tab.canProfile()) throw fail('PROFILE_UNREACHABLE', 'CPU profiling needs the DSH frame input patch (scripts/dsh-patch.mjs); apply it, then profile')
      const durationMs = Math.max(50, Math.min(Number(c.args.durationMs) || 3000, 30_000))
      const samplingIntervalUs = await tab.profileStart(c.args.intervalUs)
      try {
        await sleep(durationMs, c.signal)
      } catch (error) {
        await tab.profileStop(1).catch(() => {})
        throw error
      }
      const summary = await tab.profileStop(c.args.top)
      const metrics = await tab.engineMetrics().catch(() => undefined)
      return { ...safePageOf(tab, c.policy), ...summary, metrics, durationMs, samplingIntervalUs, tabId: tab.handle }
    })
  },
}
