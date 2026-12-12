import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { deferred, loadClient, plain } from './support/client-env.mjs'

const start = 'https://flow.test/start'
const next = 'https://flow.test/next'
const step = (seq, t, name) => ({ seq, at: 1000 + t, type: 'click', name })

test('recordGet only skips a prefix of the same document and flushes before slicing', () => {
  const { api, globals } = loadClient()
  const handlers = new Map()
  const { document } = globals
  globals.URL = class extends URL {} // Keep the guest's createObjectURL wrapper inside the VM.
  globals.location.href = start
  globals.Date = { now: () => 1000 }
  globals.Math = Object.assign(Object.create(Math), { random: () => 0.5 })
  document.addEventListener = (type, fn) => handlers.set(type, fn)
  document.removeEventListener = type => handlers.delete(type)
  api.guestRuntime('test', api.RUNTIME_VERSION, { popups: false }, api.secretKit)
  const call = (method, args) => {
    const result = globals.__dshBetterBrowser.call(method, args)
    assert.equal(result.__error, undefined, result.__error?.message)
    return result.value
  }
  const get = args => call('recordGet', args)
  assert.deepEqual(plain(get()), { active: false, steps: [], count: 0 })
  const { doc } = call('recordStart')
  for (const x of [5, 10]) handlers.get('click')({ isTrusted: true, detail: 1, clientX: x, clientY: 7 })
  const full = plain(get())
  assert.deepEqual(full.steps.map(s => s.seq), [0, 1])
  assert.deepEqual(plain(get({ doc, from: 1 })), { ...full, steps: full.steps.slice(1) })
  assert.deepEqual(plain(get({ doc, from: 2 })), { ...full, steps: [] })
  get({ doc, from: 1 }).steps[0].x = -1
  for (const options of [{}, { from: 1 }, { doc: 'old', from: 1 }, { doc, from: -1 }, { doc, from: 1.5 }, { doc, from: '1' }, { doc, from: 3 }]) {
    assert.deepEqual(plain(get(options)), full)
  }

  const input = Object.assign(document.createElement('input'), {
    nodeType: 1, localName: 'input', classList: [], ownerDocument: document, getRootNode: () => document, value: 'sample',
  })
  input.setAttribute('type', 'password')
  handlers.get('input')({ isTrusted: true, target: input })
  assert.equal(get().count, 2)
  const delta = get({ doc, from: 2, flush: true })
  assert.equal(delta.count, 3)
  assert.deepEqual(plain(delta.steps.map(s => [s.seq, s.value])), [[2, '••••(6)']])
  const stopped = call('recordStop')
  assert.equal(stopped.active, false)
  assert.deepEqual(plain(stopped.steps), [...full.steps, ...plain(delta.steps)])
  assert.equal(get().active, false)
})

/** Mount the real panel with a manual clock, a scripted page and a local capture sink. */
function panel(t, answer) {
  const calls = []
  const patches = []
  const captures = []
  const timers = new Set()
  const { api, globals, react } = loadClient({
    fetch: async (_, init) => {
      captures.push(JSON.parse(init.body).data)
      return Response.json({ id: 'recording' })
    },
  })
  api.transport.epoch = 1
  api.composers.set('chat', { actions: { insertQuote: () => true } })
  let now = 1000
  globals.Date = { now: () => now }
  globals.setTimeout = (run, ms) => {
    const timer = { run, ms }
    timers.add(timer)
    return timer
  }
  globals.clearTimeout = timer => timers.delete(timer)
  const tab = {
    session: { id: 'chat' },
    state: { url: start },
    store: { patch: patch => patches.push(plain(patch)) },
    flowListeners: new Set(),
    toast() {},
    async call(method, args) {
      if (method === 'network') return { entries: [] }
      calls.push([method, plain(args)])
      return answer(method, args)
    },
  }
  const mount = () => {
    const out = react.render(react.React.createElement(api.RecordBar, { tab }))
    react.flush()
    const button = key => out.elements.find(node => node.type === 'button' && node.props.children === api.t(key)).props.onClick
    return { send: button('record.stop'), discard: button('record.discard') }
  }
  const poll = async () => {
    await settle()
    assert.equal(timers.size, 1)
    const [timer] = timers
    assert.equal(timer.ms, 800)
    timers.delete(timer)
    now += timer.ms
    timer.run()
    await settle()
  }
  const report = (doc, entry) => { for (const receive of tab.flowListeners) receive(doc, entry) }
  t.after(react.unmount)
  return { ...mount(), mount, unmount: react.unmount, tab, calls, patches, captures, timers, poll, report, composers: api.composers }
}

test('events and partial replies fill gaps without trusting count, skipping a missing step or sorting by arrival', async (t) => {
  const replies = [
    { active: true, doc: 'a', url: start, steps: [step(0, 10, 'first')] },
    { active: true, doc: 'a', count: 500, steps: [null, { seq: 1 }, step(3, 40, 'fourth')] },
    { active: true, steps: [step(1, 20, 'unknown document')] },
    { doc: 'a', steps: [step(1, 20, 'second'), step(2, 30, 'third')] },
    { active: true, doc: 'a', steps: null },
  ]
  const p = panel(t, () => replies.shift())
  p.report('a', step(2, 30, 'third'))
  p.report('a', step(2, 30, 'third'))
  p.report('panel', { seq: 2, type: 'back', at: 1025 })
  p.report('a', step(0, 10, 'first'))
  for (let i = 0; i < 4; i++) await p.poll()
  await p.send()
  assert.deepEqual(p.calls.filter(([name]) => name === 'recordGet').map(([, args]) => args.from), [1, 1, 1, 4, 4])
  assert.deepEqual(p.captures[0].steps, [
    { type: 'click', name: 'first', t: 10 }, { type: 'click', name: 'second', t: 20 },
    { type: 'back', t: 25 }, { type: 'click', name: 'third', t: 30 }, { type: 'click', name: 'fourth', t: 40 },
  ])
})

test('a new document can restart or already be active, with independent sequence numbers and late events', async (t) => {
  const resume = deferred()
  const replies = [
    { active: true, doc: 'a', url: start, steps: [step(0, 10, 'A')] },
    { active: false, steps: [] },
    resume.promise,
    { active: true, doc: 'c', url: start, steps: [step(0, 1250, 'C')] },
  ]
  const p = panel(t, () => replies.shift())
  p.tab.state.url = next
  await p.poll()
  assert.equal(p.timers.size, 0, 'no poll while recordStart is outstanding')
  resume.resolve({ active: true, doc: 'b', url: next, steps: [step(0, 810, 'B')] })
  await settle()
  p.report('a', step(1, 15, 'late A'))
  p.report('b', step(0, 810, 'B'))
  p.tab.state.url = start
  await p.poll()
  await p.send()
  assert.deepEqual(p.calls, [
    ['recordStart', {}], ['recordGet', { doc: 'a', from: 1 }], ['recordStart', {}],
    ['recordGet', { doc: 'b', from: 1 }], ['recordGet', { doc: 'c', from: 1, flush: true }], ['recordStop', {}],
  ])
  assert.deepEqual(p.captures[0].steps.map(s => s.name || s.url), ['A', 'late A', next, 'B', start, 'C'])
  assert.equal(p.captures[0].startUrl, start)
})

test('stopping on a newly loaded page records the navigation once without starting it', async (t) => {
  const p = panel(t, method => method === 'recordStart' ? { active: true, doc: 'a', url: start } : { active: false, steps: [] })
  p.report('panel', { seq: 1, type: 'goto', url: next, at: 1000 })
  p.tab.state.url = next
  await p.send()
  assert.deepEqual(p.calls.map(([method]) => method), ['recordStart', 'recordGet', 'recordStop'])
  assert.deepEqual(p.captures[0].steps, [{ type: 'goto', url: next, t: 0 }, { type: 'navigate', url: next, t: 0 }])
  assert.equal(p.captures[0].url, next)
})

test('stop waits for the poll, flush and final page reply; only one complete snapshot is sent', async (t) => {
  const pending = deferred()
  const flush = deferred()
  const stop = deferred()
  const p = panel(t, (method, args) => {
    if (method === 'recordStart') return { active: true, doc: 'a', url: start }
    if (method === 'recordStop') return stop.promise
    return args.flush ? flush.promise : pending.promise
  })
  await p.poll()
  assert.equal(p.timers.size, 0)
  const sent = p.send()
  await p.send()
  await settle()
  assert.equal(p.calls.length, 2, 'the flush did not overlap the poll')
  pending.resolve({ active: false, doc: 'a', steps: [step(0, 10, 'poll')] })
  await settle()
  assert.deepEqual(p.calls.at(-1), ['recordGet', { doc: 'a', from: 1, flush: true }])
  p.report('a', step(1, 20, 'live'))
  flush.resolve({ active: false, doc: 'a', steps: [step(1, 20, 'live'), step(2, 30, 'flush')] })
  await settle()
  assert.equal(p.captures.length, 0)
  stop.resolve({ active: false, doc: 'a', steps: [step(3, 40, 'stop')] })
  await sent
  p.unmount()
  await settle()
  assert.deepEqual(p.calls.map(([method]) => method), ['recordStart', 'recordGet', 'recordGet', 'recordStop'])
  assert.deepEqual(p.captures.map(data => data.steps.map(s => s.name)), [['poll', 'live', 'flush', 'stop']])
  assert.deepEqual(p.patches, [{ recording: false }])
  assert.equal(p.tab.flowListeners.size, 0)
  assert.equal(p.timers.size, 0)
})

test('unmount during a poll cannot restart the page or stop the next recording on remount', async (t) => {
  const pending = deferred()
  const p = panel(t, method => method === 'recordGet' ? pending.promise : { active: true, doc: 'a' })
  await p.poll()
  p.unmount()
  assert.equal(p.tab.flowListeners.size, 0)
  const fresh = p.mount()
  pending.resolve({ active: false })
  await settle()
  assert.deepEqual(p.calls.map(([method]) => method), ['recordStart', 'recordGet', 'recordStop', 'recordStart'])
  assert.equal(p.tab.flowListeners.size, 1)
  await fresh.discard()
  await settle()
  assert.equal(p.timers.size, 0)
  assert.equal(p.tab.flowListeners.size, 0)
  assert.equal(p.captures.length, 0)
})

test('discard during a delayed flush detaches immediately and suppresses delivery', async (t) => {
  const flush = deferred()
  const p = panel(t, method => method === 'recordGet' ? flush.promise : { active: true, doc: 'a' })
  const sent = p.send()
  await settle()
  assert.equal(p.calls.at(-1)[1].flush, true)
  await p.discard()
  p.unmount()
  assert.equal(p.tab.flowListeners.size, 0)
  flush.resolve({ active: false, doc: 'a', steps: [step(0, 10, 'discarded')] })
  await sent
  assert.deepEqual(p.calls.map(([method]) => method), ['recordStart', 'recordGet', 'recordStop'])
  assert.deepEqual(p.patches, [{ recording: false }])
  assert.equal(p.captures.length, 0)
  assert.equal(p.timers.size, 0)
})

test('a failed poll or flush preserves live steps and the final page reply', async (t) => {
  const p = panel(t, method => {
    if (method === 'recordStart') return { active: true, doc: 'a' }
    if (method === 'recordStop') return { active: false, doc: 'a', steps: [step(1, 25, 'last')] }
    throw new Error('between pages')
  })
  p.report('a', step(0, 10, 'live'))
  await p.poll()
  await p.poll()
  await p.send()
  assert.deepEqual(p.captures[0].steps.map(s => s.name), ['live', 'last'])
})

test('unmount while the final frame is pending cannot deliver or close a different recording', async (t) => {
  const frame = deferred()
  const p = panel(t, () => ({ active: true, doc: 'a' }))
  p.tab.captureFrame = () => frame.promise
  const sent = p.send()
  await settle()
  assert.equal(p.calls.at(-1)[0], 'recordStop')
  p.unmount()
  p.mount()
  frame.resolve(null)
  await sent
  assert.equal(p.captures.length, 0)
  assert.equal(p.patches.length, 0)
  assert.equal(p.tab.flowListeners.size, 1)
})

test('a delivery exception allows retrying the same frozen result without another flush', async (t) => {
  const p = panel(t, () => ({ active: true, doc: 'a' }))
  p.report('a', step(0, 0, 'kept'))
  Object.defineProperty(p.tab, 'console', { configurable: true, get() { throw new Error('not available') } })
  await p.send()
  assert.equal(p.patches.length, 0)
  assert.equal(p.tab.flowListeners.size, 0)
  delete p.tab.console
  p.report('a', step(1, 10, 'after stop'))
  await p.send()
  assert.deepEqual(p.calls.map(([method]) => method), ['recordStart', 'recordGet', 'recordStop'])
  assert.deepEqual(p.captures.map(data => data.steps.map(s => s.name)), [['kept']])
  assert.deepEqual(p.patches, [{ recording: false }])
})

test('a missing composer keeps a stopped recording for retry without a second capture or attachment', async t => {
  const p = panel(t, () => ({ active: true, doc: 'a' }))
  p.composers.delete('chat')
  let frames = 0
  p.tab.captureFrame = async () => { frames++; throw Error('not visible') }
  p.report('a', step(0, 3, 'buy'))
  await p.send()
  assert.equal(p.captures.length, 1)
  assert.equal(p.patches.length, 0)
  const quotes = []
  p.composers.set('chat', { actions: { insertQuote: text => { quotes.push(text); return true } } })
  p.tab.state.url = next
  await p.send()
  assert.equal(p.captures.length, 1)
  assert.equal(frames, 1)
  assert.equal(quotes.length, 1)
  assert.ok(quotes[0].includes(start))
  assert.deepEqual(p.patches, [{ recording: false }])
})

test('closing a recorder during final diagnostics never posts a quote to the next panel', async t => {
  const p = panel(t, () => ({ active: true, doc: 'a' }))
  const pending = deferred()
  const call = p.tab.call
  p.tab.call = (method, args) => method === 'network' ? pending.promise : call(method, args)
  const sent = p.send()
  await settle()
  p.unmount()
  pending.resolve({ entries: [] })
  await sent
  assert.equal(p.captures.length, 0)
  assert.equal(p.patches.length, 0)
})
