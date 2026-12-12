import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createSidebar, deferred, loadClient, scriptedPage } from './support/client-env.mjs'

function fixture(t, options) {
  const client = loadClient(options)
  client.env.execute = scriptedPage({})
  t.after(() => client.api.manager.dispose())
  return client
}

test('a late webview reservation cannot strand a remount or replace its lease', async t => {
  const { api, env } = fixture(t)
  const bridge = api.desktopBridge()
  const first = deferred()
  const acquire = bridge.acquire
  let attempts = 0
  bridge.acquire = key => ++attempts === 1 ? first.promise : acquire(key)
  const tab = api.manager.session('s1').ensureTab('dock')
  tab.attach(env.document.body)
  const navigation = tab.navigate('https://example.test/latest')
  await turn()
  assert.equal(attempts, 1)
  tab.detach()
  tab.attach(env.document.body)
  await turn()
  first.resolve({ lease: 'obsolete', partition: 'old' })
  await turn()
  assert.equal(attempts, 2)
  assert.equal((await navigation).ok, true)
  assert.equal(tab.state.title, 'Title of /latest')
  assert.equal(env.webviews.length, 1)
  assert.deepEqual(env.released, ['obsolete'])
  tab.dispose()
  tab.dispose()
  assert.deepEqual(env.released, ['obsolete', 'lease-1'])
  assert.equal(env.openHandlers.size, 0)
})

test('failed guest creation settles the navigation immediately and permits retry', async t => {
  const { api, env } = fixture(t)
  const bridge = api.desktopBridge()
  const acquire = bridge.acquire
  bridge.acquire = async () => { throw Error('reservation failed') }
  const tab = api.manager.session('s1').ensureTab('dock')
  tab.attach(env.document.body)
  const url = 'https://example.test/retry'
  const first = tab.navigate(url)
  await turn()
  assert.equal(tab.pendingNav, undefined)
  assert.equal((await first).ok, false)
  assert.equal(tab.state.loading, false)
  assert.match(tab.state.error.description, /reservation failed/)
  bridge.acquire = acquire
  assert.equal((await tab.navigate(url)).ok, true)
  assert.equal(tab.state.error, undefined)
})

test('crashing before load, then closing, cannot leave a pending navigation or waiter', async t => {
  const { api, env } = fixture(t)
  const tab = api.manager.session('s1').ensureTab('dock')
  tab.attach(env.document.body)
  const nav = tab.navigate('https://example.test/crash')
  await turn()
  const waiter = tab.waitFor('load', 1000)
  env.webviews[0].fire('render-process-gone')
  assert.equal(tab.pendingNav, undefined)
  assert.equal((await nav).code, 'CRASHED')
  assert.equal((await waiter).code, 'CRASHED')
  assert.equal(tab.waiters.size, 0)
  tab.dispose()
  assert.equal((await tab.waitFor('load', 100)).code, 'TAB_CLOSED')
})

test('pre-cancelled navigation waits retain no timer or listener', async t => {
  const { api, globals } = fixture(t)
  const tab = api.manager.session('s1').ensureTab('dock')
  const cancel = new AbortController()
  cancel.abort()
  let timers = 0
  globals.setTimeout = () => { timers++ }
  await assert.rejects(tab.waitFor('load', 5000, cancel.signal), { code: 'CANCELLED' })
  assert.equal(timers, 0)
  assert.equal(getEventListeners(cancel.signal, 'abort').length, 0)
  assert.equal(tab.waiters.size, 0)
})

test('a cancelled page operation stops between the runtime probe and the actual call', async t => {
  const { api, env } = fixture(t)
  const tab = api.manager.session('s1').ensureTab('dock')
  tab.attach(env.document.body)
  await tab.navigate('https://example.test/start')
  await turn()
  const probe = deferred()
  const cancel = new AbortController()
  const calls = []
  tab.element.executeJavaScript = code => {
    calls.push(code)
    return code.includes('api.version ===') ? probe.promise : { value: {} }
  }
  const work = tab.call('designStart', {}, { signal: cancel.signal })
  assert.equal(calls.length, 1)
  cancel.abort()
  probe.resolve(0)
  await assert.rejects(work, { code: 'CANCELLED' })
  await assert.rejects(tab.call('designStart', {}, { signal: cancel.signal }), { code: 'CANCELLED' })
  assert.equal(calls.length, 1)
})

test('a runtime probe for a replaced webview cannot send the requested operation to its successor', async t => {
  const { api, env } = fixture(t)
  const tab = api.manager.session('s1').ensureTab('dock')
  tab.attach(env.document.body)
  await tab.navigate('https://example.test/start')
  await turn()
  const probe = deferred()
  tab.element.executeJavaScript = () => probe.promise
  const work = tab.call('designClear', {})
  const loaded = tab.waitFor('load', 2000, undefined, { fresh: true })
  tab.recreate()
  assert.equal((await loaded).timedOut, undefined)
  assert.equal(env.webviews.length, 2)
  assert.equal(tab.ready, true)
  probe.resolve(1)
  await assert.rejects(work, { code: 'TAB_CLOSED' })
  assert.ok(!env.webviews[1].executed.some(code => code.includes('"designClear"')))
})

test('tab open slots count pending mounts and are released on cancellation and disposal', async t => {
  const { api } = fixture(t)
  api.applySettings({ maxTabs: 1 })
  let requested = 0
  api.manager.ctx = { sidebarRight: { mounted: { getSnapshot: () => 's1' }, openTab: () => { requested++ } } }
  const session = api.manager.session('s1')
  const abort = new AbortController()
  const opening = session.openNewTab('', abort.signal).catch(error => error)
  assert.equal(requested, 1)
  const next = session.openNewTab('', abort.signal).catch(error => error)
  abort.abort()
  assert.equal((await opening).code, 'CANCELLED')
  assert.equal((await next).code, 'TOO_MANY_TABS')
  assert.equal(session.openWaiters.size, 0)
  await assert.rejects(session.openNewTab('', abort.signal), { code: 'CANCELLED' })
  assert.equal(requested, 1)
  const pending = session.openNewTab('').catch(error => error)
  const popup = session.waitOpen('popup')
  session.dispose()
  assert.equal(session.openWaiters.size, 0)
  assert.equal((await pending).code, 'UNAVAILABLE')
  assert.equal(await popup, undefined)
})

test('an expired dock request cannot navigate, but restore and normal link clicks still work', async t => {
  const client = fixture(t)
  const dock = createSidebar(client)
  const session = client.api.manager.session('s1')
  const cancel = new AbortController()
  let params
  const pending = session.openNewTab('https://example.test/late', cancel.signal, 'old', (_kind, options) => { params = options.params })
  cancel.abort()
  await assert.rejects(pending, { code: 'CANCELLED' })
  dock.persisted.byTab.late = { title: 'Saved', url: 'https://example.test/saved', profile: 'saved' }
  dock.mount('late', params, 1)
  const tab = session.tabs.get('late')
  assert.equal(tab.state.started, false)
  assert.equal(tab.profile, 'saved')
  assert.equal(tab.state.restore?.title, 'Saved')
  assert.equal(client.env.webviews.length, 0)
  dock.mount('link', { url: 'https://example.test/link' }, 1)
  assert.ok((await session.tabs.get('link').navPromise).ok)
  const live = await session.openNewTab('https://example.test/current')
  assert.ok((await live.navPromise).ok)
  assert.equal(live.state.url, 'https://example.test/current')
  assert.equal(session.openWaiters.size, 0)
})

test('a replaced dock body cannot close or detach the current owner', t => {
  const client = fixture(t)
  const dock = createSidebar(client)
  dock.mount('same', {}, 1)
  const tab = client.api.manager.session('s1').tabs.get('same')
  const next = client.env.document.createElement('div')
  tab.contentRoot = next
  tab.attach(next)
  dock.mounted.get('same').controller.abort()
  client.react.unmount()
  assert.equal(tab.disposed, false)
  assert.equal(tab.contentRoot, next)
  assert.equal(tab.container, next)
})

test('dock title and control state belong to the requested chat even when ids match', t => {
  const { api, react } = fixture(t)
  const other = api.manager.session('other').ensureTab('same')
  other.store.patch({ title: 'Other' })
  other.touchTurn()
  const own = api.manager.session('s1').ensureTab('same')
  own.store.patch({ title: 'Current' })
  const title = sessionId => react.render(react.React.createElement(api.BrowserTitle, {
    sessionId, useTabInfo: () => ({ tab: { id: 'same', title: 'Fallback' } }),
  }))
  assert.ok(title('s1').text.includes('Current'))
  assert.equal(title('s1').elements[0].props['data-locked'], false)
  assert.equal(title('other').elements[0].props['data-locked'], true)
  assert.ok(title('unknown').text.includes('Fallback'))
  assert.equal(api.manager.peek('unknown'), undefined)
})

test('workspace subscriptions and abort hooks are cleaned up on both completion paths', async t => {
  const { api } = fixture(t)
  let ready = false
  const listeners = new Set()
  api.manager.workspaces = {
    getSnapshot: () => ready ? { phase: 'ready', items: [] } : { phase: 'loading' },
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const ctrl = new AbortController()
  const first = api.manager.workspaceKey('s1', ctrl.signal)
  ready = true
  for (const notify of listeners) notify()
  assert.equal(await first, 'session:s1')
  assert.equal(listeners.size, 0)
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0)
  ready = false
  const second = api.manager.workspaceKey('s1', ctrl.signal)
  ctrl.abort()
  await assert.rejects(second, { code: 'CANCELLED' })
  assert.equal(listeners.size, 0)
  await assert.rejects(api.manager.workspaceKey('s1', ctrl.signal), { code: 'CANCELLED' })
})

test('only visible toasts retain timers and late dismissals do not trigger a render', t => {
  const { api } = fixture(t)
  const tab = api.manager.session('s1').ensureTab('dock')
  for (let i = 0; i < 80; i++) tab.toast(`notice ${i}`)
  assert.equal(tab.toasts.get().length, 4)
  assert.equal(tab.toastTimers.size, 4)
  const before = tab.toasts.get()
  tab.dismissToast(1)
  assert.equal(tab.toasts.get(), before)
  tab.dispose()
  assert.equal(tab.toastTimers.size, 0)
})

test('a repeated patch is silent, but changes and new optional keys still publish once', t => {
  const { api } = fixture(t)
  const original = { loading: false, progress: NaN, detail: {} }
  const store = api.createStore(original)
  let renders = 0
  const unsubscribe = store.subscribe(() => { renders++ })
  store.patch({})
  store.patch({ loading: false, progress: NaN, detail: original.detail })
  assert.equal(store.get(), original)
  assert.equal(renders, 0)
  store.patch({ loading: true, progress: 1 })
  assert.equal(original.loading, false)
  assert.equal(store.get().progress, 1)
  store.patch({ optional: undefined })
  store.patch({ optional: undefined })
  assert.ok(Object.hasOwn(store.get(), 'optional'))
  assert.equal(renders, 2)
  unsubscribe()
})

function consoleFixture(t) {
  const { api, globals } = fixture(t)
  const frames = new Map()
  let id = 0
  globals.requestAnimationFrame = fn => { frames.set(id, fn); return id++ }
  globals.cancelAnimationFrame = key => frames.delete(key)
  const tick = () => {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const fn of callbacks) fn()
  }
  const session = api.manager.session('s1')
  const tab = session.ensureTab('dock')
  return { tab, session, frames, tick }
}

test('console bursts are readable immediately, trace keeps repeats, counters follow retained entries once per frame', t => {
  const { tab, session, frames, tick } = consoleFixture(t)
  const trace = session.startTrace({})
  tab.addConsole('error', 'oops', 'fixture', 1)
  tab.addConsole('error', 'oops', 'fixture', 1)
  tab.addConsole('info', 'ok', 'fixture', 1)
  assert.equal(trace.console.length, 3)
  assert.equal(tab.console.length, 2)
  assert.equal(tab.console[0].count, 2)
  assert.equal(frames.size, 1)
  assert.equal(tab.state.consoleRevision, 0)
  tick()
  assert.equal(tab.state.consoleRevision, 1)
  assert.equal(tab.state.consoleCount, 3)
  assert.equal(tab.state.consoleErrors, 2)
  for (let i = 0; i < 999; i++) tab.addConsole('info', 'ok', 'fixture', i + 2)
  assert.equal(tab.console.length, 1000)
  assert.equal(frames.size, 1)
  tick()
  assert.equal(tab.state.consoleCount, 1000)
  assert.equal(tab.state.consoleErrors, 0)
  assert.equal(tab.state.consoleRevision, 2)
})

test('clearing or disposing a tab cancels its queued console publish, including frame id zero', t => {
  const { tab, frames, tick } = consoleFixture(t)
  tab.addConsole('error', 'before clear')
  tab.clearConsole()
  assert.equal(frames.size, 0)
  assert.equal(tab.console.length, 0)
  assert.equal(tab.state.consoleErrors, 0)
  assert.equal(tab.state.consoleRevision, 1)
  tab.addConsole('error', 'before close')
  tab.dispose()
  tab.addConsole('error', 'after close')
  assert.equal(frames.size, 0)
  tick()
  assert.equal(tab.console.length, 0)
  assert.equal(tab.state.consoleRevision, 1)
})

test('a delayed video flush cannot replace a newer recording or resurrect a disposed session', async t => {
  const { api } = fixture(t)
  const session = api.manager.session('s1')
  for (const dispose of [false, true]) {
    const flush = deferred()
    const trace = session.startTrace({})
    let cancelled = 0
    trace.video = { stop: () => flush.promise, cancel: () => { cancelled++ } }
    const stopping = session.stopTrace()
    if (dispose) session.dispose()
    else session.startTrace({})
    assert.equal(cancelled, 1)
    flush.resolve({ blob: new Blob(['late']), frames: 1 })
    assert.equal(await stopping, undefined)
    assert.equal(session.traceVideo, undefined)
    assert.equal(session.finishingVideo, undefined)
    assert.equal(Boolean(session.trace), !dispose)
  }
})

/** An intentionally slow host: replies can arrive even after abort, as happens
 * when a response was already received and the reader is parsing its body. */
function slowHost(t) {
  const requests = []
  const stops = []
  const client = fixture(t, {
    fetch: (url, init) => {
      const response = deferred()
      requests.push({
        url, signal: init.signal, body: JSON.parse(init.body),
        async answer(value) {
          response.resolve(Response.json(value))
          await turn()
        },
      })
      return response.promise
    },
  })
  t.after(async () => {
    for (const stop of stops) stop()
    await Promise.all(requests.map(r => r.answer({ kind: 'idle' })))
  })
  const start = () => {
    const stop = client.api.startTransport({})
    stops.push(stop)
    return stop
  }
  return { ...client, requests, start }
}

const hello = epoch => ({ epoch, instance: 'desktop', protocol: 4, settings: { maxTabs: 9 } })

test('stopping during hello and reactivating cannot start two poll loops', async t => {
  const { api, requests, start } = slowHost(t)
  const oldStop = start()
  const first = requests[0]
  oldStop()
  const stop = start()
  await requests[1].answer(hello(2))
  await first.answer(hello(1))
  assert.ok(first.signal.aborted)
  assert.equal(api.transport.epoch, 2)
  assert.equal(requests.length, 3)
  assert.equal(requests[2].body.epoch, 2)
  oldStop()
  assert.equal(api.transport.connected.get(), true)
  stop()
  assert.equal(requests[2].signal.aborted, true)
  assert.equal(api.transport.connected.get(), false)
  assert.equal(api.transport.epoch, 0)
})

test('a late presence reply cannot change settings or run work in the new connection', async t => {
  const { api, env, requests, start } = slowHost(t)
  const stop = start()
  await requests[0].answer(hello(1))
  env.document.dispatchEvent(new Event('visibilitychange'))
  const nudge = requests[2]
  assert.equal(nudge.body.waitMs, 0)
  stop()
  start()
  await requests[3].answer(hello(1))
  await nudge.answer({ kind: 'command', settings: { maxTabs: 31 }, command: { id: 'old', op: 'tabs', sessionId: 'stale' } })
  assert.equal(api.settings().maxTabs, 9)
  assert.equal(api.manager.peek('stale'), undefined)
  assert.equal(api.transport.running.size, 0)
  assert.ok(nudge.signal.aborted)
})

test('a host reset releases the UI and drops result retries from the previous connection', async t => {
  const { api, env, requests, start } = slowHost(t)
  start()
  await requests[0].answer(hello(1))
  await requests[1].answer({ kind: 'command', command: { id: 'list', op: 'tabs', args: { action: 'list' }, sessionId: 's1' } })
  const result = requests.find(request => request.url.endsWith('/result'))
  assert.ok(result)
  const tab = api.manager.session('s1').ensureTab('dock')
  tab.touchTurn()
  assert.ok(tab.userLocked())
  const poll = requests.find(request => request !== requests[1] && request.body.waitMs > 0)
  await poll.answer({ kind: 'reset' })
  assert.equal(tab.userLocked(), false)
  assert.ok(result.signal.aborted)
  assert.equal(api.transport.running.size, 0)
  assert.equal(api.transport.queues.size, 0)
  assert.equal(requests.at(-1).url.endsWith('/hello'), true)
  assert.equal(env.logs.some(entry => entry[0] === 'error'), false)
})
