/**
 * The agent's browser trace: every tool call of one chat with its arguments, outcome and a picture
 * of the page, then the browser's console, navigations, requests, dialogs and an optional video,
 * written as trace.json and a self-contained index.html.
 */
import { truncate } from './policy.js'

export const TRACE_MAX_STEPS = 500
export const TRACE_MAX_MS = 15 * 60_000

/** Argument fields that carry typed text or stored values: the trace keeps only their length. */
const HIDDEN_FIELDS = new Set(['text', 'value', 'promptText'])

/** Argument fields the trace never keeps in any form. */
const SECRET_FIELDS = new Set(['password'])

/** The login and password of an address such as scheme://user:password@host. */
const ADDRESS_LOGIN = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/i

/**
 * Tool arguments as the trace shows them: typed text reduced to its length, passwords and the
 * logins of addresses hidden, long strings cut.
 */
export function traceArgs(args) {
  const walk = (value, key, depth) => {
    if (typeof value === 'string') {
      if (SECRET_FIELDS.has(key)) return '••••'
      if (HIDDEN_FIELDS.has(key)) return `‹${[...value].length} characters›`
      return truncate(value.replace(ADDRESS_LOGIN, '$1••••@'), 500)
    }
    if (Array.isArray(value)) return depth > 3 ? `[${value.length} items]` : value.slice(0, 50).map(item => walk(item, key, depth + 1))
    if (value !== null && typeof value === 'object') {
      if (depth > 3) return '{…}'
      const out = {}
      for (const [name, item] of Object.entries(value)) out[name] = walk(item, name, depth + 1)
      return out
    }
    return value
  }
  return walk(args ?? {}, '', 0)
}

/** Active traces by chat. A trace that nobody stops ends by itself after TRACE_MAX_MS. */
export class TraceStore {
  /**
   * @param {object} [options]
   * @param {(trace: object) => void} [options.onExpire]
   * @param {number} [options.maxMs]
   * @param {() => number} [options.now]
   */
  constructor({ onExpire, maxMs = TRACE_MAX_MS, now = Date.now } = {}) {
    this.onExpire = onExpire
    this.maxMs = maxMs
    this.now = now
    this.active = new Map()
    /** The last finished trace of each chat, so a late stop can say where its files went. */
    this.finished = new Map()
    /** The folder of the last Playwright test written in each chat (a trace or a flow the user recorded). */
    this.tests = new Map()
  }

  /** The trace that records calls of a chat (or of the chat it runs under). */
  find(sessionIds) {
    for (const id of sessionIds) {
      const trace = this.active.get(id)
      if (trace !== undefined) return trace
    }
    return undefined
  }

  start(sessionId, input) {
    // replay holds each step's own arguments for a Playwright export; it stays in memory and is never written
    const trace = { ...input, sessionId, startedAt: this.now(), steps: [], replay: new Map(), seq: 0, dropped: 0 }
    trace.timer = setTimeout(() => {
      if (this.active.get(sessionId) === trace) this.onExpire?.(trace)
    }, this.maxMs)
    trace.timer.unref?.()
    this.active.set(sessionId, trace)
    return trace
  }

  end(trace, reason) {
    clearTimeout(trace.timer)
    if (this.active.get(trace.sessionId) === trace) this.active.delete(trace.sessionId)
    this.finished.set(trace.sessionId, { folder: trace.folder, reason, at: this.now() })
  }

  dispose() {
    for (const trace of this.active.values()) clearTimeout(trace.timer)
    this.active.clear()
  }
}

/** JSON that is safe inside a <script> element. */
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

/**
 * A viewer that needs no server: the data travels as JSON and is put on the page with textContent
 * only, because console messages, titles and URLs come from the pages.
 */
export function traceHtml(data) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file: data:; media-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Browser trace</title>
<style>
  :root { color-scheme: light dark; --line: color-mix(in srgb, currentColor 15%, transparent); --muted: color-mix(in srgb, currentColor 60%, transparent) }
  body { font: 14px/1.45 system-ui, sans-serif; margin: 0; padding: 20px 24px 60px }
  h1 { font-size: 20px; margin: 0 0 4px } h2 { font-size: 16px; margin: 28px 0 8px }
  .meta, .muted { color: var(--muted) }
  .step { display: grid; grid-template-columns: 1fr 260px; gap: 12px; border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin: 8px 0 }
  .step.failed { border-color: #d33 }
  .head { font-weight: 600 } .ok { color: #2a7 } .bad { color: #d33 }
  pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font: 12px/1.4 ui-monospace, monospace }
  .step img { width: 100%; border: 1px solid var(--line); border-radius: 4px }
  table { border-collapse: collapse; width: 100%; font-size: 12px } td, th { border-bottom: 1px solid var(--line); padding: 4px 6px; text-align: left; vertical-align: top; word-break: break-word }
  tr.error td { color: #d33 } tr.warning td { color: #b80 }
  video { max-width: 100%; border: 1px solid var(--line); border-radius: 6px }
</style>
</head>
<body>
<h1>Browser trace</h1>
<p class="meta" id="meta"></p>
<div id="video"></div>
<h2>Steps</h2><div id="steps"></div>
<h2>Console</h2><div id="console"></div>
<h2>Requests</h2><div id="requests"></div>
<h2>Navigations</h2><div id="navigations"></div>
<h2>Dialogs</h2><div id="dialogs"></div>
<script type="application/json" id="data">${scriptJson(data)}</script>
<script>
const data = JSON.parse(document.getElementById('data').textContent)
const el = (tag, props, ...children) => {
  const node = document.createElement(tag)
  Object.assign(node, props || {})
  for (const child of children) if (child !== undefined && child !== null) node.append(child)
  return node
}
const time = ms => '+' + (Math.max(0, ms) / 1000).toFixed(1) + ' s'
document.getElementById('meta').textContent = [
  'Started ' + new Date(data.startedAt).toLocaleString(),
  'duration ' + Math.round(data.durationMs / 1000) + ' s',
  'steps: ' + data.steps.length,
  'failed steps: ' + data.steps.filter(step => !step.ok).length,
  'console errors: ' + data.console.filter(item => item.level === 'error').length,
  'failed requests: ' + data.requests.filter(item => item.error || item.status >= 400).length,
].concat(data.browserError ? ['note: ' + data.browserError] : []).join(' · ')
if (data.video && data.video.file) document.getElementById('video').append(el('video', { src: data.video.file, controls: true }))
else if (data.video && data.video.error) document.getElementById('video').append(el('p', { className: 'muted', textContent: 'No video: ' + data.video.error }))
const steps = document.getElementById('steps')
if (data.steps.length === 0) steps.append(el('p', { className: 'muted', textContent: 'No steps were recorded.' }))
for (const step of data.steps) {
  const text = el('div', null,
    el('div', { className: 'head' },
      el('span', { className: step.ok ? 'ok' : 'bad', textContent: step.ok ? '✓ ' : '✗ ' }),
      '#' + step.index + ' ' + step.tool + ' ',
      el('span', { className: 'muted', textContent: time(step.at) + ', ' + step.durationMs + ' ms' + (step.tabId ? ', tab ' + step.tabId : '') })),
    step.url ? el('div', { className: 'muted', textContent: (step.title ? step.title + ' — ' : '') + step.url }) : null,
    el('pre', { textContent: step.summary || '' }),
    el('pre', { className: 'muted', textContent: JSON.stringify(step.args) }))
  const picture = step.image ? el('a', { href: step.image, target: '_blank' }, el('img', { src: step.image, alt: 'page after step ' + step.index, loading: 'lazy' })) : el('div')
  steps.append(el('div', { className: 'step' + (step.ok ? '' : ' failed') }, text, picture))
}
const table = (id, rows, columns, rowClass) => {
  const host = document.getElementById(id)
  if (rows.length === 0) { host.append(el('p', { className: 'muted', textContent: 'Nothing recorded.' })); return }
  const body = el('tbody')
  for (const row of rows) body.append(el('tr', { className: rowClass ? rowClass(row) : '' }, ...columns.map(column => el('td', { textContent: column[1](row) }))))
  host.append(el('table', null, el('thead', null, el('tr', null, ...columns.map(column => el('th', { textContent: column[0] })))), body))
}
table('console', data.console, [['Time', row => time(row.at)], ['Tab', row => row.tabId || ''], ['Level', row => row.level], ['Message', row => row.text], ['Source', row => row.source ? row.source + (row.line ? ':' + row.line : '') : '']], row => row.level)
table('requests', data.requests, [['Time', row => time(row.at)], ['Tab', row => row.tabId || ''], ['Request', row => row.method + ' ' + row.url], ['Status', row => row.error ? row.error : String(row.status || '')], ['Duration', row => row.durationMs === undefined ? '' : row.durationMs + ' ms'], ['Mock', row => row.mocked || '']], row => (row.error || row.status >= 400 ? 'error' : ''))
table('navigations', data.navigations, [['Time', row => time(row.at)], ['Tab', row => row.tabId || ''], ['Address', row => row.url], ['Note', row => row.error || (row.sameDocument ? 'same document' : '')]], row => (row.error ? 'error' : ''))
table('dialogs', data.dialogs, [['Time', row => time(row.at)], ['Tab', row => row.tabId || ''], ['Type', row => row.type], ['Message', row => row.message], ['Answer', row => (row.accepted ? 'accepted' : 'dismissed')]])
</script>
</body>
</html>
`
}
