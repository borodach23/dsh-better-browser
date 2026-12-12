/** The origin a script was approved for; scripts check it in the page right before they run. */
function scriptOrigin(tab) {
  try {
    const origin = new URL(tab.state.url).origin
    return origin === 'null' ? '' : origin
  } catch (_) {
    return ''
  }
}

function pageOf(tab) {
  const state = tab.state
  return { tabId: tab.handle, url: state.url, title: state.title }
}

/** Page fields only when the agent may see that site. */
function safePageOf(tab, policy) {
  const page = pageOf(tab)
  if (isWebUrl(page.url) && !agentDecision(page.url, policy).allowed) return { tabId: page.tabId, url: '', title: '' }
  return page
}

function targetArgs(args) {
  const out = {}
  if (typeof args.ref === 'string' && args.ref !== '') out.ref = args.ref
  if (typeof args.selector === 'string' && args.selector !== '') out.selector = args.selector
  return out
}

const ACTIVITY_KINDS = {
  open: 'open', tabs: 'open', history: 'open', reload: 'open',
  click: 'click', clickXY: 'click', hover: 'hover',
  type: 'type', fillForm: 'form', select: 'form', press: 'key',
  snapshot: 'read', content: 'read', find: 'read', bbox: 'read', inspect: 'read', console: 'console', network: 'network', performance: 'profile', profile: 'profile', expect: 'read', audit: 'audit',
  screenshot: 'screenshot', pdf: 'pdf', visual: 'visual', wait: 'wait', scroll: 'scroll', drag: 'drag', swipe: 'scroll',
  upload: 'upload', download: 'download', storage: 'storage', stateCollect: 'storage', stateApply: 'storage', mock: 'mock', websocket: 'network', evaluate: 'script',
  emulate: 'emulate', highlight: 'highlight', dialog: 'dialog', trace: 'trace',
}

function targetLabel(value) {
  if (!value) return ''
  return currentLocale() === 'ru' ? `«${value}»` : `“${value}”`
}

/** What the agent is doing for the indicator; `tense: 'did'` gives the past form shown between commands. */
function activityLabel(op, args, tense = 'act') {
  const target = clip(args.element || args.key || (args.url ? hostOf(args.url) : '') || args.ref || args.selector || '', 60)
  return t(`${tense}.${ACTIVITY_KINDS[op] || 'other'}`, { target: targetLabel(target) }).trimEnd()
}

/** The short label next to the agent's pointer: the action and the element's own name. */
function cursorLabel(kind, prepared, args) {
  const meta = (prepared && prepared.meta) || {}
  const name = clip(String(meta.name || meta.text || args.element || args.name || (prepared && prepared.description) || '').replace(/\s+/g, ' ').trim(), 48)
  return t(`cursor.${kind}`, { target: targetLabel(name) }).trimEnd()
}

/** Whether the pointer is worth an extra page round trip. */
function wantsCursor(tab) {
  return settings().showAgentCursor && !tab.state.paused && tab.isPresented()
}

/** The user paused the agent in this tab or is doing a step the agent handed them. */
function userHasTab(tab) {
  return tab.state.paused || Boolean(tab.state.takeover)
}

/** Options of the commands that only read the page. */
const READS = { allowPaused: true }

/**
 * Run fn on the command's tab with the paused/policy checks and the activity indicator. Reading
 * commands pass allowPaused: while the user has the tab they run quietly, without the indicator,
 * the agent's turn or a lock, so they never get in the user's way.
 */
async function onTab(c, fn, options = {}) {
  const tab = c.session.resolveTab(c.args.tabId)
  if (tab.state.paused && !options.allowPaused) throw fail('USER_PAUSED', USER_PAUSED_MESSAGE)
  if (options.checkPolicy !== false) assertAgentAllowed(tab.state.url, c.policy)
  c.session.activeId = tab.id
  if (!options.allowPaused) tab.lastActionAt = Date.now()
  if (userHasTab(tab) && options.allowPaused) return await fn(tab)
  const end = tab.beginActivity(activityLabel(c.command.op, c.args), activityLabel(c.command.op, c.args, 'did'), c.command.id)
  try {
    if (!tab.state.paused) await tab.emulateFocus(true)
    return await fn(tab)
  } finally {
    end()
  }
}

/** Whether the tab's partition may page files out to disk (a `persist:` one) instead of holding them in memory. */
function keepsFilesOnDisk(tab) {
  let partition = ''
  try { partition = (tab.element && tab.element.getAttribute('partition')) || '' } catch (_) { partition = '' }
  return partition.startsWith('persist:')
}

function sizeLabel(bytes) {
  const round = value => String(Math.round(value * 10) / 10)
  if (bytes >= 1024 ** 3) return `${round(bytes / 1024 ** 3)} ${t('settings.unit.gb')}`
  if (bytes >= 1024 * 1024) return `${round(bytes / 1048576)} ${t('settings.unit.mb')}`
  return `${Math.ceil(bytes / 1024)} ${t('settings.unit.kb')}`
}

/** Show in the tab's activity line how much of a file has moved, at most twice a second. */
function transferProgress(tab, total) {
  const activity = tab.state.activity
  if (!activity) return noop
  let shown = 0
  return (done) => {
    const current = tab.state.activity
    if (!current || current.token !== activity.token || Date.now() - shown < 500) return
    shown = Date.now()
    tab.store.patch({ activity: { ...current, label: `${activity.label} · ${sizeLabel(done)}${total > 0 ? ` / ${sizeLabel(total)}` : ''}` } })
  }
}

/** Move a prepared download from the page to the host, a piece at a time; the host writes it to disk. */
async function pullDownload(c, tab, id) {
  const token = String(c.args.token || '')
  const progress = transferProgress(tab, Number(c.args.size) || 0)
  let offset = 0
  try {
    for (;;) {
      if (c.signal && c.signal.aborted) throw fail('CANCELLED', 'the download was cancelled')
      const part = await tab.call('downloadChunk', { id, offset }, { timeoutMs: DOWNLOAD_PIECE_MS })
      const bytes = typeof part.base64 === 'string' && part.base64 !== '' ? bytesFromBase64(part.base64) : new Uint8Array(0)
      if (bytes.length > 0) await postDownloadPiece(token, offset, bytes, c.signal)
      offset += bytes.length
      progress(offset)
      if (part.done === true) break
    }
  } finally {
    tab.call('downloadDrop', { id }, { timeoutMs: 5000 }).catch(noop)
  }
  return { ...pageOf(tab), bytes: offset }
}

/** Console messages that arrived at or after `since` (ms) and match the wait's console condition. */
function consoleSince(tab, since, args) {
  const search = typeof args.consoleText === 'string' ? args.consoleText.toLowerCase() : ''
  for (let index = tab.console.length - 1; index >= 0; index -= 1) {
    const entry = tab.console[index]
    if (entry.at < since) break
    if (search ? entry.text.toLowerCase().includes(search) : entry.level === 'error') return entry
  }
  return undefined
}

/** The consoleErrors assertion: errors in the tab's console buffer, none by default. */
function consoleCheck(tab, check) {
  const search = typeof check.contains === 'string' ? check.contains.toLowerCase() : ''
  const errors = tab.console.filter(entry => entry.level === 'error' && (!search || entry.text.toLowerCase().includes(search)))
  const count = errors.reduce((sum, entry) => sum + (entry.count || 1), 0)
  const exact = check.equals !== undefined && check.equals !== '' ? Number(check.equals) : undefined
  const bounded = exact !== undefined || check.min !== undefined || check.max !== undefined
  const low = check.min !== undefined ? Number(check.min) : exact !== undefined ? exact : 0
  const high = check.max !== undefined ? Number(check.max) : exact !== undefined ? exact : bounded ? Infinity : 0
  const expected = !bounded ? 'none' : low === high ? `= ${low}` : high === Infinity ? `≥ ${low}` : `between ${low} and ${high}`
  const inRange = count >= low && count <= high
  return {
    what: 'consoleErrors',
    passed: check.not === true ? !inRange : inRange,
    actual: count,
    expected: check.not === true ? `not ${expected}` : expected,
    ...(errors.length ? { sample: errors.slice(-3).map(entry => clip(entry.text, 200)) } : {}),
  }
}

function raceNavigation(promise, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish({ ok: true, timedOut: true }), timeoutMs)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    const finish = (value) => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    Promise.resolve(promise).then(finish, error => finish({ ok: false, description: errorMessage(error) }))
  })
}

function commandBudget(c, reserveMs = 3000) {
  const total = Number(c.command.timeoutMs) || 30_000
  return Math.max(2000, total - reserveMs)
}

/**
 * Wait for a navigation the command started (navigation number `since` was current before it).
 * A finished load also satisfies commit and domcontentloaded.
 */
async function waitNavigation(tab, waitUntil, c, navPromise, since) {
  const timeoutMs = commandBudget(c)
  if (waitUntil === 'commit' || waitUntil === 'domcontentloaded') {
    const kind = waitUntil === 'commit' ? 'commit' : 'domcontentloaded'
    const done = new AbortController()
    const forward = () => done.abort(abortReason(c.signal))
    if (c.signal) {
      if (c.signal.aborted) throw abortReason(c.signal)
      c.signal.addEventListener('abort', forward, { once: true })
    }
    try {
      return await Promise.race([
        tab.waitFor(kind, timeoutMs, done.signal, { since, sameDocument: true }),
        Promise.resolve(navPromise).then(value => value || { ok: true }),
      ])
    } finally {
      if (c.signal) c.signal.removeEventListener('abort', forward)
      done.abort()
    }
  }
  return await raceNavigation(navPromise || Promise.resolve({ ok: true }), timeoutMs, c.signal)
}

function handlesOf(session) {
  return new Set([...session.tabs.values()].map(tab => tab.handle))
}

async function openedSince(session, before, tab, startedAt) {
  if (!tab.lastOpenRequest || tab.lastOpenRequest.at < startedAt) return undefined
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    for (const candidate of session.tabs.values()) if (!before.has(candidate.handle)) return candidate.handle
    await sleep(100)
  }
  return undefined
}

async function actionResult(tab, c, extra) {
  const state = tab.state
  const navigated = extra.beforeUrl !== undefined && state.url !== extra.beforeUrl
  const openedTab = extra.before ? await openedSince(c.session, extra.before, tab, extra.startedAt) : undefined
  let dialog
  if (!navigated) {
    try {
      const value = await tab.call('dialog', {}, { timeoutMs: 3000 })
      const last = Array.isArray(value.recent) ? value.recent[value.recent.length - 1] : undefined
      if (last && last.at >= extra.startedAt) dialog = { type: last.type, message: last.message, accepted: last.accepted }
    } catch (_) { /* the page may be navigating */ }
  }
  return {
    ...pageOf(tab),
    ...(extra.description ? { description: extra.description } : {}),
    ...(extra.method ? { method: extra.method } : {}),
    ...(navigated ? { navigated: true } : {}),
    ...(openedTab ? { openedTab } : {}),
    ...(dialog ? { dialog } : {}),
    ...(extra.fields || {}),
  }
}

/** The site of the cross-site frame an action targeted, for the result. */
function frameField(target) {
  return target && typeof target.foreignFrame === 'string' && target.foreignFrame !== '' ? { foreignFrame: target.foreignFrame } : {}
}

/** Whether a recording trace wants the Playwright locator of what each action targets. */
function locating(c) {
  return Boolean(c.session && c.session.trace)
}

/** The result with its target's locator; the host moves it into the trace step. */
function withLocator(value, locator) {
  return locator === undefined || locator === null ? value : { ...value, traceLocator: locator }
}

/** Locators of the targets a read looked at, worked out once it is done; undefined when there are none. */
async function locatorsOf(tab, c, targets) {
  if (!locating(c) || !targets.some(Boolean)) return undefined
  try {
    return (await tab.call('locateAll', { targets }, { timeoutMs: 5000 })).locators
  } catch (_) {
    return undefined
  }
}

const FRAME_HINT = 'Ask the user to do this step with browser_request_user_action. The frame input patch from the plugin README lets the agent reach such frames'

function frameUnreachable(what, site) {
  return fail('FRAME_UNREACHABLE', `${what} is inside a frame from ${site || 'another site'}, and DSH delivers input into frames of other sites (captchas, payment fields, embedded players) only with the frame input patch. ${FRAME_HINT}`)
}

/**
 * DevTools input when DSH carries the frame input patch: it reaches every document (frames of other
 * sites included) and runs while DSH is unfocused, occluded or minimized. Without the patch, real
 * mouse input is used when the tab is painted, DOM events otherwise. Input that reached any document
 * is never repeated: a second click undoes toggles and submits twice.
 */
async function clickAt(tab, point, options, c, label) {
  // offsetX/offsetY move the hit point away from the element center (canvas apps, large targets).
  const x = point.x + (Number(options.offsetX) || 0)
  const y = point.y + (Number(options.offsetY) || 0)
  const synthetic = () => tab.call('syntheticClick', {
    x,
    y,
    button: options.button || 'left',
    clickCount: options.clickCount || 1,
    modifiers: options.modifiers || [],
  })
  const what = point.description || 'the click target'
  const presented = tab.isPresented() || await tab.reveal(c.signal)
  if (presented) await tab.pointTo({ ...point, x, y }, { kind: 'click', label, signal: c.signal })
  // A real finger tap (isTrusted touch) for touch-handler-only mobile UIs; needs the frame input patch.
  if (options.touch) {
    await tab.tap(x, y, tab.safeInputScale(point.viewport.width), options.modifiers || [])
    return 'touch'
  }
  // The frame input patch delivers through DevTools: it reaches frames of other sites (reCAPTCHA,
  // and Turnstile hidden in a closed shadow root) and keeps working while DSH is unfocused,
  // occluded or minimized, so no painted tab is required. holdDurationMs rides along in options.
  if (tab.canFrameInput()) {
    await tab.frameClick(x, y, tab.safeInputScale(point.viewport.width), options)
    return 'devtools'
  }
  // Without the patch, real mouse input needs the tab painted; DOM events are the only fallback.
  if (presented) {
    const scale = tab.inputScale(point.viewport.width)
    await tab.call('probeArm', {}, { timeoutMs: 3000 })
    await tab.nativeClick(x, y, scale, options)
    await sleep(80, c.signal)
    let probe
    try {
      probe = await tab.call('probeRead', {}, { timeoutMs: 3000 })
    } catch (_) {
      return 'native'
    }
    if (!probe || probe.down || probe.up || probe.click) return 'native'
    if (probe.foreignFrame) throw frameUnreachable(what, point.foreignFrame)
    if (point.foreignFrame) return 'native-unverified'
    await synthetic()
    return 'synthetic-retry'
  }
  if (point.foreignFrame) throw frameUnreachable(what, point.foreignFrame)
  await synthetic()
  return 'synthetic'
}

/** `focus` is what focusTarget or active reported; keys for a frame of another site go through DevTools. */
async function pressKeyOn(tab, key, modifiers, c, focus) {
  const foreign = Boolean(focus && focus.foreignFrame)
  if (foreign && !tab.canFrameInput()) throw frameUnreachable('the keyboard focus', focus.foreignFrame)
  // DevTools keys reach the focused field (a cross-site frame's included) and work while DSH is
  // unfocused or minimized; the patch refuses them unless the page, not the DSH chat, holds focus.
  // While the user types in DSH the focus is theirs: a cross-site frame borrows it for the keys, and
  // so does any page under focus emulation, which does not notice the focus coming and going.
  if (tab.canFrameInput() && (foreign || (!userTypesInDsh() && (tab.hasGuestFocus() || tab.focusEmulated)))) {
    await tab.frameKey(key, modifiers, { borrow: foreign || tab.focusEmulated })
    return 'devtools'
  }
  let focused = false
  try { focused = document.hasFocus() } catch (_) { focused = false }
  if (focused && tab.isPresented()) {
    await tab.call('probeArm', {}, { timeoutMs: 3000 })
    await tab.nativeKey(key, modifiers)
    await sleep(60, c.signal)
    let probe
    try {
      probe = await tab.call('probeRead', {}, { timeoutMs: 3000 })
    } catch (_) {
      return 'native'
    }
    if (!probe || probe.key) return 'native'
    if (probe.foreignFrame) {
      if (!tab.canFrameInput()) throw frameUnreachable('the keyboard focus', '')
      await tab.frameKey(key, modifiers, { borrow: true })
      return 'devtools'
    }
    if (probe.blindFocus) return 'native-unverified'
    await tab.call('syntheticKey', { key, modifiers })
    return 'synthetic-retry'
  }
  await tab.call('syntheticKey', { key, modifiers })
  return 'synthetic'
}

const squashText = value => String(value == null ? '' : value).replace(/[\s\u00a0]+/g, ' ').trim()

async function typeInto(tab, target, text, append, slowly, c) {
  const before = (await tab.call('readValue', target)).value
  await tab.call('focusTarget', { ...target, caretEnd: true })
  // With the patch and the page focused (or under focus emulation, which lets the keys borrow the
  // focus), DevTools input types into same-origin fields too and keeps working while DSH is unfocused
  // or minimized; it falls back to DOM input if the focus slips away. While the user types in DSH
  // (the chat), the text goes in below without taking the focus.
  if (tab.canFrameInput() && !userTypesInDsh() && (tab.hasGuestFocus() || tab.focusEmulated)) {
    try {
      return await tab.holdKeyboard(async () => {
        if (!append && before !== '') {
          await tab.frameKey('a', [isMacPlatform() ? 'meta' : 'control'])
          if (text === '') await tab.frameKey('Backspace', [])
        }
        if (slowly) {
          for (const char of [...text]) {
            await tab.frameKey(char === '\n' ? 'Enter' : char, [])
            await sleep(30, c.signal)
          }
        } else if (text !== '') {
          await tab.frameText(text)
        }
        const after = (await tab.call('readValue', target)).value
        const expected = append ? before + text : text
        return { method: 'devtools', verified: squashText(after) === squashText(expected) }
      }, { borrow: tab.focusEmulated })
    } catch (error) {
      if (!(error instanceof ClientError) || error.code !== 'FOCUS_ELSEWHERE') throw error
      // the focus left the page between the check and the keys; fall back to DOM input below
    }
  }
  if (!append && before !== '') await tab.call('clearField', target)
  if (slowly) {
    let native = false
    try { native = document.hasFocus() && tab.isPresented() } catch (_) { native = false }
    const chars = [...text]
    for (let index = 0; index < chars.length; index += 1) {
      const key = chars[index] === '\n' ? 'Enter' : chars[index]
      if (native) {
        if (index === 0) await tab.call('probeArm', {}, { timeoutMs: 3000 })
        await tab.nativeKey(key, [])
        if (index === 0) {
          await sleep(40, c.signal)
          const probe = await tab.call('probeRead', {}, { timeoutMs: 3000 }).catch(() => null)
          if (probe && !probe.key) {
            native = false
            await tab.call('syntheticKey', { key, modifiers: [] })
          }
        }
      } else {
        await tab.call('syntheticKey', { key, modifiers: [] })
      }
      await sleep(30, c.signal)
    }
    const after = (await tab.call('readValue', target)).value
    const expected = append ? before + text : text
    return { method: native ? 'keys' : 'synthetic-keys', verified: squashText(after) === squashText(expected) }
  }
  let inserted = false
  try {
    await tab.insertText(text)
    inserted = true
  } catch (_) {
    inserted = false
  }
  const expected = append ? before + text : text
  if (inserted) {
    const after = (await tab.call('readValue', target)).value
    if (squashText(after) === squashText(expected)) return { method: 'insertText', verified: true }
    const unchanged = squashText(after) === squashText(append ? before : '')
    if (!unchanged) return { method: 'insertText', verified: false }
  }
  const result = await tab.call('setText', { ...target, text, append })
  return { method: result.method, verified: result.verified }
}

/**
 * Typing into a frame of another site goes to the field focused inside it, which neither refs nor
 * readValue reach; the agent clicks that field first, and checks the result on a screenshot.
 */
async function typeIntoFrame(tab, target, prepared, text, append, slowly, c) {
  const site = prepared.foreignFrame
  if (!tab.canFrameInput()) throw frameUnreachable(prepared.description, site)
  const focus = await tab.call('focusIn', target)
  if (!focus.focused) {
    throw fail('FOCUS_REQUIRED', `${prepared.description} is a frame from ${site}, and refs do not reach the fields inside it; click the field with browser_mouse_click_xy first, then type with this ref again`)
  }
  return await tab.holdKeyboard(async () => {
    if (!append) {
      await tab.frameKey('a', [isMacPlatform() ? 'meta' : 'control'])
      if (text === '') await tab.frameKey('Backspace', [])
    }
    if (slowly) {
      for (const char of [...text]) {
        await tab.frameKey(char === '\n' ? 'Enter' : char, [])
        await sleep(30, c.signal)
      }
    } else {
      await tab.frameText(text)
    }
    return { method: 'devtools' }
  }, { borrow: true })
}
