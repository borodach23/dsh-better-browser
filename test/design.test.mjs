import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { deferred, loadClient } from './support/client-env.mjs'

const caption = 'Сделать кнопку заметнее.\n' + 'Я'.repeat(460)

function design(t, { request, save } = {}) {
  const calls = []
  const captures = []
  const drafts = []
  const exits = []
  const { api, react } = loadClient({
    lang: 'ru',
    fetch: async (_, init) => {
      captures.push(JSON.parse(init.body))
      return save ? save() : Response.json({ id: 'mark' })
    },
  })
  api.transport.epoch = 1
  const tab = api.manager.session('chat').ensureTab('dock')
  tab.store.patch({ started: true, url: 'https://example.test/start' })
  tab.visible = true
  tab.captureFrame = async () => { throw Error('not visible') }
  const info = { active: true, tool: 'note', counts: { edits: 0, annotations: 1 } }
  tab.call = async (method, args, options) => {
    calls.push({ method, args, signal: options.signal })
    await request?.(method, args)
    if (method === 'designGet' && !args.summary) {
      return { ...info, annotations: [{ kind: 'note', text: caption, point: { x: 50, y: 60 } }] }
    }
    return info
  }
  const connect = () => api.composers.set('chat', {
    actions: { insertQuote: text => { drafts.push(text); return true } },
  })
  connect()
  const mount = () => {
    const out = react.render(react.React.createElement(api.DesignBar, { tab, onExit: () => exits.push('exit') }))
    react.flush()
    const click = key => out.elements.find(node => node.props.title === api.t(key)).props.onClick
    return { send: click('design.send'), undo: click('design.undo'), note: click('design.tool.note') }
  }
  t.after(() => {
    react.unmount()
    api.manager.dispose()
  })
  return { ...mount(), tab, calls, captures, drafts, exits, mount, unmount: react.unmount, connect, disconnect: () => api.composers.clear() }
}

test('the panel serializes rapid tool changes, undo and a single send with the full caption', async t => {
  const pending = deferred()
  const panel = design(t, { request: method => method === 'designSetTool' ? pending.promise : undefined })
  const first = panel.note()
  const second = panel.undo()
  const sending = panel.send()
  await panel.send()
  await turn()
  assert.deepEqual(panel.calls.map(c => c.method), ['designStart', 'designSetTool'])
  assert.equal(panel.calls[0].args.noteLabels.prompt, 'Напишите заметку…')
  pending.resolve()
  await Promise.all([first, second, sending])
  assert.deepEqual(panel.calls.filter(c => !c.args.summary).map(c => c.method),
    ['designSetTool', 'designUndo', 'designPrepareCapture', 'designGet'])
  assert.equal(panel.captures.length, 1)
  assert.equal(panel.captures[0].data.annotations[0].text, caption)
  assert.equal(panel.drafts.length, 1)
  assert.ok(panel.drafts[0].includes(caption))
  assert.equal(panel.exits.length, 1)
})

test('the next preview waits for the old revert, and a stopped panel ignores a queued action', async t => {
  const stop = deferred()
  const panel = design(t, { request: method => method === 'designStop' ? stop.promise : undefined })
  await turn()
  panel.undo()
  panel.unmount()
  const replacement = panel.mount()
  await turn()
  assert.ok(panel.calls[0].signal.aborted)
  assert.deepEqual(panel.calls.map(c => c.method), ['designStart', 'designStop'])
  assert.equal(panel.calls[1].args.revert, true)
  stop.resolve()
  await turn()
  assert.deepEqual(panel.calls.map(c => c.method), ['designStart', 'designStop', 'designStart'])
  panel.tab.touchTurn()
  await replacement.note()
  await replacement.send()
  assert.equal(panel.calls.length, 3)
  assert.equal(panel.captures.length, 0)
})

test('a failed capture preparation or missing composer leaves the design editable for retry', async t => {
  let ready = false
  const panel = design(t, { request(method) { if (!ready && method === 'designPrepareCapture') throw Error('not ready') } })
  await panel.send()
  assert.equal(panel.captures.length, 0)
  assert.equal(panel.exits.length, 0)
  ready = true
  panel.disconnect()
  await panel.send()
  assert.equal(panel.exits.length, 0)
  assert.equal(panel.drafts.length, 0)
  panel.connect()
  await panel.send()
  assert.equal(panel.exits.length, 1)
  assert.ok(panel.drafts[0].includes(caption))
})

test('closing the preview during a screenshot or a pending save cannot submit a late draft', async t => {
  const frame = deferred()
  const save = deferred()
  const panel = design(t, { save: () => save.promise })
  panel.tab.captureFrame = () => frame.promise
  const first = panel.send()
  await turn()
  panel.unmount()
  frame.resolve(null)
  await first
  assert.equal(panel.captures.length, 0)
  const second = panel.mount().send()
  await turn()
  assert.equal(panel.captures.length, 1)
  panel.unmount()
  save.resolve(Response.json({ id: 'late' }))
  await second
  assert.equal(panel.drafts.length, 0)
  assert.equal(panel.exits.length, 0)
})
