import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClient, textOf } from './support/client-env.mjs'

const render = ({ react }, component, props) => react.render(react.React.createElement(component, props))
const by = (out, key, value) => out.elements.find(node => node.props[key] === value)

test('settings and draft messages keep placeholders intact across locales', () => {
  const { api, env } = loadClient({ lang: 'RU-ru' })
  assert.equal(api.currentLocale(), 'ru')
  assert.equal(api.amountNote('commandTimeoutMs', 1500), '1,5 с')
  assert.equal(api.amountNote('maxDownloadBytes', 1), '')
  assert.equal(api.amountNote('cursorAnimationMs', 1), '')
  assert.equal(api.t('settings.error.range', { min: '{max}', max: 9 }), 'Введите целое число от {max} до 9.')
  env.document.documentElement.lang = 'de'
  assert.equal(api.amountNote('commandTimeoutMs', 1500), '1.5 s')
  const slots = text => (text.match(/\{\w+\}/g) || []).sort()
  for (const [key, en] of Object.entries(api.STRINGS.en)) {
    if (/^(settings|q|image|chat)\./.test(key)) assert.deepEqual(slots(api.STRINGS.ru[key]), slots(en), key)
  }
})

test('radio groups support keyboard selection without activating a security template', () => {
  const client = loadClient()
  const { api } = client
  const edits = []
  const row = render(client, api.SettingRow, {
    name: 'mode', state: {}, draft: {}, errors: {}, onEdit: (...args) => edits.push(args),
  })
  const mode = by(row, 'role', 'radiogroup')
  const buttons = mode.props.children.map(node => ({ focus() {}, click: node.props.onClick }))
  assert.deepEqual(Array.from(mode.props.children, node => node.props.tabIndex), [0, -1])
  const event = { key: 'ArrowLeft', currentTarget: { querySelectorAll: () => buttons }, target: buttons[0], preventDefault() {} }
  mode.props.onKeyDown(event)
  assert.deepEqual(edits, [['mode', 'read']])
  const presets = render(client, api.PresetSection, { form: {}, state: {} })
  by(presets, 'role', 'radiogroup').props.onKeyDown(event)
  assert.equal(edits.length, 1)
})

test('validation describes the invalid field, offers reset and clears stale proxy errors', () => {
  const client = loadClient({ lang: 'ru' })
  const { api, react } = client
  react.forcedState.set('SettingsGroup', { 0: true })
  const validation = { first: 'proxyServer', errors: { proxyServer: 'required' } }
  const form = (proxyMode) => {
    react.forcedState.set('SettingsForm', { 0: { proxyMode, maxTabs: '99' }, 1: validation })
    return render(client, api.SettingsForm, { state: {}, form: {} })
  }
  const out = form('server')
  const field = by(out, 'id', 'dbb-setting-maxTabs')
  assert.equal(field.props['aria-invalid'], 'true')
  for (const id of field.props['aria-describedby'].split(' ')) assert.ok(by(out, 'id', id))
  assert.ok(by(out, 'data-reset', 'maxTabs').props['aria-label'].includes(api.t('settings.field.maxTabs')))
  assert.ok(textOf(out).includes(api.t('settings.error.proxyServerNeeded')))
  assert.ok(!textOf(form('system')).includes(api.t('settings.error.proxyServerNeeded')))
})

test('full access explains locked fields once per group and preserves read-only protection', async () => {
  const client = loadClient()
  const { api, react } = client
  const state = { writable: false, value: { securityPreset: 'full' } }
  const writes = []
  const form = { mutate: ops => writes.push(ops) }
  react.forcedState.set('SettingsForm', { 0: { maxTabs: '12' } })
  const out = render(client, api.SettingsForm, { state, form })
  assert.equal(out.text.filter(text => text === api.t('settings.preset.locked')).length, 2)
  const downloads = by(out, 'id', 'dbb-setting-downloads')
  assert.ok(downloads.props.children.every(node => node.props.disabled))
  for (const id of downloads.props['aria-describedby'].split(' ')) assert.ok(by(out, 'id', id))
  by(out, 'data-action', 'save').props.onClick()
  by(render(client, api.PresetSection, { state, form }), 'data-preset', 'default').props.onClick()
  await Promise.resolve()
  assert.deepEqual(writes, [])
})

test('the inline risk prompt supports Escape and describes consequences', () => {
  const client = loadClient()
  let cancelled = false
  const out = render(client, client.api.FullAccessConfirm, { onCancel: () => { cancelled = true } })
  const dialog = by(out, 'role', 'alertdialog')
  assert.equal(by(out, 'id', dialog.props['aria-describedby']).props.children, client.api.t('settings.confirm.description'))
  assert.ok(by(out, 'data-confirm', 'full').props.disabled)
  dialog.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  assert.equal(cancelled, true)
})

test('Russian flow and design drafts translate actions, not code or selectors', () => {
  const { api } = loadClient({ lang: 'ru' })
  const steps = ['click', 'input', 'submit', 'goto', 'navigate', 'key'].map(type => ({
    type, t: 1500, url: 'https://example.org/', selector: '#button', key: 'Enter', expanded: false,
  }))
  const text = api.flowStepsText({ steps })
  assert.match(text, /1\. \[1,5 с\] нажатие `#button` \(aria-expanded=false\)/)
  for (const step of steps) assert.ok(text.includes(api.t(`q.step.${step.type}`)))
  const lines = api.designEditLines({ edits: [{ kind: 'hide', selector: '#button' }], annotations: [{ kind: 'arrow' }] })
  assert.equal(lines.join('\n'), '- скрыть `#button`\n- стрелка')
})

test('draft insertion skips stale actions and does not paste after focus moves', async () => {
  const { api, env } = loadClient()
  const card = env.document.body.appendChild(env.document.createElement('div'))
  card.rect = { x: 0, y: 0, width: 100, height: 100 }
  const editor = card.appendChild(env.document.createElement('textarea'))
  card.matches = () => true
  card.querySelector = () => editor
  let attempts = 0
  api.composers.set('chat', { marker: { current: card }, actions: { insertText: () => { attempts++; return false } } })
  const paste = api.attachImage('chat', new Blob(['image']), 'image.png')
  env.document.body.focus()
  assert.equal(await paste, false)
  assert.equal(env.pasted.length, 0)
  const quote = api.sendQuote('chat', 'example')
  api.composers.delete('chat')
  assert.equal(await quote, 'clipboard')
  assert.equal(attempts, 1)
})

test('a missing screenshot yields one warning, not a false success or a retrieval promise', async () => {
  const { api, env } = loadClient({ lang: 'ru' })
  const messages = []
  const tab = { session: { id: 'chat' }, state: { url: 'https://example.org/' }, toast: text => messages.push(text) }
  api.composers.set('chat', { actions: { insertQuote: () => true } })
  await api.sendDesignEdit(tab, { note: 'example' }, env.document.createElement('canvas'))
  assert.deepEqual(messages, [api.t('image.missing')])
  assert.doesNotMatch(messages[0], /browser_user_selections/)
})
