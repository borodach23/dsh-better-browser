/**
 * A recorded browser trace as a Playwright test. Each step becomes the Playwright call that does the
 * same thing, aimed with the locator the page gave for its target when the agent acted on it (a test
 * id, a role and name, a label…); checks become expect() assertions, request mocks page.route()
 * handlers, and the emulated device and environment the matching page and context settings. Text
 * typed into password and card fields is never written down: the test reads it from environment
 * variables. Steps without a Playwright counterpart stay in the test as comments.
 *
 * What came from a page reaches the code only as a quoted string, a checked number or a comment
 * without line breaks, so a page cannot put code into the test.
 */
import { isAbsolute, relative, sep } from 'node:path'
import { normalizeUrl } from './policy.js'
import { defaultMockType } from './tools/interact.js'
import { expandCheck } from './tools/observe.js'

/** Tools that change nothing a test would repeat. */
const READ_ONLY = new Set(['snapshot', 'take_screenshot', 'get_content', 'find', 'get_bounding_box', 'inspect', 'console_messages', 'network_requests', 'performance', 'profile', 'highlight', 'pdf_save', 'lock', 'user_selections', 'audit', 'trace'])

/** Tools that act in a tab: browser_wait_for counts requests and console messages from the last of them. */
const ACTIONS = new Set(['navigate', 'navigate_back', 'navigate_forward', 'reload', 'tabs', 'click', 'mouse_click_xy', 'hover', 'type', 'fill_form', 'select_option', 'press_key', 'scroll', 'drag', 'file_upload', 'swipe'])

/** Tools that load a new document: the failedRequests check counts the requests of the current one. */
const DOCUMENT_LOADS = new Set(['navigate', 'navigate_back', 'navigate_forward', 'reload'])

/** The projects of the generated config: the three desktop engines, a phone of each kind and a tablet. */
const PROJECTS = [
  ['chromium', 'Desktop Chrome'],
  ['firefox', 'Desktop Firefox'],
  ['webkit', 'Desktop Safari'],
  ['mobile-chrome', 'Pixel 7'],
  ['mobile-safari', 'iPhone 14'],
  ['tablet', 'iPad (gen 7)'],
]

const MEDIA_KEYS = ['colorScheme', 'reducedMotion', 'forcedColors', 'contrast', 'media']
const PERMISSION_GRANTS = { notifications: ['notifications'], camera: ['camera'], microphone: ['microphone'], clipboard: ['clipboard-read', 'clipboard-write'] }
const CONTEXT_OPTIONS = [['timezone', 'timezoneId'], ['locale', 'locale'], ['deviceScaleFactor', 'deviceScaleFactor']]
const NAMED_KINDS = new Set(['role', 'label', 'placeholder', 'title', 'alt', 'testid', 'text'])

/** A string literal in single quotes. */
export const quote = value => `'${JSON.stringify(String(value)).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, '\\\'')}'`
const q = quote

/** Comment text on one line: a line break would end the comment and start code. */
function note(value, max = 160) {
  const flat = String(value ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const num = (value, fallback = 0) => {
  const n = Number(value)
  return String(Number.isFinite(n) ? Math.round(n * 1000) / 1000 : fallback)
}

const escapeRegex = text => String(text)
  .replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  .replace(/\n/g, '\\n')
  .replace(/\r/g, '\\r')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029')

/** A regular expression that finds the text anywhere. */
const containsRegex = (text, ignoreCase) => `/${escapeRegex(text)}/${ignoreCase ? 'i' : ''}`

/** A regular expression from source the agent wrote; undefined when it does not compile. */
function regexCode(source, ignoreCase) {
  const text = String(source)
  const flags = ignoreCase ? 'i' : ''
  try {
    new RegExp(text, flags)
  } catch {
    return undefined
  }
  if (text !== '' && !/[/\r\n\u2028\u2029]/.test(text)) return `/${text}/${flags}`
  return `new RegExp(${q(text)}${flags ? `, ${q(flags)}` : ''})`
}

/** camelCase letters and digits of a name, for a variable. */
function identifier(text, fallback) {
  const words = String(text ?? '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
  if (words.length === 0) return fallback
  const name = words.map((word, index) => (index === 0 ? word.toLowerCase() : word[0].toUpperCase() + word.slice(1).toLowerCase())).join('').slice(0, 30)
  return /^[0-9]/.test(name) ? `${fallback}${name}` : name
}

/** The environment variable that holds what was typed into a secret field. */
function envName(text) {
  const slug = String(text ?? '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase().slice(0, 40)
  return `E2E_${slug || 'SECRET'}`
}

const truthy = value => /^(true|on|yes|1|checked)$/i.test(String(value ?? '').trim())
const isLocator = value => value !== null && typeof value === 'object' && typeof value.kind === 'string'

function isJson(text) {
  try {
    JSON.parse(String(text ?? ''))
    return true
  } catch {
    return false
  }
}

/** Playwright code that finds the element a recorded locator describes, starting from a page variable. */
export function locatorCode(page, locator) {
  let code = page
  for (const frame of Array.isArray(locator.frames) ? locator.frames.slice(0, 8) : []) code += `.frameLocator(${q(frame)})`
  const exact = locator.exact === true
  const value = q(locator.value ?? '')
  switch (locator.kind) {
    case 'testid': code += `.getByTestId(${value})`; break
    case 'role': code += `.getByRole(${q(locator.role ?? 'generic')}${locator.name ? `, { name: ${q(locator.name)}${exact ? ', exact: true' : ''} }` : ''})`; break
    case 'label': code += `.getByLabel(${value}${exact ? ', { exact: true }' : ''})`; break
    case 'placeholder': code += `.getByPlaceholder(${value}${exact ? ', { exact: true }' : ''})`; break
    case 'alt': code += `.getByAltText(${value}${exact ? ', { exact: true }' : ''})`; break
    case 'title': code += `.getByTitle(${value}${exact ? ', { exact: true }' : ''})`; break
    case 'text': code += `.getByText(${value}${exact ? ', { exact: true }' : ''})`; break
    default: code += `.locator(${value})`
  }
  if (Number.isInteger(locator.nth) && locator.nth >= 0) code += `.nth(${locator.nth})`
  return code
}

/** A locator for a selector as the browser tools take it: CSS, XPath, and ">>>" steps into shadow roots and frames. */
export function selectorCode(page, selector) {
  const parts = String(selector).split(/\s*>>>\s*/).filter(Boolean)
  if (parts.length === 0) return `${page}.locator(${q(selector)})`
  let code = page
  parts.forEach((part, index) => {
    const frame = index < parts.length - 1 && /(^|[\s>+~])i?frame\b[^\s>+~]*$/i.test(part)
    code += frame ? `.frameLocator(${q(part)})` : `.locator(${q(part)})`
  })
  return code
}

/** The address the agent asked for, as the browser opened it. */
function requested(record) {
  try {
    const url = normalizeUrl(String(record.args?.url ?? ''))
    if (/^https?:/i.test(url)) return url
  } catch {
    // falls back to where the page went
  }
  return typeof record.value?.url === 'string' && /^https?:/i.test(record.value.url) ? record.value.url : undefined
}

function stampOf(ms) {
  const date = new Date(ms)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * The test for the steps of a trace.
 * @param {object[]} steps - trace steps (trace.json "steps")
 * @param {Map<number, {suffix: string, args?: object, value?: object}>} replay - each step's own arguments, by step index
 * @param {object} [options]
 * @param {string} [options.title]
 * @param {number} [options.startedAt]
 * @param {string} [options.workspace] - upload paths inside it are written relative to it
 * @returns {{ spec: string, config: string, env: [string, string][], baseURL?: string, exported: number, comments: {index: number, tool: string, reason: string}[] }}
 */
export function playwrightTest(steps, replay, options = {}) {
  const ordered = [...steps].sort((a, b) => (a.at - b.at) || (a.index - b.index))
  const body = []
  const env = new Map()
  const fixtures = new Set(['page'])
  const use = {}
  const collectors = new Set()
  const names = new Set(['page', 'context', 'browser', 'test', 'expect', 'MOCKED_TYPES', 'consoleErrors', 'consoleMessages', 'finishedRequests', 'failedRequests'])
  const pages = new Map()
  const contexts = new Map()
  const pageContext = new Map()
  const states = new Map()
  const granted = new Set()
  // the permissions each context was granted besides geolocation
  const grants = new Map()
  const removable = new Set()
  const routes = new Map()
  // WebSocket rules: the ones later steps drive (send, close) and the switch of each that is turned off later
  const socketDriven = new Set()
  const socketRoutes = new Map()
  const socketSwitches = new Map()
  let socketsCleared = false
  let socketTyped = false
  const comments = []
  // points of the body where the last action and the last document load of each tab begin
  const points = []
  const lastAction = new Map()
  const lastDocument = new Map()
  const marks = new Map()
  let exported = 0
  let current
  let opened = 0
  let mocked = false
  let baseURL

  for (const step of ordered) {
    const record = replay.get(step.index)
    if (!step.ok || record?.args === undefined) continue
    if (record.suffix === 'mock' && record.args.action === 'remove' && record.args.id) removable.add(`${step.tabId ?? ''}:${record.args.id}`)
    if (record.suffix === 'mock' && record.args.action === 'clear') socketsCleared = true
    if (record.suffix === 'websocket' && typeof record.value?.socketMock === 'string') socketDriven.add(`${step.tabId ?? ''}:${record.value.socketMock}`)
    if (baseURL === undefined && (record.suffix === 'navigate' || (record.suffix === 'tabs' && record.args.action === 'new' && record.args.url))) {
      const url = requested(record)
      if (url) baseURL = new URL(url).origin
    }
  }
  if (baseURL === undefined) {
    const first = ordered.find(step => typeof step.url === 'string' && /^https?:/i.test(step.url))
    if (first) baseURL = new URL(first.url).origin
  }

  const emit = line => body.push(line)
  const unique = (base) => {
    let name = base
    for (let n = 2; names.has(name); n += 1) name = `${base}${n}`
    names.add(name)
    return name
  }

  const tabOf = (step, record) => String(record?.value?.tabId ?? step.tabId ?? '')
  const markPoint = (map, tab, at) => {
    const point = { at, marks: 0, id: points.length }
    points.push(point)
    map.set(tab, point)
  }

  /** A collector from a point of the test on: its length is kept in a variable written at that point. */
  const from = (point, collector) => {
    if (point === undefined) return collector
    const key = `${point.id}:${collector}`
    let variable = marks.get(key)
    if (variable === undefined) {
      variable = unique(`${collector}Before`)
      const index = point.at + point.marks
      body.splice(index, 0, `const ${variable} = ${collector}.length`)
      point.marks += 1
      for (const other of points) if (other !== point && other.at >= index) other.at += 1
      marks.set(key, variable)
    }
    return `${collector}.slice(${variable})`
  }

  const urlCode = (url, page) => {
    try {
      const parsed = new URL(url)
      if (baseURL && parsed.origin === baseURL && pageContext.get(page) === 'context') return q(`${parsed.pathname}${parsed.search}${parsed.hash}`)
    } catch {
      // not a URL: written as it is
    }
    return q(url)
  }

  const contextOf = (page) => {
    const context = pageContext.get(page) ?? 'context'
    if (context === 'context') fixtures.add('context')
    return context
  }

  /** A page variable for a tab: the test's page first, then pages of the same context or of a profile's own. */
  const openPage = (tabId, profile) => {
    const key = typeof profile === 'string' && profile !== '' ? profile.toLowerCase() : ''
    let variable
    if (opened === 0) {
      variable = 'page'
      pageContext.set(variable, 'context')
      if (key) contexts.set(key, 'context')
    } else {
      let context = key ? contexts.get(key) : 'context'
      if (context === undefined) {
        context = unique(`${identifier(key, 'profile')}Context`)
        contexts.set(key, context)
        fixtures.add('browser')
        emit(`const ${context} = await browser.newContext() // profile "${note(key, 40)}": its own cookies and storage`)
      }
      if (context === 'context') fixtures.add('context')
      variable = unique(context === 'context' ? 'page' : `${context.replace(/Context\d*$/, '')}Page`)
      emit(`const ${variable} = await ${context}.newPage()`)
      pageContext.set(variable, context)
    }
    opened += 1
    if (tabId !== undefined) pages.set(tabId, variable)
    return variable
  }

  /** The page of a step; a tab that was open before the recording starts on the page it showed. */
  const pageFor = (step, record) => {
    const tabId = record.value?.tabId ?? step.tabId
    if (tabId !== undefined && pages.has(tabId)) return pages.get(tabId)
    if (tabId === undefined && current !== undefined) return current
    const first = opened === 0
    const variable = openPage(tabId)
    if (typeof step.url === 'string' && /^https?:/i.test(step.url)) {
      emit(`await ${variable}.goto(${urlCode(step.url, variable)})${first ? ' // the recording started on this page' : ' // a tab the page opened'}`)
    }
    return variable
  }

  /** An action, waiting for the tab it opens and checking the address it leads to. */
  const act = (page, call, value) => {
    const tab = typeof value?.openedTab === 'string' && !pages.has(value.openedTab) ? value.openedTab : undefined
    if (tab !== undefined) {
      const popup = unique('popup')
      names.add(`${popup}Promise`)
      emit(`const ${popup}Promise = ${page}.waitForEvent('popup')`)
      emit(`await ${call}`)
      emit(`const ${popup} = await ${popup}Promise`)
      pages.set(tab, popup)
      pageContext.set(popup, pageContext.get(page) ?? 'context')
      opened += 1
    } else {
      emit(`await ${call}`)
    }
    if (value?.navigated === true && typeof value.url === 'string' && /^https?:/i.test(value.url)) emit(`await expect(${page}).toHaveURL(${urlCode(value.url, page)})`)
  }

  /** A line before a step aimed at a frame of another site: the recording saw the frame, not the field inside it. */
  const foreignNote = (locator) => {
    if (typeof locator?.foreign === 'string') emit(`// inside the cross-site frame of ${note(locator.foreign, 80)}: the recording saw the frame, not what is inside it`)
  }

  const secretFor = (locator) => {
    const label = NAMED_KINDS.has(locator.kind) ? String((locator.kind === 'role' ? locator.name : locator.value) ?? '') : ''
    const name = envName(label || 'secret')
    if (!env.has(name)) env.set(name, label ? `the field "${note(label, 60)}"` : 'a password or card field')
    return `process.env.${name} ?? ''`
  }

  const target = (page, locator, selector) => {
    if (isLocator(locator)) return locatorCode(page, locator)
    if (typeof selector === 'string' && selector !== '') return selectorCode(page, selector)
    return undefined
  }

  /** One expect() line for a check of browser_expect. */
  const assertion = (page, check, locator, tab) => {
    const not = check.not === true ? '.not' : ''
    const what = check.what
    const ignoreCase = check.ignoreCase === true
    const caseOption = ignoreCase ? ', { ignoreCase: true }' : ''
    if (what === 'url' || what === 'title') {
      const matcher = what === 'url' ? 'toHaveURL' : 'toHaveTitle'
      const expected = check.equals !== undefined ? (what === 'url' ? urlCode(String(check.equals), page) : q(check.equals))
        : check.contains !== undefined ? containsRegex(check.contains, ignoreCase)
          : check.matches !== undefined ? regexCode(check.matches, ignoreCase)
            : undefined
      return expected === undefined ? `// ${what} check without a value to compare` : `await expect(${page})${not}.${matcher}(${expected})`
    }
    if (what === 'consoleErrors' || what === 'failedRequests') {
      // the tab's console keeps its errors across pages; failed requests are those of the current page
      collectors.add(what)
      const all = what === 'failedRequests' ? from(lastDocument.get(tab), what) : what
      const list = check.contains === undefined ? all
        : what === 'consoleErrors' ? `${all}.filter(entry => entry.toLowerCase().includes(${q(String(check.contains).toLowerCase())}))`
          : `${all}.filter(entry => entry.includes(${q(check.contains)}))`
      // polled: the events of what the last action did may still be on their way
      const poll = `await expect.poll(() => ${list}.length)${not}`
      if (check.equals !== undefined) return `${poll}.toBe(${num(check.equals)})`
      const bounds = []
      if (check.min !== undefined) bounds.push(`${poll}.toBeGreaterThanOrEqual(${num(check.min)})`)
      if (check.max !== undefined) bounds.push(`${poll}.toBeLessThanOrEqual(${num(check.max)})`)
      return bounds.length ? bounds.join('\n') : `${poll}.toBe(0)`
    }
    const hasTarget = check.ref !== undefined || check.selector !== undefined
    if (what === 'text' && !hasTarget) {
      const pageText = `${page}.locator('body')`
      if (check.contains !== undefined) return `await expect(${pageText})${not}.toContainText(${q(check.contains)}${caseOption})`
      const regex = check.matches !== undefined ? regexCode(check.matches, ignoreCase) : undefined
      return regex === undefined ? '// page text check without a value to compare' : `await expect(${pageText})${not}.toHaveText(${regex})`
    }
    const subject = what === 'count' && check.ref === undefined ? target(page, undefined, check.selector) : target(page, locator, check.selector)
    if (subject === undefined) return `// ${note(what, 30)} check: the element was not on the page when recorded, so there is no locator for it`
    const states = { visible: 'toBeVisible()', hidden: 'toBeHidden()', enabled: 'toBeEnabled()', disabled: 'toBeDisabled()', checked: 'toBeChecked()', focused: 'toBeFocused()', editable: 'toBeEditable()', inViewport: 'toBeInViewport()' }
    if (what === 'unchecked') return `await expect(${subject})${check.not === true ? '' : '.not'}.toBeChecked()`
    if (Object.hasOwn(states, what)) return `await expect(${subject})${not}.${states[what]}`
    if (what === 'count') {
      if (check.equals !== undefined) return `await expect(${subject})${not}.toHaveCount(${num(check.equals)})`
      const bounds = []
      if (check.min !== undefined) bounds.push(`await expect.poll(() => ${subject}.count())${not}.toBeGreaterThanOrEqual(${num(check.min)})`)
      if (check.max !== undefined) bounds.push(`await expect.poll(() => ${subject}.count())${not}.toBeLessThanOrEqual(${num(check.max)})`)
      return bounds.length ? bounds.join('\n') : '// count check without a number'
    }
    const expected = check.equals !== undefined ? q(check.equals)
      : check.contains !== undefined ? containsRegex(check.contains, ignoreCase)
        : check.matches !== undefined ? regexCode(check.matches, ignoreCase)
          : undefined
    if (what === 'text') {
      if (check.contains !== undefined) return `await expect(${subject})${not}.toContainText(${q(check.contains)}${caseOption})`
      if (expected === undefined) return '// text check with min or max: Playwright compares text, not numbers'
      return `await expect(${subject})${not}.toHaveText(${expected}${check.equals !== undefined ? caseOption : ''})`
    }
    if (what === 'value') {
      if (isLocator(locator) && locator.secret) return '// value check of a password or card field: its value is not written down'
      return expected === undefined ? '// value check with min or max: Playwright compares text, not numbers' : `await expect(${subject})${not}.toHaveValue(${expected})`
    }
    if (what === 'attribute' || what === 'css') {
      const name = q(check.name ?? '')
      if (what === 'attribute' && expected === undefined && check.min === undefined && check.max === undefined) return `await expect(${subject})${not}.toHaveAttribute(${name})`
      if (expected === undefined) return `// ${what} check with min or max: Playwright compares text, not numbers`
      return `await expect(${subject})${not}.${what === 'css' ? 'toHaveCSS' : 'toHaveAttribute'}(${name}, ${expected})`
    }
    return `// check "${note(what, 30)}" has no Playwright counterpart`
  }

  /** How far a scroll goes as code: exact deltas, the amount, or 80% of the view like the browser tool. */
  const scrollBy = (args, height = 'window.innerHeight', width = 'window.innerWidth') => {
    if (args.deltaX !== undefined || args.deltaY !== undefined) return [num(args.deltaX ?? 0), num(args.deltaY ?? 0)]
    const down = args.amount !== undefined ? num(args.amount) : `${height} * 0.8`
    const across = args.amount !== undefined ? num(args.amount) : `${width} * 0.8`
    switch (args.direction) {
      case 'up': return ['0', `-${down}`]
      case 'left': return [`-${across}`, '0']
      case 'right': return [across, '0']
      default: return ['0', down]
    }
  }

  /** Wheel deltas in pixels; a wheel has no view size to go by, so the default is 600. */
  const wheelBy = (args) => {
    if (args.deltaX !== undefined || args.deltaY !== undefined) return [num(args.deltaX ?? 0), num(args.deltaY ?? 0)]
    const amount = args.amount !== undefined ? Number(args.amount) : 600
    switch (args.direction) {
      case 'up': return ['0', num(-amount)]
      case 'left': return [num(-amount), '0']
      case 'right': return [num(amount), '0']
      default: return ['0', num(amount)]
    }
  }

  const uploadPath = (path) => {
    const text = String(path)
    if (options.workspace && isAbsolute(text)) {
      const inside = relative(options.workspace, text)
      if (inside && !inside.startsWith('..') && !isAbsolute(inside)) return inside.split(sep).join('/')
    }
    return text.split('\\').join('/')
  }

  /** A browser_mock rule with websocket: the test answers the page's sockets the way the plugin did. */
  const socketRoute = (record, page, key) => {
    const args = record.args
    const spec = args.websocket
    const id = identifier(record.value?.mockId, 'Rule').replace(/^./, letter => letter.toUpperCase())
    const pattern = String(args.url ?? '')
    const matcher = pattern.includes('*') ? `/^${pattern.split('*').map(escapeRegex).join('.*')}$/` : `url => url.href.includes(${q(pattern)})`
    let flag
    if (removable.has(key) || socketsCleared) {
      flag = unique(`socket${id}On`)
      emit(`let ${flag} = true`)
      socketSwitches.set(key, flag)
    }
    let left
    if (Number.isInteger(args.times)) {
      left = unique(`socket${id}Left`)
      emit(`let ${left} = ${num(args.times)}`)
    }
    let handle
    if (socketDriven.has(key)) {
      handle = unique(`socket${id}`)
      emit(`let ${handle}: WebSocketRoute | undefined`)
      socketRoutes.set(key, handle)
      socketTyped = true
    }
    if (args.delayMs) emit(`// the browser plugin opened these sockets after ${num(args.delayMs)} ms; Playwright opens a routed socket at once`)
    emit(`await ${page}.routeWebSocket(${matcher}, (ws) => {`)
    const off = [...(flag ? [`!${flag}`] : []), ...(left ? [`${left} <= 0`] : [])]
    if (off.length) {
      emit(`  if (${off.join(' || ')}) {`)
      emit('    ws.connectToServer()')
      emit('    return')
      emit('  }')
    }
    if (left) emit(`  ${left} -= 1`)
    if (handle) emit(`  ${handle} = ws`)
    if (spec.refuse === true) {
      emit('  void ws.close({ code: 1006 })')
      emit('})')
      return true
    }
    const replies = (Array.isArray(spec.replies) ? spec.replies : []).filter(reply => reply && Array.isArray(reply.send) && reply.send.length > 0)
    if (spec.echo === true || replies.length > 0) {
      emit('  ws.onMessage((message) => {')
      if (spec.echo === true) emit('    ws.send(message)')
      for (const reply of replies) {
        const match = String(reply.match ?? '')
        const sends = reply.send.map(item => `ws.send(${q(String(item))})`).join('; ')
        const answer = reply.delayMs ? `setTimeout(() => { ${sends} }, ${num(reply.delayMs)})` : sends
        emit(match === '' ? `    ${answer}` : `    if (typeof message === 'string' && message.includes(${q(match)})) ${reply.delayMs ? answer : `{ ${answer} }`}`)
      }
      emit('  })')
    }
    for (const text of Array.isArray(spec.greeting) ? spec.greeting : []) emit(`  ws.send(${q(String(text))})`)
    if (Number.isInteger(spec.closeAfterMs)) emit(`  setTimeout(() => { void ws.close({ code: ${num(spec.closeCode ?? 1000, 1000)} }) }, ${num(spec.closeAfterMs)})`)
    emit('})')
    return true
  }

  const handlers = {
    navigate(step, record) {
      const url = requested(record)
      if (url === undefined) return 'the address could not be read'
      const tabId = record.value?.tabId ?? step.tabId
      let page = tabId !== undefined ? pages.get(tabId) : undefined
      if (page === undefined || record.value?.newTab === true) page = openPage(tabId, record.args.profile)
      const wait = record.args.waitUntil === 'domcontentloaded' || record.args.waitUntil === 'commit' ? `, { waitUntil: ${q(record.args.waitUntil)} }` : ''
      emit(`await ${page}.goto(${urlCode(url, page)}${wait})`)
      current = page
      return true
    },
    navigate_back(_step, record, page) {
      if (record.value?.moved === false) return null
      emit(`await ${page}.goBack()`)
      return true
    },
    navigate_forward(_step, record, page) {
      if (record.value?.moved === false) return null
      emit(`await ${page}.goForward()`)
      return true
    },
    reload(_step, _record, page) {
      emit(`await ${page}.reload()`)
      return true
    },
    tabs(step, record) {
      const action = record.args.action
      if (action === 'new') {
        const tabs = Array.isArray(record.value?.tabs) ? record.value.tabs : []
        const tabId = tabs.find(tab => tab.active)?.tabId
        const page = openPage(tabId, record.args.profile)
        const url = record.args.url ? requested(record) : undefined
        if (url) emit(`await ${page}.goto(${urlCode(url, page)})`)
        current = page
        return true
      }
      const page = pages.get(record.args.tabId)
      if (page === undefined) return `tab ${note(record.args.tabId, 20)} is not one the test opened`
      if (action === 'select') emit(`await ${page}.bringToFront()`)
      else if (action === 'close') {
        emit(`await ${page}.close()`)
        pages.delete(record.args.tabId)
        if (current === page) current = undefined
        return true
      } else return null
      current = page
      return true
    },
    click(step, record, page) {
      const args = record.args
      const locator = step.locator
      if (!isLocator(locator)) return 'click: the element had no locator'
      const element = locatorCode(page, locator)
      let call
      if (args.touch === true) {
        use.hasTouch = 'true'
        call = `${element}.tap(${args.modifiers?.length ? `{ modifiers: [${args.modifiers.map(q).join(', ')}] }` : ''})`
      } else {
        const opts = []
        if (args.button && args.button !== 'left') opts.push(`button: ${q(args.button)}`)
        if (args.modifiers?.length) opts.push(`modifiers: [${args.modifiers.map(q).join(', ')}]`)
        if (args.holdDurationMs) opts.push(`delay: ${num(args.holdDurationMs)}`)
        if (args.force === true) opts.push('force: true')
        call = `${element}.${args.doubleClick ? 'dblclick' : 'click'}(${opts.length ? `{ ${opts.join(', ')} }` : ''})`
      }
      foreignNote(locator)
      if (args.offsetX || args.offsetY) emit(`// the agent clicked ${num(args.offsetX ?? 0)}, ${num(args.offsetY ?? 0)} px from the center of this element`)
      act(page, call, record.value)
      return true
    },
    mouse_click_xy(_step, record, page) {
      const args = record.args
      const opts = []
      if (args.button && args.button !== 'left') opts.push(`button: ${q(args.button)}`)
      if (args.doubleClick) opts.push('clickCount: 2')
      act(page, `${page}.mouse.click(${num(args.x)}, ${num(args.y)}${opts.length ? `, { ${opts.join(', ')} }` : ''})`, record.value)
      return true
    },
    hover(step, _record, page) {
      if (!isLocator(step.locator)) return 'hover: the element had no locator'
      foreignNote(step.locator)
      emit(`await ${locatorCode(page, step.locator)}.hover()`)
      return true
    },
    type(step, record, page) {
      const args = record.args
      const locator = step.locator
      if (!isLocator(locator)) return `typed ${[...String(args.text ?? '')].length} character(s), but the field had no locator`
      const element = locatorCode(page, locator)
      const text = locator.secret || typeof locator.foreign === 'string' ? secretFor(locator) : q(args.text ?? '')
      if (typeof locator.foreign === 'string') {
        // like the plugin: into the field focused inside the frame (the agent clicked it first), over what it held
        foreignNote(locator)
        if (args.append !== true) emit(`await ${page}.keyboard.press('ControlOrMeta+A')`)
        if (args.text === '') {
          if (args.append !== true) emit(`await ${page}.keyboard.press('Backspace')`)
        } else {
          emit(`await ${page}.keyboard.type(${text}${args.slowly === true ? ', { delay: 30 }' : ''})`)
        }
        if (args.submit === true) act(page, `${page}.keyboard.press('Enter')`, record.value)
        return true
      }
      if (args.slowly === true) {
        if (args.append !== true) emit(`await ${element}.fill('')`)
        emit(`await ${element}.pressSequentially(${text})`)
      } else if (args.append === true) {
        emit(`await ${element}.press('End')`)
        emit(`await ${element}.pressSequentially(${text})`)
      } else {
        emit(`await ${element}.fill(${text})`)
      }
      if (args.submit === true) act(page, `${element}.press('Enter')`, record.value)
      return true
    },
    fill_form(step, record, page) {
      const fields = Array.isArray(record.args.fields) ? record.args.fields : []
      const locators = Array.isArray(step.locator) ? step.locator : []
      const filled = Array.isArray(record.value?.filled) ? record.value.filled : []
      let done = 0
      fields.forEach((field, index) => {
        const locator = locators[index]
        if (!isLocator(locator) || filled[index] === false) {
          emit(`// field ${index + 1}${field.name ? ` (${note(field.name, 60)})` : ''} was not filled when recorded`)
          return
        }
        if (typeof locator.foreign === 'string') {
          emit(`// field ${index + 1} is inside the cross-site frame of ${note(locator.foreign, 80)}, which the recording did not see into`)
          return
        }
        const element = locatorCode(page, locator)
        const kind = field.type ?? (locator.control === 'select' ? 'combobox' : locator.control === 'range' ? 'slider' : locator.control === 'switch' ? 'checkbox' : locator.control)
        if (kind === 'checkbox') emit(`await ${element}.setChecked(${truthy(field.value)})`)
        else if (kind === 'radio') emit(truthy(field.value) ? `await ${element}.check()` : `// ${element} stays as it is: a radio button cannot be unchecked`)
        else if (kind === 'combobox' && locator.control === 'select') emit(`await ${element}.selectOption(${q(field.value ?? '')})`)
        else emit(`await ${element}.fill(${locator.secret ? secretFor(locator) : q(field.value ?? '')})`)
        done += 1
      })
      return done > 0 ? true : 'no field of the form had a locator'
    },
    select_option(step, record, page) {
      if (!isLocator(step.locator)) return 'select: the element had no locator'
      const values = (Array.isArray(record.args.values) ? record.args.values : []).map(q)
      emit(`await ${locatorCode(page, step.locator)}.selectOption(${values.length === 1 ? values[0] : `[${values.join(', ')}]`})`)
      return true
    },
    press_key(step, record, page) {
      const key = q(record.args.key ?? '')
      const hasTarget = record.args.ref !== undefined || record.args.selector !== undefined
      if (hasTarget && !isLocator(step.locator)) return 'press_key: the element had no locator'
      const foreign = hasTarget && typeof step.locator.foreign === 'string'
      if (foreign) foreignNote(step.locator)
      act(page, hasTarget && !foreign ? `${locatorCode(page, step.locator)}.press(${key})` : `${page}.keyboard.press(${key})`, record.value)
      return true
    },
    scroll(step, record, page) {
      const args = record.args
      const hasTarget = args.ref !== undefined || args.selector !== undefined
      const element = hasTarget ? target(page, step.locator, args.selector) : undefined
      if (hasTarget && element === undefined) return 'scroll: the element had no locator'
      if (args.wheel === true) {
        const [dx, dy] = wheelBy(args)
        if (element) emit(`await ${element}.hover()`)
        for (const key of args.modifiers ?? []) emit(`await ${page}.keyboard.down(${q(key)})`)
        emit(`await ${page}.mouse.wheel(${dx}, ${dy})`)
        for (const key of [...(args.modifiers ?? [])].reverse()) emit(`await ${page}.keyboard.up(${q(key)})`)
        return true
      }
      if (args.to === 'top' || args.to === 'bottom') {
        if (element) emit(`await ${element}.evaluate(el => el.scrollTo(0, ${args.to === 'top' ? '0' : 'el.scrollHeight'}))`)
        else emit(`await ${page}.evaluate(() => window.scrollTo(0, ${args.to === 'top' ? '0' : 'document.documentElement.scrollHeight'}))`)
        return true
      }
      if (element && args.direction === undefined && args.deltaX === undefined && args.deltaY === undefined) {
        emit(`await ${element}.scrollIntoViewIfNeeded()`)
        return true
      }
      if (element) {
        const [dx, dy] = scrollBy(args, 'el.clientHeight', 'el.clientWidth')
        emit(`await ${element}.evaluate(el => el.scrollBy(${dx}, ${dy}))`)
      } else {
        const [dx, dy] = scrollBy(args)
        emit(`await ${page}.evaluate(() => window.scrollBy(${dx}, ${dy}))`)
      }
      return true
    },
    drag(step, record, page) {
      const args = record.args
      const found = step.locator !== null && typeof step.locator === 'object' ? step.locator : {}
      const button = args.button && args.button !== 'left' ? `{ button: ${q(args.button)} }` : ''
      const toPoint = args.endX !== undefined && args.endY !== undefined && !args.endRef && !args.endSelector
      const moveTo = () => {
        if (isLocator(found.to)) emit(`await ${locatorCode(page, found.to)}.hover()`)
        else if (toPoint) emit(`await ${page}.mouse.move(${num(args.endX)}, ${num(args.endY)}, { steps: 10 })`)
      }
      if (args.action === undefined) {
        if (!isLocator(found.from)) return 'drag: the element had no locator'
        const from = locatorCode(page, found.from)
        if (isLocator(found.to)) {
          emit(`await ${from}.dragTo(${locatorCode(page, found.to)})`)
          return true
        }
        if (!toPoint) return 'drag: the drop target had no locator'
        emit(`await ${from}.hover()`)
        emit(`await ${page}.mouse.down()`)
        moveTo()
        emit(`await ${page}.mouse.up()`)
        return true
      }
      if (args.action === 'press') {
        if (!isLocator(found.from)) return 'drag press: the element had no locator'
        const size = found.size
        const offset = (args.offsetX || args.offsetY) && size ? `{ position: { x: ${num(size.width / 2 + (Number(args.offsetX) || 0))}, y: ${num(size.height / 2 + (Number(args.offsetY) || 0))} } }` : ''
        emit(`await ${locatorCode(page, found.from)}.hover(${offset})`)
        emit(`await ${page}.mouse.down(${button})`)
        moveTo()
        return true
      }
      if (args.action === 'move') {
        if (!isLocator(found.to) && !toPoint) return 'drag move: the target had no locator'
        moveTo()
        return true
      }
      moveTo()
      emit(`await ${page}.mouse.up(${button})${args.action === 'cancel' ? ' // the agent cancelled the drag here' : ''}`)
      return true
    },
    file_upload(step, record, page) {
      const paths = (Array.isArray(record.args.paths) ? record.args.paths : []).map(path => q(uploadPath(path)))
      const files = paths.length === 1 ? paths[0] : `[${paths.join(', ')}]`
      if (record.value?.via === 'drop') return 'files were dropped onto an element; Playwright sets files on an <input type=file> only'
      const element = isLocator(step.locator) ? locatorCode(page, step.locator) : `${page}.locator('input[type=file]')`
      emit(`await ${element}.setInputFiles(${files})`)
      return true
    },
    handle_dialog(_step, record, page) {
      const args = record.args
      const mode = args.mode ?? 'next'
      if (mode === 'reset') {
        emit(`${page}.removeAllListeners('dialog')`)
        return true
      }
      const answer = args.accept === true ? `dialog.accept(${args.promptText !== undefined ? q(args.promptText) : ''})` : 'dialog.dismiss()'
      if (mode === 'always') {
        emit(`${page}.removeAllListeners('dialog')`)
        emit(`${page}.on('dialog', dialog => ${answer})`)
      } else {
        emit(`${page}.once('dialog', dialog => ${answer})`)
      }
      return true
    },
    wait_for(step, record, page) {
      const args = record.args
      const since = lastAction.get(tabOf(step, record))
      let done = 0
      const line = (text) => {
        emit(text)
        done += 1
      }
      if (args.text !== undefined) line(`await expect(${page}.getByText(${q(args.text)}).first()).toBeVisible()`)
      if (args.textGone !== undefined) line(`await expect(${page}.getByText(${q(args.textGone)}).first()).toBeHidden()`)
      if (args.selector !== undefined) {
        const state = args.state && args.state !== 'visible' ? `{ state: ${q(args.state)} }` : ''
        line(`await ${selectorCode(page, args.selector)}.first().waitFor(${state})`)
      }
      if (args.url !== undefined) line(`await expect(${page}).toHaveURL(${containsRegex(args.url)})`)
      if (args.load !== undefined) line(`await ${page}.waitForLoadState(${q(args.load)})`)
      if (args.networkIdle === true) line(`await ${page}.waitForLoadState('networkidle')`)
      if (args.request !== undefined && args.requestFailed !== true) {
        collectors.add('finishedRequests')
        line(`await expect.poll(() => ${from(since, 'finishedRequests')}.some(url => url.includes(${q(args.request)}))).toBe(true)`)
      }
      if (args.requestFailed === true) {
        collectors.add('failedRequests')
        line(`await expect.poll(() => ${from(since, 'failedRequests')}.filter(entry => entry.includes(${q(args.request ?? '')})).length).toBeGreaterThan(0)`)
      }
      if (args.consoleError === true) {
        collectors.add('consoleErrors')
        line(`await expect.poll(() => ${from(since, 'consoleErrors')}.length).toBeGreaterThan(0)`)
      }
      if (args.consoleText !== undefined) {
        collectors.add('consoleMessages')
        line(`await expect.poll(() => ${from(since, 'consoleMessages')}.some(text => text.includes(${q(args.consoleText)}))).toBe(true)`)
      }
      if (args.timeMs !== undefined) line(`await ${page}.waitForTimeout(${num(args.timeMs)})`)
      if (args.resumed === true) emit('// the user had the tab here and gave it back')
      return done > 0 ? true : null
    },
    expect(step, record, page) {
      const checks = (Array.isArray(record.args.checks) ? record.args.checks : []).flatMap((check, index) => {
        try {
          return expandCheck(check, index)
        } catch {
          return []
        }
      })
      const locators = Array.isArray(step.locator) ? step.locator : []
      const passed = Array.isArray(record.value?.passed) ? record.value.passed : []
      checks.forEach((check, index) => {
        const lines = assertion(page, check, locators[index], tabOf(step, record)).split('\n')
        if (passed[index] === false) lines[lines.length - 1] += ' // failed when recorded'
        lines.forEach(emit)
      })
      return checks.length > 0 ? true : null
    },
    visual(step, record, page) {
      const args = record.args
      if (args.action !== 'save' && args.action !== 'compare') return null
      const value = record.value ?? {}
      const element = isLocator(step.locator) ? locatorCode(page, step.locator) : undefined
      const opts = []
      if (element === undefined && value.fullPage === true) opts.push('fullPage: true')
      if (element === undefined && value.region) opts.push(`clip: { x: ${num(value.region.x)}, y: ${num(value.region.y)}, width: ${num(value.region.width)}, height: ${num(value.region.height)} }`)
      const mask = Array.isArray(value.mask) ? value.mask : Array.isArray(args.mask) ? args.mask : []
      if (mask.length) opts.push(`mask: [${mask.map(selector => selectorCode(page, selector)).join(', ')}]`)
      if (args.maxDiffRatio !== undefined) opts.push(`maxDiffPixelRatio: ${num(args.maxDiffRatio)}`)
      if (args.threshold !== undefined) opts.push(`threshold: ${num(args.threshold)}`)
      if (args.stabilize === false) opts.push('animations: \'allow\'')
      emit(`await expect(${element ?? page}).toHaveScreenshot(${q(`${args.name ?? 'screen'}.png`)}${opts.length ? `, { ${opts.join(', ')} }` : ''})`)
      return true
    },
    emulate(_step, record, page) {
      const value = record.value ?? {}
      const args = record.args
      const state = states.get(page) ?? { env: {} }
      const emulation = value.emulation ?? {}
      const lines = []
      if (emulation.active === true) {
        if (emulation.width !== state.width || emulation.height !== state.height) {
          const label = emulation.label || emulation.device
          lines.push(`await ${page}.setViewportSize({ width: ${num(emulation.width, 1280)}, height: ${num(emulation.height, 800)} })${label ? ` // ${note(label, 40)}` : ''}`)
        }
        if (emulation.userAgent && emulation.userAgent !== state.userAgent) lines.push('// the page also got the user agent of this device; run a mobile project of playwright.config.ts for it')
      } else if (state.width !== undefined) {
        lines.push(`await ${page}.setViewportSize(test.info().project.use.viewport ?? { width: 1280, height: 720 })`)
      }
      if (args.zoom !== undefined && args.zoom !== 1) lines.push(`// zoom ${num(args.zoom)}: Playwright has no page zoom`)
      const env = value.environment !== null && typeof value.environment === 'object' ? value.environment : {}
      const before = state.env
      const media = MEDIA_KEYS.filter(key => env[key] !== before[key])
      if (media.length) lines.push(`await ${page}.emulateMedia({ ${media.map(key => `${key}: ${env[key] === undefined ? 'null' : q(env[key])}`).join(', ')} })`)
      for (const [key, option] of CONTEXT_OPTIONS) {
        if (env[key] === undefined || env[key] === before[key]) continue
        const code = key === 'deviceScaleFactor' ? num(env[key], 1) : q(env[key])
        if (use[option] === undefined) use[option] = code
        else if (use[option] !== code) lines.push(`// ${option} ${note(env[key], 60)} from here on: Playwright sets it once for the whole test (test.use above)`)
      }
      const geo = env.geolocation
      if (JSON.stringify(geo) !== JSON.stringify(before.geolocation)) {
        const context = contextOf(page)
        if (geo) {
          if (!granted.has(context)) {
            lines.push(`await ${context}.grantPermissions(['geolocation'])`)
            granted.add(context)
          }
          lines.push(`await ${context}.setGeolocation({ latitude: ${num(geo.latitude)}, longitude: ${num(geo.longitude)}, accuracy: ${num(geo.accuracy ?? 50)} })`)
        } else {
          lines.push(`await ${context}.setGeolocation(null)`)
        }
      }
      // text on the emulated clipboard comes with clipboard access
      const answers = e => ({ ...(typeof e.clipboard === 'string' ? { clipboard: 'granted' } : {}), ...(e.permissions ?? {}) })
      const perms = answers(env)
      const previous = answers(before)
      if (JSON.stringify(perms) !== JSON.stringify(previous)) {
        const context = contextOf(page)
        const had = grants.get(context) ?? new Set()
        const wanted = new Set(Object.entries(perms).filter(([, answer]) => answer === 'granted').flatMap(([name]) => PERMISSION_GRANTS[name] ?? []))
        if ([...had].some(name => !wanted.has(name))) {
          lines.push(`await ${context}.clearPermissions()`)
          had.clear()
          if (granted.has(context)) lines.push(`await ${context}.grantPermissions(['geolocation'])`)
        }
        const added = [...wanted].filter(name => !had.has(name))
        if (added.length) lines.push(`await ${context}.grantPermissions([${added.map(q).join(', ')}]).catch(() => {}) // not every engine knows every permission`)
        for (const name of added) had.add(name)
        grants.set(context, had)
        for (const [name, answer] of Object.entries(perms)) {
          if (answer !== 'granted' && previous[name] !== answer) lines.push(`// ${note(name, 20)} ${answer === 'prompt' ? 'dismissed' : 'blocked'}: a Playwright browser refuses what it was not granted`)
        }
        if ((perms.camera === 'granted' && previous.camera !== 'granted') || (perms.microphone === 'granted' && previous.microphone !== 'granted')) {
          lines.push('// the camera and the microphone need a fake device: Chromium launchOptions.args [\'--use-fake-device-for-media-stream\'], Firefox the pref media.navigator.streams.fake')
        }
      }
      if (typeof args.clipboard === 'string') lines.push(`await ${page}.evaluate(text => navigator.clipboard.writeText(text), ${q(args.clipboard)})`)
      const offline = env.network?.preset === 'offline'
      if (offline !== (before.network?.preset === 'offline')) lines.push(`await ${contextOf(page)}.setOffline(${offline})`)
      if (env.network && !offline && JSON.stringify(env.network) !== JSON.stringify(before.network)) lines.push(`// network ${note(env.network.preset, 20)}: Playwright has no network throttling; in Chromium a CDP session can do it (Network.emulateNetworkConditions)`)
      if (env.cpuThrottling && env.cpuThrottling !== before.cpuThrottling) lines.push(`// CPU ${num(env.cpuThrottling)}x slower: in Chromium a CDP session can do it (Emulation.setCPUThrottlingRate)`)
      states.set(page, { width: emulation.active ? emulation.width : undefined, height: emulation.active ? emulation.height : undefined, userAgent: emulation.active ? emulation.userAgent : undefined, env: { ...env } })
      lines.forEach(emit)
      return lines.length > 0 ? true : null
    },
    mock(step, record, page) {
      const args = record.args
      if (args.action === 'list') return null
      if (args.action === 'clear') {
        emit(`await ${page}.unrouteAll()`)
        for (const flag of socketSwitches.values()) emit(`${flag} = false`)
        socketSwitches.clear()
        return true
      }
      const key = `${step.tabId ?? ''}:${args.action === 'remove' ? args.id : record.value?.mockId}`
      if (args.action === 'remove' && socketSwitches.has(key)) {
        emit(`${socketSwitches.get(key)} = false`)
        socketSwitches.delete(key)
        return true
      }
      if (args.websocket) return socketRoute(record, page, key)
      if (args.action === 'remove') {
        const matcher = routes.get(key)
        if (matcher === undefined) return `mock ${note(args.id, 20)} was not added in this recording`
        emit(`await ${page}.unroute(${matcher})`)
        return true
      }
      const types = Array.isArray(args.types) ? [...new Set(args.types.map(String))] : undefined
      if (types === undefined) mocked = true
      const pattern = String(args.url ?? '')
      const glob = pattern.includes('*')
      let matcher = glob ? `/^${pattern.split('*').map(escapeRegex).join('.*')}$/` : `url => url.href.includes(${q(pattern)})`
      if (removable.has(key)) {
        const variable = unique(`mock${identifier(record.value?.mockId, 'Rule').replace(/^./, letter => letter.toUpperCase())}`)
        emit(`const ${variable} = ${glob ? matcher : `(url: URL) => url.href.includes(${q(pattern)})`}`)
        routes.set(key, variable)
        matcher = variable
      }
      let left
      if (Number.isInteger(args.times)) {
        left = unique('mockLeft')
        emit(`let ${left} = ${args.times}`)
      }
      const kinds = types === undefined ? 'MOCKED_TYPES' : `[${types.map(q).join(', ')}]`
      const skip = [...(left ? [`${left} <= 0`] : []), `!${kinds}.includes(route.request().resourceType())`, ...(args.method ? [`route.request().method() !== ${q(args.method)}`] : [])]
      emit(`await ${page}.route(${matcher}, async (route) => {`)
      emit(`  if (${skip.join(' || ')}) return route.fallback()`)
      if (left) emit(`  ${left} -= 1`)
      if (args.delayMs) emit(`  await new Promise(resolve => setTimeout(resolve, ${num(args.delayMs)}))`)
      if (args.block === true) {
        emit('  await route.abort()')
      } else {
        const binary = types !== undefined && args.base64 === true
        const contentType = args.contentType ?? (types === undefined ? (isJson(args.body) ? 'application/json' : 'text/plain;charset=UTF-8') : defaultMockType(String(args.body ?? ''), types, binary))
        const headers = (Array.isArray(args.headers) ? args.headers : []).filter(header => header && typeof header.name === 'string')
        const parts = [`status: ${num(args.status ?? 200, 200)}`, ...(contentType === undefined ? [] : [`contentType: ${q(contentType)}`])]
        if (headers.length) parts.push(`headers: { ${headers.map(header => `${q(header.name)}: ${q(header.value ?? '')}`).join(', ')} }`)
        parts.push(binary ? `body: Buffer.from(${q(args.body ?? '')}, 'base64')` : `body: ${q(args.body ?? '')}`)
        emit(`  await route.fulfill({ ${parts.join(', ')} })`)
      }
      emit('})')
      return true
    },
    websocket(step, record) {
      const args = record.args
      if (args.action === 'list' || args.action === 'messages') return null
      const handle = socketRoutes.get(`${step.tabId ?? ''}:${record.value?.socketMock ?? ''}`)
      if (handle === undefined) return `browser_websocket ${note(args.action, 10)} on a socket its server answers; route it with page.routeWebSocket() and ws.connectToServer() to do that in Playwright`
      if (args.action === 'send') emit(`${handle}?.send(${q(String(args.data ?? ''))})`)
      else emit(`await ${handle}?.close({ code: ${num(args.code ?? 1000, 1000)}${args.reason ? `, reason: ${q(String(args.reason))}` : ''} })`)
      return true
    },
    session(_step, record, page) {
      if (record.args.action === 'info') return null
      emit(`await ${contextOf(page)}.clearCookies()`)
      if (record.args.action === 'clear_storage') emit(`await ${page}.evaluate(() => { localStorage.clear(); sessionStorage.clear() })`)
      return true
    },
    proxy(_step, record) {
      const args = record.args
      if (args.action === 'status') return null
      if (args.action === 'reset') return 'browser_proxy put the tabs back on the proxy of the plugin\'s settings here'
      if (args.action !== 'set') return `browser_proxy made the tabs use ${args.action === 'direct' ? 'no proxy' : 'the system proxy'} here`
      return `browser_proxy put the tabs behind ${note(args.server, 80)}${args.username === undefined ? '' : ' with a login'} here; in Playwright pass proxy: { server } to browser.newContext()`
    },
    request_user_action(_step, record) {
      return `the user did a step by hand here: ${record.args.message ?? ''}`
    },
    evaluate() {
      return 'browser_evaluate ran a script in the page here; scripts are not exported'
    },
    storage(_step, record) {
      if (record.args.action === 'list' || record.args.action === 'get') return null
      return `browser_storage ${note(record.args.action, 10)} ${note(record.args.area, 20)} "${note(record.args.name, 60)}"; stored values are not exported`
    },
    swipe(_step, record) {
      return `a touch swipe ${note(record.args.direction ?? '', 10)} here; Playwright has no touch gestures (a CDP session in Chromium can send them)`
    },
    download() {
      return 'browser_download saved a file here; in Playwright wait for page.waitForEvent(\'download\') around the click that starts it'
    },
  }

  for (const step of ordered) {
    const record = replay.get(step.index)
    const tool = record?.suffix ?? String(step.tool ?? 'step')
    if (READ_ONLY.has(tool) || (tool === 'tabs' && record?.args?.action === 'list')) continue
    if (!step.ok) {
      const reason = `step ${step.index} (${tool}) failed when recorded: ${note(step.summary, 140)}`
      comments.push({ index: step.index, tool, reason })
      emit(`// ${note(reason, 200)}`)
      continue
    }
    if (record?.args === undefined || handlers[tool] === undefined) {
      const reason = `step ${step.index} (${tool}) has no Playwright counterpart`
      comments.push({ index: step.index, tool, reason })
      emit(`// ${reason}`)
      continue
    }
    const tab = tabOf(step, record)
    const at = body.length
    const before = opened
    const page = tool === 'navigate' || tool === 'tabs' || tool === 'proxy' ? undefined : pageFor(step, record)
    if (ACTIONS.has(tool)) markPoint(lastAction, tab, at)
    if ((tool === 'tabs' ? record.args.action === 'new' : DOCUMENT_LOADS.has(tool)) || record.value?.navigated === true || opened > before) markPoint(lastDocument, tab, at)
    const opens = typeof record.value?.openedTab === 'string' && !pages.has(record.value.openedTab) ? record.value.openedTab : undefined
    const outcome = handlers[tool](step, record, page)
    if (opens !== undefined && pages.has(opens)) markPoint(lastDocument, opens, at)
    if (page !== undefined) current = page
    if (outcome === true) exported += 1
    else if (typeof outcome === 'string') {
      comments.push({ index: step.index, tool, reason: note(outcome, 200) })
      emit(`// ${note(outcome, 200)}`)
    }
  }

  const head = [
    `import { test, expect${socketTyped ? ', type WebSocketRoute' : ''} } from '@playwright/test'`,
    '',
    `// Recorded with the DSH browser plugin${options.startedAt ? ` on ${stampOf(options.startedAt)}` : ''}. Each locator is what the page offered`,
    '// for the element when the agent acted on it; read them over before you rely on the test.',
  ]
  if (env.size > 0) {
    head.push('// What was typed into these fields is not written here; set the variables before running:')
    for (const [name, what] of env) head.push(`//   ${name}: ${what}`)
  }
  if (mocked) head.push('', '// the browser plugin\'s mocks answer only fetch, XMLHttpRequest and sendBeacon requests', 'const MOCKED_TYPES = [\'fetch\', \'xhr\', \'ping\', \'beacon\']')
  const settings = Object.entries(use)
  if (settings.length > 0) head.push('', `test.use({ ${settings.map(([key, code]) => `${key}: ${code}`).join(', ')} })`)
  if (collectors.size > 0) fixtures.add('context')
  head.push('', `test(${q(note(options.title || 'recorded flow', 120))}, async ({ ${[...fixtures].join(', ')} }) => {`)

  // the test's context hears every tab of it, popups included
  const watch = []
  if (collectors.has('consoleErrors')) {
    watch.push('const consoleErrors: string[] = []')
    watch.push('context.on(\'console\', message => { if (message.type() === \'error\') consoleErrors.push(message.text()) })')
    watch.push('context.on(\'weberror\', webError => consoleErrors.push(webError.error().message))')
  }
  if (collectors.has('consoleMessages')) {
    watch.push('const consoleMessages: string[] = []')
    watch.push('context.on(\'console\', message => consoleMessages.push(message.text()))')
  }
  if (collectors.has('finishedRequests')) {
    watch.push('const finishedRequests: string[] = []')
    watch.push('context.on(\'requestfinished\', request => finishedRequests.push(request.url()))')
  }
  if (collectors.has('failedRequests')) {
    watch.push('const failedRequests: string[] = []')
    watch.push('context.on(\'requestfailed\', request => failedRequests.push(`${request.url()} — ${request.failure()?.errorText ?? \'failed\'}`))')
    watch.push('context.on(\'response\', response => { if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`) })')
  }
  if (watch.length > 0) watch.push('')
  if (body.length === 0) body.push('// nothing in the recording can be repeated by a test')

  const spec = [...head, ...[...watch, ...body].map(line => (line === '' ? '' : `  ${line}`)), '})', ''].join('\n')
  return { spec, config: playwrightConfig(baseURL), env: [...env.entries()], ...(baseURL ? { baseURL } : {}), exported, comments }
}

/** A config that runs the test on the desktop engines, phones and a tablet, against the recorded site. */
export function playwrightConfig(baseURL) {
  return [
    'import { defineConfig, devices } from \'@playwright/test\'',
    '',
    '// The recorded test on desktop Chrome, Firefox and Safari, a phone of each kind and a tablet.',
    '// Run it from the project folder: npx playwright test --config <path of this file>',
    `// Only some of them: add --project=<name> (${PROJECTS.map(([name]) => name).join(', ')}).`,
    '// The outcome goes to results.json next to this file, screenshots of failures to test-results.',
    'export default defineConfig({',
    '  testDir: \'.\',',
    '  outputDir: \'test-results\',',
    '  timeout: 60_000,',
    '  retries: process.env.CI ? 2 : 0,',
    '  reporter: [[\'list\'], [\'json\', { outputFile: \'results.json\' }]],',
    '  use: {',
    ...(baseURL ? [`    baseURL: ${q(baseURL)},`] : []),
    '    trace: \'on-first-retry\',',
    '    screenshot: \'only-on-failure\',',
    '  },',
    '  projects: [',
    ...PROJECTS.map(([name, device]) => `    { name: ${q(name)}, use: { ...devices[${q(device)}] } },`),
    '  ],',
    '})',
    '',
  ].join('\n')
}

/** A key of the flow recorder (Ctrl+Shift+a) as Playwright writes it (Control+Shift+a). */
const flowKey = key => String(key ?? '').split('+').map(part => (part === 'Ctrl' ? 'Control' : part)).join('+')

/** How long after a step of the user an address change still counts as where that step led. */
const LED_MS = { goto: 30_000, back: 30_000, forward: 30_000, reload: 30_000 }
const LED_DEFAULT_MS = 5000

/**
 * A flow the user recorded in the browser panel as the trace steps playwrightTest takes: the page it
 * started on, the user's clicks, typed text, choices, checkboxes, keys and the panel's address bar,
 * back, forward and reload, each aimed with the locator the page gave at that moment. The address a
 * step led to becomes a check of the URL; an address the page went to by itself, a wait for it.
 * Masked values (passwords, card numbers) are never written: such fields read an environment variable.
 */
export function flowTrace(data) {
  const list = (Array.isArray(data?.steps) ? data.steps : []).filter(step => step !== null && typeof step === 'object')
  const steps = []
  const replay = new Map()
  const tabId = 'flow'
  const web = url => typeof url === 'string' && /^https?:\/\//i.test(url)
  const push = (suffix, args, step = {}, value = {}) => {
    const index = steps.length + 1
    steps.push({ index, tool: `browser_${suffix}`, at: index, durationMs: 0, ok: true, args: {}, summary: '', tabId, ...step })
    replay.set(index, { suffix, args, value: { tabId, ...value } })
  }
  if (web(data?.startUrl)) push('navigate', { url: data.startUrl }, { url: data.startUrl }, { url: data.startUrl })
  const used = new Set()
  list.forEach((step, at) => {
    if (used.has(at)) return
    let led
    if (['click', 'key', 'goto', 'back', 'forward', 'reload'].includes(step.type)) {
      for (let next = at + 1; next < list.length; next += 1) {
        const later = list[next]
        if (later.type === 'submit') continue
        if (later.type === 'navigate' && web(later.url) && Number(later.t) - Number(step.t) <= (LED_MS[step.type] ?? LED_DEFAULT_MS)) {
          led = later.url
          used.add(next)
        }
        break
      }
    }
    const value = led ? { navigated: true, url: led } : {}
    const locator = isLocator(step.locator) ? step.locator : undefined
    const previous = list[at - 1]
    const urlCheck = url => push('expect', { checks: [{ what: 'url', equals: url }] }, {}, { passed: [true] })
    switch (step.type) {
      case 'goto':
        if (!web(step.url)) return
        push('navigate', { url: step.url }, { url: step.url }, { url: led ?? step.url })
        if (led && led !== step.url) urlCheck(led)
        return
      case 'back':
      case 'forward':
        push(step.type === 'back' ? 'navigate_back' : 'navigate_forward', {}, {}, {})
        if (led) urlCheck(led)
        return
      case 'reload':
        push('reload', {}, {}, {})
        return
      case 'navigate':
        // the page went there by itself (a redirect after a request, a timer): the test waits for it
        if (web(step.url)) urlCheck(step.url)
        return
      case 'click':
        // the choice made in a list box is its own step
        if (locator?.control === 'select') return
        if (locator) push('click', {}, { locator }, value)
        else push('mouse_click_xy', { x: Number(step.x) || 0, y: Number(step.y) || 0 }, {}, value)
        return
      case 'input': {
        const checkable = typeof step.checked === 'boolean' || ['checkbox', 'switch', 'radio'].includes(locator?.control)
        if (checkable) {
          // a click on the box is already a step that set it
          if (previous?.type === 'click' && previous.selector === step.selector) return
          push('fill_form', { fields: [{ type: locator?.control === 'radio' ? 'radio' : 'checkbox', value: step.checked === true }] }, { locator: [locator ?? null] }, { filled: [Boolean(locator)] })
          return
        }
        if (locator?.control === 'select') {
          const values = Array.isArray(step.values) ? step.values.map(String) : [String(step.value ?? '')]
          push('select_option', { values }, { locator }, value)
          return
        }
        const secret = locator?.secret === true || /^••••\(\d+\)$/.test(String(step.value ?? ''))
        push('type', { text: secret ? '' : String(step.value ?? '') }, locator ? { locator: secret ? { ...locator, secret: true } : locator } : {}, value)
        return
      }
      case 'key': {
        const key = flowKey(step.key)
        if (key === '') return
        push('press_key', { key, ...(locator ? { ref: 'flow' } : {}) }, locator ? { locator } : {}, value)
        return
      }
      default:
        // a submit came from the click or the key before it
        return
    }
  })
  return { steps, replay }
}

const MAX_FAILURES = 20

/** An error of a Playwright report as plain text: no terminal colors, at most `lines` lines. */
function reportError(error, lines = 24) {
  const text = String(error?.message ?? error?.value ?? '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim()
  const kept = text.split(/\r?\n/).slice(0, lines).join('\n')
  return kept.length > 2400 ? `${kept.slice(0, 2399)}…` : kept
}

/**
 * The outcome of a run of the exported test from Playwright's JSON report: counts by project (the
 * engine or device) and the tests that failed or passed only on a retry, with their error and the
 * files Playwright kept for them (screenshot, trace).
 */
export function playwrightResults(report) {
  if (report === null || typeof report !== 'object' || !Array.isArray(report.suites)) throw new Error('the file is not a Playwright JSON report')
  const projects = new Map()
  const failures = []
  let failed = 0
  const visit = (suite, titles) => {
    for (const spec of Array.isArray(suite?.specs) ? suite.specs : []) {
      for (const test of Array.isArray(spec?.tests) ? spec.tests : []) {
        const name = String(test?.projectName ?? '') || 'default'
        const slot = projects.get(name) ?? { name, passed: 0, failed: 0, flaky: 0, skipped: 0 }
        projects.set(name, slot)
        const status = test?.status
        if (status === 'skipped') slot.skipped += 1
        else if (status === 'flaky') slot.flaky += 1
        else if (status === 'unexpected') slot.failed += 1
        else slot.passed += 1
        if (status !== 'unexpected' && status !== 'flaky') continue
        failed += 1
        if (failures.length >= MAX_FAILURES) continue
        const results = Array.isArray(test.results) ? test.results : []
        const result = [...results].reverse().find(item => item?.status !== 'passed' && item?.status !== 'skipped') ?? results.at(-1) ?? {}
        const errors = Array.isArray(result.errors) && result.errors.length > 0 ? result.errors : result.error ? [result.error] : []
        failures.push({
          project: name,
          title: [...titles, String(spec.title ?? '')].filter(Boolean).join(' › '),
          ...(typeof spec.file === 'string' ? { file: spec.file } : {}),
          ...(Number.isInteger(spec.line) ? { line: spec.line } : {}),
          status: status === 'flaky' ? 'flaky' : String(result.status ?? 'failed'),
          ...(Number.isInteger(result.retry) && result.retry > 0 ? { retry: result.retry } : {}),
          error: errors.map(error => reportError(error)).filter(Boolean).join('\n\n'),
          files: (Array.isArray(result.attachments) ? result.attachments : [])
            .filter(item => typeof item?.path === 'string' && item.path !== '')
            .map(item => ({ name: String(item.name ?? ''), path: item.path })),
        })
      }
    }
    for (const child of Array.isArray(suite?.suites) ? suite.suites : []) visit(child, [...titles, String(child?.title ?? '')])
  }
  // the top suites are the test files; their titles are the file names
  for (const suite of report.suites) visit(suite, [])
  const stats = report.stats ?? {}
  const count = key => (Number.isInteger(stats[key]) ? stats[key] : undefined)
  return {
    ...(typeof stats.startTime === 'string' ? { startedAt: stats.startTime } : {}),
    ...(Number.isFinite(stats.duration) ? { durationMs: Math.round(stats.duration) } : {}),
    passed: count('expected') ?? [...projects.values()].reduce((sum, slot) => sum + slot.passed, 0),
    failed: count('unexpected') ?? [...projects.values()].reduce((sum, slot) => sum + slot.failed, 0),
    flaky: count('flaky') ?? [...projects.values()].reduce((sum, slot) => sum + slot.flaky, 0),
    skipped: count('skipped') ?? [...projects.values()].reduce((sum, slot) => sum + slot.skipped, 0),
    projects: [...projects.values()],
    failures,
    ...(failed > failures.length ? { moreFailures: failed - failures.length } : {}),
    errors: (Array.isArray(report.errors) ? report.errors : []).slice(0, 5).map(error => reportError(error, 12)).filter(Boolean),
  }
}
