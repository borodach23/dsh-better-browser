import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeCore } from '../lib/bridge.js'
import { PROTOCOL_VERSION, TURN_TTL_MS } from '../lib/constants.js'

const CLIENT = 'client-aaaaaaaa'
const OTHER = 'client-bbbbbbbb'

function makeCore(overrides = {}, settings = { mode: 'act' }) {
  let now = 1_000_000
  const core = new BridgeCore({
    config: { commandTimeoutMs: 5_000, pollWaitMs: 50, commandsPerMinute: 120, allowedHosts: ['*'], blockedHosts: [], ...overrides },
    settings: () => settings,
    now: () => now,
  })
  return { core, advance: (ms) => { now += ms } }
}

test('a command reaches the window that owns the chat and its result settles the call', async () => {
  const { core } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['s1'], mounted: 's1', visible: true })
  const call = core.enqueue({ op: 'snapshot', args: { tabId: 't1' }, sessionIds: ['s1'] })
  const message = await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })
  assert.equal(message.kind, 'command')
  assert.equal(message.command.op, 'snapshot')
  assert.equal(message.command.sessionId, 's1')
  assert.deepEqual(message.command.policy, { allowedHosts: ['*'], blockedHosts: [] })
  assert.deepEqual(core.result({ clientId: CLIENT, epoch, id: message.command.id, ok: true, value: { text: 'page' } }), { accepted: true })
  assert.deepEqual(await call, { text: 'page' })
  assert.deepEqual(core.result({ clientId: CLIENT, epoch, id: message.command.id, ok: true }), { accepted: false, reason: 'unknown-or-settled' })
})

test('a window says the language of its interface; anything but Russian reads as English', async () => {
  const { core } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['s1'], locale: 'ru' })
  assert.equal(core.pick(['s1']).client.locale, 'ru')
  await core.poll({ clientId: CLIENT, epoch, waitMs: 0, locale: 'de' })
  assert.equal(core.pick(['s1']).client.locale, 'ru', 'an unknown language keeps the last one')
  await core.poll({ clientId: CLIENT, epoch, waitMs: 0, locale: 'en' })
  assert.equal(core.pick(['s1']).client.locale, 'en')
  core.hello({ clientId: OTHER, sessions: ['s2'] })
  assert.equal(core.pick(['s2']).client.locale, 'en')
})

test('a long poll wakes up when a command is queued', async () => {
  const { core } = makeCore({ pollWaitMs: 5_000 })
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  const polling = core.poll({ clientId: CLIENT, epoch, waitMs: 5_000 })
  const call = core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] })
  const message = await polling
  assert.equal(message.kind, 'command')
  core.result({ clientId: CLIENT, epoch, id: message.command.id, ok: false, error: { code: 'NO_TAB', message: 'none' } })
  await assert.rejects(call, error => error.code === 'NO_TAB' && error.message === 'none')
})

test('results from another window or an older page generation are refused', async () => {
  const { core } = makeCore()
  const first = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  core.hello({ clientId: OTHER, sessions: [] })
  const call = core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] })
  const message = await core.poll({ clientId: CLIENT, epoch: first.epoch, waitMs: 0 })
  assert.equal(core.result({ clientId: OTHER, epoch: 1, id: message.command.id, ok: true }).accepted, false)
  assert.equal(core.result({ clientId: CLIENT, epoch: first.epoch + 1, id: message.command.id, ok: true }).accepted, false)
  core.result({ clientId: CLIENT, epoch: first.epoch, id: message.command.id, ok: true, value: 1 })
  assert.equal(await call, 1)
})

test('a reloaded window fails in-flight commands instead of running them twice', async () => {
  const { core } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  const delivered = core.enqueue({ op: 'click', args: {}, sessionIds: ['s1'] })
  await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })
  const queued = core.enqueue({ op: 'type', args: {}, sessionIds: ['s1'] })
  const again = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  assert.equal(again.epoch, epoch + 1)
  await assert.rejects(delivered, error => error.code === 'CLIENT_RESTARTED')
  await assert.rejects(queued, error => error.code === 'CLIENT_RESTARTED')
  assert.deepEqual(await core.poll({ clientId: CLIENT, epoch, waitMs: 0 }), { kind: 'reset' })
})

test('a fresh hello wakes outstanding polls from the previous window generation immediately', async () => {
  const { core } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT })
  const previous = core.poll({ clientId: CLIENT, epoch })
  core.hello({ clientId: CLIENT })
  assert.equal(core.clients.get(CLIENT).wakers.size, 0)
  assert.deepEqual(await previous, { kind: 'reset' })
})

test('cancelling a delivered command tells the window to stop it', async () => {
  const { core } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  const controller = new AbortController()
  const call = core.enqueue({ op: 'wait', args: {}, sessionIds: ['s1'] }, controller.signal)
  const message = await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })
  controller.abort()
  await assert.rejects(call, error => error.name === 'AbortError')
  const control = await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })
  assert.deepEqual(control.controls, [{ type: 'cancel', id: message.command.id }])
})

test('a cancelled queued command is never delivered', async () => {
  const { core } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  const controller = new AbortController()
  const call = core.enqueue({ op: 'wait', args: {}, sessionIds: ['s1'] }, controller.signal)
  controller.abort()
  await assert.rejects(call)
  assert.equal((await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })).kind, 'idle')
})

test('without a live window the call fails with NO_CLIENT', async () => {
  const { core, advance } = makeCore()
  await assert.rejects(core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] }), error => error.code === 'NO_CLIENT')
  core.hello({ clientId: CLIENT, sessions: ['s1'] })
  advance(60_000)
  await assert.rejects(core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] }), error => error.code === 'NO_CLIENT')
})

test('while the tabs use a proxy of the settings, a window too old to put it on them gets no command', async () => {
  const { core } = makeCore({ proxyMode: 'server' })
  const old = core.hello({ clientId: CLIENT, sessions: ['s1'], protocol: 2 })
  await assert.rejects(core.enqueue({ op: 'navigate', args: {}, sessionIds: ['s1'] }), error => error.code === 'CLIENT_OUTDATED' && /past the proxy of the settings; restart DSH/.test(error.message))
  assert.equal((await core.poll({ clientId: CLIENT, epoch: old.epoch, waitMs: 0 })).kind, 'idle', 'nothing was queued')

  // the system proxy is what such a window uses anyway
  core.config.proxyMode = 'system'
  const call = core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] })
  const message = await core.poll({ clientId: CLIENT, epoch: old.epoch, waitMs: 0 })
  assert.equal(message.kind, 'command')
  core.result({ clientId: CLIENT, epoch: old.epoch, id: message.command.id, ok: true, value: 1 })
  assert.equal(await call, 1)

  core.config.proxyMode = 'direct'
  await assert.rejects(core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] }), error => error.code === 'CLIENT_OUTDATED')
  const current = core.hello({ clientId: CLIENT, sessions: ['s1'], protocol: PROTOCOL_VERSION })
  const fresh = core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] })
  const delivered = await core.poll({ clientId: CLIENT, epoch: current.epoch, waitMs: 0 })
  assert.equal(delivered.kind, 'command', 'a window of this version gets it')
  core.result({ clientId: CLIENT, epoch: current.epoch, id: delivered.command.id, ok: true, value: 2 })
  assert.equal(await fresh, 2)
})

test('while the agent chose a proxy for some tabs, a window too old to put it on them gets no command, nor browser_proxy itself', async () => {
  const state = { mode: 'act', proxyChoices: 1 }
  const { core } = makeCore({ proxyMode: 'system' }, state)
  const old = core.hello({ clientId: CLIENT, sessions: ['s1'], protocol: 3 })
  await assert.rejects(core.enqueue({ op: 'navigate', args: {}, sessionIds: ['s1'] }), error => error.code === 'CLIENT_OUTDATED' && /cannot put the proxy chosen with browser_proxy on its tabs; restart DSH/.test(error.message))
  state.proxyChoices = 0
  await assert.rejects(core.enqueue({ op: 'proxy', args: {}, sessionIds: ['s1'] }), error => error.code === 'CLIENT_OUTDATED')
  assert.equal((await core.poll({ clientId: CLIENT, epoch: old.epoch, waitMs: 0 })).kind, 'idle', 'nothing was queued')

  const call = core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] })
  const message = await core.poll({ clientId: CLIENT, epoch: old.epoch, waitMs: 0 })
  assert.equal(message.kind, 'command', 'with no choice of the agent such a window works as before')
  core.result({ clientId: CLIENT, epoch: old.epoch, id: message.command.id, ok: true, value: 1 })
  assert.equal(await call, 1)
})

test('a subagent call reaches the parent chat browser', async () => {
  const { core } = makeCore()
  core.hello({ clientId: OTHER, sessions: ['elsewhere'] })
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['parent'] })
  const call = core.enqueue({ op: 'tabs', args: {}, sessionIds: ['child', 'parent'] })
  const message = await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })
  assert.equal(message.command.sessionId, 'parent')
  core.result({ clientId: CLIENT, epoch, id: message.command.id, ok: true, value: [] })
  await call
})

test('the per-chat budget limits runaway command loops', async () => {
  const { core, advance } = makeCore({ commandsPerMinute: 2 })
  core.hello({ clientId: CLIENT, sessions: ['s1'] })
  core.enqueue({ op: 'a', args: {}, sessionIds: ['s1'] }).catch(() => {})
  core.enqueue({ op: 'b', args: {}, sessionIds: ['s1'] }).catch(() => {})
  await assert.rejects(core.enqueue({ op: 'c', args: {}, sessionIds: ['s1'] }), error => error.code === 'RATE_LIMITED')
  advance(30_000)
  core.enqueue({ op: 'd', args: {}, sessionIds: ['s1'] }).catch(() => {})
  core.dispose()
})

test('upload tokens are single-use and bound to one window', () => {
  const { core } = makeCore()
  const token = core.putBlob({ clientId: CLIENT, name: 'a.txt', mime: 'text/plain', bytes: new Uint8Array([1]) })
  assert.equal(core.takeBlob(token, OTHER), undefined)
  assert.equal(core.takeBlob(token, CLIENT).name, 'a.txt')
  assert.equal(core.takeBlob(token, CLIENT), undefined)
})

/** Deliver one command of `sessionIds` and answer it. */
async function runOne(core, epoch, sessionIds) {
  const call = core.enqueue({ op: 'click', args: {}, sessionIds })
  const message = await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })
  core.result({ clientId: CLIENT, epoch, id: message.command.id, ok: true, value: {} })
  await call
  return message.command
}

test('hello names the host instance and whether turn ends are reported', () => {
  const { core } = makeCore()
  const first = core.hello({ clientId: CLIENT, sessions: [] })
  assert.match(first.instance, /^[0-9a-f-]{36}$/)
  assert.equal(first.turnEvents, false)
  core.turnEvents = true
  assert.deepEqual([core.hello({ clientId: CLIENT, sessions: [] }).instance, core.hello({ clientId: CLIENT, sessions: [] }).turnEvents], [first.instance, true])
  assert.notEqual(makeCore().core.hello({ clientId: CLIENT, sessions: [] }).instance, first.instance)
})

test('a settings push wakes the waiting poll of every window with the current settings', async () => {
  let mode = 'act'
  const core = new BridgeCore({ config: { commandTimeoutMs: 5_000, pollWaitMs: 50, commandsPerMinute: 120 }, settings: () => ({ mode }) })
  const first = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  const second = core.hello({ clientId: OTHER, sessions: ['s2'] })
  const polling = core.poll({ clientId: CLIENT, epoch: first.epoch, waitMs: 5_000 })
  mode = 'read'
  core.pushSettings()
  const answer = await polling
  assert.deepEqual([answer.kind, answer.controls, answer.settings], ['control', [{ type: 'settings' }], { mode: 'read' }])
  core.pushSettings()
  const later = await core.poll({ clientId: OTHER, epoch: second.epoch, waitMs: 0 })
  assert.deepEqual([later.kind, later.controls, later.settings], ['control', [{ type: 'settings' }], { mode: 'read' }], 'pushes a window has not collected yet collapse into one')
  assert.equal((await core.poll({ clientId: CLIENT, epoch: first.epoch, waitMs: 0 })).kind, 'control')
  assert.equal((await core.poll({ clientId: CLIENT, epoch: first.epoch, waitMs: 0 })).kind, 'idle')
  core.dispose()
})

test('the end of a turn tells the window to release the browser chat it drove', async () => {
  const { core } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  await runOne(core, epoch, ['s1'])
  await runOne(core, epoch, ['s1'])
  assert.equal(core.stats().turns, 1)
  const polling = core.poll({ clientId: CLIENT, epoch, waitMs: 50 })
  core.endTurn('s1')
  assert.deepEqual((await polling).controls, [{ type: 'turn-end', sessionId: 's1' }])
  core.endTurn('s1')
  core.endTurn('never-ran')
  assert.equal((await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })).kind, 'idle')
  assert.equal(core.stats().turns, 0)
})

test('a subagent turn end keeps the parent chat browser while the parent turn drives it', async () => {
  const { core } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['parent'] })
  await runOne(core, epoch, ['parent'])
  const child = await runOne(core, epoch, ['child', 'parent'])
  assert.equal(child.sessionId, 'parent')
  core.endTurn('child')
  assert.equal((await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })).kind, 'idle')
  core.endTurn('parent')
  assert.deepEqual((await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })).controls, [{ type: 'turn-end', sessionId: 'parent' }])
})

test('a turn that never reports its end is released after a long silence', async () => {
  const { core, advance } = makeCore()
  const { epoch } = core.hello({ clientId: CLIENT, sessions: ['s1'] })
  await runOne(core, epoch, ['s1'])
  for (let waited = 0; waited <= TURN_TTL_MS; waited += 60_000) {
    advance(60_000)
    assert.equal((await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })).kind, 'idle')
  }
  core.hello({ clientId: OTHER, sessions: [] })
  assert.deepEqual((await core.poll({ clientId: CLIENT, epoch, waitMs: 0 })).controls, [{ type: 'turn-end', sessionId: 's1' }])
})

test('dispose rejects pending calls', async () => {
  const { core } = makeCore()
  core.hello({ clientId: CLIENT, sessions: ['s1'] })
  const call = core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] })
  core.dispose()
  await assert.rejects(call, error => error.code === 'UNAVAILABLE')
  await assert.rejects(core.enqueue({ op: 'tabs', args: {}, sessionIds: ['s1'] }), error => error.code === 'UNAVAILABLE')
})
