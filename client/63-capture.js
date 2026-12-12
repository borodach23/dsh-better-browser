/* ---------------- screenshots ---------------- */

function scaleCanvas(canvas, factor) {
  if (!(factor > 0) || Math.abs(factor - 1) < 0.01) return canvas
  const out = newCanvas(canvas.width * factor, canvas.height * factor)
  const context = out.getContext('2d')
  context.imageSmoothingQuality = 'high'
  context.drawImage(canvas, 0, 0, out.width, out.height)
  return out
}

/**
 * The viewport, one element or a region as a canvas in CSS pixels (device pixels when the page is
 * zoomed out); `origin` is its top-left corner in the viewport and `scale` its pixels per CSS pixel.
 */
async function visibleCanvas(tab, c) {
  let rect
  const target = targetArgs(c.args)
  if ((target.ref || target.selector) && userHasTab(tab)) {
    // the user is working in the tab: never scroll it, shoot the element where it is
    rect = (await tab.call('bbox', target)).box
  } else if (target.ref || target.selector) {
    const prepared = await tab.call('prepare', { ...target, force: true })
    await sleep(100, c.signal)
    rect = prepared.box
  } else if (c.args.region) {
    rect = c.args.region
  }
  const info = await tab.call('info', {})
  const image = await tab.captureFrame()
  const width = image.naturalWidth || image.width
  const height = image.naturalHeight || image.height
  const ratio = width / Math.max(1, info.viewport.width)
  let sx = 0
  let sy = 0
  let sw = width
  let sh = height
  let clipped = false
  if (rect) {
    const x0 = Math.max(0, rect.x)
    const y0 = Math.max(0, rect.y)
    const x1 = Math.min(info.viewport.width, rect.x + rect.width)
    const y1 = Math.min(info.viewport.height, rect.y + rect.height)
    if (x1 - x0 < 1 || y1 - y0 < 1) throw fail('OUT_OF_VIEW', 'the requested area is outside the visible viewport; scroll to it first')
    clipped = x0 > rect.x || y0 > rect.y || x1 < rect.x + rect.width || y1 < rect.y + rect.height
    sx = x0 * ratio
    sy = y0 * ratio
    sw = (x1 - x0) * ratio
    sh = (y1 - y0) * ratio
  }
  const cropped = cropImage(image, sx, sy, sw, sh)
  const canvas = scaleCanvas(cropped, ratio > 1 ? 1 / ratio : 1)
  return { canvas, clipped, origin: { x: sx / ratio, y: sy / ratio }, scale: canvas.width / Math.max(1, sw / ratio) }
}

async function visibleShot(tab, c, maxEdge, mediaType, quality) {
  const { canvas: css, clipped, origin, scale } = await visibleCanvas(tab, c)
  const fitted = fitCanvas(css, maxEdge)
  return {
    ...pageOf(tab),
    imageBase64: canvasBase64(fitted.canvas, mediaType, quality),
    mediaType: mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
    width: fitted.canvas.width,
    height: fitted.canvas.height,
    sourceWidth: css.width,
    sourceHeight: css.height,
    scaled: fitted.scaled,
    clipped,
    // image pixels per viewport CSS pixel, and the viewport point of the image's top-left corner
    cssScale: Math.round(scale * (fitted.canvas.width / Math.max(1, css.width)) * 1000) / 1000,
    origin: { x: Math.round(origin.x), y: Math.round(origin.y) },
  }
}

/** Paint mask boxes (CSS pixels of the viewport, or of the document for a full page) pink on a shot. */
function paintMasks(canvas, rects, origin, scale) {
  const context = canvas.getContext('2d')
  context.fillStyle = '#ff00ff'
  let painted = 0
  for (const rect of rects) {
    const x0 = Math.max(0, Math.floor((rect.x - origin.x) * scale))
    const y0 = Math.max(0, Math.floor((rect.y - origin.y) * scale))
    const x1 = Math.min(canvas.width, Math.ceil((rect.x + rect.width - origin.x) * scale))
    const y1 = Math.min(canvas.height, Math.ceil((rect.y + rect.height - origin.y) * scale))
    if (x1 - x0 < 1 || y1 - y0 < 1) continue
    context.fillRect(x0, y0, x1 - x0, y1 - y0)
    painted += 1
  }
  return painted
}

/** Scroll through the page and stitch frames into one CSS-pixel canvas (fixed headers appear once). */
async function stitchFullPage(tab, signal) {
  const info = await tab.call('info', {})
  const vw = Math.max(1, info.viewport.width)
  const vh = Math.max(1, info.viewport.height)
  const total = Math.max(vh, Math.min(info.scroll.height, 16_384))
  const clipped = info.scroll.height > 16_384
  const canvas = newCanvas(vw, total)
  const context = canvas.getContext('2d')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  try {
    for (let index = 0, y = 0; index < 40; index += 1, y += vh) {
      const target = Math.min(y, Math.max(0, total - vh))
      const position = await tab.call('scrollTo', { x: 0, y: target })
      if (index === 1) await tab.call('hideFixed', { hide: true })
      await sleep(index === 0 ? 150 : 220, signal)
      const image = await tab.captureFrame()
      const ratio = (image.naturalWidth || image.width) / vw
      const frameHeight = (image.naturalHeight || image.height) / ratio
      context.drawImage(image, 0, 0, image.naturalWidth || image.width, image.naturalHeight || image.height, 0, position.y, vw, frameHeight)
      if (target + vh >= total || position.y + vh >= total) break
    }
  } finally {
    await tab.call('hideFixed', { hide: false }).catch(noop)
    await tab.call('scrollTo', { x: info.scroll.x, y: info.scroll.y }).catch(noop)
  }
  return { canvas, clipped }
}

async function fullPageShot(tab, c, maxEdge, mediaType, quality) {
  const { canvas, clipped } = await stitchFullPage(tab, c.signal)
  let out = canvas
  let scaled = false
  const widthFactor = out.width > maxEdge ? maxEdge / out.width : 1
  const heightFactor = out.height * widthFactor > 8000 ? 8000 / (out.height * widthFactor) : 1
  if (widthFactor * heightFactor < 1) {
    out = scaleCanvas(out, widthFactor * heightFactor)
    scaled = true
  }
  return {
    ...pageOf(tab),
    imageBase64: canvasBase64(out, mediaType, quality),
    mediaType: mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
    width: out.width,
    height: out.height,
    sourceWidth: canvas.width,
    sourceHeight: canvas.height,
    scaled,
    fullPage: true,
    clipped,
  }
}

/**
 * The staged steps of browser_drag (press / move / release / cancel): a drag held across commands so
 * the agent can read the page (snapshot, inspect, evaluate) and let go only when the target — a
 * slider, a canvas handle — sits where it should. The tab releases the held button on its own if the
 * user takes control, the turn ends or the page navigates, so it never gets stuck.
 */
async function stagedDrag(c, action) {
  return await onTab(c, async (tab) => {
    const hasEnd = Boolean(c.args.endRef || c.args.endSelector || (c.args.endX !== undefined && c.args.endY !== undefined))
    const resolveEnd = async () => {
      if (c.args.endRef || c.args.endSelector) {
        const p = await tab.call('prepare', { ref: c.args.endRef, selector: c.args.endSelector, force: true, locate: locating(c) })
        return { point: { x: p.x, y: p.y, viewport: p.viewport }, description: p.description, locator: p.locator }
      }
      return { point: { x: Number(c.args.endX), y: Number(c.args.endY) }, description: `(${Math.round(Number(c.args.endX))}, ${Math.round(Number(c.args.endY))})` }
    }
    const glideTo = (point, label) => {
      const glide = wantsCursor(tab) ? Math.max(0, Number(settings().cursorAnimationMs) || 0) : 0
      // the cursor glide is cosmetic; always catch it so a following hold step that rejects (e.g. NO_DRAG) never orphans it
      return tab.pointTo({ ...point }, { kind: 'drag', label, pressed: true, duration: glide, signal: c.signal }).catch(noop)
    }
    if (action === 'cancel') {
      const cancelled = await tab.holdCancel()
      tab.markCursor({ pressed: false })
      tab.settleCursor()
      return { ...pageOf(tab), action, held: false, cancelled }
    }
    if (action === 'press') {
      const prepared = await tab.call('prepare', { ref: c.args.startRef, selector: c.args.startSelector, force: true, locate: locating(c) })
      const approval = approvalFor(c, tab, 'drag', [prepared.meta])
      if (approval) return approval
      const x = prepared.x + (Number(c.args.offsetX) || 0)
      const y = prepared.y + (Number(c.args.offsetY) || 0)
      const label = cursorLabel('drag', prepared, c.args)
      await tab.pointTo({ x, y, box: prepared.box, viewport: prepared.viewport }, { kind: 'drag', label, signal: c.signal })
      const method = await tab.holdPress({ x, y, viewport: prepared.viewport }, { button: c.args.button })
      tab.markCursor({ pressed: true })
      let to
      let toLocator
      if (hasEnd) {
        const end = await resolveEnd()
        const gliding = glideTo(end.point, label)
        await tab.holdMoveTo(end.point)
        await gliding
        to = end.description
        toLocator = end.locator
      }
      const size = prepared.box ? { width: prepared.box.width, height: prepared.box.height } : undefined
      return withLocator({ ...pageOf(tab), action, from: prepared.description, to, held: true, method }, prepared.locator ? { from: prepared.locator, to: toLocator || null, size } : undefined)
    }
    if (action === 'move') {
      const end = await resolveEnd()
      const label = cursorLabel('drag', { description: end.description }, c.args)
      const gliding = glideTo(end.point, label)
      const method = await tab.holdMoveTo(end.point)
      await gliding
      tab.markCursor({ pressed: true })
      return withLocator({ ...pageOf(tab), action, to: end.description, held: true, method }, end.locator ? { to: end.locator } : undefined)
    }
    let to
    let point
    let toLocator
    if (hasEnd) {
      const end = await resolveEnd()
      point = end.point
      to = end.description
      toLocator = end.locator
      await glideTo(point, cursorLabel('drag', { description: to }, c.args))
    }
    const method = await tab.holdRelease(point)
    tab.markCursor({ pressed: false })
    tab.settleCursor()
    await tab.settle(c.signal)
    return withLocator({ ...pageOf(tab), action, to, held: false, method }, toLocator ? { to: toLocator } : undefined)
  })
}

/* ---------------- axe-core ---------------- */

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']
const AXE_ITEMS = 5
/** The built-in accessibility checks that rules of axe-core cover; the others still run next to it. */
const AXE_COVERS = new Set(['names', 'image-alt', 'contrast', 'headings', 'heading-order', 'lang', 'title', 'main', 'aria-hidden-focus', 'tabindex', 'zoom-disabled'])
/** axe-core as the host sent it, kept for the later audits of this window. */
const axeKept = { version: '', source: '' }

async function axeSource(spec, signal) {
  if (axeKept.version !== String(spec.version) || axeKept.source === '') {
    const bytes = await fetchBlob(spec.token, signal)
    axeKept.source = new TextDecoder().decode(bytes)
    axeKept.version = String(spec.version)
  }
  return axeKept.source
}

/** Runs in the page once axe-core is loaded: its findings, cut down to what an audit shows. */
async function axeFindings(options) {
  const engine = window.axe
  if (!engine || typeof engine.run !== 'function') return { error: 'axe-core did not load in the page' }
  const result = await engine.run(document, {
    runOnly: { type: 'tag', values: options.tags },
    rules: options.rules,
    resultTypes: ['violations', 'incomplete'],
    iframes: false,
    elementRef: false,
    ancestry: false,
    xpath: false,
    absolutePaths: false,
    performanceTimer: false,
  })
  const flat = target => (Array.isArray(target) ? target.map(part => (Array.isArray(part) ? part.join(' >>> ') : String(part))).join(' >>> ') : '')
  // "Fix any of the following" lists every way out; the first one says what is missing
  const summary = (text) => {
    const parts = []
    for (const block of String(text || '').split(/\n\s*\n/)) {
      const lines = block.split('\n').map(line => line.trim()).filter(Boolean)
      const any = /^Fix any of the following:?$/i.test(lines[0] || '')
      const items = /^Fix (?:any|all) of the following:?$/i.test(lines[0] || '') ? lines.slice(1) : lines
      parts.push(...(any ? items.slice(0, 1) : items))
    }
    return parts.join('; ')
  }
  return {
    version: String(engine.version || ''),
    violations: result.violations.map(rule => ({
      id: String(rule.id),
      impact: String(rule.impact || 'minor'),
      help: String(rule.help || rule.id),
      helpUrl: String(rule.helpUrl || ''),
      tags: Array.isArray(rule.tags) ? rule.tags.map(String) : [],
      count: rule.nodes.length,
      nodes: rule.nodes.slice(0, options.items).map(node => ({ target: flat(node.target), summary: summary(node.failureSummary).slice(0, 400) })),
    })),
    review: result.incomplete.map(rule => ({ id: String(rule.id), count: rule.nodes.length })),
  }
}

/** Load axe-core into the page for one run, then give the page its own `window.axe` back. */
function axeCode(source, options) {
  return `(async () => {
  const had = Object.prototype.hasOwnProperty.call(window, 'axe')
  const before = window.axe
  try {
    (function () { var define, module, exports; ${source}
    }).call(window)
    return await (${axeFindings.toString()})(${JSON.stringify(options)})
  } catch (error) {
    return { error: String((error && error.message) || error).slice(0, 300) }
  } finally {
    try { if (had) window.axe = before; else delete window.axe } catch (_) {}
  }
})()`
}

/** The WCAG criteria and level of an axe rule, from its tags. */
function axeCriterion(tags) {
  const level = tags.map(tag => /^wcag2\d?(a{1,3})$/.exec(tag)).find(Boolean)
  if (!level) return tags.includes('best-practice') ? 'best practice' : ''
  const numbers = tags.map(tag => /^wcag(\d)(\d)(\d{1,2})$/.exec(tag)).filter(Boolean).map(match => `${match[1]}.${match[2]}.${match[3]}`)
  return `WCAG ${numbers.length > 0 ? `${numbers.join(', ')} ` : ''}${level[1].toUpperCase()}`
}

/** axe-core's violations as audit results, their elements described by the page runtime. */
async function axeResults(tab, found, c) {
  const targets = found.violations.flatMap(rule => rule.nodes.map(node => node.target))
  let described = []
  if (targets.length > 0) {
    try {
      described = (await tab.call('auditTargets', { targets }, { timeoutMs: 15_000, signal: c.signal })).items || []
    } catch (error) {
      if (c.signal && c.signal.aborted) throw error
    }
  }
  let index = 0
  return found.violations.map((rule) => {
    const items = rule.nodes.map((node) => {
      const item = described[index] || { selector: clip(node.target, 300) }
      index += 1
      return { ...item, ...(node.summary ? { detail: clip(node.summary, 300) } : {}) }
    })
    const criterion = axeCriterion(rule.tags)
    return {
      id: rule.id,
      severity: rule.impact === 'critical' || rule.impact === 'serious' ? 'error' : 'warning',
      message: `${clip(rule.help, 200)} (${rule.impact}${criterion ? `; ${criterion}` : ''})`,
      count: rule.count,
      items,
      ...(rule.helpUrl ? { help: clip(rule.helpUrl, 300) } : {}),
    }
  })
}

/* ---------------- the proxy of a cookie jar ---------------- */

/** Open tabs of every chat whose guest uses the cookie jar `key`. */
function tabsOfJar(key) {
  const tabs = []
  for (const session of manager.sessions.values()) {
    for (const tab of session.tabs.values()) if (!tab.disposed && tab.lease && tab.storageKeyInUse === key) tabs.push(tab)
  }
  return tabs
}

/** Which cookie jar browser_proxy acts on: the tab's, a profile's, or the chat's own while no tab is open. */
async function proxyJar(c) {
  const session = c.session
  const scope = settings().cookieScope
  const profile = profileName(c.args.profile)
  let tab
  if (c.args.tabId) {
    tab = session.tabByHandle(String(c.args.tabId))
    if (!tab || tab.disposed) throw fail('NO_TAB', `tab ${c.args.tabId} does not exist in this chat; use browser_tabs to list tabs`)
  } else if (profile) {
    tab = [...session.tabs.values()].find(item => !item.disposed && item.profile === profile)
  } else {
    tab = session.activeTab()
    if (tab && tab.disposed) tab = undefined
  }
  if (!tab && !profile && scope === 'tab') throw fail('NO_TAB', 'with cookieScope tab every tab has its own cookie jar, and this chat has no tab yet; open one with browser_tabs new first')
  const key = tab && tab.lease && tab.storageKeyInUse ? tab.storageKeyInUse : await session.storageKey(tab || { profile }, c.signal)
  const own = []
  let others = 0
  for (const item of tabsOfJar(key)) {
    if (item.session === session) own.push(item.handle)
    else others += 1
  }
  const named = tab ? tab.profile : profile
  return {
    key,
    ...(tab ? { tabId: tab.handle } : {}),
    // A workspace jar may fall back to the chat's own, and a profile has one jar per chat even with cookieScope tab.
    scope: key.startsWith('cwd:') ? 'workspace' : key.startsWith(`${PLUGIN_ID}:tab:`) ? 'tab' : 'chat',
    ...(named ? { profile: named } : {}),
    tabs: own,
    others,
    channel: hasProxyChannel(),
  }
}

/** Resolve once the settings of the host have the proxy revision `revision`, or after `ms`. */
function proxyRevisionArrives(revision, ms, signal) {
  if (settings().proxyRevision === revision) return Promise.resolve(true)
  return new Promise((resolve) => {
    let stop = noop
    let timer
    const done = (value) => {
      clearTimeout(timer)
      stop()
      resolve(value)
    }
    timer = setTimeout(() => done(false), ms)
    stop = transport.settings.subscribe(() => { if (settings().proxyRevision === revision) done(true) })
    if (signal) signal.addEventListener('abort', () => done(false), { once: true })
  })
}

/** browser_proxy changed the jar's proxy on the host: put it on the open tabs of the jar and say how that went. */
async function proxyWait(c) {
  const key = String(c.args.key || '')
  await proxyRevisionArrives(String(c.args.revision || ''), 5000, c.signal)
  if (c.args.tabId) {
    const tab = c.session.tabByHandle(String(c.args.tabId))
    if (tab && !tab.disposed && tab.lease && tab.storageKeyInUse !== key) return { moved: true }
  }
  const tabs = tabsOfJar(key)
  if (tabs.length === 0) return { pending: true }
  const problems = await Promise.all(tabs.map(tab => tab.ensureProxy()))
  const problem = problems.find(item => item && item.code !== 'TAB_CLOSED')
  if (problem) return { problem: { code: String(problem.code), description: clip(problem.description, 300) } }
  return { applied: true }
}
