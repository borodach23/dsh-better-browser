import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createSidebar, FakeWebview, fragmentSource, loadClient as load, plain, scriptedPage, textOf } from './support/client-env.mjs'
import { hostDecision, RISKY_ACTION_SOURCE, riskOf } from '../lib/policy.js'
import { clientSettings, DEFAULTS, ENUMS, FULL_ACCESS, LIMITS, resolveConfig } from '../lib/config.js'
import { ProxyService } from '../lib/proxy.js'

const loaded = []
const loadClient = (options) => {
  const client = load(options)
  loaded.push(client)
  return client
}

afterEach(() => {
  for (const client of loaded.splice(0)) {
    client.api.transport.stopped = true
    client.api.manager.dispose()
    const errors = client.env.logs.filter(entry => entry[0] === 'error').map(entry => entry.slice(1).map(String).join(' '))
    assert.deepEqual(errors, [], 'the client logged errors')
  }
})

const until = async (predicate, ms = 3000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('condition not reached')
}

const GUARD = { actions: 'risky', passwords: 'ask', pattern: RISKY_ACTION_SOURCE }
const POLICY = { allowedHosts: ['*'], blockedHosts: [] }

/* ---------------- contracts between the halves ---------------- */

test('every op the host sends has a client handler', () => {
  const { api } = loadClient()
  const ops = new Set()
  for (const file of readdirSync(new URL('../lib/tools/', import.meta.url)).filter(name => name.endsWith('.js'))) {
    const text = readFileSync(new URL(`../lib/tools/${file}`, import.meta.url), 'utf8')
    for (const match of text.matchAll(/kit\.run\(exec, '(\w+)'/g)) ops.add(match[1])
  }
  assert.ok(ops.has('visual'), 'every tool module is scanned')
  assert.ok(ops.size >= 30, `found ${ops.size} ops`)
  for (const op of ops) assert.equal(typeof api.COMMANDS[op], 'function', op)
})

test('the VM and production bundle use the same fully expanded source', () => {
  const built = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.ok(built.includes(fragmentSource()))
  assert.ok(!built.includes('@guest-modules'))
})

test('command dispatch only accepts explicitly registered operations', async () => {
  const { api } = loadClient()
  assert.ok(Object.isFrozen(api.COMMANDS))
  for (const op of ['toString', 'constructor', 'notAnOperation']) {
    await assert.rejects(api.runCommand({ op }), { code: 'UNSUPPORTED' })
  }
})

test('no function is declared twice in one scope (a later declaration silently replaces the first)', () => {
  const duplicates = (text, indent) => {
    const counts = new Map()
    for (const match of text.matchAll(new RegExp(`^${indent}(?:async )?function\\*? ?([A-Za-z_$][\\w$]*)\\s*\\(`, 'gm'))) counts.set(match[1], (counts.get(match[1]) || 0) + 1)
    return [...counts].filter(([, count]) => count > 1).map(([name]) => name)
  }
  assert.deepEqual(duplicates(loadClient().api.guestRuntime.toString(), '  '), [], 'page runtime')
  assert.deepEqual(duplicates(fragmentSource(), ''), [], 'client factory')
})

test('client default settings equal what the host sends for a default config', () => {
  const { api } = loadClient()
  const config = resolveConfig({})
  const sent = { ...clientSettings(config), ...new ProxyService({ ctx: {}, config }).clientState() }
  assert.match(sent.proxyRevision, /^[0-9a-f]{16}$/)
  assert.deepEqual(plain(api.settings()), { ...sent, proxyRevision: '' }, 'the window has no proxy revision until a host gives one')
})

test('the auto user agent is the engine Chrome reduced as Chrome reduces its own, without the Electron/DSH/Headless markers', () => {
  const { api } = loadClient()
  const native = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepSeek-Harness/0.2.2 HeadlessChrome/152.0.7977.130 Electron/44.7.0 Safari/537.36'
  const clean = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'
  // the major version stays (Client Hints report it), the build number goes as in Chrome's own user agent
  assert.equal(api.cleanRealUserAgent(native), clean)
  assert.doesNotMatch(api.cleanRealUserAgent(native), /Electron|Headless|DeepSeek|DSH|Harness|7977/i)
  // other systems keep their family with the platform Chrome freezes for them
  assert.equal(
    api.cleanRealUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/537.36 (KHTML, like Gecko) Harness/0.2.2 Chrome/152.0.3 Electron/44.7.0 Safari/537.36'),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
  )
  assert.equal(
    api.cleanRealUserAgent('Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Harness/0.2.2 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36'),
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
  )
  assert.equal(api.cleanRealUserAgent(''), undefined)

  // resolveUserAgent follows the setting: auto cleans the engine agent, off disables it, a custom string passes through
  assert.equal(api.settings().userAgent, 'auto')
  assert.equal(api.resolveUserAgent(native), clean)
  api.applySettings({ userAgent: 'off' })
  assert.equal(api.resolveUserAgent(native), undefined)
  api.applySettings({ userAgent: 'Mozilla/5.0 Custom/9' })
  assert.equal(api.resolveUserAgent(native), 'Mozilla/5.0 Custom/9')
})

test('canvasBase64 selects PNG by default and JPEG with a quality when asked', () => {
  const { api } = loadClient()
  const calls = []
  const canvas = { toDataURL: (type, quality) => { calls.push([type, quality]); return `data:${type};base64,QUJD` } }
  assert.equal(api.canvasBase64(canvas), 'QUJD')
  assert.deepEqual(calls.at(-1), ['image/png', undefined])
  api.canvasBase64(canvas, 'image/jpeg', 0.6)
  assert.deepEqual(calls.at(-1), ['image/jpeg', 0.6])
  // an out-of-range quality falls back to the default, png ignores quality
  api.canvasBase64(canvas, 'image/jpeg', 5)
  assert.deepEqual(calls.at(-1), ['image/jpeg', 0.9])
  api.canvasBase64(canvas, 'image/png', 0.3)
  assert.deepEqual(calls.at(-1), ['image/png', undefined])
})

test('designEditLines turns edits and annotations into readable, code-ready lines', () => {
  const { api } = loadClient()
  const lines = api.designEditLines({
    edits: [
      { kind: 'text', selector: 'h1.title', before: 'Old title', after: 'New title', component: { framework: 'react', name: 'Hero', source: 'src/Hero.tsx' } },
      { kind: 'style', selector: '.btn', property: 'color', before: 'rgb(0, 0, 0)', after: 'rgb(255, 0, 0)' },
      { kind: 'hide', selector: '.ad' },
    ],
    annotations: [
      { kind: 'note', point: { x: 10, y: 20 }, selector: '.x', text: 'look here' },
      { kind: 'box', rect: { x: 1, y: 2, width: 30, height: 40 }, selector: '.card' },
      { kind: 'arrow', text: 'move this' },
      { kind: 'freehand', rect: { x: 4, y: 6, width: 82, height: 45 }, selector: '#cta' },
    ],
  })
  const text = lines.join('\n')
  assert.match(text, /`h1\.title`.*Hero.*"Old title".*→.*"New title"/)
  assert.match(text, /src\/Hero\.tsx/)
  assert.match(text, /style `\.btn` color: rgb\(0, 0, 0\) → rgb\(255, 0, 0\)/)
  assert.match(text, /hide `\.ad`/)
  assert.match(text, /@10,20 `\.x`: look here/)
  assert.match(text, /box 30×40 `\.card`/)
  assert.match(text, /arrow: move this/)
  assert.match(text, /freehand mark @4,6 82×45 `#cta`/)
})

test('flowStepsText numbers clicks, input, navigations and keys with timestamps', () => {
  const { api } = loadClient()
  const text = api.flowStepsText({
    steps: [
      { t: 0, type: 'click', selector: '#buy', name: 'Buy' },
      { t: 1500, type: 'input', selector: '#email', name: 'Email', value: 'a@b.co' },
      { t: 2000, type: 'navigate', url: 'https://shop.test/checkout' },
      { t: 2600, type: 'submit', selector: 'form#pay' },
      { t: 3100, type: 'key', key: 'Enter', selector: '#pay' },
    ],
  })
  assert.match(text, /^1\. \[0\.0s\] click `#buy` "Buy"$/m)
  assert.match(text, /^2\. \[1\.5s\] input `#email` "Email" = a@b\.co$/m)
  assert.match(text, /^3\. \[2\.0s\] navigate → https:\/\/shop\.test\/checkout$/m)
  assert.match(text, /^4\. \[2\.6s\] submit `form#pay`$/m)
  assert.match(text, /^5\. \[3\.1s\] key Enter `#pay`$/m)
})

test('client and host make the same site-policy decisions', () => {
  const { api } = loadClient()
  const cases = [
    ['https://example.com/', ['*'], []],
    ['https://a.example.com/', ['example.com'], []],
    ['https://example.com.evil.test/', ['example.com'], []],
    ['http://localhost:3000/', ['<local>'], []],
    ['http://10.0.0.5/', ['<private>'], []],
    ['https://8.8.8.8/', ['<private>'], []],
    ['https://bank.example.com/', ['*'], ['bank.example.com']],
    ['https://example.com:8443/', ['example.com:8443'], []],
    ['https://example.com/', ['example.com:8443'], []],
    ['http://[::1]:8080/', ['<local>'], []],
    ['https://sub.example.com/', ['=example.com'], []],
    ['https://sub.example.com/', ['*.example.com'], ['=sub.example.com']],
    ['ftp://example.com/', ['*'], []],
  ]
  for (const [href, allowedHosts, blockedHosts] of cases) {
    assert.equal(api.agentDecision(href, { allowedHosts, blockedHosts }).allowed, hostDecision(href, { allowedHosts, blockedHosts }).allowed, href)
  }
})

test('client and host agree on which clicks are risky', () => {
  const { api } = loadClient()
  for (const name of ['Delete repository', 'Удалить аккаунт', 'Оплатить заказ', '立即支付', 'Save', 'Next', 'Subscribe', 'Publish release', 'Отмена', 'Перевести деньги']) {
    const host = riskOf({ role: 'button', name }, { confirmActions: 'risky', passwordFields: 'ask' }, 'click') !== undefined
    assert.equal(api.riskFor(GUARD, 'click', { role: 'button', name }) !== undefined, host, name)
  }
})

/* ---------------- pure helpers ---------------- */

test('the address bar parses hosts, local servers and searches, and refuses unsafe input', () => {
  const { api } = loadClient()
  const parse = input => plain(api.parseAddress(input, 'https://search.example/?q=%s'))
  assert.deepEqual(parse('example.com'), { ok: true, url: 'https://example.com/' })
  assert.deepEqual(parse('localhost:5173/app'), { ok: true, url: 'http://localhost:5173/app' })
  assert.deepEqual(parse('192.168.0.10'), { ok: true, url: 'http://192.168.0.10/' })
  assert.deepEqual(parse('how to center a div'), { ok: true, url: 'https://search.example/?q=how%20to%20center%20a%20div', search: true })
  assert.deepEqual(parse('react'), { ok: true, url: 'https://search.example/?q=react', search: true })
  assert.equal(parse('javascript:alert(1)').reason, 'protocol')
  assert.equal(parse('file:///C:/Windows/win.ini').reason, 'protocol')
  assert.equal(parse('https://user:pass@example.com').reason, 'credentials')
  assert.equal(parse('   ').reason, 'empty')
})

test('key combinations parse to DOM key names', () => {
  const { api } = loadClient()
  const key = combo => plain(api.parseKey(combo))
  assert.deepEqual(key('Control+A'), { key: 'a', modifiers: ['control'] })
  assert.deepEqual(key('Control+Shift+a'), { key: 'A', modifiers: ['control', 'shift'] })
  assert.deepEqual(key('A'), { key: 'A', modifiers: [] })
  assert.deepEqual(key('Shift+Tab'), { key: 'Tab', modifiers: ['shift'] })
  assert.deepEqual(key('Control++'), { key: '+', modifiers: ['control'] })
  assert.deepEqual(key('+'), { key: '+', modifiers: [] })
  assert.deepEqual(key('esc'), { key: 'Escape', modifiers: [] })
  assert.deepEqual(key('f5'), { key: 'F5', modifiers: [] })
  assert.deepEqual(key('CommandOrControl+Enter'), { key: 'Enter', modifiers: ['control'] })
  assert.throws(() => api.parseKey('Hyper+A'), /not a modifier/)
})

test('evaluate sources become callable functions', () => {
  const { api } = loadClient()
  assert.equal(api.evalWrapper('() => document.title'), '() => document.title')
  assert.equal(api.evalWrapper('async (el) => el.value;'), 'async (el) => el.value')
  assert.equal(api.evalWrapper('function f() { return 1 }'), 'function f() { return 1 }')
  assert.equal(api.evalWrapper('document.title'), '() => (document.title)')
  assert.equal(api.evalWrapper('const a = 2; return a * 2'), 'async () => { const a = 2; return a * 2 }')
})

test('approval tokens bind to the chat, page and target', () => {
  const { api } = loadClient()
  const tab = { state: { url: 'https://shop.example/cart' } }
  const command = (approved, sessionId = 's1') => ({ guard: GUARD, args: { approved }, session: { id: sessionId } })
  const meta = { role: 'button', name: 'Place order' }
  const first = plain(api.approvalFor(command(), tab, 'click', [meta]))
  assert.match(first.needsApproval.reason, /Place order.*shop\.example/)
  assert.equal(api.approvalFor(command(first.needsApproval.token), tab, 'click', [meta]), undefined)
  assert.ok(api.approvalFor(command(first.needsApproval.token, 's2'), tab, 'click', [meta]))
  assert.ok(api.approvalFor(command(first.needsApproval.token), { state: { url: 'https://shop.example/other' } }, 'click', [meta]))
  const refused = plain(api.approvalFor({ guard: { ...GUARD, passwords: 'never' }, args: {}, session: { id: 's1' } }, tab, 'type', [{ role: 'textbox', password: true }]))
  assert.equal(refused.needsApproval.refused, true)
})

test('every UI string exists in English and Russian, and every key used exists', () => {
  const { api } = loadClient()
  const en = Object.keys(api.STRINGS.en).sort()
  const ru = Object.keys(api.STRINGS.ru).sort()
  assert.deepEqual(ru, en)
  const placeholders = value => value.match(/\{\w+\}/g)?.sort() ?? []
  for (const key of en) {
    assert.deepEqual(placeholders(api.STRINGS.en[key]), placeholders(api.STRINGS.ru[key]), key)
  }
  const used = new Set([...fragmentSource().matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)].map(match => match[1]))
  for (const key of used) assert.ok(api.STRINGS.en[key] !== undefined, `missing string ${key}`)
})

test('every class name the UI uses is styled', () => {
  const { api } = loadClient()
  const source = fragmentSource()
  const used = new Set([...source.matchAll(/'(dbb-[a-z0-9-]+)'/g)].map(match => match[1]))
  const missing = [...used].filter(name => !api.CSS_TEXT.includes(`.${name}`))
  assert.deepEqual(missing, [])
})

test('the page runtime is self-contained source', () => {
  const { api } = loadClient()
  for (const fn of [api.guestRuntime, api.secretKit]) {
    const source = fn.toString()
    assert.doesNotThrow(() => new Function(`return (${source})`))
    for (const outer of ['manager', 'transport', 'settings(', 'React', 'PLUGIN_ID', 'LOG,']) assert.ok(!source.includes(outer), outer)
  }
  const kit = new Function(`return (${api.secretKit.toString()})`)()()
  assert.equal(kit.maskText('{"user":"ann","password":"hunter2","pin":1234}'), '{"user":"ann","password":"••••","pin":"••••"}')
  assert.equal(kit.maskText('user=ann&passwd=hunter2'), 'user=ann&passwd=••••')
  assert.equal(kit.maskText('{"p":"Sesame-42"}', ['Sesame-42']), '{"p":"••••"}', 'typed secrets go whatever the field')
  assert.equal(kit.maskUrl('https://app.example/cb?state=s1&access_token=t0k#id_token=j.w.t&x=1'), 'https://app.example/cb?state=s1&access_token=••••#id_token=••••&x=1')
  assert.equal(kit.maskUrl('https://app.example/search?q=Sesame%2042&flag', ['Sesame 42']), 'https://app.example/search?q=••••&flag')
  assert.equal(kit.maskUrl('https://app.example/plain'), 'https://app.example/plain')
})

/* ---------------- plugin registration ---------------- */

function fakeContext({ rejectBrowserKind = false } = {}) {
  const registered = { tabs: [], slots: [], shortcuts: [], effects: [] }
  const ctx = {
    effect(fn, label) {
      registered.effects.push(label)
      const dispose = fn()
      return dispose
    },
    inject(names, fn) {
      if (names.includes('workspaces')) fn({ effect: f => f(), workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: [] }), subscribe: () => () => {} } } })
      if (names.includes('shortcuts')) fn({ effect: f => f(), shortcuts: { register: (def) => { registered.shortcuts.push(def); return () => {} } } })
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (def, component) => { registered.slots.push({ def, component }); return () => {} },
    },
    sidebarRightTabs: {
      register(def) {
        if (rejectBrowserKind && def.kind === 'browser') throw new Error('kind browser already has an extension')
        registered.tabs.push(def)
        return () => {}
      },
    },
    sidebarRight: { mounted: { getSnapshot: () => undefined, subscribe: () => () => {} }, openTabs: { getSnapshot: () => [] } },
  }
  return { ctx, registered }
}

test('the plugin registers an extension of the built-in browser tab and its slots', () => {
  const client = loadClient()
  const { api } = client
  const { ctx, registered } = fakeContext()
  api.plugin.apply(ctx)
  api.plugin.apply(ctx)
  assert.equal(registered.tabs.length, 1)
  const def = registered.tabs[0]
  assert.equal(def.kind, 'browser')
  assert.equal(def.priority, 'extension')
  assert.equal(def.keepMounted, true)
  assert.equal(def.guide[0].commandId, 'browser.new')
  assert.deepEqual(registered.slots.map(slot => slot.def.name).sort(), ['conversation.composer.dock', 'plugins.bundle.config', 'plugins.row.config', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'])
  const body = registered.slots.find(slot => slot.def.name === 'sidebar.right.pane.tab')
  assert.equal(body.def.key, 'dsh-better-browser')
  assert.equal(body.component, api.BrowserBody)
  assert.ok(body.def.store.definition.persist)
  const face = body.def.inject('chat-1', { remember() {}, forget() {} })
  assert.equal(face.browserSession, api.manager.session('chat-1'))
  assert.equal(client.env.document.adoptedStyleSheets.length, 1)
  let synced = 0
  api.manager.syncNetworkLogs = () => { synced += 1 }
  api.applySettings({ showAgentCursor: false })
  assert.equal(synced, 0, 'other settings leave the network logs alone')
  api.applySettings({ fullNetwork: true })
  api.applySettings({ networkCapture: 'headers' })
  assert.equal(synced, 2, 'fullNetwork and networkCapture start, change or stop the network logs of the tabs')
  api.transport.stopped = true
})

test('a browser kind taken by another plugin falls back to its own kind and shortcut', () => {
  const { api } = loadClient()
  const { ctx, registered } = fakeContext({ rejectBrowserKind: true })
  api.plugin.apply(ctx)
  assert.equal(registered.tabs[0].kind, 'better-browser')
  assert.equal(api.manager.kind, 'better-browser')
  assert.equal(registered.shortcuts[0].id, 'dsh-better-browser.new')
  api.transport.stopped = true
})

test('outside DSH Desktop the plugin only offers its settings page', () => {
  const { api } = loadClient({ desktop: false })
  const { ctx, registered } = fakeContext()
  api.plugin.apply(ctx)
  assert.equal(registered.tabs.length, 0)
  assert.deepEqual(registered.slots.map(slot => [slot.def.name, slot.def.key]).sort(), [['plugins.bundle.config', 'dsh-better-browser'], ['plugins.row.config', 'dsh-better-browser#better-browser']])
  for (const slot of registered.slots) assert.equal(slot.component, api.SettingsSlot)
})

test('the same DSH context can be reactivated after cleanup without doubling its resources', () => {
  for (const desktop of [true, false]) {
    const { api, env } = loadClient({ desktop })
    const { ctx, registered } = fakeContext()
    const cleanups = []
    ctx.effect = fn => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    }
    for (let activation = 1; activation <= 2; activation++) {
      api.plugin.apply(ctx)
      api.plugin.apply(ctx)
      assert.equal(api.manager.ctx, ctx)
      assert.equal(registered.tabs.length, desktop ? activation : 0)
      assert.equal(registered.slots.length, (desktop ? 5 : 2) * activation)
      assert.equal(env.document.adoptedStyleSheets.length, 1)
      const tab = api.manager.session('s1').ensureTab('dock')
      for (const cleanup of cleanups.splice(0).reverse()) cleanup()
      assert.equal(tab.disposed, true)
      assert.equal(api.manager.ctx, undefined)
      assert.equal(api.manager.sessions.size, 0)
      assert.equal(env.document.adoptedStyleSheets.length, 0)
      assert.equal(api.transport.stopped, true)
    }
  }
})

/* ---------------- tab lifecycle ---------------- */

async function openTab(client, url, { page = {}, presented = false, mountedSession = 's1' } = {}) {
  const { api, env } = client
  env.execute = scriptedPage({ dialog: () => ({ recent: [] }), ...page })
  const sidebar = createSidebar(client)
  sidebar.sidebar.mounted.getSnapshot = () => mountedSession
  api.manager.ctx = { sidebarRight: sidebar.sidebar }
  sidebar.sidebar.openTab('browser', { params: { url } })
  const session = api.manager.session('s1')
  const tab = [...session.tabs.values()].at(-1)
  await until(() => tab.state.url === url && !tab.state.loading && tab.ready && env.webviews.at(-1).getURL() === url)
  if (presented) env.hit = env.webviews.at(-1)
  return { tab, session, sidebar }
}

test('opening a tab leases a per-chat cookie jar, loads the page and persists it', async () => {
  const client = loadClient()
  const { tab, sidebar } = await openTab(client, 'https://example.com/')
  assert.deepEqual(client.env.leases, ['dsh-better-browser:chat:s1:g1'])
  const view = client.env.webviews[0]
  assert.equal(view.getAttribute('partition'), 'dsh-browser-1')
  assert.equal(view.getAttribute('src'), 'about:blank#lease-1')
  assert.equal(tab.state.title, 'Title of /')
  assert.equal(tab.state.started, true)
  assert.equal(sidebar.persisted.byTab['dock-1'].url, 'https://example.com/')
  assert.ok(view.executed.some(code => code.includes('api.version ===')))
})

test('cookie scopes: tab and workspace leases, and a reset starts a new jar', async () => {
  const client = loadClient()
  client.api.applySettings({ cookieScope: 'tab' })
  const { tab, session } = await openTab(client, 'https://example.com/')
  assert.equal(client.env.leases[0], 'dsh-better-browser:tab:s1:dock-1:g1')
  session.reset()
  await until(() => client.env.leases.length === 2 && tab.ready && !tab.state.loading)
  assert.equal(client.env.leases[1], 'dsh-better-browser:tab:s1:dock-1:g2')
  assert.deepEqual(client.env.released, ['lease-1'])

  const other = loadClient()
  other.api.applySettings({ cookieScope: 'workspace' })
  other.api.manager.workspaces = { getSnapshot: () => ({ phase: 'ready', items: [{ path: 'C:/repo', sessionIds: ['s1'] }] }), subscribe: () => () => {} }
  await openTab(other, 'https://example.com/')
  assert.equal(other.env.leases[0], 'cwd:C:/repo')
})

test('named profiles: one jar per name, shared by its tabs, inherited by popups and kept across restarts', async () => {
  const client = loadClient()
  const { session, sidebar } = await openTab(client, 'https://example.com/')
  const admin = plain(await client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://example.com/admin', profile: 'Admin' }, policy: POLICY, timeoutMs: 5000 }))
  assert.equal(admin.newTab, true)
  assert.equal(client.env.leases[1], 'dsh-better-browser:chat:s1:p:admin:g1')
  const adminTab = session.tabByHandle(admin.tabId)
  assert.equal(adminTab.profile, 'admin')

  client.env.openHandlers.get(adminTab.lease)('https://example.com/popup')
  await until(() => client.env.leases.length === 3)
  assert.equal(client.env.leases[2], 'dsh-better-browser:chat:s1:p:admin:g1', 'a popup keeps the sign-in of its opener')

  const list = plain(await client.api.runCommand({ op: 'tabs', sessionId: 's1', args: { action: 'list' }, policy: POLICY }))
  assert.deepEqual(list.tabs.map(tab => tab.profile ?? ''), ['', 'admin', 'admin'])
  await until(() => sidebar.persisted.byTab[adminTab.id] !== undefined)
  assert.equal(sidebar.persisted.byTab[adminTab.id].profile, 'admin')

  sidebar.persisted.byTab['dock-9'] = { url: 'https://example.com/cart', title: 'Cart', at: 1, profile: 'buyer' }
  sidebar.mount('dock-9', { url: 'https://example.com/cart' }, 1)
  await until(() => client.env.leases.length === 4)
  assert.equal(client.env.leases[3], 'dsh-better-browser:chat:s1:p:buyer:g1', 'a restored tab returns to its profile')

  await client.api.runCommand({ op: 'tabs', sessionId: 's1', args: { action: 'new', url: 'https://example.com/', profile: '../x' }, policy: POLICY, timeoutMs: 5000 })
  await until(() => client.env.leases.length === 5)
  assert.equal(client.env.leases[4], 'dsh-better-browser:chat:s1:g1', 'a name the host would refuse falls back to the chat jar')
})

test('a page and the tab its window.open opened are linked like browser windows: messages both ways, the address within one origin, closing, and a question between origins', async () => {
  const client = loadClient()
  const { tab: app, session } = await openTab(client, 'https://app.example/')
  const appView = client.env.webviews[0]
  const who = view => (view === appView ? 'app' : `view${client.env.webviews.indexOf(view)}`)
  const seen = []
  const installed = new Set([appView])
  const record = (view, method) => (args) => { seen.push([who(view), method, JSON.parse(JSON.stringify(args))]); return {} }
  client.env.execute = (code, view) => {
    if (code.startsWith('(function guestRuntime')) {
      installed.add(view)
      return undefined
    }
    if (code.includes('api.version ===')) return installed.has(view) ? 1 : 0
    return scriptedPage({
      dialog: () => ({ recent: [] }),
      popupState: record(view, 'popupState'),
      popupMessage: record(view, 'popupMessage'),
      openerState: record(view, 'openerState'),
      openerMessage: record(view, 'openerMessage'),
    })(code)
  }
  const said = (to, method) => seen.filter(item => item[0] === to && item[1] === method).map(item => item[2])
  const report = (tab, type, payload) => tab.element.fire('console-message', { level: 1, message: `__dshbb:${tab.nonce}:${type}:${JSON.stringify(payload)}` })
  const opened = async (url) => {
    const find = () => [...session.tabs.values()].find(tab => tab !== app && !tab.disposed && tab.state.url === url && tab.ready && !tab.state.loading && tab.element.getURL() === url)
    await until(() => find() !== undefined)
    return find()
  }

  // one origin: the runtime reports the handle, DSH opens the address as a tab
  report(app, 'popup', { id: 'p1', url: 'https://app.example/callback?code=1' })
  client.env.openHandlers.get(app.lease)('https://app.example/callback?code=1')
  const callback = await opened('https://app.example/callback?code=1')
  const callbackName = who(callback.element)
  await until(() => callback.element.executed.some(code => code.startsWith('(function guestRuntime') && code.includes('"opener":{"url":"https://app.example/"}')))
  await until(() => said('app', 'popupState').some(state => state.url === 'https://app.example/callback?code=1'))
  assert.equal(callback.profile, app.profile)

  report(callback, 'openerPost', { data: '{"code":"1"}', target: 'https://app.example' })
  report(callback, 'openerPost', { data: '"elsewhere"', target: 'https://other.example' })
  report(callback, 'openerPost', { data: '"own origin"', target: '/' })
  report(app, 'popupPost', { id: 'p1', data: '"hello"', target: '*' })
  await until(() => said('app', 'popupMessage').length === 2 && said(callbackName, 'openerMessage').length === 1)
  assert.deepEqual(said('app', 'popupMessage'), [
    { id: 'p1', data: '{"code":"1"}', origin: 'https://app.example' },
    { id: 'p1', data: '"own origin"', origin: 'https://app.example' },
  ], 'a message for another origin is dropped, as a browser drops it')
  assert.deepEqual(said(callbackName, 'openerMessage'), [{ data: '"hello"', origin: 'https://app.example' }])
  assert.equal(app.toasts.get().length, 0, 'one origin needs no question')

  report(callback, 'closeSelf', {})
  await until(() => callback.disposed)
  await until(() => said('app', 'popupState').some(state => state.id === 'p1' && state.closed === true))

  // another origin: DSH may open the tab before the runtime reports the handle
  client.env.openHandlers.get(app.lease)('https://login.example/authorize')
  const login = await opened('https://login.example/authorize')
  report(app, 'popup', { id: 'p2', url: 'https://login.example/authorize' })
  const loginName = who(login.element)
  await until(() => said(loginName, 'openerState').some(state => state.install === true))
  assert.deepEqual(said(loginName, 'openerState').find(state => state.install), { install: true, url: 'https://app.example/' })
  const listed = plain(await client.api.runCommand({ op: 'tabs', sessionId: 's1', args: { action: 'list' }, policy: POLICY }))
  assert.deepEqual(listed.tabs.map(tab => tab.openedBy), [undefined, app.handle])

  report(login, 'openerPost', { data: '{"token":"t1"}', target: 'https://app.example' })
  report(login, 'openerPost', { data: '{"token":"t2"}', target: '*' })
  await until(() => app.toasts.get().length === 1)
  const ask = app.toasts.get()[0]
  assert.match(ask.text, /login\.example and app\.example want to exchange messages/)
  assert.equal(ask.action.label, 'Allow')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(said('app', 'popupMessage').length, 2, 'messages between origins wait for the user')

  ask.action.run()
  await until(() => said('app', 'popupMessage').length === 4)
  assert.deepEqual(said('app', 'popupMessage').slice(2), [
    { id: 'p2', data: '{"token":"t1"}', origin: 'https://login.example' },
    { id: 'p2', data: '{"token":"t2"}', origin: 'https://login.example' },
  ])
  assert.equal(app.toasts.get().length, 0)
  report(app, 'popupPost', { id: 'p2', data: '"next"', target: 'https://login.example' })
  await until(() => said(loginName, 'openerMessage').length === 1)
  assert.deepEqual(said(loginName, 'openerMessage'), [{ data: '"next"', origin: 'https://app.example' }], 'the pair stays allowed in the chat')

  report(app, 'popupGo', { id: 'p2', url: 'https://app.example/elsewhere' })
  report(login, 'openerGo', { url: 'https://login.example/phish' })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(login.state.url, 'https://login.example/authorize', 'the opener cannot send a popup of another origin away')
  assert.equal(app.state.url, 'https://app.example/', 'a popup of another origin cannot send the opener away')
  login.closeTab()
  await until(() => login.disposed)

  // a blank popup gets its tab when the page sends it somewhere, and may bring the opener to its next page
  report(app, 'popup', { id: 'p3', url: 'about:blank' })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(session.tabs.size, 1, 'nothing to show yet')
  report(app, 'popupGo', { id: 'p3', url: 'https://app.example/callback?code=3' })
  const blank = await opened('https://app.example/callback?code=3')
  await until(() => said('app', 'popupState').some(state => state.id === 'p3' && state.url === 'https://app.example/callback?code=3'))
  report(blank, 'openerGo', { url: 'https://app.example/done' })
  await until(() => app.state.url === 'https://app.example/done' && !app.state.loading)

  app.closeTab()
  await until(() => app.disposed)
  await until(() => said(who(blank.element), 'openerState').some(state => state.closed === true))
})

test('a failed load shows the Chromium reason and the agent gets NAVIGATION_FAILED', async () => {
  const client = loadClient()
  const { session } = await openTab(client, 'https://example.com/')
  client.env.loadFailures['https://down.example/'] = { code: -105, description: 'ERR_NAME_NOT_RESOLVED' }
  await assert.rejects(
    client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://down.example/' }, policy: POLICY, timeoutMs: 5000 }),
    error => error.code === 'NAVIGATION_FAILED' && /did not resolve \(-105\)/.test(error.message),
  )
  const tab = session.activeTab()
  assert.equal(tab.state.error.code, -105)
})

test('the agent opens a new tab through the sidebar when the chat has none', async () => {
  const client = loadClient()
  const { api, env } = client
  env.execute = scriptedPage({})
  const sidebar = createSidebar(client)
  api.manager.ctx = { sidebarRight: sidebar.sidebar }
  const value = plain(await api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://example.com/docs', waitUntil: 'load' }, policy: POLICY, timeoutMs: 5000 }))
  assert.equal(value.url, 'https://example.com/docs')
  assert.equal(value.newTab, true)
  assert.equal(sidebar.sidebar.opened[0].kind, 'browser')
  assert.equal(sidebar.sidebar.opened[0].options.params.url, 'https://example.com/docs')
})

test('a history step waits for its own navigation, not the late load of the page it leaves', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/a')
  await client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://example.com/b', waitUntil: 'load' }, policy: POLICY, timeoutMs: 5000 })
  await until(() => tab.state.url === 'https://example.com/b' && tab.state.canGoBack)
  const webview = client.env.webviews.at(-1)
  const goBack = webview.goBack.bind(webview)
  webview.goBack = () => {
    queueMicrotask(() => webview.fire('did-stop-loading'))
    goBack()
  }
  const value = plain(await client.api.runCommand({ op: 'history', sessionId: 's1', args: { direction: 'back' }, policy: POLICY, timeoutMs: 5000 }))
  assert.deepEqual([value.url, value.title, value.moved], ['https://example.com/a', 'Title of /a', true])
})

test('history consults the webview when toolbar state is stale and reports a failed step', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/a')
  const run = (op, args) => client.api.runCommand({ op, args, sessionId: 's1', policy: POLICY, timeoutMs: 5000 })
  await run('open', { url: 'https://example.com/b', waitUntil: 'load' })
  assert.equal((await run('history', { direction: 'back' })).moved, true)
  tab.store.patch({ canGoForward: false })
  const forward = await run('history', { direction: 'forward' })
  assert.deepEqual([forward.moved, forward.title], [true, 'Title of /b'])
  tab.store.patch({ canGoForward: true })
  assert.equal((await run('history', { direction: 'forward' })).moved, false)
  tab.element.goBack = () => { throw Error('webview detached') }
  assert.equal((await run('history', { direction: 'back' })).moved, false)
  assert.equal(tab.state.loading, false)
})

test('a page outside the site policy is inert for the agent but listed without its address', async () => {
  const client = loadClient()
  await openTab(client, 'https://bank.example/')
  const policy = { allowedHosts: ['*'], blockedHosts: ['bank.example'] }
  await assert.rejects(client.api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy }), error => error.code === 'POLICY_DENIED')
  const list = plain(await client.api.runCommand({ op: 'tabs', sessionId: 's1', args: { action: 'list' }, policy }))
  assert.deepEqual(list.tabs.map(tab => [tab.tabId, tab.url]), [['t1', '']])
  await assert.rejects(client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://bank.example/x' }, policy }), error => error.code === 'POLICY_DENIED')
})

/* ---------------- the proxy of the tabs ---------------- */

const hostJson = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

/** Webviews that log their loads into `calls`, next to the proxy calls of the patch. */
const loggingWebviews = calls => (env) => {
  const view = new FakeWebview(env)
  const load = view.loadURL.bind(view)
  view.loadURL = (url) => {
    calls.push(['load', url])
    return load(url)
  }
  for (const name of ['goBack', 'goForward', 'reload']) {
    const step = view[name].bind(view)
    view[name] = () => {
      calls.push([name])
      step()
    }
  }
  return view
}

/** The window has heard the host: an epoch, and its settings with these proxy fields. */
function heardHost(client, proxy) {
  client.api.transport.epoch = 1
  client.api.transport.settingsKnown = true
  client.api.applySettings({ proxyRevision: 'rev-1', ...proxy })
}

/** Open a tab from the sidebar without waiting for its page. */
function startTab(client, url) {
  const { api, env } = client
  env.execute = scriptedPage({ dialog: () => ({ recent: [] }) })
  const sidebar = createSidebar(client)
  api.manager.ctx = { sidebarRight: sidebar.sidebar }
  sidebar.sidebar.openTab('browser', { params: { url } })
  return { tab: [...api.manager.session('s1').tabs.values()].at(-1), sidebar }
}

const renderTab = (client, sidebar, id = 'dock-1') => textOf(client.react.render(client.react.React.createElement(client.api.BrowserBody, {
  sessionId: 's1',
  browserSession: client.api.manager.session('s1'),
  useTabInfo: () => ({ tab: sidebar.mounted.get(id).dock }),
  useStore: selector => selector(sidebar.persisted),
})))

const HTTP_PLAN = { revision: 'rev-1', mode: 'fixed', bypass: ['example.org'], server: 'http://proxy.test:3128', rules: 'http://proxy.test:3128', username: 'office', password: 'secret' }

test('a tab loads its first page only after the patch put the proxy of the settings on its session, asking the host once per revision', async () => {
  const calls = []
  const asked = []
  const client = loadClient({
    createWebview: loggingWebviews(calls),
    frameProxy: async (lease, plan) => { calls.push(['proxy', lease, plan]); return { applied: true } },
    patchLevel: 3,
    fetch: async (url, init) => {
      if (!String(url).endsWith('/proxy')) return hostJson({})
      asked.push(JSON.parse(init.body))
      return hostJson(HTTP_PLAN)
    },
  })
  heardHost(client, { proxyMode: 'server', proxyServer: 'http://proxy.test:3128', proxyLogin: true })
  const { tab } = await openTab(client, 'https://example.com/')
  assert.deepEqual(plain(calls), [
    ['proxy', 'lease-1', { mode: 'fixed', rules: 'http://proxy.test:3128', bypass: ['example.org'], username: 'office', password: 'secret' }],
    ['load', 'https://example.com/'],
  ])
  assert.deepEqual(asked, [{ clientId: client.api.transport.clientId, epoch: 1, key: 'dsh-better-browser:chat:s1:g1' }], 'the plan of the tab\'s cookie jar')
  await tab.navigate('https://example.com/next')
  assert.equal(calls.filter(call => call[0] === 'proxy').length, 1, 'the same settings go to the session once')
  const opened = plain(await client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://example.com/two', newTab: true }, policy: POLICY, timeoutMs: 5000 }))
  assert.equal(opened.newTab, true)
  assert.deepEqual(plain(calls.slice(-2)), [['proxy', 'lease-2', plain(calls[0][2])], ['load', 'https://example.com/two']], 'every guest gets them, for its own sign-ins')
  assert.equal(asked.length, 1, 'one plan per revision')
})

test('a proxy that cannot be put in place blocks the session; the tab loads nothing, says why, and loads once a new revision works', async () => {
  const calls = []
  let answer = { revision: 'rev-1', server: 'http://proxy.test:3128', error: { code: 'PROXY_PASSWORD_MISSING', message: 'the proxy has a login but no password' } }
  const client = loadClient({
    createWebview: loggingWebviews(calls),
    frameProxy: async (lease, plan) => { calls.push(['proxy', lease, plan]); return { applied: true } },
    patchLevel: 3,
    fetch: async url => (String(url).endsWith('/proxy') ? hostJson(answer) : hostJson({})),
  })
  heardHost(client, { proxyMode: 'server', proxyServer: 'http://proxy.test:3128', proxyLogin: true })
  const { tab, sidebar } = startTab(client, 'https://example.com/')
  await until(() => tab.state.error !== undefined)
  assert.deepEqual(plain(tab.state.error), { code: 'PROXY_PASSWORD_MISSING', description: 'the proxy has a login but no password', url: 'https://example.com/' })
  assert.deepEqual(plain(calls), [['proxy', 'lease-1', { mode: 'blocked' }]], 'the session fails every request, and nothing loads')
  const screen = renderTab(client, sidebar)
  for (const text of [client.api.t('proxy.title'), client.api.t('proxy.error.PROXY_PASSWORD_MISSING'), client.api.t('proxy.openSettings')]) assert.ok(screen.includes(text), text)

  await assert.rejects(
    client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://example.com/other' }, policy: POLICY, timeoutMs: 5000 }),
    error => error.code === 'PROXY_BLOCKED' && /no password \(PROXY_PASSWORD_MISSING\); the tab opened nothing\. The user sets the proxy on the plugin's page in DSH; browser_proxy changes it for this chat only when the user asks for that$/.test(error.message),
  )
  assert.equal(calls.some(call => call[0] === 'load'), false)

  answer = { ...HTTP_PLAN, revision: 'rev-2' }
  client.api.applySettings({ proxyRevision: 'rev-2' })
  client.api.manager.syncProxy()
  await until(() => client.env.webviews[0].getURL() === 'https://example.com/other' && !tab.state.loading)
  assert.deepEqual(plain(calls.slice(-2)), [['proxy', 'lease-1', { mode: 'fixed', rules: 'http://proxy.test:3128', bypass: ['example.org'], username: 'office', password: 'secret' }], ['load', 'https://example.com/other']])
  assert.equal(tab.state.error, undefined)
})

test('a new revision reaches a loaded page: a blocked session keeps the page in sight with a notice, and the system proxy comes back', async () => {
  const calls = []
  let answer = HTTP_PLAN
  const client = loadClient({
    createWebview: loggingWebviews(calls),
    frameProxy: async (lease, plan) => { calls.push(['proxy', lease, plan]); return { applied: true } },
    patchLevel: 3,
    fetch: async url => (String(url).endsWith('/proxy') ? hostJson(answer) : hostJson({})),
  })
  heardHost(client, { proxyMode: 'server', proxyServer: 'http://proxy.test:3128', proxyLogin: true })
  const { tab } = await openTab(client, 'https://example.com/')
  answer = { revision: 'rev-2', server: 'socks5://proxy.test:1080', error: { code: 'PROXY_RELAY_FAILED', message: 'the local SOCKS5 relay could not start: listen EACCES' } }
  client.api.applySettings({ proxyRevision: 'rev-2', proxyServer: 'socks5://proxy.test:1080' })
  client.api.manager.syncProxy()
  await until(() => tab.toasts.get().length > 0)
  assert.deepEqual(plain(calls.at(-1)), ['proxy', 'lease-1', { mode: 'blocked' }])
  assert.match(tab.toasts.get()[0].text, /cannot be used, so this page goes nowhere past it: The plugin's local SOCKS5 relay did not start\./)
  assert.equal(tab.state.error, undefined, 'the page stays: its requests fail at the session')
  assert.equal(client.env.webviews[0].getURL(), 'https://example.com/')

  client.api.applySettings({ proxyMode: 'system', proxyServer: '', proxyLogin: false, proxyRevision: 'rev-3' })
  client.api.manager.syncProxy()
  await until(() => plain(calls.at(-1))[2]?.mode === 'system')
  assert.equal(calls.filter(call => call[0] === 'load').length, 1, 'nothing reloads by itself')
})

test('without the proxy channel the system proxy works as before, and any other mode loads nothing, not even a history step or a reload', async () => {
  const calls = []
  const client = loadClient({ createWebview: loggingWebviews(calls) })
  const { tab, sidebar } = await openTab(client, 'https://example.com/a')
  await tab.navigate('https://example.com/b')
  await until(() => tab.state.canGoBack && !tab.state.loading)
  heardHost(client, { proxyMode: 'direct' })
  client.api.manager.syncProxy()
  await until(() => tab.state.error !== undefined)
  assert.equal(tab.state.error.code, 'PROXY_NEEDS_PATCH', 'a page DSH cannot hold back is covered')
  assert.match(renderTab(client, sidebar), /needs the DSH patch of plugin 1\.10/)
  await assert.rejects(client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://example.com/c' }, policy: POLICY, timeoutMs: 5000 }), error => error.code === 'PROXY_BLOCKED' && /PROXY_NEEDS_PATCH/.test(error.message))
  await assert.rejects(client.api.runCommand({ op: 'history', sessionId: 's1', args: { direction: 'back' }, policy: POLICY, timeoutMs: 5000 }), error => error.code === 'PROXY_BLOCKED')
  await assert.rejects(client.api.runCommand({ op: 'reload', sessionId: 's1', args: {}, policy: POLICY, timeoutMs: 5000 }), error => error.code === 'PROXY_BLOCKED')
  tab.store.patch({ error: undefined })
  assert.equal(tab.goBack(), false)
  tab.store.patch({ error: undefined })
  tab.reload()
  assert.deepEqual(calls.filter(call => call[0] !== 'load'), [], 'the guest never took a step')
  assert.equal(tab.state.error.code, 'PROXY_NEEDS_PATCH')

  client.api.applySettings({ proxyMode: 'system', proxyRevision: 'rev-2' })
  client.api.manager.syncProxy()
  await until(() => !tab.state.error && !tab.state.loading && client.env.webviews[0].getURL() === 'https://example.com/c')
  assert.deepEqual(calls.map(call => call[1]), ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'], 'back to the system proxy, the address held back loads')
})

test('after a restart a tab waits for the host if the last proxy mode was not the system one, and loads at once if it was', async () => {
  const calls = []
  const client = loadClient({
    createWebview: loggingWebviews(calls),
    frameProxy: async (lease, plan) => { calls.push(['proxy', lease, plan]); return { applied: plan.mode !== 'system' } },
    patchLevel: 3,
    fetch: async url => (String(url).endsWith('/proxy') ? hostJson({ revision: 'rev-1', mode: 'fixed', bypass: [], server: 'socks5://127.0.0.1:9050', rules: 'socks5://127.0.0.1:9050' }) : hostJson({})),
  })
  client.api.rememberProxyMode('server')
  assert.deepEqual([...client.env.storage], [['dsh-better-browser.proxy-mode', 'server']])
  const { tab } = startTab(client, 'https://example.com/')
  await until(() => calls.length === 1)
  assert.deepEqual(plain(calls), [['proxy', 'lease-1', { mode: 'blocked' }]])
  assert.equal(tab.state.loading, true, 'it waits')
  assert.equal(tab.state.error, undefined)

  heardHost(client, { proxyMode: 'server', proxyServer: 'socks5://127.0.0.1:9050' })
  client.api.manager.syncProxy()
  await until(() => calls.some(call => call[0] === 'load'))
  assert.deepEqual(plain(calls.slice(1)), [['proxy', 'lease-1', { mode: 'fixed', rules: 'socks5://127.0.0.1:9050', bypass: [] }], ['load', 'https://example.com/']])

  client.api.rememberProxyMode('system')
  assert.equal(client.env.storage.size, 0)
  const fresh = []
  const restarted = loadClient({ createWebview: loggingWebviews(fresh), frameProxy: async (lease, plan) => { fresh.push(['proxy', lease, plan]); return { applied: false } }, patchLevel: 3 })
  await openTab(restarted, 'https://example.com/')
  assert.deepEqual(plain(fresh), [['proxy', 'lease-1', { mode: 'system' }], ['load', 'https://example.com/']], 'the system proxy needs no host')
})

test('the host\'s proxy plan reaches the patch only in the shape the patch takes', () => {
  const { api } = loadClient()
  const of = answer => plain(api.proxyPlanOf(answer))
  assert.deepEqual(of({ revision: 'r', mode: 'system' }), { plan: { mode: 'system' } })
  assert.deepEqual(of({ revision: 'r', mode: 'direct', extra: 1 }), { plan: { mode: 'direct' } })
  assert.deepEqual(of({ ...HTTP_PLAN, relay: true }), { plan: { mode: 'fixed', rules: 'http://proxy.test:3128', bypass: ['example.org'], username: 'office', password: 'secret' } })
  assert.deepEqual(of({ revision: 'r', mode: 'fixed', rules: 'socks5://127.0.0.1:40001', relay: true }), { plan: { mode: 'fixed', rules: 'socks5://127.0.0.1:40001', bypass: [] } })
  assert.deepEqual(of({ revision: 'r', error: { code: 'PROXY_RELAY_FAILED', message: 'no port' } }), { retry: true, problem: { code: 'PROXY_RELAY_FAILED', description: 'no port' } })
  assert.equal(of({ revision: 'r', error: { code: 'PROXY_NOT_SET', message: 'empty' } }).retry, false)
  assert.equal(of({ mode: 'pac_script', rules: 'x' }).problem.code, 'PROXY_FAILED')
  assert.equal(of(null).problem.code, 'PROXY_FAILED')
  assert.ok(api.isProxyProblem('PROXY_WAITING') && api.isProxyProblem('NO_HOST') && !api.isProxyProblem(-130) && !api.isProxyProblem('NAVIGATION_FAILED'))
  assert.equal(api.proxyText({ code: 'PROXY_SOMETHING_NEW', description: 'what the host said' }), 'what the host said')
})

test('a page failing at the proxy names the proxy of the settings and the relay\'s last problem', () => {
  const { api } = loadClient()
  api.applySettings({ proxyMode: 'server', proxyServer: 'socks5://proxy.test:1080', proxyProblem: 'the SOCKS5 proxy proxy.test:1080 refused the login and password' })
  const text = api.describeLoadFailure(-130, 'ERR_PROXY_CONNECTION_FAILED', 'https://example.com/')
  assert.match(text, /the proxy could not be reached \(-130\) while opening https:\/\/example\.com\/; the tabs go through the proxy socks5:\/\/proxy\.test:1080; the plugin's relay reports: the SOCKS5 proxy proxy\.test:1080 refused the login and password\. The user checks it on the plugin's page in DSH$/)
  // what Electron 44 reports for an https site past an http proxy that did not take the login
  assert.match(api.describeLoadFailure(-111, '', 'https://example.com/'), /the proxy did not open a connection to the site \(an http\(s\) proxy also answers so when it does not take the login\) \(-111\) while opening https:\/\/example\.com\/; the tabs go through the proxy/)
  assert.doesNotMatch(api.describeLoadFailure(-105, 'ERR_NAME_NOT_RESOLVED', 'https://example.com/'), /proxy/)
  api.applySettings({ proxyMode: 'system' })
  assert.doesNotMatch(api.describeLoadFailure(-130, 'ERR_PROXY_CONNECTION_FAILED', 'https://example.com/'), /tabs go through/)
})

/* ---------------- a proxy the agent chose ---------------- */

const AGENT_PLAN = { revision: 'rev-1', choice: { mode: 'server', server: 'socks5://proxy.test:1080', login: true }, mode: 'fixed', bypass: [], server: 'socks5://proxy.test:1080', rules: 'socks5://127.0.0.1:40001', relay: true }

/** A host that gives the plan of each cookie jar from `plans` (the settings' system proxy otherwise) and logs what the window asked. */
const jarPlans = (plans, asked) => async (url, init) => {
  if (!String(url).endsWith('/proxy')) return hostJson({})
  const body = JSON.parse(init.body)
  asked.push(body)
  if (body.action) return hostJson({ forgotten: 1 })
  return hostJson(plans[body.key] ?? { revision: 'rev-1', mode: 'system' })
}

test('a tab whose cookie jar has the agent\'s proxy loads through it, says so above the page with the way back, and other jars keep the settings', async () => {
  const calls = []
  const asked = []
  const plans = { 'dsh-better-browser:chat:s1:g1': AGENT_PLAN }
  const client = loadClient({
    createWebview: loggingWebviews(calls),
    frameProxy: async (lease, plan) => { calls.push(['proxy', lease, plan]); return { applied: true } },
    patchLevel: 3,
    fetch: jarPlans(plans, asked),
  })
  heardHost(client, { proxyMode: 'system', proxyChoices: 1 })
  const { tab, sidebar } = await openTab(client, 'https://example.com/')
  assert.deepEqual(plain(calls.slice(0, 2)), [['proxy', 'lease-1', { mode: 'fixed', rules: 'socks5://127.0.0.1:40001', bypass: [] }], ['load', 'https://example.com/']], 'with a choice even the system mode asks the host')
  assert.deepEqual(plain(tab.state.proxyChoice), { mode: 'server', server: 'socks5://proxy.test:1080', login: true })
  const screen = renderTab(client, sidebar)
  assert.ok(screen.includes(client.api.t('proxy.agent.banner', { proxy: `socks5://proxy.test:1080 ${client.api.t('proxy.agent.login')}` })), screen)
  assert.ok(screen.includes(client.api.t('proxy.agent.restore')))

  const admin = plain(await client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://example.com/admin', profile: 'admin' }, policy: POLICY, timeoutMs: 5000 }))
  assert.deepEqual(plain(calls.slice(-2)).map(call => (call[0] === 'proxy' ? [call[0], call[2]] : call)), [['proxy', { mode: 'system' }], ['load', 'https://example.com/admin']])
  assert.equal(asked.at(-1).key, 'dsh-better-browser:chat:s1:p:admin:g1', 'a profile has a jar, and a plan, of its own')
  const list = plain(await client.api.runCommand({ op: 'tabs', sessionId: 's1', args: { action: 'list' }, policy: POLICY }))
  assert.deepEqual(list.tabs.map(item => [item.tabId, item.proxy ?? '']), [['t1', 'socks5://proxy.test:1080 with a login, chosen with browser_proxy'], [admin.tabId, '']])

  await tab.restoreProxy()
  assert.deepEqual(asked.at(-1), { clientId: client.api.transport.clientId, epoch: 1, action: 'forget', key: 'dsh-better-browser:chat:s1:g1' })
  delete plans['dsh-better-browser:chat:s1:g1']
  client.api.applySettings({ proxyRevision: 'rev-2', proxyChoices: 0 })
  client.api.manager.syncProxy()
  const lastOfTab = () => plain(calls.filter(call => call[0] === 'proxy' && call[1] === tab.lease).at(-1))
  await until(() => lastOfTab()?.[2].mode === 'system')
  assert.equal(tab.state.proxyChoice, undefined)
  assert.equal(renderTab(client, sidebar).includes(client.api.t('proxy.agent.restore')), false, 'the notice goes with the choice')
})

test('a proxy the agent chose that cannot be used blocks only its jar, and the errors say who chose it', async () => {
  const calls = []
  const asked = []
  const plans = { 'dsh-better-browser:chat:s1:g1': { revision: 'rev-1', choice: AGENT_PLAN.choice, server: 'socks5://proxy.test:1080', error: { code: 'PROXY_RELAY_FAILED', message: 'the local SOCKS5 relay could not start: listen EACCES' } } }
  const client = loadClient({
    createWebview: loggingWebviews(calls),
    frameProxy: async (lease, plan) => { calls.push(['proxy', lease, plan]); return { applied: true } },
    patchLevel: 3,
    fetch: jarPlans(plans, asked),
  })
  heardHost(client, { proxyMode: 'system', proxyChoices: 1 })
  const { tab, sidebar } = startTab(client, 'https://example.com/')
  await until(() => tab.state.error !== undefined)
  assert.deepEqual(plain(calls), [['proxy', 'lease-1', { mode: 'blocked' }]])
  const screen = renderTab(client, sidebar)
  assert.ok(screen.includes(client.api.t('proxy.agent.restore')), 'the screen offers the way back, not the settings')
  assert.equal(screen.includes(client.api.t('proxy.openSettings')), false)
  await assert.rejects(
    client.api.runCommand({ op: 'open', sessionId: 's1', args: { url: 'https://example.com/other' }, policy: POLICY, timeoutMs: 5000 }),
    error => error.code === 'PROXY_BLOCKED' && /could not start: listen EACCES \(PROXY_RELAY_FAILED\); the tab opened nothing\. This proxy was chosen with browser_proxy; browser_proxy reset puts the tabs back on the user's proxy$/.test(error.message),
  )
  tab.store.patch({ proxyChoice: AGENT_PLAN.choice })
  assert.match(client.api.describeLoadFailure(-130, '', 'https://example.com/', tab.state.proxyChoice), /\(-130\) while opening https:\/\/example\.com\/; the tabs of this cookie jar go through socks5:\/\/proxy\.test:1080 with a login, chosen with browser_proxy \(browser_proxy status shows the last problem of its relay; reset goes back to the user's proxy\)$/)
  client.api.applySettings({ agentProxy: 'never' })
  assert.match(client.api.proxyBlockedError({ code: 'PROXY_NOT_SET', description: 'no proxy' }).message, /the browser tools cannot change it \(setting agentProxy: never\)$/)
})

test('after a restart a tab waits for the host while some jar had the agent\'s proxy', async () => {
  const { api } = loadClient()
  assert.equal(api.proxyModeOf({ proxyMode: 'system', proxyChoices: 2 }), 'agent')
  assert.equal(api.proxyModeOf({ proxyMode: 'direct', proxyChoices: 0 }), 'direct')
  api.rememberProxyMode('agent')
  assert.equal(api.rememberedProxyMode(), 'agent')
  const target = plain(await api.proxyTarget('dsh-better-browser:chat:s1:g1'))
  assert.equal(target.problem.code, 'PROXY_WAITING', 'the system proxy may not be the jar\'s, so nothing loads yet')
  api.rememberProxyMode('system')
  assert.deepEqual(plain(await api.proxyTarget('dsh-better-browser:chat:s1:g1')), { plan: { mode: 'system' } })
})

test('the proxy command names the cookie jar of a tab, a profile or the chat, and waits for the new proxy on its tabs', async () => {
  const calls = []
  const asked = []
  const client = loadClient({
    createWebview: loggingWebviews(calls),
    frameProxy: async (lease, plan) => { calls.push(['proxy', lease, plan]); return { applied: true } },
    patchLevel: 3,
    fetch: jarPlans({}, asked),
  })
  heardHost(client, { proxyMode: 'system', proxyChoices: 0 })
  const run = args => client.api.runCommand({ op: 'proxy', sessionId: 's1', args, policy: POLICY, timeoutMs: 5000 }).then(plain)
  assert.deepEqual(await run({ action: 'jar' }), { key: 'dsh-better-browser:chat:s1:g1', scope: 'chat', tabs: [], others: 0, channel: true }, 'no tab yet: the chat\'s own jar')
  assert.deepEqual(await run({ action: 'jar', profile: 'Admin' }), { key: 'dsh-better-browser:chat:s1:p:admin:g1', scope: 'chat', profile: 'admin', tabs: [], others: 0, channel: true })
  await assert.rejects(run({ action: 'jar', tabId: 't9' }), error => error.code === 'NO_TAB')
  assert.deepEqual(await run({ action: 'wait', key: 'dsh-better-browser:chat:s1:g1', revision: 'rev-1' }), { pending: true }, 'no tab to put it on yet')

  const { tab } = await openTab(client, 'https://example.com/')
  assert.deepEqual(await run({ action: 'jar' }), { key: 'dsh-better-browser:chat:s1:g1', tabId: 't1', scope: 'chat', tabs: ['t1'], others: 0, channel: true })
  client.api.manager.session('s2')
  const wait = run({ action: 'wait', tabId: 't1', key: 'dsh-better-browser:chat:s1:g1', revision: 'rev-2' })
  await new Promise(resolve => setTimeout(resolve, 20))
  client.api.applySettings({ proxyRevision: 'rev-2', proxyChoices: 1 })
  assert.deepEqual(await wait, { applied: true }, 'it waits for the revision of the change')
  assert.equal(asked.at(-1).key, 'dsh-better-browser:chat:s1:g1')
  assert.deepEqual(await run({ action: 'wait', tabId: 't1', key: 'dsh-better-browser:chat:s1:g0', revision: 'rev-2' }), { moved: true }, 'the tab moved to another jar meanwhile')

  client.api.manager.session('s1').reset()
  await until(() => tab.storageKeyInUse === 'dsh-better-browser:chat:s1:g2' && tab.ready && !tab.state.loading)
  assert.equal((await run({ action: 'jar' })).key, 'dsh-better-browser:chat:s1:g2', 'a new session is a new jar, which starts with the settings')

  client.api.applySettings({ cookieScope: 'tab' })
  const fresh = loadClient({ patchLevel: 3 })
  fresh.api.applySettings({ cookieScope: 'tab' })
  await assert.rejects(fresh.api.runCommand({ op: 'proxy', sessionId: 's1', args: { action: 'jar' }, policy: POLICY, timeoutMs: 5000 }), error => error.code === 'NO_TAB' && /open one with browser_tabs new first/.test(error.message))
  await assert.rejects(run({ action: 'drop' }), error => error.code === 'INVALID_ARGS')
})

test('the plugin\'s page counts the jars on the agent\'s proxy and puts every one back', async () => {
  const asked = []
  const client = loadClient({ fetch: jarPlans({}, asked) })
  heardHost(client, { proxyMode: 'system', proxyChoices: 2 })
  assert.equal(client.api.SETTING_DEFAULTS.agentProxy, 'ask')
  assert.equal(client.api.FULL_ACCESS_VALUES.agentProxy, 'allow')
  assert.ok(client.api.SETTING_GROUPS.find(group => group.id === 'proxy').fields.includes('agentProxy'))
  const text = textOf(client.react.render(client.react.React.createElement(client.api.ProxyStatus, { state: { config: {} }, draft: {} })))
  assert.ok(text.includes(client.api.t('settings.proxy.choices', { count: 2 })), text)
  assert.ok(text.includes(client.api.t('settings.proxy.restoreAll')))
  await client.api.forgetProxyChoice()
  assert.deepEqual(asked.at(-1), { clientId: client.api.transport.clientId, epoch: 1, action: 'forget-all' })
})

/* ---------------- commands against a scripted page ---------------- */

const SAVE = { x: 100, y: 50, box: { x: 80, y: 40, width: 40, height: 20 }, inViewport: true, visible: true, meta: { role: 'button', name: 'Save', tag: 'button' }, description: 'button "Save"', viewport: { width: 1280, height: 800 } }

test('a click falls back to DOM events when the tab is not on screen', async () => {
  const client = loadClient()
  const calls = []
  await openTab(client, 'https://example.com/', {
    mountedSession: 'other',
    page: {
      prepare: (args) => { calls.push(['prepare', args]); return SAVE },
      syntheticClick: (args) => { calls.push(['syntheticClick', args]); return {} },
    },
  })
  const value = plain(await client.api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4', button: 'left', clickCount: 1, modifiers: [] }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.equal(value.method, 'synthetic')
  assert.equal(value.description, 'button "Save"')
  assert.deepEqual(calls.map(call => call[0]), ['prepare', 'syntheticClick'])
  assert.equal(calls[1][1].x, 100)
})

test('a click on screen uses real input and confirms delivery with the probe', async () => {
  const client = loadClient()
  await openTab(client, 'https://example.com/', {
    presented: true,
    page: { prepare: () => SAVE, probeArm: () => true, probeRead: () => ({ down: true, up: true, click: true, key: false }) },
  })
  const value = plain(await client.api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4', clickCount: 2 }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.equal(value.method, 'native')
  const inputs = client.env.webviews[0].inputs.map(event => `${event.type}:${event.clickCount ?? ''}`)
  assert.deepEqual(inputs, ['mouseMove:', 'mouseDown:1', 'mouseUp:1', 'mouseDown:2', 'mouseUp:2'])
})

test('undelivered real input is retried as DOM events', async () => {
  const client = loadClient()
  const calls = []
  await openTab(client, 'https://example.com/', {
    presented: true,
    page: { prepare: () => SAVE, probeArm: () => true, probeRead: () => ({ down: false, up: false, click: false, key: false }), syntheticClick: () => { calls.push('synthetic'); return {} } },
  })
  const value = plain(await client.api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.equal(value.method, 'synthetic-retry')
  assert.deepEqual(calls, ['synthetic'])
})

test('a click on a frame from another site is never repeated as DOM events', async () => {
  const CAPTCHA = { ...SAVE, meta: { role: 'presentation', name: 'reCAPTCHA', tag: 'iframe' }, description: 'presentation "reCAPTCHA"', foreignFrame: 'www.google.com' }
  const synthetic = []
  let probe = { down: false, up: false, click: false, key: false, foreignFrame: true }
  const client = loadClient()
  const { sidebar } = await openTab(client, 'https://example.com/', {
    presented: true,
    page: { pointInfo: () => CAPTCHA, probeArm: () => true, probeRead: () => probe, syntheticClick: () => { synthetic.push('click'); return {} } },
  })
  const clickXY = () => client.api.runCommand({ op: 'clickXY', sessionId: 's1', args: { x: 100, y: 50 }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  await assert.rejects(clickXY(), (error) => {
    assert.equal(error.code, 'FRAME_UNREACHABLE')
    assert.match(error.message, /presentation "reCAPTCHA" is inside a frame from www\.google\.com.*browser_request_user_action/)
    return true
  })
  probe = { down: false, up: false, click: false, key: false, foreignFrame: false }
  assert.equal(plain(await clickXY()).method, 'native-unverified')
  client.env.hit = null
  sidebar.sidebar.mounted.getSnapshot = () => 'other'
  await assert.rejects(clickXY(), error => error.code === 'FRAME_UNREACHABLE')
  assert.deepEqual(synthetic, [])
})

const CAPTCHA = { ...SAVE, meta: { role: 'presentation', name: 'reCAPTCHA', tag: 'iframe' }, description: 'presentation "reCAPTCHA"', foreignFrame: 'www.google.com' }
const NO_DOM_EVENTS = () => { throw new Error('a frame of another site must not get DOM events') }

test('with the frame input patch, a click on a frame of another site goes through DevTools input', async () => {
  const sent = []
  const probes = []
  const client = loadClient({ frameInput: async (lease, commands) => { sent.push({ lease, commands }); return true } })
  const { sidebar } = await openTab(client, 'https://example.com/', {
    presented: true,
    page: { pointInfo: () => CAPTCHA, probeArm: () => { probes.push('arm'); return true }, probeRead: () => null, syntheticClick: NO_DOM_EVENTS },
  })
  const clickXY = args => client.api.runCommand({ op: 'clickXY', sessionId: 's1', args: { x: 100, y: 50, ...args }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  const value = plain(await clickXY({ clickCount: 2, modifiers: ['Shift'] }))
  assert.equal(value.method, 'devtools')
  assert.equal(value.foreignFrame, 'www.google.com', 'the result names the frame, which cannot confirm the click')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].lease, 'lease-1')
  assert.deepEqual(plain(sent[0].commands).map(command => `${command.method}:${command.params.type}:${command.params.clickCount ?? ''}`), [
    'Input.dispatchMouseEvent:mouseMoved:',
    'Input.dispatchMouseEvent:mousePressed:1',
    'Input.dispatchMouseEvent:mouseReleased:1',
    'Input.dispatchMouseEvent:mousePressed:2',
    'Input.dispatchMouseEvent:mouseReleased:2',
  ])
  assert.deepEqual(plain(sent[0].commands[1].params), { type: 'mousePressed', x: 100, y: 50, button: 'left', buttons: 1, clickCount: 1, modifiers: 8 })
  assert.deepEqual(client.env.webviews[0].inputs, [], 'Electron input is not tried first')
  assert.deepEqual(probes, [])

  client.env.hit = null
  sidebar.sidebar.mounted.getSnapshot = () => 'other'
  assert.equal(plain(await clickXY()).method, 'devtools')
  assert.equal(sent.length, 2, 'the patch clicks even while DSH is in the background')
})

test('with the frame input patch, a click goes through DevTools input without trying Electron input', async () => {
  const sent = []
  const client = loadClient({ frameInput: async (_lease, commands) => { sent.push(commands) } })
  await openTab(client, 'https://example.com/', {
    presented: true,
    page: { prepare: () => SAVE, probeArm: NO_DOM_EVENTS, probeRead: NO_DOM_EVENTS, syntheticClick: NO_DOM_EVENTS },
  })
  const value = plain(await client.api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.equal(value.method, 'devtools')
  assert.equal(value.foreignFrame, undefined)
  assert.equal(sent.length, 1)
  assert.deepEqual(client.env.webviews[0].inputs, [], 'Electron input is not tried when the patch is present')
})

test('keys for a focused frame of another site go through DevTools input while DSH focus is in the tab', async () => {
  const sent = []
  let refuse = false
  const client = loadClient({
    frameInput: async (_lease, commands) => {
      if (refuse) throw new Error("Error invoking remote method 'dsh-desktop:browser-input': Error: desktop browser: keyboard focus is not in this browser tab")
      sent.push(commands)
    },
  })
  await openTab(client, 'https://example.com/', {
    presented: true,
    page: { active: () => ({ meta: CAPTCHA.meta, description: CAPTCHA.description, box: CAPTCHA.box, viewport: CAPTCHA.viewport, foreignFrame: CAPTCHA.foreignFrame }), syntheticKey: NO_DOM_EVENTS },
  })
  const press = key => client.api.runCommand({ op: 'press', sessionId: 's1', args: { key }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  assert.equal(plain(await press('Control+A')).method, 'devtools')
  assert.deepEqual(plain(sent[0]), [
    { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 } },
    { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 } },
  ])
  await press('Enter')
  assert.deepEqual(plain(sent[1][0].params), { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r', unmodifiedText: '\r' })
  await press('Shift+Tab')
  assert.deepEqual(plain(sent[2][0].params), { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 })
  assert.deepEqual(client.env.webviews[0].inputs, [])
  refuse = true
  await assert.rejects(press('x'), (error) => {
    assert.equal(error.code, 'FOCUS_ELSEWHERE')
    assert.match(error.message, /outside this browser tab.*click the field/)
    return true
  })
})

test('with the patch, keys reach the page in the background, but only while the page holds focus', async () => {
  const sent = []
  const synthetic = []
  const client = loadClient({ frameInput: async (_lease, commands) => { sent.push(commands) } })
  const { tab } = await openTab(client, 'https://example.com/', {
    page: { active: () => ({ description: 'the focused field', viewport: SAVE.viewport }), syntheticKey: () => { synthetic.push('key'); return {} } },
  })
  const press = () => client.api.runCommand({ op: 'press', sessionId: 's1', args: { key: 'Enter' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  // DSH sits behind another window, but the page holds the focus: DevTools delivers the key.
  client.env.document.visibilityState = 'hidden'
  client.env.document.activeElement = tab.element
  assert.equal(plain(await press()).method, 'devtools')
  assert.equal(sent.length, 1)
  assert.deepEqual(client.env.webviews[0].inputs, [], 'no Electron input while DSH is in the background')
  // The DSH chat holds the focus instead: keys are not sent into the page through DevTools.
  client.env.document.activeElement = null
  assert.equal(plain(await press()).method, 'synthetic')
  assert.equal(sent.length, 1, 'no more DevTools keys once the page lost focus')
  assert.deepEqual(synthetic, ['key'])
})

test('typing into a frame of another site asks first, needs a focused field there and goes through DevTools input', async () => {
  const CARD = { ...SAVE, meta: { role: 'presentation', name: 'Secure card field', tag: 'iframe' }, description: 'presentation "Secure card field"', foreignFrame: 'js.stripe.com' }
  const sent = []
  let focused = false
  const client = loadClient({ frameInput: async (_lease, commands) => { sent.push(...commands) } })
  await openTab(client, 'https://shop.example/', {
    presented: true,
    page: { prepare: () => CARD, focusIn: () => ({ focused }), readValue: NO_DOM_EVENTS, setText: NO_DOM_EVENTS, syntheticKey: NO_DOM_EVENTS },
  })
  const type = extra => client.api.runCommand({ op: 'type', sessionId: 's1', args: { ref: 'e7', text: 'hello', submit: true, ...extra }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  const ask = plain(await type())
  assert.match(ask.needsApproval.reason, /enter text into a frame from js\.stripe\.com.*login or payment form/)
  const approved = ask.needsApproval.token
  await assert.rejects(type({ approved }), (error) => {
    assert.equal(error.code, 'FOCUS_REQUIRED')
    assert.match(error.message, /click the field with browser_mouse_click_xy first/)
    return true
  })
  assert.deepEqual(sent, [])
  focused = true
  const value = plain(await type({ approved }))
  assert.equal(value.method, 'devtools')
  assert.equal(value.submitted, true)
  assert.equal('verified' in value, false)
  const steps = sent.map(command => command.method === 'Input.insertText' ? `text:${command.params.text}` : `${command.params.type}:${command.params.key}`)
  assert.deepEqual(steps, ['rawKeyDown:a', 'keyUp:a', 'text:hello', 'keyDown:Enter', 'keyUp:Enter'])
  assert.equal(sent[0].params.modifiers, 2, 'Control+A selects the old value')

  sent.length = 0
  await type({ approved, text: '', submit: false })
  assert.deepEqual(sent.map(command => `${command.params.type}:${command.params.key}`), ['rawKeyDown:a', 'keyUp:a', 'rawKeyDown:Backspace', 'keyUp:Backspace'])
  sent.length = 0
  await client.api.runCommand({ op: 'type', sessionId: 's1', args: { ref: 'e7', text: 'ab', slowly: true, append: true }, policy: POLICY, guard: { ...GUARD, actions: 'never' }, timeoutMs: 5000 })
  assert.deepEqual(sent.map(command => `${command.params.type}:${command.params.key}`), ['keyDown:a', 'keyUp:a', 'keyDown:b', 'keyUp:b'])
})

test('without the frame input patch, typing into a frame of another site is handed to the user', async () => {
  const client = loadClient()
  await openTab(client, 'https://shop.example/', { presented: true, page: { prepare: () => CAPTCHA, focusIn: () => ({ focused: true }) } })
  await assert.rejects(client.api.runCommand({ op: 'type', sessionId: 's1', args: { ref: 'e7', text: 'hello' }, policy: POLICY, guard: { ...GUARD, actions: 'never' }, timeoutMs: 5000 }), (error) => {
    assert.equal(error.code, 'FRAME_UNREACHABLE')
    assert.match(error.message, /only with the frame input patch.*browser_request_user_action/)
    return true
  })
})

test('DevTools key events carry the DOM key, code and virtual key Chromium expects', () => {
  const { api } = loadClient()
  const down = (key, modifiers = []) => plain(api.devtoolsKeyCommands(key, modifiers)[0].params)
  assert.deepEqual(down('ArrowDown'), { type: 'rawKeyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 0 })
  assert.deepEqual(down('F5'), { type: 'rawKeyDown', key: 'F5', code: 'F5', windowsVirtualKeyCode: 116, modifiers: 0 })
  assert.deepEqual(down('7'), { type: 'keyDown', key: '7', code: 'Digit7', windowsVirtualKeyCode: 55, modifiers: 0, text: '7', unmodifiedText: '7' })
  assert.deepEqual(down('A', ['shift']), { type: 'keyDown', key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 8, text: 'A', unmodifiedText: 'A' })
  assert.deepEqual(down(' '), { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, modifiers: 0, text: ' ', unmodifiedText: ' ' })
  assert.deepEqual(down('ж'), { type: 'keyDown', key: 'ж', code: '', windowsVirtualKeyCode: 0, modifiers: 0, text: 'ж', unmodifiedText: 'ж' })
  assert.deepEqual(down('Escape', ['alt', 'control', 'meta', 'shift']), { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, modifiers: 15 })
})

test('covered, disabled and file-input targets are refused with a next step', async () => {
  const client = loadClient()
  let answer = SAVE
  await openTab(client, 'https://example.com/', { mountedSession: 'other', page: { prepare: () => answer, syntheticClick: () => ({}) } })
  const click = args => client.api.runCommand({ op: 'click', sessionId: 's1', args, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  answer = { ...SAVE, obscuredBy: 'div.cookie-banner' }
  await assert.rejects(click({ ref: 'e4' }), error => error.code === 'OBSCURED' && /cookie-banner/.test(error.message))
  answer = { ...SAVE, meta: { ...SAVE.meta, disabled: true } }
  await assert.rejects(click({ ref: 'e4' }), error => error.code === 'DISABLED')
  answer = { ...SAVE, meta: { tag: 'input', type: 'file' }, description: 'file input' }
  await assert.rejects(click({ ref: 'e4' }), error => error.code === 'USE_FILE_UPLOAD')
})

test('a risky click returns an approval request and runs with the matching token', async () => {
  const client = loadClient()
  const clicks = []
  await openTab(client, 'https://github.example/repo/settings', {
    mountedSession: 'other',
    page: { prepare: () => ({ ...SAVE, meta: { role: 'button', name: 'Delete this repository' }, description: 'button "Delete this repository"' }), syntheticClick: () => { clicks.push(1); return {} } },
  })
  const command = approved => ({ op: 'click', sessionId: 's1', args: { ref: 'e9', ...(approved ? { approved } : {}) }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  const ask = plain(await client.api.runCommand(command()))
  assert.match(ask.needsApproval.reason, /Delete this repository/)
  assert.equal(clicks.length, 0)
  const done = plain(await client.api.runCommand(command(ask.needsApproval.token)))
  assert.equal(done.description, 'button "Delete this repository"')
  assert.equal(clicks.length, 1)
})

test('typing inserts text, verifies it, and falls back to setting the value', async () => {
  const client = loadClient()
  let value = ''
  const page = {
    prepare: () => ({ ...SAVE, meta: { role: 'textbox', name: 'Email', editable: true }, description: 'textbox "Email"' }),
    readValue: () => ({ value, description: 'textbox "Email"' }),
    focusTarget: () => ({ focused: true }),
    clearField: () => { value = ''; return {} },
    setText: (args) => { value = args.text; return { method: 'setter', verified: true } },
  }
  const { tab } = await openTab(client, 'https://example.com/', { mountedSession: 'other', page })
  const view = client.env.webviews[0]
  view.insertText = (text) => { value += text }
  const typed = plain(await client.api.runCommand({ op: 'type', sessionId: 's1', args: { ref: 'e2', text: 'a@b.c' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.deepEqual([typed.method, typed.verified, typed.length, typed.submitted], ['insertText', true, 5, false])
  view.insertText = () => {}
  const fallback = plain(await client.api.runCommand({ op: 'type', sessionId: 's1', args: { ref: 'e2', text: 'x@y.z' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.equal(fallback.verified, true)
  assert.equal(value, 'x@y.z')
  assert.equal(tab.state.activity, undefined)
})

test('password fields follow passwordFields: ask needs approval, never refuses', async () => {
  const client = loadClient()
  await openTab(client, 'https://example.com/login', {
    mountedSession: 'other',
    page: { prepare: () => ({ ...SAVE, meta: { role: 'textbox', name: 'Password', editable: true, password: true }, description: 'textbox "Password"' }) },
  })
  const type = guard => client.api.runCommand({ op: 'type', sessionId: 's1', args: { ref: 'e3', text: 'secret' }, policy: POLICY, guard, timeoutMs: 5000 })
  const ask = plain(await type(GUARD))
  assert.match(ask.needsApproval.reason, /password field/)
  assert.ok(ask.needsApproval.token)
  const never = plain(await type({ ...GUARD, passwords: 'never' }))
  assert.equal(never.needsApproval.refused, true)
})

test('wait polls the page until the condition holds, or reports what is unmet', async () => {
  const client = loadClient()
  let checks = 0
  await openTab(client, 'https://example.com/', {
    page: { check: (condition) => { checks += 1; return { satisfied: checks >= 3, results: { text: checks >= 3 } } } },
  })
  const value = plain(await client.api.runCommand({ op: 'wait', sessionId: 's1', args: { text: 'Done', timeoutMs: 5000 }, policy: POLICY, timeoutMs: 10_000 }))
  assert.equal(value.results.text, true)
  assert.equal(checks, 3)
  checks = -1000
  await assert.rejects(
    client.api.runCommand({ op: 'wait', sessionId: 's1', args: { text: 'Never', timeoutMs: 300 }, policy: POLICY, timeoutMs: 10_000 }),
    error => error.code === 'TIMEOUT' && /unmet: text/.test(error.message),
  )
})

test('console messages are collected from the guest, filtered and cleared', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/')
  const view = client.env.webviews[0]
  view.fire('console-message', { level: 3, message: 'TypeError: x is undefined', sourceId: 'https://example.com/app.js', line: 12 })
  view.fire('console-message', { level: 1, message: 'ready' })
  view.fire('console-message', { level: 1, message: 'ready' })
  view.fire('console-message', { level: 1, message: `__dshbb:${tab.nonce}:dialog:${JSON.stringify({ type: 'confirm', message: 'Leave?', accepted: true })}` })
  view.fire('console-message', { level: 1, message: '__dshbb:forged:key:{"action":"pick"}' })
  const errors = plain(await client.api.runCommand({ op: 'console', sessionId: 's1', args: { level: 'error' }, policy: POLICY }))
  assert.equal(errors.total, 1)
  assert.equal(errors.entries[0].line, 12)
  const all = plain(await client.api.runCommand({ op: 'console', sessionId: 's1', args: { level: 'all', clear: true }, policy: POLICY }))
  assert.equal(all.total, 2)
  assert.equal(all.entries[1].count, 2)
  assert.equal(tab.console.length, 0)
  assert.match(tab.toasts.get()[0].text, /Leave\?/)
  assert.equal(tab.state.mode, 'idle')
})

test('mock rules live in the tab, ask first, reach every new document and count the hits the page reports', async () => {
  const client = loadClient({ lang: 'ru' })
  const synced = []
  const { tab, sidebar } = await openTab(client, 'https://example.com/', { page: { mockSet: (args) => { synced.push(args.rules); return { count: args.rules.length } } } })
  const run = args => client.api.runCommand({ op: 'mock', sessionId: 's1', args, policy: POLICY })
  const users = { url: '/api/users', method: 'GET', status: 200, body: '[]', contentType: 'application/json', headers: [], times: 2 }
  const ask = plain(await run({ action: 'add', rule: users, scripts: { ask: true, hosts: [] } }))
  assert.match(ask.needsApproval.reason, /^replace responses of the page's requests on example\.com: GET \/api\/users → 200 application\/json \(2 bytes\): \[\]$/)
  assert.equal(ask.needsApproval.setting, 'evaluateHosts')
  assert.equal(tab.mocks.length, 0)
  const added = plain(await run({ action: 'add', rule: users, scripts: { ask: true, hosts: [] }, approved: ask.needsApproval.token }))
  assert.deepEqual(added.mock, { id: 'm1', summary: 'GET /api/users → 200 application/json (2 bytes)', hits: 0, left: 2 })
  assert.equal(synced[0][0].url, '/api/users')
  assert.equal(synced[0][0].left, 2)
  assert.equal(tab.state.mocks, 1)

  const view = client.env.webviews[0]
  view.fire('console-message', { level: 1, message: `__dshbb:${tab.nonce}:mock:${JSON.stringify({ id: 'm1' })}` })
  view.fire('console-message', { level: 1, message: `__dshbb:forged:mock:${JSON.stringify({ id: 'm1' })}` })
  assert.equal(tab.mocks[0].hits, 1)
  assert.equal(tab.mocks[0].left, 1)
  assert.equal(tab.state.mockHits, 1)

  const trusted = plain(await run({ action: 'add', rule: { url: '/track', block: true }, scripts: { ask: true, hosts: ['example.com'] } }))
  assert.equal(trusted.mock.summary, 'any method /track → blocked', 'a site from evaluateHosts adds rules without asking')

  const execute = client.env.execute
  client.env.execute = (code, target) => (code.includes('api.version ===') ? 0 : execute(code, target))
  await tab.ensureRuntime()
  client.env.execute = execute
  const install = view.executed.at(-1)
  assert.match(install, /"mocks":\[\{"id":"m1","url":"\/api\/users","method":"GET","status":200,"body":"\[\]","contentType":"application\/json","headers":\[\],"block":false,"left":1\},\{"id":"m2","url":"\/track","block":true\}\]/, 'a new document starts with the rules and what is left of them')

  tab.store.patch({ paused: true })
  await assert.rejects(run({ action: 'add', rule: users, scripts: { ask: false } }), error => error.code === 'USER_PAUSED')
  const listed = plain(await run({ action: 'list' }))
  assert.deepEqual(listed.mocks.map(mock => [mock.id, mock.hits, mock.left]), [['m1', 1, 1], ['m2', 0, undefined]])
  const removed = plain(await run({ action: 'remove', id: 'm1' }))
  assert.equal(removed.removed, 1)
  assert.deepEqual(synced.at(-1).map(rule => rule.id), ['m2'])
  await assert.rejects(run({ action: 'remove', id: 'm1' }), error => error.code === 'NOT_FOUND')
  tab.store.patch({ paused: false })

  const banner = textOf(client.react.render(client.react.React.createElement(client.api.BrowserBody, {
    sessionId: 's1',
    browserSession: client.api.manager.session('s1'),
    useTabInfo: () => ({ tab: sidebar.mounted.get('dock-1').dock }),
    useStore: selector => selector(sidebar.persisted),
  })))
  assert.match(banner, /Агент подменяет часть ответов этой страницы \(правил: 1, подменено запросов: 1\)/)
  await tab.clearMocks()
  client.react.unmount()
  assert.deepEqual(synced.at(-1), [])
  assert.equal(tab.state.mocks, 0)
  assert.equal(tab.state.mockHits, 0)
})

test('a visual shot holds the page still, paints the masks pink and always lets the page move again', async () => {
  const client = loadClient()
  const calls = []
  const { tab } = await openTab(client, 'https://example.com/', {
    presented: true,
    page: {
      visualStart: (args) => { calls.push(['start', args.stabilize]); return { finished: 1, stopped: 0 } },
      visualEnd: () => { calls.push(['end']); return {} },
      visualMasks: (args) => {
        calls.push(['masks', args.selectors, args.fullPage])
        return { rects: [{ x: 110, y: 60, width: 20, height: 10 }, { x: 5000, y: 5000, width: 5, height: 5 }], missing: ['.gone'], viewport: { width: 400, height: 300 } }
      },
      prepare: () => ({ box: { x: 100, y: 50, width: 80, height: 40 }, x: 140, y: 70, viewport: { width: 400, height: 300 } }),
      info: () => ({ viewport: { width: 400, height: 300 }, scroll: { x: 0, y: 0, height: 300 } }),
    },
  })
  tab.captureFrame = async () => ({ naturalWidth: 800, naturalHeight: 600 })
  client.env.canvasImage = 'QUJD'
  const run = args => client.api.runCommand({ op: 'visual', sessionId: 's1', args, policy: POLICY, timeoutMs: 10_000 })
  const value = plain(await run({ selector: '#card', mask: ['.clock', '.gone'] }))
  assert.equal(value.imageBase64, 'QUJD')
  assert.deepEqual([value.width, value.height, value.masked, value.missing, value.viewport], [80, 40, 1, ['.gone'], { width: 400, height: 300 }])
  assert.deepEqual(calls, [['start', true], ['masks', ['.clock', '.gone'], false], ['end']])
  const drawn = client.env.canvases.at(-1).drawn.slice(-2).map(call => [...call])
  assert.deepEqual(drawn, [['fillStyle=', '#ff00ff'], ['fillRect', 10, 10, 20, 10]], 'the mask lands where the element is inside the element shot, in CSS pixels')

  calls.length = 0
  tab.captureFrame = async () => { throw Object.assign(new Error('the browser frame could not be captured'), { code: 'NOT_VISIBLE' }) }
  await assert.rejects(run({ stabilize: false }), error => error.code === 'NOT_VISIBLE')
  assert.deepEqual(calls, [['start', false], ['end']], 'a failed shot still restores the animations')

  tab.store.patch({ paused: true })
  await assert.rejects(run({ fullPage: true }), error => error.code === 'USER_PAUSED' && /full-page shot scrolls it/.test(error.message))
  tab.store.patch({ paused: false })
})

test('an audit adds the console errors since the page started loading and the failed requests, and goes on without a picture', async () => {
  const client = loadClient()
  const calls = []
  const { tab } = await openTab(client, 'https://example.com/', {
    presented: true,
    page: {
      audit: (args) => {
        calls.push(['audit', args.checks, args.touch])
        return {
          url: 'https://example.com/', title: 'Example', viewport: { width: 400, height: 300 }, page: { width: 400, height: 900 }, touch: false, scanned: 12, truncated: false,
          results: [{ id: 'lang', severity: 'error', message: 'the <html> element has no lang', count: 0, items: [] }],
          failed: { total: 2, entries: [{ method: 'GET', status: 404, type: 'image', url: 'https://example.com/a.png' }, { method: 'POST', type: 'fetch', url: 'https://example.com/api', error: 'net::ERR_FAILED' }] },
        }
      },
      visualStart: (args) => { calls.push(['start', args.stabilize]); return {} },
      visualEnd: () => { calls.push(['end']); return {} },
      info: () => ({ viewport: { width: 400, height: 300 }, scroll: { x: 0, y: 0, height: 300 } }),
    },
  })
  tab.captureFrame = async () => ({ naturalWidth: 400, naturalHeight: 300 })
  client.env.canvasImage = 'QUJD'
  const view = client.env.webviews[0]
  view.fire('console-message', { level: 3, message: 'an error of the page before', sourceId: 'https://example.com/old.js', line: 1 })
  await new Promise(resolve => setTimeout(resolve, 5))
  const since = Date.now()
  view.fire('console-message', { level: 3, message: 'TypeError: x is undefined', sourceId: 'https://example.com/app.js', line: 12 })
  view.fire('console-message', { level: 2, message: 'only a warning' })
  const run = args => client.api.runCommand({ op: 'audit', sessionId: 's1', args, policy: POLICY, timeoutMs: 10_000 })

  const value = plain(await run({ since, checks: ['a11y', 'errors'] }))
  assert.deepEqual(calls, [['audit', ['a11y', 'errors'], false], ['start', true], ['end']])
  assert.deepEqual(value.results.map(result => result.id), ['lang', 'console-errors', 'failed-requests'])
  assert.deepEqual(value.results[1].items, [{ text: 'TypeError: x is undefined', detail: 'https://example.com/app.js:12' }], 'errors before the page started loading and warnings stay out')
  assert.deepEqual(value.results[2].items.map(item => [item.what, item.detail]), [['GET 404 image', 'https://example.com/a.png'], ['POST failed fetch', 'https://example.com/api — net::ERR_FAILED']])
  assert.deepEqual([value.imageBase64, value.width, value.height, value.touchDevice, value.device], ['QUJD', 400, 300, false, undefined])

  calls.length = 0
  tab.captureFrame = async () => { throw Object.assign(new Error('the browser frame could not be captured'), { code: 'NOT_VISIBLE' }) }
  const blind = plain(await run({ since, checks: ['layout'] }))
  assert.deepEqual(blind.results.map(result => result.id), ['lang'], 'without the errors group neither list is added')
  assert.match(blind.shotError, /could not be captured/)
  assert.equal(blind.imageBase64, undefined)
  assert.deepEqual(calls, [['audit', ['layout'], false], ['start', true], ['end']], 'a failed picture still lets the page move again')
})

test('axe-core is fetched once per window, replaces the built-in checks it covers, and a failed run falls back to them', async () => {
  const fetched = []
  const client = loadClient({
    fetch: async (url) => {
      fetched.push(new URL(url, 'dsh-app://app').searchParams.get('token'))
      return new Response('/*! axe stand-in */ window.axe = { run() {} }')
    },
  })
  const scripts = []
  let answer = {
    version: '9.9.9',
    violations: [{ id: 'image-alt', impact: 'critical', help: 'Images must have alternative text', helpUrl: 'https://dequeuniversity.com/rules/axe/9.9/image-alt', tags: ['cat.text-alternatives', 'wcag2a', 'wcag111'], count: 3, nodes: [{ target: 'img.logo', summary: 'Element does not have an alt attribute' }, { target: 'x-card >>> img', summary: '' }] }],
    review: [{ id: 'color-contrast', count: 4 }],
  }
  const { tab } = await openTab(client, 'https://example.com/', {
    presented: true,
    page: {
      audit: () => ({
        url: 'https://example.com/', title: 'Example', viewport: { width: 400, height: 300 }, touch: false, scanned: 12, truncated: false,
        results: [
          { id: 'image-alt', severity: 'error', message: '1 image(s) have no alt text', count: 1, items: [] },
          { id: 'duplicate-ids', severity: 'error', message: '1 id(s) are used by more than one element', count: 1, items: [] },
          { id: 'overflow-x', severity: 'error', message: 'the page scrolls sideways', count: 1, items: [] },
        ],
      }),
      auditTargets: ({ targets }) => ({ items: targets.map(target => (target === 'img.logo' ? { selector: 'header > img.logo', what: 'img' } : { selector: target })) }),
      __eval: (code) => {
        scripts.push(code)
        return answer
      },
    },
  })
  const run = args => client.api.runCommand({ op: 'audit', sessionId: 's1', args: { shot: false, ...args }, policy: POLICY, timeoutMs: 10_000 })

  const first = plain(await run({ checks: ['layout', 'a11y'], axe: { version: '9.9.9', token: 'tk1' } }))
  assert.deepEqual(first.results.map(result => result.id), ['duplicate-ids', 'overflow-x', 'image-alt'], 'axe has no rule for duplicate ids, so that check stays')
  assert.deepEqual(first.results[2], {
    id: 'image-alt', severity: 'error', message: 'Images must have alternative text (critical; WCAG 1.1.1 A)', count: 3,
    items: [{ selector: 'header > img.logo', what: 'img', detail: 'Element does not have an alt attribute' }, { selector: 'x-card >>> img' }],
    help: 'https://dequeuniversity.com/rules/axe/9.9/image-alt',
  })
  assert.deepEqual(first.a11y, { engine: 'axe-core', version: '9.9.9', review: [{ id: 'color-contrast', count: 4 }] })
  assert.equal(scripts.length, 1)
  assert.ok(scripts[0].includes('var define, module, exports; /*! axe stand-in */ window.axe = { run() {} }'), 'a page loader never sees axe-core')
  assert.match(scripts[0], /"target-size":\{"enabled":false\}/, 'the layout group measures tap targets itself')
  assert.match(scripts[0], /if \(had\) window\.axe = before; else delete window\.axe/)

  await run({ checks: ['a11y'], axe: { version: '9.9.9', token: 'tk2' } })
  assert.deepEqual(fetched, ['tk1'], 'the window keeps the script')
  assert.doesNotMatch(scripts[1], /target-size/)

  answer = { error: 'Refused to evaluate a string as JavaScript' }
  const failed = plain(await run({ checks: ['a11y'], axe: { version: '9.9.9', token: 'tk3' } }))
  assert.deepEqual(failed.results.map(result => result.id), ['image-alt', 'duplicate-ids', 'overflow-x'], 'the built-in checks answer instead')
  assert.equal(failed.a11y.engine, 'built-in')
  assert.match(failed.a11y.axeError, /Refused to evaluate a string as JavaScript/)

  const own = plain(await run({ checks: ['a11y'] }))
  assert.deepEqual(own.a11y, { engine: 'built-in' })
  assert.equal(scripts.length, 3, 'without axe from the host nothing more runs in the page')
})

test('a trace collects what the pages of the chat do and a picture after each step that changes a page', async () => {
  const client = loadClient()
  const traced = []
  const { tab } = await openTab(client, 'https://example.com/', {
    mountedSession: 'other',
    page: {
      traceSet: (args) => { traced.push(args.on); return { tracing: args.on } },
      prepare: (args) => {
        if (args.ref === 'e404') throw Object.assign(new Error('there is no element e404'), { code: 'STALE_REF' })
        return SAVE
      },
      syntheticClick: () => ({}),
      snapshot: () => ({ outline: '- main' }),
    },
  })
  tab.captureFrame = async () => ({ naturalWidth: 800, naturalHeight: 600 })
  client.env.canvasImage = 'U0hPVA=='
  const run = (op, args, extra = {}) => client.api.runCommand({ op, sessionId: 's1', args, policy: POLICY, timeoutMs: 5000, ...extra })

  assert.equal(plain(await run('click', { ref: 'e4' }, { guard: GUARD })).traceShot, undefined, 'no picture while nothing records')
  const started = plain(await run('trace', { action: 'start', video: true }))
  assert.deepEqual(started, { action: 'start', tabs: 1, video: { error: 'video recording is not available in this window' } })
  await until(() => traced.length === 1)
  assert.deepEqual(traced, [true], 'the open page starts reporting its requests')

  const view = client.env.webviews[0]
  view.fire('console-message', { level: 3, message: 'TypeError: x is undefined', sourceId: 'https://example.com/app.js', line: 12 })
  view.fire('console-message', { level: 1, message: `__dshbb:${tab.nonce}:net:${JSON.stringify({ method: 'POST', url: 'https://example.com/api/save', type: 'fetch', status: 500, durationMs: 42, mocked: 'm1', extra: 'x' })}` })
  view.fire('console-message', { level: 1, message: `__dshbb:forged:net:${JSON.stringify({ method: 'GET', url: 'https://evil.example/' })}` })
  view.fire('console-message', { level: 1, message: `__dshbb:${tab.nonce}:dialog:${JSON.stringify({ type: 'confirm', message: 'Leave?', accepted: true })}` })

  assert.equal(plain(await run('snapshot', {})).traceShot, undefined, 'reading keeps no picture')
  assert.equal(plain(await run('click', { ref: 'e4' }, { guard: GUARD })).traceShot, 'U0hPVA==')
  await assert.rejects(run('click', { ref: 'e404' }, { guard: GUARD }), error => error.code === 'STALE_REF' && error.traceShot === 'U0hPVA==')
  const execute = client.env.execute
  client.env.execute = (code, target) => (code.includes('api.version ===') ? 0 : execute(code, target))
  await run('open', { url: 'https://example.com/next', waitUntil: 'load' })
  client.env.execute = execute
  assert.ok(view.executed.some(code => code.includes('"trace":true')), 'a new document reports its requests from the start')

  const stopped = plain(await run('trace', { action: 'stop' }))
  assert.equal(stopped.active, true)
  assert.deepEqual(stopped.console.map(item => [item.tabId, item.level, item.text, item.source, item.line]), [['t1', 'error', 'TypeError: x is undefined', 'https://example.com/app.js', 12]])
  assert.deepEqual(stopped.requests.map(({ at: _at, ...rest }) => rest), [{ tabId: 't1', method: 'POST', url: 'https://example.com/api/save', type: 'fetch', status: 500, durationMs: 42, mocked: 'm1' }])
  assert.deepEqual(stopped.dialogs.map(({ at: _at, ...rest }) => rest), [{ tabId: 't1', type: 'confirm', message: 'Leave?', accepted: true }])
  assert.deepEqual(stopped.navigations.map(item => item.url), ['https://example.com/next'])
  assert.deepEqual(stopped.video, { error: 'video recording is not available in this window' })
  await until(() => traced.length === 2)
  assert.deepEqual(traced, [true, false])
  assert.deepEqual(plain(await run('trace', { action: 'stop' })), { action: 'stop', active: false })

  client.globals.MediaRecorder = class {
    static isTypeSupported(type) { return type === 'video/webm;codecs=vp8' }
    constructor(stream, options) { this.mimeType = options.mimeType; this.state = 'inactive'; this.stopListeners = [] }
    start() { this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      this.ondataavailable({ data: new Blob(['webm-bytes'], { type: this.mimeType }) })
      for (const listener of this.stopListeners) listener()
    }
    addEventListener(name, listener) { if (name === 'stop') this.stopListeners.push(listener) }
  }
  const recording = plain(await run('trace', { action: 'start', video: true, screenshots: false }))
  assert.deepEqual(recording.video, { recording: true })
  const canvas = client.env.canvases.find(item => item.stream)
  await until(() => canvas.stream.track.frames >= 2, 3000)
  assert.equal(plain(await run('click', { ref: 'e4' }, { guard: GUARD })).traceShot, undefined, 'screenshots: false keeps no pictures')
  const done = plain(await run('trace', { action: 'stop' }))
  assert.deepEqual([done.video.size, done.video.mime], [10, 'video/webm;codecs=vp8'])
  assert.ok(done.video.frames >= 2)
  assert.equal(canvas.stream.track.stopped, true)
  const part = plain(await run('trace', { action: 'video', id: done.video.id, offset: 0 }))
  assert.deepEqual([part.bytes, atob(part.base64)], [10, 'webm-bytes'])
  await run('trace', { action: 'drop' })
  await assert.rejects(run('trace', { action: 'video', id: done.video.id, offset: 0 }), error => error.code === 'NOT_FOUND')
})

test('while a trace records, actions bring back the Playwright locator of their target, and expect looks its targets up once', async () => {
  const client = loadClient()
  const seen = []
  const button = { frames: [], kind: 'role', role: 'button', name: 'Save' }
  const { tab } = await openTab(client, 'https://example.com/', {
    mountedSession: 'other',
    page: {
      traceSet: args => ({ tracing: args.on }),
      prepare: (args) => {
        seen.push(['prepare', args.locate === true])
        return args.locate ? { ...SAVE, locator: button } : SAVE
      },
      syntheticClick: () => ({}),
      expect: (args) => {
        seen.push(['expect'])
        return { results: args.checks.map(check => ({ what: check.what, passed: seen.filter(item => item[0] === 'expect').length > 1 })) }
      },
      locateAll: (args) => {
        seen.push(['locateAll', args.targets])
        return { locators: args.targets.map(target => (target ? button : null)) }
      },
    },
  })
  tab.captureFrame = async () => ({ naturalWidth: 800, naturalHeight: 600 })
  const run = (op, args, extra = {}) => client.api.runCommand({ op, sessionId: 's1', args, policy: POLICY, timeoutMs: 5000, ...extra })

  assert.equal(plain(await run('click', { ref: 'e4' }, { guard: GUARD })).traceLocator, undefined)
  assert.deepEqual(seen.splice(0), [['prepare', false]], 'nothing is worked out while nothing records')

  await run('trace', { action: 'start', screenshots: false })
  assert.deepEqual(plain(await run('click', { ref: 'e4' }, { guard: GUARD })).traceLocator, button)
  assert.deepEqual(seen.splice(0), [['prepare', true]])

  const checked = plain(await run('expect', { checks: [{ what: 'visible', ref: 'e4' }, { what: 'url', contains: '/' }, { what: 'count', selector: 'li', equals: '2' }], timeoutMs: 2000 }))
  assert.equal(checked.attempts, 2)
  assert.deepEqual(checked.traceLocator, [button, null, null])
  assert.deepEqual(seen.splice(0), [['expect'], ['expect'], ['locateAll', [{ ref: 'e4' }, null, null]]], 'one lookup after the retries; a count of a selector keeps its selector')

  await run('trace', { action: 'stop' })
  assert.equal(plain(await run('click', { ref: 'e4' }, { guard: GUARD })).traceLocator, undefined)
  assert.deepEqual(seen.splice(0), [['prepare', false]])
})

test('while the user has the tab, the agent reads it quietly but cannot act in it', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/', { page: { snapshot: () => ({ outline: '- main' }), prepare: () => SAVE } })
  tab.store.patch({ paused: true })
  const read = plain(await client.api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy: POLICY }))
  assert.deepEqual([read.outline, read.userHasTab], ['- main', true])
  assert.deepEqual([tab.state.activity, tab.state.turn, tab.userLocked()], [undefined, undefined, false], 'reading does not take the tab from the user')
  await assert.rejects(client.api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4' }, policy: POLICY, guard: GUARD }), (error) => {
    assert.equal(error.code, 'USER_PAUSED')
    assert.match(error.message, /reading tools .* still work/)
    assert.match(error.message, /browser_wait_for resumed:true/)
    return true
  })
  await assert.rejects(client.api.runCommand({ op: 'screenshot', sessionId: 's1', args: { fullPage: true }, policy: POLICY }), /full-page screenshot scrolls it/)
  tab.store.patch({ paused: false })
  const value = plain(await client.api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy: POLICY }))
  assert.equal(value.outline, '- main')
  assert.equal(value.tabId, 't1')
  assert.equal(value.userHasTab, undefined)
})

test('wait_for resumed returns when the user gives the tab back', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/', { page: { snapshot: () => ({ outline: '- main' }) } })
  tab.takeControl()
  const waiting = client.api.runCommand({ op: 'wait', sessionId: 's1', args: { resumed: true, timeoutMs: 5000 }, policy: POLICY, timeoutMs: 10_000 })
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(tab.state.turn, undefined, 'waiting does not lock the tab while the user works')
  tab.resumeAgent()
  const value = plain(await waiting)
  assert.equal(value.results.resumed, true)
  assert.ok(value.waitedMs >= 250)
})

test('incidental dock focus cannot redirect a locked tab, explicit agent selection still works', async () => {
  const client = loadClient()
  const { tab, session } = await openTab(client, 'https://example.com/')
  const second = session.ensureTab('other')
  tab.touchTurn()
  session.noteVisibleTab(second)
  assert.equal(session.activeTab(), tab)
  await client.api.runCommand({ op: 'tabs', sessionId: 's1', args: { action: 'select', tabId: second.handle }, policy: POLICY })
  assert.equal(session.activeTab(), second)
  session.noteVisibleTab(tab)
  tab.shareControl()
  session.noteVisibleTab(second)
  assert.equal(session.activeTab(), second)
  tab.endAgentTurn()
})

test('"Work together" lifts the lock for the rest of the turn while the agent keeps going', async () => {
  const client = loadClient()
  const { api } = client
  const { tab } = await openTab(client, 'https://example.com/', { page: { snapshot: () => ({ outline: '- main' }) } })
  await api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy: POLICY })
  assert.equal(tab.userLocked(), true)
  tab.shareControl()
  assert.deepEqual([tab.userLocked(), tab.state.paused], [false, false])
  await api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy: POLICY })
  assert.equal(tab.userLocked(), false, 'the next command keeps the tab shared')
  api.handleMessage({ kind: 'control', controls: [{ type: 'turn-end', sessionId: 's1' }] }, 1)
  await api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy: POLICY })
  assert.equal(tab.userLocked(), true, 'a new turn locks the tab again')
})

test('the tab stays the agent\'s for the whole turn and is released when the turn ends', async () => {
  const client = loadClient()
  const { api } = client
  const { tab } = await openTab(client, 'https://example.com/', { page: { snapshot: () => ({ outline: '- main' }) } })
  assert.equal(tab.userLocked(), false)
  await api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy: POLICY })
  assert.equal(tab.state.activity, undefined)
  assert.equal(tab.state.turn.last, 'read the page')
  assert.equal(tab.userLocked(), true)
  api.applySettings({ autoLock: false })
  assert.equal(tab.userLocked(), false)
  api.applySettings({ autoLock: true })
  api.handleMessage({ kind: 'control', controls: [{ type: 'turn-end', sessionId: 'elsewhere' }] }, 1)
  assert.equal(tab.userLocked(), true)
  api.handleMessage({ kind: 'control', controls: [{ type: 'turn-end', sessionId: 's1' }] }, 1)
  assert.equal(tab.state.turn, undefined)
  assert.equal(tab.userLocked(), false)
})

test('browser_lock shows a message, unlock lets the user in until the turn ends', async () => {
  const client = loadClient()
  const { api } = client
  const { tab, session } = await openTab(client, 'https://example.com/', { page: { snapshot: () => ({ outline: '- main' }) } })
  await api.runCommand({ op: 'lock', sessionId: 's1', args: { action: 'unlock' }, policy: POLICY })
  await api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy: POLICY })
  assert.equal(tab.userLocked(), false)
  await api.runCommand({ op: 'lock', sessionId: 's1', args: { action: 'lock', message: 'Filling the form' }, policy: POLICY })
  assert.deepEqual([tab.userLocked(), tab.state.locked.message], [true, 'Filling the form'])
  session.endAgentTurn()
  assert.deepEqual([tab.userLocked(), tab.state.locked], [false, undefined])
})

test('taking control pauses the agent in the tab and stops its running command at once', async () => {
  const results = []
  const client = loadClient({
    fetch: async (url, init) => {
      if (String(url).endsWith('/result')) results.push(JSON.parse(init.body))
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const { api } = client
  const { tab } = await openTab(client, 'https://example.com/', { page: { check: () => ({ satisfied: false, results: { text: false } }), snapshot: () => ({ outline: '- main' }) } })
  api.dispatchCommand({ id: 'cmd-1', op: 'wait', sessionId: 's1', args: { text: 'Never', timeoutMs: 20_000 }, policy: POLICY, timeoutMs: 30_000 }, 1)
  await until(() => tab.state.activity !== undefined)
  assert.equal(tab.userLocked(), true)
  const started = Date.now()
  tab.takeControl()
  await until(() => results.length === 1)
  assert.ok(Date.now() - started < 1000)
  assert.deepEqual([results[0].id, results[0].ok, results[0].error.code], ['cmd-1', false, 'USER_PAUSED'])
  assert.match(results[0].error.message, /took control/)
  assert.deepEqual([tab.state.paused, tab.state.turn, tab.userLocked()], [true, undefined, false])
  await assert.rejects(api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4' }, policy: POLICY, guard: GUARD }), error => error.code === 'USER_PAUSED')
  await assert.rejects(tab.agentSend({ type: 'mouseMove', x: 1, y: 1 }), error => error.code === 'USER_PAUSED')
  tab.resumeAgent()
  assert.equal(plain(await api.runCommand({ op: 'snapshot', sessionId: 's1', args: {}, policy: POLICY })).outline, '- main')
})

test('the agent cursor travels to the target, outlines it, flashes on the click and hides at turn end', async () => {
  const client = loadClient()
  const { api } = client
  api.applySettings({ cursorAnimationMs: 60 })
  const { tab, session } = await openTab(client, 'https://example.com/', {
    presented: true,
    page: { prepare: () => SAVE, probeArm: () => true, probeRead: () => ({ down: true, up: true, click: true, key: false }) },
  })
  const seen = []
  tab.cursor.subscribe(() => seen.push(tab.cursor.get()))
  const started = Date.now()
  await api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  assert.ok(Date.now() - started >= 60, 'the click waits for the pointer')
  const entry = seen[0]
  assert.deepEqual([entry.visible, entry.x, entry.y, entry.duration], [true, 640, 480, 0])
  const moved = seen.find(state => state.kind === 'click' && state.box)
  assert.deepEqual([moved.x, moved.y, moved.duration], [100, 50, 60])
  assert.deepEqual(plain(moved.box), SAVE.box)
  assert.equal(moved.label, 'Click “Save”')
  assert.ok(tab.cursor.get().seq >= 1)
  assert.deepEqual(client.env.webviews[0].inputs.map(event => event.type), ['mouseMove', 'mouseDown', 'mouseUp'])
  session.endAgentTurn()
  assert.equal(tab.cursor.get().visible, false)
  api.applySettings({ showAgentCursor: false })
  await api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  assert.equal(tab.cursor.get().visible, false)
})

test('ending a turn during pointer entry never revives a hidden cursor', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/', { presented: true })
  const moving = tab.pointTo({ x: 40, y: 70 }, { duration: 80 })
  assert.equal(tab.cursor.get().visible, true)
  tab.endAgentTurn()
  assert.equal(await moving, false)
  assert.equal(tab.cursor.get().visible, false)
  assert.equal(await tab.pointTo({ x: 80, y: 15 }, { duration: 0 }), true)
  tab.dispose()
  assert.equal(tab.cursor.get().visible, false)
})

test('request_user_action hands the tab to the user and returns their answer', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/login', { presented: true })
  const pending = client.api.runCommand({ op: 'takeover', sessionId: 's1', args: { message: 'Log in, then press Done', timeoutMs: 60_000 }, policy: POLICY, timeoutMs: 70_000 })
  await until(() => tab.state.takeover !== undefined)
  assert.equal(tab.state.takeover.message, 'Log in, then press Done')
  tab.state.takeover.resolve('done')
  const value = plain(await pending)
  assert.equal(value.outcome, 'done')
  assert.equal(tab.state.takeover, undefined)
})

test('request_user_action brings the tab on screen once the user comes back to a DSH hidden in the tray', async () => {
  const client = loadClient()
  const { tab, sidebar } = await openTab(client, 'https://example.com/login')
  const { document } = client.env
  document.visibilityState = 'hidden'
  sidebar.sidebar.expanded = false
  sidebar.sidebar.focus = (id) => {
    sidebar.sidebar.focused.push(id)
    client.env.hit = client.env.webviews.at(-1)
  }
  const pending = client.api.runCommand({ op: 'takeover', sessionId: 's1', args: { message: 'Log in, then press Done', timeoutMs: 60_000 }, policy: POLICY, timeoutMs: 70_000 })
  await until(() => tab.state.takeover !== undefined)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual([sidebar.sidebar.expanded, sidebar.sidebar.focused.length], [false, 0], 'a hidden window cannot show the tab')
  document.visibilityState = 'visible'
  document.dispatchEvent(new Event('visibilitychange'))
  await until(() => sidebar.sidebar.focused.length === 1)
  assert.equal(sidebar.sidebar.expanded, true)
  tab.state.takeover.resolve('done')
  assert.equal(plain(await pending).outcome, 'done')
  document.visibilityState = 'hidden'
  document.dispatchEvent(new Event('visibilitychange'))
  client.env.hit = undefined
  document.visibilityState = 'visible'
  document.dispatchEvent(new Event('visibilitychange'))
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.equal(sidebar.sidebar.focused.length, 1, 'once answered, coming back does not move the sidebar')
})

test('session info reports the cookie scope and tabs; reset bumps the generation', async () => {
  const client = loadClient()
  await openTab(client, 'https://example.com/')
  const info = plain(await client.api.runCommand({ op: 'session', sessionId: 's1', args: { action: 'info' }, policy: POLICY }))
  assert.equal(info.cookieScope, 'chat')
  assert.equal(info.generation, 1)
  assert.equal(info.tabs[0].url, 'https://example.com/')
  assert.equal(info.mounted, true)
  const reset = plain(await client.api.runCommand({ op: 'session', sessionId: 's1', args: { action: 'reset' }, policy: POLICY }))
  assert.deepEqual(reset, { generation: 2, reloaded: 1 })
})

test('unknown ops are refused', async () => {
  const { api } = loadClient()
  await assert.rejects(api.runCommand({ op: 'format_disk', sessionId: 's1', args: {} }), error => error.code === 'UNSUPPORTED')
})

/* ---------------- UI ---------------- */

test('parallel reads leave the current action visible and late callbacks cannot undo a takeover', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/')
  const read = tab.beginActivity('reading', 'read', 'a')
  const inspect = tab.beginActivity('inspecting', 'inspected', 'b')
  inspect()
  assert.equal(tab.state.activity.label, 'reading')
  assert.equal(tab.state.turn.last, 'inspected')
  tab.takeControl()
  tab.resumeAgent()
  assert.equal(tab.state.activity, undefined)
  const next = tab.beginActivity('moving', 'moved', 'c')
  read()
  assert.equal(tab.state.activity.label, 'moving')
  next()
  assert.equal(tab.state.turn.last, 'moved')
  assert.equal(tab.state.activity, undefined)
})

test('the tab body renders the start screen, a loaded page, errors and agent banners', async () => {
  const client = loadClient({ lang: 'ru' })
  const { api, react } = client
  const { tab, sidebar } = await openTab(client, 'https://example.com/')
  const renderBody = () => textOf(react.render(react.React.createElement(api.BrowserBody, {
    sessionId: 's1',
    browserSession: api.manager.session('s1'),
    useTabInfo: () => ({ tab: sidebar.mounted.get('dock-1').dock }),
    useStore: selector => selector(sidebar.persisted),
  })))
  const loaded = renderBody()
  assert.match(loaded, /https:\/\/example\.com\//)
  tab.store.patch({ takeover: { message: 'Войдите в аккаунт', resolve() {} } })
  assert.match(renderBody(), /Войдите в аккаунт/)
  tab.store.patch({ takeover: undefined, error: { code: -105, description: 'the host name did not resolve', url: 'https://down.example/' } })
  assert.match(renderBody(), /down\.example/)
  tab.store.patch({ error: undefined, crashed: true })
  renderBody()
  tab.store.patch({ crashed: false, activity: { label: api.t('act.click', { target: '«Save»' }), token: {} } })
  assert.match(renderBody(), /Нажимает «Save»/)
  tab.store.patch({ activity: undefined, turn: { since: 1, last: api.t('did.click', { target: '«Save»' }), unlocked: false } })
  const between = renderBody()
  assert.match(between, /Агент управляет браузером/)
  assert.match(between, /Агент нажал «Save»/)
  assert.match(between, /Взять управление/)
  tab.cursor.set({ ...tab.cursor.get(), visible: true, x: 10, y: 20, label: 'Клик по «Save»', box: { x: 0, y: 0, width: 40, height: 20 } })
  assert.match(renderBody(), /Клик по «Save»/)
  tab.takeControl()
  const paused = renderBody()
  assert.match(paused, /Управление у вас/)
  assert.match(paused, /Вернуть агенту/)
  assert.doesNotMatch(paused, /Клик по «Save»/)
  // the banner icon must be size-capped, or the pause/takeover icon balloons and the banner fills half the tab
  assert.match(api.CSS_TEXT, /\.dbb-banner svg\s*\{[^}]*width:\s*16px/)
  tab.resumeAgent()
  react.forcedState.set('BrowserBody', { 0: { x: 10, y: 10 } })
  const menu = renderBody()
  assert.match(menu, /Снимки и экспорт/)
  assert.doesNotMatch(menu, /iPhone 15|Очистить данные сайта|Сохранить как PDF/)
  react.forcedState.set('MoreMenu', { 0: 'devices' })
  assert.match(renderBody(), /Ноутбук.*iPhone 15/)
  react.forcedState.set('MoreMenu', { 0: 'capture' })
  assert.match(renderBody(), new RegExp(api.t('pdf')))
  react.forcedState.delete('MoreMenu')
  react.forcedState.delete('BrowserBody')
  react.unmount()
})

test('the title, the composer seat and the side panels render', async () => {
  const client = loadClient()
  const { api, react } = client
  const { tab, sidebar } = await openTab(client, 'https://example.com/')
  const dock = sidebar.mounted.get('dock-1').dock
  const title = textOf(react.render(react.React.createElement(api.BrowserTitle, { sessionId: 's1', useTabInfo: () => ({ tab: dock }), useStore: s => s(sidebar.persisted) })))
  assert.match(title, /Title of \//)
  react.render(react.React.createElement(api.ComposerSeat, { sessionId: 's1', inputActions: { insertQuote: () => true } }))
  react.flush()
  assert.ok(api.composers.has('s1'))
  tab.console.push({ level: 'error', text: 'Boom', source: 'https://example.com/a.js', line: 3, at: Date.now(), count: 2 })
  assert.match(textOf(react.render(react.React.createElement(api.ConsolePanel, { tab, revision: 1, onClose() {} }))), /Boom/)
  react.render(react.React.createElement(api.FindBar, { tab, find: { active: 1, total: 4 }, onClose() {} }))
  react.render(react.React.createElement(api.PickOverlay, { tab, onExit() {} }))
  react.render(react.React.createElement(api.RegionOverlay, { tab, onExit() {} }))
  react.render(react.React.createElement(api.RestoreScreen, { restore: { url: 'https://example.com/', title: 'Example' }, onRestore() {} }))
  react.unmount()
})

test('the toolbar exposes design, freeze and record, and their panels mount', async () => {
  const client = loadClient({ lang: 'en' })
  const { api, react, env } = client
  const designState = { active: true, tool: 'edit', selected: null, edits: [], annotations: [], counts: { edits: 0, annotations: 0 } }
  const page = {
    designStart: () => designState,
    designGet: () => designState,
    designStop: () => ({ active: false }),
    freezeStart: () => ({ active: true, forced: 1, hasHoverStyles: true }),
    freezeStop: () => ({ active: false }),
    recordStart: () => ({ active: true, steps: [], url: 'https://example.com/', startUrl: 'https://example.com/' }),
    recordGet: () => ({ active: true, steps: [], url: 'https://example.com/', startUrl: 'https://example.com/' }),
    recordStop: () => ({ active: false, steps: [] }),
  }
  const { tab, sidebar } = await openTab(client, 'https://example.com/', { page, presented: true })
  const dock = sidebar.mounted.get('dock-1').dock
  const renderBody = () => { const out = react.render(react.React.createElement(api.BrowserBody, { sessionId: 's1', browserSession: api.manager.session('s1'), useTabInfo: () => ({ tab: dock }), useStore: s => s(sidebar.persisted) })); react.flush(); return out }
  void env

  try {
    const toolbar = textOf(renderBody())
    assert.ok(toolbar.includes(api.t('design')), 'design button')
    assert.ok(toolbar.includes(api.t('freeze')), 'freeze button')
    assert.ok(toolbar.includes(api.t('record')), 'record button')

    tab.store.patch({ mode: 'design' })
    assert.ok(textOf(renderBody()).includes(api.t('design.send')), 'design bar mounts')

    tab.store.patch({ mode: 'idle', recording: true })
    assert.ok(textOf(renderBody()).includes(api.t('record.stop')), 'record bar mounts')

    tab.store.patch({ recording: false, frozen: true })
    assert.ok(textOf(renderBody()).includes(api.t('freeze.on')), 'freeze chip mounts')
  } finally {
    react.unmount()
  }
})

test('the keyboard guard arms the page only around the agent’s own keystrokes', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/', {
    page: { lockKeys: args => ({ on: args.on }), armKeys: args => ({ armed: args.on }) },
    presented: true,
  })
  const view = client.env.webviews.at(-1)
  // not guarding yet: the agent types without touching the guard
  await tab.insertText('hi')
  assert.ok(!view.executed.some(code => code.includes('armKeys')), 'no arming before the guard is on')
  // the overlay turns the guard on
  await tab.guardPageKeys(true)
  assert.equal(tab.keyGuardOn, true)
  assert.ok(view.executed.some(code => code.includes('lockKeys')), 'the page guard is enabled')
  // now each agent send opens and closes the arm window
  const before = view.executed.length
  await tab.insertText('hi')
  const arming = view.executed.slice(before).filter(code => code.includes('armKeys'))
  assert.equal(arming.length, 2, 'armed on before the send and off after it')
  // the overlay turns the guard off on unmount
  await tab.guardPageKeys(false)
  assert.equal(tab.keyGuardOn, false)
})

/* ---------------- the user's keyboard in DSH ---------------- */

const SEARCH = { ...SAVE, meta: { role: 'textbox', name: 'Search', editable: true }, description: 'textbox "Search"' }
const FOCUS_REFUSED = "Error invoking remote method 'dsh-desktop:browser-input': Error: desktop browser: keyboard focus is not in this browser tab"

/** The user's keyboard in a DSH chat composer, with a draft they just typed into it. */
function typingInChat(client, draft = '') {
  const { document } = client.env
  const composer = document.createElement('textarea')
  document.body.appendChild(composer)
  composer.focus()
  document.dispatchEvent(new Event('focusin'))
  if (draft) {
    composer.value = draft
    document.dispatchEvent(new Event('keydown'))
  }
  return composer
}

/** A click, el.focus() or autofocus in the page: the DSH window's keyboard focus moves into the webview. */
function pageTakesFocus(client) {
  const view = client.env.webviews.at(-1)
  client.env.document.activeElement = view
  view.fire('focus')
}

/** A search field that pulls the DSH focus into the page when focused; DevTools input needs that focus, as with the patch. */
async function focusStealingPage(options = {}) {
  const page = { value: '', sent: [] }
  const client = loadClient({
    ...options,
    frameInput: async (_lease, commands) => {
      if (client.env.document.activeElement !== client.env.webviews.at(-1)) throw new Error(FOCUS_REFUSED)
      for (const command of commands) {
        page.sent.push(command)
        if (command.method === 'Input.insertText') page.value += command.params.text
      }
    },
  })
  const { tab } = await openTab(client, 'https://example.com/', {
    presented: true,
    page: {
      prepare: () => SEARCH,
      readValue: () => ({ value: page.value, description: SEARCH.description }),
      focusTarget: () => { pageTakesFocus(client); return { focused: true, description: SEARCH.description } },
      clearField: () => { page.value = ''; return {} },
      active: () => ({ description: SEARCH.description, viewport: SAVE.viewport }),
      probeArm: () => true,
      probeRead: () => ({ key: true }),
    },
  })
  const view = client.env.webviews.at(-1)
  view.insertText = (text) => { page.value += text }
  const type = text => client.api.runCommand({ op: 'type', sessionId: 's1', args: { ref: 'e2', text }, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  return { client, tab, view, page, type }
}

test('the agent typing in the page leaves the keyboard with the chat the user is typing in', async () => {
  const { client, page, type } = await focusStealingPage()
  const composer = typingInChat(client, 'and check the prices too')
  const typed = plain(await type('cats'))
  assert.equal(client.env.document.activeElement, composer, 'the focus the page took went straight back to the chat')
  assert.deepEqual([typed.method, typed.verified, page.value], ['insertText', true, 'cats'], 'the text went in without the DSH focus')
  const pressed = plain(await client.api.runCommand({ op: 'press', sessionId: 's1', args: { key: 'Enter' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.equal(pressed.method, 'native', 'Electron key input needs no focus in the page')
  assert.deepEqual(page.sent, [], 'no DevTools keys while the user types in DSH')
  assert.equal(client.env.document.activeElement, composer)
})

test('a user who is not typing leaves the page its focus until the turn ends or a key meant for DSH lands in it', async () => {
  const { client, tab, view, page, type } = await focusStealingPage()
  const composer = typingInChat(client)
  // the user's own click into the page is theirs
  pageTakesFocus(client)
  tab.endAgentTurn()
  assert.equal(client.env.document.activeElement, view)
  composer.focus()
  // the agent's field takes the focus: the page sees itself focused, DevTools keys work
  assert.equal(plain(await type('cats')).method, 'devtools')
  assert.equal(page.value, 'cats')
  assert.equal(client.env.document.activeElement, view)
  tab.endAgentTurn()
  assert.equal(client.env.document.activeElement, composer, 'the end of the turn gives the keyboard back')
  // next turn: the user starts typing while the page holds the focus, and the lock swallows the key
  page.value = ''
  assert.equal(plain(await type('dogs')).method, 'devtools')
  view.fire('console-message', { message: `__dshbb:${tab.nonce}:key:${JSON.stringify({ action: 'blocked' })}` })
  assert.equal(client.env.document.activeElement, composer, 'the first swallowed key hands the keyboard back')
  page.value = ''
  assert.equal(plain(await type('owls')).method, 'insertText', 'from then on the agent types without the focus')
  assert.equal(client.env.document.activeElement, composer)
})

test('a blocked-key report from the page moves no focus unless the agent holds the tab', async () => {
  const { client, tab, view } = await focusStealingPage()
  typingInChat(client)
  pageTakesFocus(client)
  view.fire('console-message', { message: `__dshbb:${tab.nonce}:key:${JSON.stringify({ action: 'blocked' })}` })
  assert.equal(client.env.document.activeElement, view, 'the page cannot pull the focus out by itself')
})

test('without the lock, the page gives the keyboard back after each agent command', async () => {
  const { client, type } = await focusStealingPage()
  client.api.applySettings({ autoLock: false })
  const composer = typingInChat(client)
  assert.equal(plain(await type('cats')).method, 'devtools', 'the page keeps the focus during the command')
  assert.equal(client.env.document.activeElement, composer, 'and hands it back once the command is over')
})

test('keys for a frame of another site borrow the focus from the chat the user is typing in, then give it back', async () => {
  const CARD = { ...SAVE, meta: { role: 'presentation', name: 'Secure card field', tag: 'iframe' }, description: 'presentation "Secure card field"', foreignFrame: 'js.stripe.com' }
  const sent = []
  const client = loadClient({
    frameInput: async (_lease, commands) => {
      if (client.env.document.activeElement !== client.env.webviews.at(-1)) throw new Error(FOCUS_REFUSED)
      sent.push(...commands)
    },
  })
  await openTab(client, 'https://shop.example/', {
    presented: true,
    page: { prepare: () => CARD, focusIn: () => ({ focused: true }), readValue: NO_DOM_EVENTS, setText: NO_DOM_EVENTS, syntheticKey: NO_DOM_EVENTS },
  })
  const composer = typingInChat(client, 'use the second card')
  const value = plain(await client.api.runCommand({ op: 'type', sessionId: 's1', args: { ref: 'e7', text: 'hello', submit: true }, policy: POLICY, guard: { ...GUARD, actions: 'never' }, timeoutMs: 5000 }))
  assert.equal(value.method, 'devtools')
  const steps = sent.map(command => command.method === 'Input.insertText' ? `text:${command.params.text}` : `${command.params.type}:${command.params.key}`)
  assert.deepEqual(steps, ['rawKeyDown:a', 'keyUp:a', 'text:hello', 'keyDown:Enter', 'keyUp:Enter'])
  assert.equal(client.env.document.activeElement, composer, 'the chat has the keyboard again')
})

test('with the patch\'s focus emulation, the keyboard goes straight back to DSH and DevTools keys borrow it', async () => {
  const switched = []
  const { client, tab, page, type } = await focusStealingPage({ frameFocus: async (lease, enabled) => { switched.push([lease, enabled]); return true } })
  const composer = typingInChat(client)
  assert.equal(plain(await type('cats')).method, 'devtools')
  assert.equal(page.value, 'cats')
  assert.deepEqual(switched, [[tab.lease, true]], 'the page acts focused from the agent\'s first command')
  assert.equal(client.env.document.activeElement, composer, 'the focus the page took went back at once, with nobody typing')
  const pressed = plain(await client.api.runCommand({ op: 'press', sessionId: 's1', args: { key: 'Enter' }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.equal(pressed.method, 'devtools')
  assert.deepEqual(page.sent.slice(-2).map(command => `${command.params.type}:${command.params.key}`), ['keyDown:Enter', 'keyUp:Enter'])
  assert.equal(client.env.document.activeElement, composer)
  assert.equal(switched.length, 1, 'switched on once a turn')
  tab.endAgentTurn()
  await until(() => switched.length === 2)
  assert.deepEqual(switched[1], [tab.lease, false], 'and off when the turn ends')
  assert.equal(tab.focusEmulated, false)
})

test('handing a step to the user turns the focus emulation off, so a captcha sees the real focus', async () => {
  const switched = []
  const { client, tab, type } = await focusStealingPage({ frameFocus: async (lease, enabled) => { switched.push([lease, enabled]); return true } })
  typingInChat(client)
  await type('cats')
  assert.deepEqual(switched, [[tab.lease, true]])
  const handed = client.api.runCommand({ op: 'takeover', sessionId: 's1', args: { message: 'Solve the captcha', timeoutMs: 60_000 }, policy: POLICY, guard: GUARD, timeoutMs: 70_000 })
  await until(() => tab.state.takeover !== undefined && switched.length === 2)
  assert.deepEqual(switched[1], [tab.lease, false], 'the page has its real focus while the user does the step')
  assert.equal(tab.focusEmulated, false)
  tab.state.takeover.resolve('done')
  assert.equal(plain(await handed).outcome, 'done')
  await type('dogs')
  assert.deepEqual(switched[2], [tab.lease, true], 'the agent\'s next command emulates the focus again')
})

test('a DSH that fails to switch the focus emulation leaves the page its focus, and the next command tries again', async () => {
  let refuse = true
  const switched = []
  const { client, tab, view, type } = await focusStealingPage({
    frameFocus: async (_lease, enabled) => {
      switched.push(enabled)
      if (refuse) throw new Error('desktop browser: the guest is not attached')
      return true
    },
  })
  const composer = typingInChat(client)
  assert.equal(plain(await type('cats')).method, 'devtools')
  assert.equal(tab.focusEmulated, false)
  assert.equal(client.env.document.activeElement, view, 'without the emulation the page keeps the focus it took')
  composer.focus()
  refuse = false
  await type('dogs')
  assert.deepEqual(switched, [true, true])
  assert.equal(tab.focusEmulated, true)
  assert.equal(client.env.document.activeElement, composer)
  tab.takeControl()
  await until(() => switched.length === 3)
  assert.equal(switched[2], false, 'taking control gives the page its real focus state back')
})

test('bringing the browser on screen leaves the keyboard in the chat', async () => {
  const client = loadClient()
  const { tab, sidebar } = await openTab(client, 'https://example.com/')
  const pane = client.env.document.createElement('div')
  client.env.document.body.appendChild(pane)
  sidebar.sidebar.expanded = false
  // DSH focuses the sidebar pane when it expands it
  sidebar.sidebar.toggleExpanded = () => {
    sidebar.sidebar.expanded = true
    pane.focus()
    client.env.hit = client.env.webviews.at(-1)
  }
  const composer = typingInChat(client)
  assert.equal(await tab.reveal(), true)
  assert.equal(sidebar.sidebar.expanded, true)
  assert.equal(client.env.document.activeElement, composer)
})

test('wheelAt sends a real mouse wheel through sendInputEvent, flipping the delta sign', async () => {
  const client = loadClient()
  const { tab } = await openTab(client, 'https://example.com/', { presented: true })
  const view = client.env.webviews.at(-1)
  await tab.wheelAt(120, 240, 0, 300, 1, ['Control'])
  const wheel = view.inputs.find(event => event.type === 'mouseWheel')
  assert.ok(wheel, 'a mouseWheel input was sent')
  assert.equal(wheel.deltaY, -300, 'down (positive page delta) is inverted for Electron sendInputEvent')
  assert.equal(wheel.canScroll, true, 'the wheel is allowed to scroll')
  assert.deepEqual(wheel.modifiers, ['control'], 'the modifier is carried, lower-cased')
})

test('a swipe sends a real touch sequence (start, moves, end) through the frame input patch', async () => {
  const batches = []
  const client = loadClient({ frameInput: async (_lease, commands) => { batches.push(...commands) } })
  await openTab(client, 'https://example.com/', {
    presented: true,
    page: { scroll: () => ({ viewportWidth: 390, viewportHeight: 800, scrollX: 0, scrollY: 0, scrollWidth: 390, scrollHeight: 2000, atEnd: false }) },
  })
  const value = plain(await client.api.runCommand({ op: 'swipe', sessionId: 's1', args: { direction: 'up', distance: 200, startX: 150, startY: 500, steps: 4 }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  const seq = batches.map(command => `${command.method}:${command.params.type}`)
  assert.equal(seq[0], 'Input.dispatchTouchEvent:touchStart')
  assert.equal(seq[seq.length - 1], 'Input.dispatchTouchEvent:touchEnd')
  assert.equal(seq.filter(entry => entry.endsWith('touchMove')).length, 4, 'one touchMove per step')
  assert.deepEqual(plain(batches[0].params.touchPoints), [{ x: 150, y: 500 }])
  assert.deepEqual(plain(batches[batches.length - 1].params.touchPoints), [], 'the end lifts the finger')
  assert.deepEqual(value.from, { x: 150, y: 500 })
  assert.deepEqual(value.to, { x: 150, y: 300 })
})

test('click with touch:true taps with a real finger through the frame input patch', async () => {
  const batches = []
  const client = loadClient({ frameInput: async (_lease, commands) => { batches.push(...commands) } })
  await openTab(client, 'https://example.com/', {
    presented: true,
    page: { prepare: () => SAVE, syntheticClick: NO_DOM_EVENTS },
  })
  const value = plain(await client.api.runCommand({ op: 'click', sessionId: 's1', args: { ref: 'e4', touch: true }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.equal(value.method, 'touch')
  assert.deepEqual(batches.map(command => `${command.method}:${command.params.type}`), ['Input.dispatchTouchEvent:touchStart', 'Input.dispatchTouchEvent:touchEnd'])
  assert.equal(batches[0].params.touchPoints.length, 1)
  assert.deepEqual(plain(batches[1].params.touchPoints), [])
  assert.deepEqual(client.env.webviews[0].inputs, [], 'touch does not fall back to Electron input')
})

const CPU_PROFILE = {
  nodes: [
    { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 3] },
    { id: 2, callFrame: { functionName: 'slowThing', url: 'https://example.com/app.js', lineNumber: 41 } },
    { id: 3, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
  ],
  samples: [2, 2, 2, 3, 2],
  timeDeltas: [1000, 1000, 1000, 1000, 1000],
}

test('browser_profile samples the main thread and returns the hottest functions through the profile channel', async () => {
  const sent = []
  const frameProfile = async (_lease, commands) => {
    sent.push(...commands.map(command => command.method))
    return commands.map((command) => {
      if (command.method === 'Profiler.stop') return { profile: CPU_PROFILE }
      if (command.method === 'Performance.getMetrics') return { metrics: [{ name: 'ScriptDuration', value: 0.25 }, { name: 'LayoutDuration', value: 0.1 }, { name: 'LayoutCount', value: 7 }, { name: 'JSHeapUsedSize', value: 20 * 1048576 }] }
      return {}
    })
  }
  const client = loadClient({ frameProfile })
  await openTab(client, 'https://example.com/')
  const value = plain(await client.api.runCommand({ op: 'profile', sessionId: 's1', args: { durationMs: 60, top: 5 }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }))
  assert.ok(sent.includes('Profiler.start') && sent.includes('Profiler.stop'), 'it starts and stops sampling')
  assert.equal(value.sampleCount, 5)
  const hot = value.topFunctions[0]
  assert.equal(hot.functionName, 'slowThing')
  assert.equal(hot.url, 'https://example.com/app.js')
  assert.equal(hot.line, 42, 'the 0-based CDP line is reported 1-based')
  assert.equal(hot.selfMs, 4)
  assert.equal(hot.selfPercent, 100, 'idle time is excluded from the percentage')
  assert.ok(value.topFunctions.every(fn => fn.functionName !== '(idle)'), 'idle is not reported as a hot function')
  assert.equal(value.metrics.scriptMs, 250)
  assert.equal(value.metrics.layoutCount, 7)
  assert.equal(value.metrics.jsHeapUsedMB, 20)
})

test('browser_profile without the frame input patch asks for it instead of profiling', async () => {
  const client = loadClient()
  await openTab(client, 'https://example.com/')
  await assert.rejects(
    client.api.runCommand({ op: 'profile', sessionId: 's1', args: { durationMs: 60 }, policy: POLICY, guard: GUARD, timeoutMs: 5000 }),
    error => error.code === 'PROFILE_UNREACHABLE',
  )
})

test('the patch level is 0 without the patch, 1 for the patch of plugin 1.6 and the level a later patch names', () => {
  assert.equal(loadClient().api.patchLevel(), 0)
  assert.equal(loadClient({ frameInput: async () => true }).api.patchLevel(), 1)
  assert.equal(loadClient({ frameInput: async () => true, patchLevel: 2 }).api.patchLevel(), 2)
})

test('an emulated phone or tablet brings its Client Hints only together with its own user agent', () => {
  const { api } = loadClient()
  const phone = plain(api.deviceAgent({ device: 'pixel-8', userAgent: api.DEVICES['pixel-8'].userAgent }))
  assert.equal(phone.userAgent, api.DEVICES['pixel-8'].userAgent)
  assert.equal(phone.platform, 'Linux armv81')
  assert.deepEqual([phone.metadata.platform, phone.metadata.platformVersion, phone.metadata.model, phone.metadata.mobile], ['Android', '14.0.0', 'Pixel 8', true])
  assert.ok(phone.metadata.brands.length > 0, 'a Chromium phone has the brands of the engine')
  const iphone = plain(api.deviceAgent({ device: 'iphone-15', userAgent: api.DEVICES['iphone-15'].userAgent }))
  assert.deepEqual([iphone.platform, iphone.metadata.platform, iphone.metadata.brands, iphone.metadata.fullVersion], ['iPhone', 'iOS', [], ''], 'Safari has no brands')
  assert.equal(plain(api.deviceAgent({ device: 'tablet', userAgent: api.DEVICES.tablet.userAgent })).metadata.mobile, false)
  assert.equal(api.deviceAgent({ device: 'pixel-8', userAgent: 'Mozilla/5.0 Custom/1' }), undefined, 'hints of the preset would contradict a user agent of the agent')
  assert.equal(api.deviceAgent({ device: 'desktop' }), undefined)
  assert.equal(api.deviceAgent(undefined), undefined)
})

const PRECISE_COVERAGE = [
  {
    scriptId: '7',
    url: 'https://example.com/app.js',
    functions: [
      { functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 1000, count: 1 }, { startOffset: 400, endOffset: 900, count: 0 }] },
      { functionName: 'neverCalled', isBlockCoverage: true, ranges: [{ startOffset: 400, endOffset: 900, count: 0 }] },
    ],
  },
  { scriptId: '8', url: '', functions: [{ functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 50, count: 1 }] }] },
]

test('browser_profile coverage counts the JavaScript a page runs through a patch of level 2, and a new page process ends the run', async () => {
  const sent = []
  const frameProfile = async (_lease, commands) => {
    sent.push(plain(commands).map(command => [command.method, command.params]))
    return commands.map(command => (command.method === 'Profiler.takePreciseCoverage' ? { result: PRECISE_COVERAGE, timestamp: 1 } : {}))
  }
  const profileOf = client => args => client.api.runCommand({ op: 'profile', sessionId: 's1', args, policy: POLICY, guard: GUARD, timeoutMs: 5000 })

  const older = loadClient({ frameInput: async () => true, frameProfile })
  await openTab(older, 'https://example.com/')
  await assert.rejects(profileOf(older)({ coverage: 'start' }), error => error.code === 'PROFILE_UNREACHABLE' && /plugin 1\.7/.test(error.message))
  assert.deepEqual(sent, [], 'the patch of plugin 1.6 is not asked for coverage')

  const client = loadClient({ frameInput: async () => true, frameProfile, patchLevel: 2 })
  const { tab } = await openTab(client, 'https://example.com/')
  const profile = profileOf(client)
  await assert.rejects(profile({ coverage: 'stop' }), error => error.code === 'NOT_FOUND' && /no coverage run/.test(error.message))
  const started = plain(await profile({ coverage: 'start' }))
  assert.deepEqual([started.coverage, started.reloaded], ['started', false])
  assert.deepEqual(sent, [[['Profiler.enable', {}], ['Profiler.startPreciseCoverage', { callCount: false, detailed: true }]]])

  sent.length = 0
  await profile({ durationMs: 50 })
  assert.ok(!sent.flat().some(([method]) => method === 'Profiler.disable'), 'a CPU profile in between leaves the profiler on for the coverage')

  sent.length = 0
  const stopped = plain(await profile({ coverage: 'stop', top: 5 }))
  assert.deepEqual(sent[0], [['Profiler.takePreciseCoverage', {}], ['Profiler.stopPreciseCoverage', {}]])
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(sent.at(-1), [['Profiler.disable', {}]])
  assert.equal(stopped.coverage, 'stopped')
  assert.deepEqual([stopped.scriptCount, stopped.totalBytes, stopped.usedBytes, stopped.unusedBytes, stopped.unusedPercent], [1, 1000, 500, 500, 50], 'scripts without an address are left out')
  assert.deepEqual(stopped.files, [{ url: 'https://example.com/app.js', totalBytes: 1000, usedBytes: 500, unusedBytes: 500, unusedPercent: 50, neverRan: [{ name: 'neverCalled', bytes: 500 }] }])
  assert.ok(stopped.durationMs >= 0)
  await assert.rejects(profile({ coverage: 'stop' }), error => error.code === 'NOT_FOUND' && /no coverage run/.test(error.message), 'one stop per run')

  await profile({ coverage: 'start' })
  tab.lease = 'lease-of-a-new-process'
  await assert.rejects(profile({ coverage: 'stop' }), error => error.code === 'NOT_FOUND' && /the coverage run ended/.test(error.message))
})

const HEAP_PROFILE = {
  head: {
    callFrame: { functionName: '(root)', url: '', lineNumber: -1 },
    selfSize: 0,
    id: 1,
    children: [
      {
        callFrame: { functionName: 'onClick', url: 'https://example.com/app.js', lineNumber: 40 },
        selfSize: 0,
        id: 2,
        children: [{
          callFrame: { functionName: 'addRows', url: 'https://example.com/app.js', lineNumber: 20 },
          selfSize: 1500,
          id: 3,
          children: [{ callFrame: { functionName: 'makeRow', url: 'https://example.com/app.js', lineNumber: 11 }, selfSize: 3000, id: 4, children: [] }],
        }],
      },
      { callFrame: { functionName: '(V8 API)', url: '', lineNumber: -1 }, selfSize: 500, id: 5, children: [] },
    ],
  },
  samples: [{ size: 3000, nodeId: 4, ordinal: 1 }, { size: 1500, nodeId: 3, ordinal: 2 }, { size: 500, nodeId: 5, ordinal: 3 }],
}

test('browser_profile memory compares the page after garbage collections and names the functions that allocated what stays, only with the setting memoryProfiling', async () => {
  const sent = []
  let heap = 4 * 1048576
  let nodes = 800
  let notStarted = false
  const frameProfile = async (_lease, commands) => {
    sent.push(plain(commands).map(command => command.method))
    if (notStarted && commands.some(command => command.method === 'HeapProfiler.stopSampling')) throw new Error("Error invoking remote method 'dsh-desktop:browser-profile': Error: V8 sampling heap profiler was not started.")
    return commands.map((command) => {
      if (command.method === 'Performance.getMetrics') return { metrics: [{ name: 'JSHeapUsedSize', value: heap }, { name: 'Nodes', value: nodes }, { name: 'JSEventListeners', value: 40 }, { name: 'Documents', value: 1 }] }
      if (command.method === 'HeapProfiler.stopSampling') return { profile: HEAP_PROFILE }
      return {}
    })
  }
  const profileOf = client => args => client.api.runCommand({ op: 'profile', sessionId: 's1', args, policy: POLICY, guard: GUARD, timeoutMs: 5000 })

  const older = loadClient({ frameInput: async () => true, frameProfile })
  await openTab(older, 'https://example.com/')
  older.api.applySettings({ memoryProfiling: true })
  await assert.rejects(profileOf(older)({ memory: 'start' }), error => error.code === 'PROFILE_UNREACHABLE' && /plugin 1\.7/.test(error.message))
  assert.deepEqual(sent, [], 'the patch of plugin 1.6 is not asked for memory')

  const client = loadClient({ frameInput: async () => true, frameProfile, patchLevel: 2 })
  const { tab } = await openTab(client, 'https://example.com/')
  const profile = profileOf(client)
  await assert.rejects(profile({ memory: 'start' }), error => error.code === 'PROFILE_UNREACHABLE' && /setting memoryProfiling/.test(error.message))
  assert.deepEqual(sent, [], 'nothing is sampled while the setting is off')

  client.api.applySettings({ memoryProfiling: true })
  await assert.rejects(profile({ memory: 'stop' }), error => error.code === 'NOT_FOUND' && /no memory run/.test(error.message))
  const started = plain(await profile({ memory: 'start' }))
  assert.equal(started.memory, 'started')
  assert.deepEqual(started.before, { heapBytes: 4 * 1048576, nodes: 800, listeners: 40, documents: 1 })
  assert.deepEqual(sent, [
    ['HeapProfiler.stopSampling'],
    ['HeapProfiler.collectGarbage', 'Performance.enable', 'Performance.getMetrics'],
    ['HeapProfiler.enable', 'HeapProfiler.startSampling'],
  ], 'a sampling left over is stopped, and garbage is collected before the counts and the sampling')

  heap = 7 * 1048576
  nodes = 2000
  sent.length = 0
  const stopped = plain(await profile({ memory: 'stop', top: 5 }))
  assert.deepEqual(sent.slice(0, 2), [['HeapProfiler.collectGarbage', 'Performance.enable', 'Performance.getMetrics'], ['HeapProfiler.stopSampling']], 'garbage is collected before the profile is taken, so it holds only what stays')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(sent.at(-1), ['HeapProfiler.disable'])
  assert.equal(stopped.memory, 'stopped')
  assert.deepEqual([stopped.before.heapBytes, stopped.after.heapBytes, stopped.before.nodes, stopped.after.nodes], [4 * 1048576, 7 * 1048576, 800, 2000])
  assert.deepEqual([stopped.sampledBytes, stopped.outsideBytes, stopped.sampleCount, stopped.functionCount], [5000, 500, 3, 2], 'a stack without any script address is only summed up')
  assert.deepEqual(stopped.topFunctions[0], { functionName: 'makeRow', url: 'https://example.com/app.js', line: 12, bytes: 3000, percent: 60, via: 'addRows — https://example.com/app.js:21 ← onClick — https://example.com/app.js:41' })
  assert.deepEqual(stopped.topFunctions.map(fn => [fn.functionName, fn.percent, fn.via]), [['makeRow', 60, 'addRows — https://example.com/app.js:21 ← onClick — https://example.com/app.js:41'], ['addRows', 30, 'onClick — https://example.com/app.js:41']], 'the root is not a caller')
  await assert.rejects(profile({ memory: 'stop' }), error => error.code === 'NOT_FOUND' && /no memory run/.test(error.message), 'one stop per run')

  await profile({ memory: 'start' })
  notStarted = true
  await assert.rejects(profile({ memory: 'stop' }), error => error.code === 'NOT_FOUND' && /the memory run ended/.test(error.message), 'a page of another site runs in a process without the sampling')
  notStarted = false
  await profile({ memory: 'start' })
  tab.lease = 'lease-of-a-new-process'
  await assert.rejects(profile({ memory: 'stop' }), error => error.code === 'NOT_FOUND' && /the memory run ended/.test(error.message))
})

test('the early scripts a tab asks for: requests and the position with any early patch, sockets, closed shadow roots and the opener from level 2', async () => {
  const options = { frameInput: async () => true, frameEarly: async () => true }
  const older = loadClient(options)
  const { tab: oldTab } = await openTab(older, 'https://example.com/')
  older.api.applySettings({ networkCapture: 'bodies' })
  oldTab.openerLink = { tab: {}, id: 'p1' }
  assert.deepEqual(plain(oldTab.earlyFeatures()), [], 'the patch of plugin 1.6 has none of them')
  oldTab.openerLink = undefined

  const client = loadClient({ ...options, patchLevel: 2 })
  const { tab } = await openTab(client, 'https://example.com/')
  assert.deepEqual(plain(tab.earlyFeatures()), ['shadow'])
  client.api.applySettings({ networkCapture: 'headers' })
  assert.deepEqual(plain(tab.earlyFeatures()), ['sockets', 'shadow'], 'captured sockets are logged from the first one')
  client.api.applySettings({ networkCapture: 'off' })
  tab.openerLink = { tab: {}, id: 'p1' }
  assert.deepEqual(plain(tab.earlyFeatures()), ['shadow', 'opener'])
  client.api.applySettings({ popupLink: 'off' })
  assert.deepEqual(plain(tab.earlyFeatures()), ['shadow'], 'with popupLink off the popup has no opener')
  tab.openerLink = undefined
})

test('the patch capabilities name the cookie, network, fetch and frames channels, and a tab uses them only with the settings httpOnlyCookies, fullNetwork, fullMocks and crossSiteFrames', async () => {
  const channels = { frameInput: async () => true, frameProfile: async () => [], frameFocus: async () => true, frameEmulate: async () => true, frameEarly: async () => true, frameDrag: async () => ({ html5: true }), patchLevel: 2 }
  const info = async client => plain(await client.api.runCommand({ op: 'session', sessionId: 's1', args: { action: 'info' }, policy: POLICY })).capabilities
  const older = loadClient(channels)
  await openTab(older, 'https://example.com/')
  const before = await info(older)
  assert.deepEqual([before.cookies, before.jarCookies, before.current], [false, false, false], 'a patch without the cookie channel is older than the plugin')

  const client = loadClient({ ...channels, frameCookies: async () => ({ cookies: [] }) })
  const { tab } = await openTab(client, 'https://example.com/')
  const off = await info(client)
  assert.deepEqual([off.cookies, off.jarCookies, off.network, off.current], [true, false, false, false], 'a patch without the network channel is older than the plugin')
  assert.equal(tab.canJarCookies(), false)
  client.api.applySettings({ httpOnlyCookies: true })
  assert.equal((await info(client)).jarCookies, true)
  assert.equal(tab.canJarCookies(), true)

  const networked = loadClient({ ...channels, frameCookies: async () => ({ cookies: [] }), frameNetwork: async () => ({ active: true, last: 0 }) })
  await openTab(networked, 'https://example.com/')
  const later = await info(networked)
  assert.deepEqual([later.network, later.fetch, later.current], [true, false, false], 'a patch without the fetch channel is older than the plugin')

  const fetched = loadClient({ ...channels, frameCookies: async () => ({ cookies: [] }), frameNetwork: async () => ({ active: true, last: 0 }), frameFetch: async () => ({ active: false, rules: [] }) })
  await openTab(fetched, 'https://example.com/')
  const mocked = await info(fetched)
  assert.deepEqual([mocked.fetch, mocked.frames, mocked.current], [true, false, false], 'a patch without the frames channel is older than the plugin')

  const current = loadClient({ ...channels, frameCookies: async () => ({ cookies: [] }), frameNetwork: async () => ({ active: true, last: 0 }), frameFetch: async () => ({ active: false, rules: [] }), frameFrames: async () => ({ found: false }) })
  const opened = await openTab(current, 'https://example.com/')
  const now = await info(current)
  assert.deepEqual([now.network, now.fullNetwork, now.fetch, now.fullMocks, now.frames, now.crossSiteFrames, now.memory, now.memoryProfiling, now.proxy, now.current], [true, false, true, false, true, false, true, false, false, false], 'a patch without the proxy channel is older than the plugin')
  const proxied = loadClient({ ...channels, frameCookies: async () => ({ cookies: [] }), frameNetwork: async () => ({ active: true, last: 0 }), frameFetch: async () => ({ active: false, rules: [] }), frameFrames: async () => ({ found: false }), frameProxy: async () => ({ applied: false }), patchLevel: 3 })
  await openTab(proxied, 'https://example.com/')
  const newest = await info(proxied)
  assert.deepEqual([newest.proxy, newest.level, newest.current], [true, 3, true])
  assert.equal(opened.tab.canFullNetwork(), false)
  assert.equal(opened.tab.canFullMocks(), false)
  assert.equal(opened.tab.canReadFrames(), false)
  assert.equal(opened.tab.canMemory(), false)
  current.api.applySettings({ fullNetwork: true, fullMocks: true, crossSiteFrames: true, memoryProfiling: true })
  const all = await info(current)
  assert.deepEqual([all.fullNetwork, all.fullMocks, all.crossSiteFrames, all.memoryProfiling], [true, true, true, true])
  assert.equal(opened.tab.canFullNetwork(), true)
  assert.equal(opened.tab.canFullMocks(), true)
  assert.equal(opened.tab.canReadFrames(), true)
  assert.equal(opened.tab.canMemory(), true)
})

test('with httpOnlyCookies browser_storage works on the tab\'s cookie jar through the patch, HttpOnly cookies included', async () => {
  const requests = []
  let jar = [
    { name: 'sid', value: 'secret-1', domain: 'example.com', hostOnly: true, path: '/', secure: true, httpOnly: true, session: true, sameSite: 'lax' },
    { name: 'theme', value: 'dark', domain: '.example.com', hostOnly: false, path: '/', secure: false, httpOnly: false, session: false, expirationDate: 2_000_000_000, sameSite: 'unspecified' },
  ]
  const frameCookies = async (lease, request) => {
    requests.push({ lease, request: plain(request) })
    if (request.action === 'get') return { cookies: jar }
    if (request.action === 'remove') {
      jar = jar.filter(item => item.name !== request.cookies[0].name)
      return { removed: 1 }
    }
    return request.cookies[0].name === 'bad' ? { set: 0, failed: [{ index: 0, error: 'Failed to set cookie' }] } : { set: request.cookies.length, failed: [] }
  }
  const client = loadClient({ frameInput: async () => true, frameCookies, patchLevel: 2 })
  const pageCalls = []
  const areas = { cookies: { count: 1, items: [{ name: 'theme', size: 4 }] }, localStorage: { count: 1, items: [{ name: 'token', size: 5 }] }, sessionStorage: { count: 0, items: [] } }
  const { tab } = await openTab(client, 'https://example.com/app?code=one-time', { page: { storage: (args) => { pageCalls.push(args); return { origin: 'https://example.com', areas } } } })
  const storage = args => client.api.runCommand({ op: 'storage', sessionId: 's1', args, policy: POLICY, timeoutMs: 5000 })

  await storage({ action: 'list' })
  assert.equal(pageCalls.length, 1, 'without the setting the page lists its own cookies')
  await assert.rejects(storage({ action: 'set', area: 'cookies', name: 'x', value: '1', cookie: { httpOnly: true } }), error => error.code === 'COOKIES_UNREACHABLE')
  assert.deepEqual(requests, [])

  client.api.applySettings({ httpOnlyCookies: true })
  const listed = plain(await storage({ action: 'list' }))
  assert.equal(listed.jar, true)
  assert.deepEqual(listed.areas.localStorage, areas.localStorage, 'the other areas still come from the page')
  assert.deepEqual(listed.areas.cookies, {
    count: 2,
    items: [
      { name: 'sid', size: 8, domain: 'example.com', path: '/', httpOnly: true, secure: true, sameSite: 'Lax', expires: 'session' },
      { name: 'theme', size: 4, domain: '.example.com', path: '/', httpOnly: false, secure: false, sameSite: 'unset', expires: new Date(2_000_000_000_000).toISOString() },
    ],
  })
  assert.deepEqual(requests.at(-1), { lease: tab.lease, request: { action: 'get', urls: ['https://example.com/app'] } }, 'the address goes without its query')
  assert.ok(!JSON.stringify(listed).includes('secret-1'), 'a list never carries values')

  const got = plain(await storage({ action: 'get', area: 'cookies', name: 'sid' }))
  assert.deepEqual(got.items.map(item => [item.name, item.value, item.httpOnly]), [['sid', 'secret-1', true]])

  const set = plain(await storage({ action: 'set', area: 'cookies', name: 'flag', value: 'on', cookie: { httpOnly: true, sameSite: 'none', path: '/app', domain: '.Example.com', maxAgeSeconds: 60 } }))
  assert.equal(set.ok, true)
  const placed = requests.at(-1).request.cookies[0]
  assert.ok(Math.abs(placed.expirationDate - (Date.now() / 1000 + 60)) < 5, JSON.stringify(placed))
  assert.deepEqual({ ...placed, expirationDate: 0 }, { url: 'https://example.com/app', name: 'flag', value: 'on', path: '/app', domain: '.example.com', secure: true, httpOnly: true, expirationDate: 0, sameSite: 'no_restriction' })
  const refused = plain(await storage({ action: 'set', area: 'cookies', name: 'bad', value: 'x' }))
  assert.equal(refused.ok, false)
  assert.match(refused.note, /Failed to set cookie/)
  await assert.rejects(storage({ action: 'set', area: 'cookies', name: 'a=b', value: 'x' }), error => error.code === 'INVALID_ARGS')
  await assert.rejects(storage({ action: 'set', area: 'cookies', name: 'ok', value: 'a;b' }), error => error.code === 'INVALID_ARGS')

  const removed = plain(await storage({ action: 'delete', area: 'cookies', name: 'sid' }))
  assert.equal(removed.ok, true)
  assert.deepEqual(requests.find(item => item.request.action === 'remove').request, { action: 'remove', cookies: [{ url: 'https://example.com/', name: 'sid' }] })
  assert.equal(pageCalls.length, 2, 'only a list asks the page, for its other areas')

  const lan = loadClient({ frameInput: async () => true, frameCookies, patchLevel: 2 })
  lan.api.applySettings({ httpOnlyCookies: true })
  const lanCalls = []
  await openTab(lan, 'http://devbox:8080/', { page: { storage: (args) => { lanCalls.push(args); return { origin: 'http://devbox:8080', areas } } } })
  const asked = requests.length
  await lan.api.runCommand({ op: 'storage', sessionId: 's1', args: { action: 'list' }, policy: POLICY, timeoutMs: 5000 })
  assert.equal(lanCalls.length, 1, 'a host the cookie channel does not take keeps the page\'s own cookies')
  await assert.rejects(
    lan.api.runCommand({ op: 'storage', sessionId: 's1', args: { action: 'set', area: 'cookies', name: 'x', value: '1', cookie: { httpOnly: true } }, policy: POLICY, timeoutMs: 5000 }),
    error => error.code === 'COOKIES_UNREACHABLE' && /dotted name/.test(error.message),
  )
  assert.equal(requests.length, asked)
})

test('with httpOnlyCookies a saved sign-in takes its cookies from the cookie jar and puts them straight back, within the site policy', async () => {
  const requests = []
  const sid = { name: 'sid', value: 's-1', domain: 'app.example.com', hostOnly: true, path: '/', secure: true, httpOnly: true, session: true, sameSite: 'lax' }
  const sso = { name: 'sso', value: 't-2', domain: '.example.com', hostOnly: false, path: '/', secure: true, httpOnly: true, session: false, expirationDate: 2_000_000_000, sameSite: 'no_restriction' }
  const ad = { name: 'ad', value: 'x', domain: '.ads.example.com', hostOnly: false, path: '/', secure: false, httpOnly: false, session: true, sameSite: 'unspecified' }
  const frameCookies = async (_lease, request) => {
    requests.push(plain(request))
    if (request.action === 'get') return { cookies: request.urls ? [sid] : [sid, sso, ad] }
    return { set: request.cookies.length - 1, failed: [{ index: 1, error: 'Failed to set cookie' }] }
  }
  let saved
  const client = loadClient({
    frameInput: async () => true,
    frameCookies,
    patchLevel: 2,
    fetch: async url => (String(url).includes('/blob') ? new Response(JSON.stringify(saved)) : new Response('{}', { status: 404 })),
  })
  client.api.applySettings({ httpOnlyCookies: true })
  const applied = []
  await openTab(client, 'https://app.example.com/home', {
    page: {
      stateCollect: () => ({ host: 'app.example.com', origin: 'https://app.example.com', secure: true, cookies: [{ name: 'visible', value: 'v' }], localStorage: [{ name: 'token', value: 'tok' }] }),
      stateApply: (part) => {
        applied.push(part)
        return { origin: part.origin, cookies: part.cookies.length, stored: part.localStorage.length, failed: [] }
      },
    },
  })
  const policy = { allowedHosts: ['*'], blockedHosts: ['ads.example.com'] }
  const collected = plain(await client.api.runCommand({ op: 'stateCollect', sessionId: 's1', args: { sites: ['example.com'] }, policy, timeoutMs: 5000 }))
  assert.equal(collected.jar, true)
  assert.deepEqual(requests, [{ action: 'get', urls: ['https://app.example.com/home'] }, { action: 'get', domains: ['example.com'] }])
  assert.deepEqual(collected.state.cookies, [
    { name: 'sid', value: 's-1', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'sso', value: 't-2', domain: '.example.com', path: '/', expires: 2_000_000_000, httpOnly: true, secure: true, sameSite: 'None' },
  ], 'the page\'s copy of its cookies is not used, and a blocked site is left out')
  assert.deepEqual(collected.state.origins, [{ origin: 'https://app.example.com', localStorage: [{ name: 'token', value: 'tok' }] }])

  requests.length = 0
  saved = {
    origins: collected.state.origins,
    cookies: [
      ...collected.state.cookies,
      { name: 'ad', value: 'x', domain: '.ads.example.com', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' },
      { name: 'old', value: 'o', domain: 'app.example.com', path: '/', expires: 1000, httpOnly: false, secure: false, sameSite: 'Lax' },
      { name: 'lan', value: 'l', domain: 'devbox', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' },
      { name: 'lanSid', value: 's', domain: 'devbox', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
    ],
  }
  const loaded = plain(await client.api.runCommand({ op: 'stateApply', sessionId: 's1', args: { token: 'blob-1' }, policy, timeoutMs: 5000 }))
  assert.deepEqual(requests, [{
    action: 'set',
    cookies: [
      { url: 'https://app.example.com/', name: 'sid', value: 's-1', path: '/', secure: true, httpOnly: true, sameSite: 'lax' },
      { url: 'https://example.com/', name: 'sso', value: 't-2', domain: '.example.com', path: '/', secure: true, httpOnly: true, expirationDate: 2_000_000_000, sameSite: 'no_restriction' },
    ],
  }], 'one batch of the cookies that fit, of sites the agent may open')
  assert.deepEqual(loaded.jar, { set: 1, refused: 1, outside: 1 })
  assert.deepEqual([loaded.httpOnly, loaded.expired], [1, 1], 'an HttpOnly cookie of a host the channel does not take stays out')
  assert.deepEqual(applied, [{ origin: 'https://app.example.com', cookies: [], localStorage: [{ name: 'token', value: 'tok' }] }], 'the page gets only its localStorage')
  assert.deepEqual(loaded.applied.map(item => [item.tabId, item.cookies, item.values]), [['t1', 1, 1]])
  assert.deepEqual(loaded.waiting, { hosts: ['devbox'], origins: [] }, 'a page of that host still gets the cookies it may set')
})

test('with fullNetwork browser_network_requests lists every request from the patch\'s network log, with the page\'s mocks and sockets, secrets masked', async () => {
  const requests = []
  const big = `<html>${'x'.repeat(25_000)}</html>`
  const entries = [
    { seq: 1, url: 'https://app.example/app.js', method: 'GET', type: 'Script', start: 1000, initiator: { type: 'parser', url: 'https://app.example/' }, requestHeaders: { accept: '*/*' }, hasPostData: false, done: true, status: 200, mimeType: 'application/javascript', durationMs: 10, size: 5000 },
    { seq: 2, url: 'https://app.example/login?next=%2Fhome', method: 'POST', type: 'Fetch', start: 1100, initiator: { type: 'script', url: 'https://app.example/app.js', line: 7 }, requestHeaders: { 'content-type': 'application/json', 'x-api-key': 'k-123', cookie: '••••' }, hasPostData: true, done: true, status: 200, statusText: 'OK', mimeType: 'application/json', protocol: 'h2', remote: '203.0.113.5:443', responseHeaders: { 'content-type': 'application/json', 'set-cookie': '••••' }, durationMs: 120, size: 321 },
    { seq: 3, url: 'https://cdn.example/logo.png', method: 'GET', type: 'Image', start: 1200, initiator: { type: 'parser' }, requestHeaders: {}, hasPostData: false, done: true, status: 200, mimeType: 'image/png', durationMs: 30, size: 2048 },
    { seq: 4, url: 'https://api.other.example/data', method: 'GET', type: 'Fetch', start: 1300, initiator: { type: 'script' }, requestHeaders: {}, hasPostData: false, done: true, error: 'net::ERR_FAILED', cors: 'MissingAllowOriginHeader', durationMs: 15 },
    { seq: 5, url: 'http://app.example/old', method: 'GET', type: 'Document', start: 1400, initiator: { type: 'other' }, requestHeaders: {}, hasPostData: false, done: true, status: 301, statusText: 'Moved Permanently', responseHeaders: { location: 'https://app.example/new' }, redirectedTo: 'https://app.example/new', durationMs: 5 },
    { seq: 6, url: 'wss://live.app.example/feed', method: 'GET', type: 'WebSocket', start: 1500, initiator: { type: 'script' }, requestHeaders: {}, hasPostData: false, done: false, status: 101, sent: 1, received: 2 },
    { seq: 7, url: 'https://pay.example/frame?access_token=t0k', method: 'GET', type: 'Document', start: 1600, initiator: { type: 'parser' }, requestHeaders: {}, hasPostData: false, from: 'iframe', done: true, status: 200, mimeType: 'text/html', durationMs: 40, size: 25_100 },
    { seq: 8, url: 'https://app.example/poll', method: 'GET', type: 'XHR', start: 1700, initiator: { type: 'script' }, requestHeaders: {}, hasPostData: false, done: false },
  ]
  const bodies = {
    '2:response': { body: '{"user":"ann","token":"abc123","greeting":"hi"}', base64Encoded: false, truncated: false },
    '2:request': { body: '{"login":"ann","p":"Sesame-42","password":"Sesame-42"}', truncated: false },
    '3:response': { body: 'iVBORw0KGgo=', base64Encoded: true, truncated: false },
    '7:response': { body: big, base64Encoded: false, truncated: false },
  }
  let lose = false
  const frameNetwork = async (lease, request) => {
    requests.push({ lease, request: plain(request) })
    if (request.action === 'start') return { active: true, last: 0 }
    if (request.action === 'stop') return { active: false }
    if (request.action === 'list') {
      if (lose) {
        lose = false
        return { active: false, last: 0, dropped: 0, entries: [] }
      }
      return { active: true, headers: true, bodies: true, last: 8, dropped: 2, entries: structuredClone(entries) }
    }
    const body = bodies[`${request.seq}:${request.part}`]
    if (!body) throw new Error('desktop browser: the request is not in the network log')
    return body
  }
  let pageCleared = false
  const pageCalls = []
  const page = {
    network: (args) => {
      pageCalls.push(args)
      const shown = pageCleared ? [] : [
        { method: 'GET', url: 'https://app.example/api/me', type: 'fetch', status: 200, durationMs: 0, mocked: 'm1', at: 1350 },
        { method: 'GET', url: 'wss://live.app.example/feed', type: 'websocket', status: 101, durationMs: 500, at: 1501, socket: { id: 'w1', state: 'open', sent: 1, received: 2 } },
      ]
      if (args.clear) pageCleared = true
      return { url: 'https://app.example/', title: 'App', entries: shown, total: shown.length, capture: 'headers and bodies', note: 'page note' }
    },
    typedSecrets: () => ['Sesame-42'],
  }
  const client = loadClient({ frameInput: async () => true, frameNetwork, patchLevel: 2 })
  client.api.applySettings({ fullNetwork: true, networkCapture: 'bodies' })
  const { tab } = await openTab(client, 'https://app.example/', { page })
  await until(() => requests.length > 0)
  assert.deepEqual(requests[0], { lease: tab.lease, request: { action: 'start', headers: true, bodies: true } }, 'a new guest starts the log before its first page')
  const network = args => client.api.runCommand({ op: 'network', sessionId: 's1', args, policy: POLICY, timeoutMs: 5000 })

  requests.length = 0
  const listed = plain(await network({ includeHeaders: true, includeBodies: true, limit: 100 }))
  assert.deepEqual(pageCalls.at(-1), { pageOnly: true, limit: 1000, clear: false, includeHeaders: true, includeBodies: true }, 'the page adds only its mocks and sockets')
  const hidden = '••••'
  assert.deepEqual(listed.entries, [
    { id: 1, method: 'GET', url: 'https://app.example/app.js', type: 'script', status: 200, durationMs: 10, size: 5000, reqHeaders: { accept: '*/*' } },
    {
      id: 2, method: 'POST', url: 'https://app.example/login?next=%2Fhome', type: 'fetch', status: 200, durationMs: 120, size: 321,
      reqHeaders: { 'content-type': 'application/json', 'x-api-key': hidden, cookie: hidden }, resHeaders: { 'content-type': 'application/json', 'set-cookie': hidden },
      reqBody: `{"login":"ann","p":"${hidden}","password":"${hidden}"}`, body: `{"user":"ann","token":"${hidden}","greeting":"hi"}`,
    },
    { id: 3, method: 'GET', url: 'https://cdn.example/logo.png', type: 'image', status: 200, durationMs: 30, size: 2048 },
    { id: 4, method: 'GET', url: 'https://api.other.example/data', type: 'fetch', durationMs: 15, error: 'net::ERR_FAILED, CORS MissingAllowOriginHeader' },
    { method: 'GET', url: 'https://app.example/api/me', type: 'fetch', status: 200, durationMs: 0, mocked: 'm1' },
    { id: 5, method: 'GET', url: 'http://app.example/old', type: 'document', status: 301, durationMs: 5, redirect: 'https://app.example/new', resHeaders: { location: 'https://app.example/new' } },
    { method: 'GET', url: 'wss://live.app.example/feed', type: 'websocket', status: 101, durationMs: 500, socket: { id: 'w1', state: 'open', sent: 1, received: 2 } },
    { id: 7, method: 'GET', url: `https://pay.example/frame?access_token=${hidden}`, type: 'document', status: 200, durationMs: 40, size: 25_100, frame: 'iframe' },
    { id: 8, method: 'GET', url: 'https://app.example/poll', type: 'xhr', pending: true },
  ], 'in order of start, the socket the page knows once, bodies of fetch/XHR only')
  assert.equal(listed.total, 9)
  assert.deepEqual(requests.map(item => item.request.action), ['list', 'body', 'body'])
  assert.deepEqual(requests.filter(item => item.request.action === 'body').map(item => `${item.request.seq}:${item.request.part}`).sort(), ['2:request', '2:response'])
  assert.match(listed.note, /every request: the network log of the DSH patch \(setting fullNetwork\) keeps the last 1000 requests.*; 2 older ones are gone/i)
  for (const secret of ['k-123', 'abc123', 'Sesame-42', 't0k']) assert.ok(!JSON.stringify(listed).includes(secret), `${secret} is masked`)
  assert.equal(plain(await network({ type: 'document' })).entries.map(entry => entry.id).join(','), '5,7')
  assert.equal(plain(await network({ failedOnly: true })).entries.map(entry => entry.id).join(','), '4')
  assert.equal(plain(await network({ filter: '/login' })).entries.map(entry => entry.id).join(','), '2')
  assert.equal(plain(await network({ limit: 2 })).entries.map(entry => entry.id).join(','), '7,8')

  const login = plain(await network({ id: 2 }))
  const shownBody = `{"user":"ann","token":"${hidden}","greeting":"hi"}`
  assert.deepEqual(login.request, {
    id: 2, method: 'POST', url: 'https://app.example/login?next=%2Fhome', type: 'fetch', status: 200, durationMs: 120, size: 321,
    reqHeaders: { 'content-type': 'application/json', 'x-api-key': hidden, cookie: hidden }, resHeaders: { 'content-type': 'application/json', 'set-cookie': hidden },
    at: new Date(1100).toISOString(), statusText: 'OK', mimeType: 'application/json', protocol: 'h2', remote: '203.0.113.5:443',
    initiator: { type: 'script', url: 'https://app.example/app.js', line: 7 },
    requestBody: { text: `{"login":"ann","p":"${hidden}","password":"${hidden}"}`, truncated: false },
    responseBody: { text: shownBody, offset: 0, length: shownBody.length },
  })
  const frame = plain(await network({ id: 7 })).request
  assert.deepEqual([frame.frame, frame.responseBody.text.length, frame.responseBody.offset, frame.responseBody.length, frame.responseBody.next], ['iframe', 20_000, 0, big.length, 20_000])
  const rest = plain(await network({ id: 7, offset: 20_000 })).request.responseBody
  assert.deepEqual([rest.text, rest.next], [big.slice(20_000), undefined])
  assert.deepEqual(plain(await network({ id: 3 })).request.responseBody, { binary: true, bytes: 9, truncated: false })
  const moved = plain(await network({ id: 5 })).request
  assert.deepEqual([moved.redirect, 'responseBody' in moved], ['https://app.example/new', false], 'a redirect has no body')
  await assert.rejects(network({ id: 99 }), error => error.code === 'NOT_FOUND' && /last 1000 requests/.test(error.message))

  await network({ clear: true })
  const cleared = plain(await network({}))
  assert.deepEqual([cleared.entries, cleared.total], [[], 0], 'clear hides what was read, in the log and in the page')
  lose = true
  requests.length = 0
  const restarted = plain(await network({}))
  assert.deepEqual(requests.map(item => item.request.action), ['list', 'start', 'list'], 'a log the guest lost starts again')
  assert.match(restarted.note, /it had to start again/)
  assert.equal(restarted.total, 8, 'a new log numbers its requests from the start again, so the old clear does not hide them')

  client.api.applySettings({ networkCapture: 'headers' })
  assert.equal(await tab.syncNetworkLog(), true)
  assert.deepEqual(requests.at(-1).request, { action: 'start', headers: true, bodies: false })
  client.api.applySettings({ fullNetwork: false })
  assert.equal(await tab.syncNetworkLog(), false)
  assert.deepEqual(requests.at(-1).request, { action: 'stop' })
  assert.equal(plain(await network({})).note, 'page note', 'without fullNetwork the page lists its own requests')
  await assert.rejects(network({ id: 1 }), error => error.code === 'INVALID_ARGS')
})

test('with fullMocks a browser_mock rule with types goes to the patch\'s fetch channel, which counts its hits; without the setting it is refused', async () => {
  const requests = []
  let stats = { active: true, rules: [] }
  let refuse = false
  const frameFetch = async (lease, request) => {
    requests.push({ lease, request: plain(request) })
    if (request.action === 'stats') return stats
    if (refuse) throw new Error("Error invoking remote method 'dsh-desktop:browser-fetch': Error: desktop browser: Fetch.enable failed")
    return { active: request.rules.length > 0, rules: request.rules.map(rule => ({ id: rule.id, hits: 0, ...(rule.left === undefined ? {} : { left: rule.left }) })) }
  }
  const synced = []
  const client = loadClient({ frameInput: async () => true, frameFetch, patchLevel: 2 })
  const { tab } = await openTab(client, 'https://app.example/', { page: { mockSet: (args) => { synced.push(args.rules); return { count: args.rules.length } } } })
  await until(() => tab.ready)
  const mock = args => client.api.runCommand({ op: 'mock', sessionId: 's1', args, policy: POLICY, timeoutMs: 5000 })
  const script = { url: 'https://cdn.example/*.js', types: ['script'], status: 200, body: 'window.patched = true', contentType: 'text/javascript;charset=UTF-8', headers: [], times: 2 }
  await assert.rejects(mock({ action: 'add', rule: script }), error => error.code === 'INVALID_ARGS' && /setting fullMocks/.test(error.message) && !/DSH patch/.test(error.message))
  assert.deepEqual([requests.length, tab.mocks.length], [0, 0])

  client.api.applySettings({ fullMocks: true })
  const ask = plain(await mock({ action: 'add', rule: { ...script, types: ['script', 'document'] }, scripts: { ask: true, hosts: [] } }))
  assert.match(ask.needsApproval.reason, /^replace the page's script and document requests on app\.example: any method https:\/\/cdn\.example\/\*\.js \(script, document\) → 200/)
  assert.deepEqual(requests, [], 'nothing reaches the browser before the user agrees')
  const added = plain(await mock({ action: 'add', rule: script }))
  assert.deepEqual([added.inBrowser, added.fromFirstRequest, added.mock], [true, true, { id: 'm1', summary: 'any method https://cdn.example/*.js (script) → 200 text/javascript;charset=UTF-8 (21 bytes)', hits: 0, left: 2 }])
  assert.deepEqual(requests, [{ lease: tab.lease, request: { action: 'set', rules: [{ id: 'm1', url: 'https://cdn.example/*.js', types: ['script'], status: 200, body: 'window.patched = true', contentType: 'text/javascript;charset=UTF-8', left: 2 }] } }])
  assert.deepEqual(synced.at(-1), [], 'the page runtime answers no rule with types')
  assert.equal(tab.earlyFeatures().includes('network'), false, 'nor does the early script wait for one')

  const pixel = plain(await mock({ action: 'add', rule: { url: '/pixel.gif', types: ['image'], status: 200, body: 'R0lGODlhAQABAAAAACw=', base64: true, headers: [] } }))
  assert.equal(pixel.mock.summary, 'any method /pixel.gif (image) → 200 (14 bytes)')
  assert.equal(requests.at(-1).request.rules[1].base64, true)
  await mock({ action: 'add', rule: { url: '/api/users', status: 200, body: '[]', contentType: 'application/json', headers: [] } })
  assert.deepEqual(synced.at(-1).map(rule => rule.id), ['m3'], 'the page answers the fetch/XHR rule')
  assert.equal(requests.filter(item => item.request.action === 'set').length, 2, 'which leaves the fetch rules as they are')

  stats = { active: true, rules: [{ id: 'm1', hits: 2, left: 0 }, { id: 'm2', hits: 1 }] }
  const listed = plain(await mock({ action: 'list' }))
  assert.deepEqual(listed.mocks.map(rule => [rule.id, rule.hits, rule.left]), [['m1', 2, 0], ['m2', 1, undefined], ['m3', 0, undefined]])
  assert.equal(tab.state.mockHits, 3)
  stats = { active: false, rules: [] }
  requests.length = 0
  await mock({ action: 'list' })
  assert.deepEqual(requests.map(item => item.request.action), ['stats', 'set'], 'a guest that lost the rules gets them again')
  assert.equal(requests[1].request.rules[0].left, 0, 'with what is left of them')
  stats = { active: true, rules: [{ id: 'm1', hits: 0, left: 0 }, { id: 'm2', hits: 1 }] }
  await mock({ action: 'list' })
  assert.deepEqual([tab.mocks[1].hits, tab.state.mockHits], [2, 4], 'and counts on from there')

  refuse = true
  await assert.rejects(mock({ action: 'add', rule: { url: '/down', types: ['document'], status: 503, body: 'down', headers: [] } }), error => error.code === 'MOCK_FAILED' && /Fetch\.enable failed/.test(error.message) && !/invoking remote method/.test(error.message))
  assert.deepEqual(plain(tab.mocks.map(rule => rule.id)), ['m1', 'm2', 'm3'], 'a rule DSH refused is not kept')
  refuse = false

  requests.length = 0
  await mock({ action: 'remove', id: 'm1' })
  assert.deepEqual(requests.map(item => item.request.rules.map(rule => rule.id)), [['m2']])
  client.api.applySettings({ fullMocks: false })
  client.api.manager.dropFetchMocks()
  await until(() => requests.length === 2)
  assert.deepEqual(requests[1].request, { action: 'set', rules: [] }, 'fullMocks off: the guest pauses nothing')
  assert.deepEqual(plain(tab.mocks.map(rule => rule.id)), ['m3'], 'and the rules with types are gone')
})

test('with crossSiteFrames a snapshot shows what frames of other sites hold, and their refs click, hover and type inside them', async () => {
  const PAY = {
    url: 'https://pay.example/frame',
    title: 'Pay',
    viewport: { width: 400, height: 300 },
    truncated: false,
    nodes: [
      { d: 0, role: 'heading', name: 'Card details', states: ['level=2'], ref: true, node: [0], box: [8, 8, 200, 24] },
      { d: 0, role: 'text', name: 'Enter your card' },
      { d: 0, role: 'label', name: 'Card number' },
      { d: 1, role: 'text', name: 'Card number' },
      { d: 1, role: 'textbox', name: 'Card number', value: '••••', ref: true, node: [1, 0], box: [8, 40, 180, 20] },
      { d: 0, role: 'checkbox', name: 'Save card', ref: true, node: [2], box: [8, 70, 13, 13] },
      { d: 0, role: 'button', name: 'Pay', ref: true, node: [3], box: [8, 100, 60, 24] },
      { d: 0, role: 'link', name: 'Terms', href: 'https://pay.example/terms', ref: true, node: [4], box: [80, 104, 40, 16] },
      { d: 0, role: 'iframe', ref: true, node: [5], box: [8, 140, 200, 60], frame: [0], content: [10, 142, 196, 56, 196, 56] },
    ],
  }
  const ADS = { url: 'https://ads.example/', title: '', viewport: { width: 196, height: 56 }, truncated: false, nodes: [{ d: 0, role: 'button', name: 'Close ad', ref: true, node: [0], box: [2, 2, 40, 20] }] }
  const card = { length: 4, focused: false }
  let payName = 'Pay'
  const meta = (role, name, extra = {}) => ({ role, tag: role === 'textbox' ? 'input' : role, type: role === 'textbox' ? 'text' : '', name, text: '', password: false, card: false, secret: false, editable: false, disabled: false, focused: false, value: '', valueLength: 0, ...extra })
  const elements = {
    '0|1.0': () => ({ box: [8, 40, 180, 20], self: ['textbox', 'Card number'], meta: meta('textbox', 'Card number', { card: true, secret: true, editable: true, focused: card.focused, value: '•'.repeat(Math.min(card.length, 12)), valueLength: card.length }) }),
    '0|2': () => ({ box: [8, 70, 13, 13], self: ['checkbox', 'Save card'], meta: meta('checkbox', 'Save card', { tag: 'input', type: 'checkbox' }) }),
    '0|3': () => ({ box: [8, 100, 60, 24], self: ['button', payName], meta: meta('button', payName, { text: payName }) }),
    '0|5': () => ({ box: [8, 140, 200, 60], content: [10, 142, 196, 56, 196, 56], self: ['iframe', ''], meta: meta('iframe', '') }),
    '0.0|0': () => ({ box: [2, 2, 40, 20], self: ['button', 'Close ad'], meta: meta('button', 'Close ad') }),
  }
  const reads = { 0: PAY, '0.0': ADS }
  const requests = []
  const frameFrames = async (lease, request) => {
    requests.push(plain(request))
    const path = request.path.join('.')
    if (request.action === 'read') return reads[path]
    const element = elements[`${path}|${request.node.join('.')}`]
    return element ? { found: true, viewport: reads[path].viewport, covered: null, peers: [1, 0], ...element() } : { found: false, viewport: reads[path].viewport }
  }
  const sent = []
  const frameInput = async (_lease, commands) => {
    for (const command of commands) {
      sent.push(command)
      if (command.params.type === 'mousePressed' && Math.abs(command.params.x - 198) < 1 && Math.abs(command.params.y - 100) < 1) card.focused = true
      if (command.method === 'Input.insertText') card.length = command.params.text.length
    }
    return true
  }
  const FALLBACK = '- iframe [ref=e2] (a frame from pay.example: its content is not inspected; click inside it at points from a screenshot, and type after clicking a field)'
  const client = loadClient({ frameInput, frameFrames, patchLevel: 2 })
  await openTab(client, 'https://shop.example/', {
    page: {
      snapshot: args => ({
        url: 'https://shop.example/',
        title: 'Shop',
        outline: ['- heading "Shop" [ref=e1] [level=1]', args.frameRead ? '- iframe [ref=e2] (a frame from pay.example):' : FALLBACK, '- button "Done" [ref=e3]'].join('\n'),
        truncated: false,
        maxChars: 12_000,
        dialogs: 0,
        ...(args.frameRead ? { frames: [{ line: 1, depth: 0, ref: 'e2', site: 'pay.example', path: [0], layout: { width: 400, height: 300 }, fallback: FALLBACK }] } : {}),
      }),
      frameBox: args => ({ x: 100, y: 50, width: 400, height: 300, scale: 1, layout: { width: 400, height: 300 }, viewport: { width: 1280, height: 800 }, site: 'pay.example', path: [0], selectors: ['iframe#pay'], description: 'iframe', ...(args.probe ? { obscuredBy: '' } : {}) }),
      focusIn: () => ({ focused: card.focused }),
    },
  })
  const run = (op, args, extra = {}) => client.api.runCommand({ op, sessionId: 's1', args, policy: POLICY, guard: GUARD, timeoutMs: 5000, ...extra })
  const outline = async (extra = {}) => plain(await run('snapshot', {}, extra)).outline

  assert.equal(await outline(), ['- heading "Shop" [ref=e1] [level=1]', FALLBACK, '- button "Done" [ref=e3]'].join('\n'), 'off by default: the frame stays a box')
  assert.deepEqual(requests, [])
  await assert.rejects(run('click', { ref: 'f1e4' }), error => error.code === 'STALE_REF')

  client.api.applySettings({ crossSiteFrames: true })
  const expected = [
    '- heading "Shop" [ref=e1] [level=1]',
    '- iframe [ref=e2] (a frame from pay.example):',
    '  - /url: https://pay.example/frame',
    '  - heading "Card details" [ref=f1e1] [level=2]',
    '  - text: Enter your card',
    '  - label "Card number":',
    '    - textbox "Card number" [ref=f1e2]: ••••',
    '  - checkbox "Save card" [ref=f1e3]',
    '  - button "Pay" [ref=f1e4]',
    '  - link "Terms" [ref=f1e5]:',
    '    - /url: https://pay.example/terms',
    '  - iframe [ref=f1e6] (a frame from ads.example):',
    '    - /url: https://ads.example/',
    '    - button "Close ad" [ref=f2e1]',
    '- button "Done" [ref=e3]',
  ].join('\n')
  assert.equal(await outline(), expected)
  assert.deepEqual(requests.map(request => [request.action, request.path]), [['read', [0]], ['read', [0, 0]]])
  assert.equal(await outline(), expected, 'the same frames and elements keep their refs')
  assert.equal(await outline({ args: { interactiveOnly: true } }), [
    '- heading "Shop" [ref=e1] [level=1]',
    '- iframe [ref=e2] (a frame from pay.example):',
    '  - textbox "Card number" [ref=f1e2]: ••••',
    '  - checkbox "Save card" [ref=f1e3]',
    '  - button "Pay" [ref=f1e4]',
    '  - link "Terms" [ref=f1e5]',
    '  - iframe [ref=f1e6] (a frame from ads.example):',
    '    - button "Close ad" [ref=f2e1]',
    '- button "Done" [ref=e3]',
  ].join('\n'))

  const ask = plain(await run('click', { ref: 'f1e4' }))
  assert.match(ask.needsApproval.reason, /^a possibly irreversible action: click button "Pay" on shop\.example/)
  assert.deepEqual(sent, [], 'nothing is clicked before the user agrees')
  requests.length = 0
  const clicked = plain(await run('click', { ref: 'f1e4', approved: ask.needsApproval.token }))
  assert.deepEqual([clicked.method, clicked.foreignFrame, clicked.description], ['devtools', 'pay.example', 'button "Pay" in the frame from pay.example'])
  const press = sent.find(command => command.params.type === 'mousePressed')
  assert.deepEqual([press.params.x, press.params.y], [138, 162], 'the frame box on the page plus the element box inside the frame')
  assert.deepEqual(requests.map(request => [request.action, request.path, request.node, request.scroll]), [['locate', [0], [3], true]])

  sent.length = 0
  await run('click', { ref: 'f2e1' })
  const nested = sent.find(command => command.params.type === 'mousePressed')
  assert.deepEqual([nested.params.x, nested.params.y], [132, 204], 'a frame inside the frame adds its own offset')
  sent.length = 0
  assert.equal(plain(await run('hover', { ref: 'f1e3' })).method, 'devtools')
  assert.deepEqual(sent.map(command => [command.params.type, command.params.x, command.params.y]), [['mouseMoved', 114.5, 126.5]])

  sent.length = 0
  const typing = plain(await run('type', { ref: 'f1e2', text: '4242424242424242' }))
  assert.match(typing.needsApproval.reason, /^enter payment card data into textbox "Card number" on shop\.example/)
  const typed = plain(await run('type', { ref: 'f1e2', text: '4242424242424242', approved: typing.needsApproval.token }))
  assert.deepEqual([typed.method, typed.verified, typed.length, typed.foreignFrame], ['devtools', true, 16, 'pay.example'])
  assert.deepEqual(sent.map(command => command.method === 'Input.insertText' ? 'text' : `${command.params.type}:${command.params.key ?? ''}`), [
    'mouseMoved:', 'mousePressed:', 'mouseReleased:', 'rawKeyDown:a', 'keyUp:a', 'text',
  ], 'a click focuses the field, Control+A selects what it held, then the text goes in')
  card.length = 0
  await assert.rejects(run('type', { ref: 'f1e3', text: 'x' }, { guard: { ...GUARD, actions: 'never' } }), error => error.code === 'NOT_EDITABLE')

  payName = 'Cancel'
  await assert.rejects(run('click', { ref: 'f1e4' }, { guard: { ...GUARD, actions: 'never' } }), error => error.code === 'STALE_REF' && /no longer there/.test(error.message))
  payName = 'Pay'
  await assert.rejects(run('select', { ref: 'f1e3', values: ['x'] }), error => error.code === 'FRAME_REF' && /browser_click, browser_hover and browser_type/.test(error.message))
  await assert.rejects(run('click', { ref: 'f9e9' }), error => error.code === 'STALE_REF')

  const blocked = await outline({ policy: { allowedHosts: ['*'], blockedHosts: ['ads.example'] } })
  assert.match(blocked, /- iframe \[ref=f1e6\] \(a frame from ads\.example: its content is not shown: ads\.example matches blockedHosts entry "ads\.example"\)/)
  assert.doesNotMatch(blocked, /Close ad/)
  await assert.rejects(run('click', { ref: 'f2e1' }, { policy: { allowedHosts: ['*'], blockedHosts: ['ads.example'] } }), error => error.code === 'POLICY_DENIED')
  const hidden = await outline({ policy: { allowedHosts: ['*'], blockedHosts: ['pay.example'] } })
  assert.match(hidden, /- iframe \[ref=e2\] \(a frame from pay\.example: its content is not shown: pay\.example matches blockedHosts entry "pay\.example"\)/)
  assert.doesNotMatch(hidden, /Card details/)

  reads[0] = { ...PAY, viewport: { width: 300, height: 300 } }
  assert.match(await outline(), /- iframe \[ref=e2\] \(a frame from pay\.example: its content could not be matched to it; click inside it at points from a screenshot\)/)
  reads[0] = PAY
  client.api.applySettings({ crossSiteFrames: false })
  assert.equal(await outline(), ['- heading "Shop" [ref=e1] [level=1]', FALLBACK, '- button "Done" [ref=e3]'].join('\n'))
  await assert.rejects(run('click', { ref: 'f1e4' }), error => error.code === 'FRAMES_UNREACHABLE' && /crossSiteFrames/.test(error.message))
})

test('the page environment goes out through the patch, comes back on a new guest before its page loads, and the user can remove it', async () => {
  const sent = []
  let hold
  let refuse
  const client = loadClient({
    frameEmulate: async (lease, commands) => {
      sent.push({ lease, url: client.env.webviews.at(-1).getURL(), commands: plain(commands) })
      if (refuse && commands.some(command => command.method === refuse)) throw new Error(`Error invoking remote method 'dsh-desktop:browser-emulation': Error: desktop browser: Invalid timezone id`)
      if (hold) await hold.promise
      return true
    },
  })
  const geo = []
  const { tab, session } = await openTab(client, 'https://example.com/', { page: { geoSet: (args) => { geo.push(args.geo); return { geo: args.geo } } } })
  const emulate = args => client.api.runCommand({ op: 'emulate', sessionId: 's1', args, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  const methods = call => call.commands.map(command => command.method)

  const value = plain(await emulate({ environment: { colorScheme: 'dark', reducedMotion: 'reduce', timezone: 'Asia/Tokyo', locale: 'de-DE', deviceScaleFactor: 2, cpuThrottling: 4, network: { preset: 'slow-3g' }, geolocation: { latitude: 35.68, longitude: 139.76 } } }))
  assert.equal(sent.length, 1, 'one batch for all settings')
  assert.equal(sent[0].lease, tab.lease)
  assert.deepEqual(methods(sent[0]), ['Emulation.setEmulatedMedia', 'Emulation.setTimezoneOverride', 'Emulation.setLocaleOverride', 'Emulation.setUserAgentOverride', 'Emulation.setDeviceMetricsOverride', 'Emulation.setCPUThrottlingRate', 'Network.emulateNetworkConditions'], 'touch emulation stays untouched, which older patches refuse')
  const params = Object.fromEntries(sent[0].commands.map(command => [command.method, command.params]))
  assert.deepEqual(params['Emulation.setEmulatedMedia'], { media: '', features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] })
  assert.deepEqual(params['Emulation.setUserAgentOverride'], { userAgent: '', acceptLanguage: 'de-DE,de' }, 'only the language, never the user agent')
  assert.deepEqual(params['Emulation.setDeviceMetricsOverride'], { width: 0, height: 0, deviceScaleFactor: 2, mobile: false })
  assert.deepEqual(params['Network.emulateNetworkConditions'], { offline: false, latency: 2000, downloadThroughput: 50_000, uploadThroughput: 50_000 })
  assert.deepEqual(geo, [{ latitude: 35.68, longitude: 139.76, accuracy: 50 }], 'the position goes to the open page')
  assert.equal(value.patched, true)
  assert.equal(value.environment.timezone, 'Asia/Tokyo')
  assert.equal(tab.state.environment.colorScheme, 'dark', 'the tab shows its notice')

  sent.length = 0
  await emulate({ environment: { timezone: 'Europe/Berlin', network: { preset: 'custom', latencyMs: 300, downloadKbps: 800 } }, clear: ['cpuThrottling'] })
  assert.deepEqual(sent.map(methods), [['Emulation.setTimezoneOverride', 'Emulation.setCPUThrottlingRate', 'Network.emulateNetworkConditions']], 'only what changed goes out')
  assert.deepEqual(sent[0].commands[1].params, { rate: 1 })
  assert.deepEqual(sent[0].commands[2].params, { offline: false, latency: 300, downloadThroughput: 100_000, uploadThroughput: -1 })
  assert.equal(tab.environment.cpuThrottling, undefined)

  sent.length = 0
  refuse = 'Emulation.setTimezoneOverride'
  await assert.rejects(emulate({ environment: { timezone: 'Mars/Olympus', colorScheme: 'light' } }), (error) => {
    assert.equal(error.code, 'EMULATION_FAILED')
    assert.match(error.message, /refused the emulation \(Invalid timezone id\)/)
    return true
  })
  assert.equal(sent.length, 2, 'the failed batch is rolled back')
  assert.deepEqual(sent[1].commands.find(command => command.method === 'Emulation.setTimezoneOverride').params, { timezoneId: 'Europe/Berlin' })
  assert.equal(tab.environment.timezone, 'Europe/Berlin')
  assert.equal(tab.environment.colorScheme, 'dark', 'nothing of the refused call stays')
  refuse = undefined

  sent.length = 0
  hold = Promise.withResolvers()
  const execute = client.env.execute
  client.env.execute = (code, target) => (code.includes('api.version ===') ? 0 : execute(code, target))
  session.reset()
  await until(() => sent.length === 1)
  assert.equal(sent[0].lease, 'lease-2')
  assert.match(sent[0].url, /^about:blank/, 'the new guest gets its environment before the page loads')
  assert.deepEqual(methods(sent[0]), ['Emulation.setEmulatedMedia', 'Emulation.setTimezoneOverride', 'Emulation.setLocaleOverride', 'Emulation.setUserAgentOverride', 'Emulation.setDeviceMetricsOverride', 'Network.emulateNetworkConditions'])
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.notEqual(client.env.webviews.at(-1).getURL(), 'https://example.com/', 'the page waits for its environment')
  hold.resolve()
  hold = undefined
  const fresh = client.env.webviews.at(-1)
  await until(() => tab.ready && !tab.state.loading && fresh.getURL() === 'https://example.com/' && fresh.executed.some(code => code.includes('"geo":{"latitude":35.68,"longitude":139.76,"accuracy":50}')))
  client.env.execute = execute
  assert.equal(sent.length, 1)

  sent.length = 0
  await tab.clearEnvironment()
  assert.deepEqual(sent.map(call => call.commands), [[
    { method: 'Emulation.setEmulatedMedia', params: { media: '', features: [] } },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: '' } },
    { method: 'Emulation.setLocaleOverride', params: {} },
    { method: 'Emulation.setUserAgentOverride', params: { userAgent: '' } },
    { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
    { method: 'Network.emulateNetworkConditions', params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } },
  ]])
  assert.equal(geo.at(-1), null, 'the page answers with its real geolocation again')
  assert.equal(tab.state.environment, undefined, 'the notice is gone')
})

test('with the patch, a phone or tablet is a touch device scaled to fit the panel, and DevTools input follows the scale', async () => {
  const sent = []
  const inputs = []
  let refuse = false
  const client = loadClient({
    frameEmulate: async (lease, commands) => {
      sent.push({ lease, url: client.env.webviews.at(-1).getURL(), commands: plain(commands) })
      if (refuse) throw new Error(`Error invoking remote method 'dsh-desktop:browser-emulation': Error: desktop browser: invalid emulation field scale`)
      return true
    },
    frameInput: async (lease, commands) => { inputs.push(plain(commands)); return true },
    frameEarly: async () => true,
  })
  const { tab, session } = await openTab(client, 'https://example.com/')
  const emulate = args => client.api.runCommand({ op: 'emulate', sessionId: 's1', args, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  const metricsOf = call => call.commands.find(command => command.method === 'Emulation.setDeviceMetricsOverride')

  // The panel is 1280x800: an iPad Air (820x1180) fits at (800 - 24) / 1180.
  const value = plain(await emulate({ device: 'ipad' }))
  const fit = Math.round((776 / 1180) * 1000) / 1000
  assert.equal(value.touchDevice, true)
  assert.deepEqual(sent.map(call => call.commands), [[
    { method: 'Emulation.setDeviceMetricsOverride', params: { width: 820, height: 1180, deviceScaleFactor: 0, mobile: true, scale: fit, screenWidth: 820, screenHeight: 1180 } },
    { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: true, maxTouchPoints: 5 } },
  ]])
  assert.equal(tab.element.getZoomFactor(), 1, 'a touch device takes its scale from the metrics, not from zoom')
  assert.equal(tab.devtoolsScale(), fit)
  await tab.frameClick(100, 200, 1, {})
  assert.deepEqual(inputs.at(-1).map(command => [command.params.x, command.params.y]), [[100 * fit, 200 * fit], [100 * fit, 200 * fit], [100 * fit, 200 * fit]], 'DevTools points are page CSS pixels times the scale')
  await tab.tap(10, 20, 1)
  assert.deepEqual(inputs.at(-2)[0].params.touchPoints, [{ x: 10 * fit, y: 20 * fit }])

  // The pixel ratio rides along with the device's metrics.
  sent.length = 0
  await emulate({ environment: { deviceScaleFactor: 2 } })
  assert.deepEqual(metricsOf(sent[0]).params, { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true, scale: fit, screenWidth: 820, screenHeight: 1180 })

  // A desktop size is no touch device: zoom fits it again, DevTools points are CSS pixels.
  sent.length = 0
  const desktop = plain(await emulate({ device: 'desktop' }))
  assert.equal(desktop.touchDevice, false)
  assert.deepEqual(sent.map(call => call.commands), [[
    { method: 'Emulation.setDeviceMetricsOverride', params: { width: 0, height: 0, deviceScaleFactor: 2, mobile: false } },
    { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false } },
  ]])
  assert.equal(tab.devtoolsScale(), 1)
  assert.ok(tab.element.getZoomFactor() < 1, 'the desktop view is zoomed to fit')

  // touch:true makes a custom size a touch device; touch:false alone keeps the preset's name.
  sent.length = 0
  await emulate({ width: 360, height: 740, touch: true })
  assert.deepEqual(metricsOf(sent[0]).params, { width: 360, height: 740, deviceScaleFactor: 2, mobile: true, scale: 1, screenWidth: 360, screenHeight: 740 })
  await emulate({ device: 'iphone-15' })
  const plainPhone = plain(await emulate({ touch: false }))
  assert.equal(plainPhone.emulation.device, 'iphone-15')
  assert.equal(plainPhone.touchDevice, false)

  // A new guest gets the touch device before its first page loads.
  await emulate({ touch: true })
  sent.length = 0
  const execute = client.env.execute
  client.env.execute = (code, target) => (code.includes('api.version ===') ? 0 : execute(code, target))
  session.reset()
  await until(() => sent.length === 1)
  assert.match(sent[0].url, /^about:blank/)
  assert.equal(metricsOf(sent[0]).params.mobile, true)
  assert.ok(sent[0].commands.some(command => command.method === 'Emulation.setTouchEmulationEnabled' && command.params.enabled))
  await until(() => tab.ready && !tab.state.loading)
  client.env.execute = execute

  // A guest that refuses keeps the zoomed view with touch events only.
  refuse = true
  const refused = plain(await emulate({ device: 'pixel-8' }))
  assert.equal(refused.touchDevice, false)
  assert.equal(tab.devtoolsScale(), 1)
  assert.match(tab.toasts.get().at(-1).text, /touch device could not be emulated/)
})

test('a patch older than the touch device is not asked for one, and its pixel ratio batches stay as they were', async () => {
  const sent = []
  const client = loadClient({ frameEmulate: async (lease, commands) => { sent.push(plain(commands)); return true } })
  const { tab } = await openTab(client, 'https://example.com/')
  const emulate = args => client.api.runCommand({ op: 'emulate', sessionId: 's1', args, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  const phone = plain(await emulate({ device: 'iphone-15' }))
  assert.equal(phone.patched, true)
  assert.equal(phone.touchPatched, false)
  assert.equal(phone.touchDevice, false)
  assert.deepEqual(sent, [], 'no device metrics to send')
  assert.ok(tab.element.getZoomFactor() < 1, 'the phone is zoomed to fit, as before the touch device')
  assert.equal(tab.devtoolsScale(), 1)
  await emulate({ environment: { deviceScaleFactor: 3 } })
  assert.deepEqual(sent, [[{ method: 'Emulation.setDeviceMetricsOverride', params: { width: 0, height: 0, deviceScaleFactor: 3, mobile: false } }]])
})

test('without the patch, only geolocation of the environment works and nothing changes on a refusal', async () => {
  const client = loadClient()
  const geo = []
  const { tab } = await openTab(client, 'https://example.com/', { page: { geoSet: (args) => { geo.push(args.geo); return { geo: args.geo } } } })
  const emulate = args => client.api.runCommand({ op: 'emulate', sessionId: 's1', args, policy: POLICY, guard: GUARD, timeoutMs: 5000 })
  await assert.rejects(emulate({ environment: { colorScheme: 'dark', geolocation: { latitude: 1, longitude: 2 } }, width: 390, height: 844 }), (error) => {
    assert.equal(error.code, 'EMULATION_UNREACHABLE')
    assert.match(error.message, /npm run dsh:patch/)
    return true
  })
  assert.equal(tab.state.emulation, undefined, 'the device part of the refused call is not applied either')
  assert.deepEqual(geo, [])
  const value = plain(await emulate({ environment: { geolocation: { latitude: 1, longitude: 2, accuracy: 10 } } }))
  assert.equal(value.patched, false)
  assert.deepEqual(value.environment, { geolocation: { latitude: 1, longitude: 2, accuracy: 10 } })
  assert.deepEqual(geo, [{ latitude: 1, longitude: 2, accuracy: 10 }])
  await emulate({ reset: true })
  assert.deepEqual(geo, [{ latitude: 1, longitude: 2, accuracy: 10 }, null])
  assert.equal(tab.state.environment, undefined)
})

test('picked elements reach the composer as a quote with a summary card', async () => {
  const client = loadClient()
  const { api } = client
  const quotes = []
  api.composers.set('s1', { actions: { insertQuote: (text, summary) => { quotes.push({ text, summary }); return true } }, marker: null })
  const result = await api.sendQuote('s1', 'quoted text', { label: 'Element', title: 'button "Save"', body: 'body' })
  assert.equal(result, 'quote')
  assert.equal(quotes[0].summary.title, 'button "Save"')
  api.composers.clear()
  assert.equal(await api.sendQuote('s1', 'quoted text'), 'clipboard')
  assert.deepEqual(client.env.clipboard, ['quoted text'])
})

/* ---------------- settings page ---------------- */

/** A configuration form of DSH's ui-settings: a snapshot store whose mutate records the edits. */
function fakeForm(snapshot, { ok = true } = {}) {
  const form = {
    snapshot: { status: 'ready', base: {}, user: {}, revision: 1, writable: true, ...snapshot, value: { ...plain(DEFAULTS), ...snapshot.value } },
    writes: [],
    getSnapshot: () => form.snapshot,
    subscribe: () => () => {},
    mutate: async (ops, revision) => {
      form.writes.push({ ops: plain(ops), revision })
      return ok
    },
  }
  return form
}

/** The configForms service: describe() answers the served namespaces, get() hands out the form. */
function fakeForms(form, namespaces = [{ ns: 'better-browser', value: form.snapshot.value }]) {
  const mirror = {
    ensured: 0,
    getSnapshot: () => ({ status: 'ready', view: { namespaces, writable: true, hasDocument: true }, error: null }),
    subscribe: () => () => {},
    ensure() { mirror.ensured += 1 },
  }
  const forms = { mirror, asked: [], describe: () => mirror, get: (id) => { forms.asked.push(id); return form } }
  return forms
}

const byProp = (out, name, value) => out.elements.find(node => node.props[name] === value)
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

test('the settings page mirrors the host configuration: defaults, templates, choices and limits', () => {
  const { api } = loadClient()
  assert.deepEqual(plain(api.SETTING_DEFAULTS), plain(DEFAULTS))
  assert.deepEqual(plain(api.FULL_ACCESS_VALUES), plain(FULL_ACCESS))
  assert.deepEqual(plain(api.SETTING_CHOICES), plain(ENUMS))
  assert.deepEqual(plain(api.SETTING_LIMITS), plain(LIMITS))
  const placed = api.SETTING_GROUPS.flatMap(group => [...group.fields])
  assert.deepEqual([...placed].sort(), Object.keys(DEFAULTS).filter(key => key !== 'securityPreset').sort(), 'every field has a place on the page')
  assert.equal(new Set(placed).size, placed.length, 'and only one')
  for (const locale of ['en', 'ru']) {
    const table = api.STRINGS[locale]
    for (const key of placed) {
      assert.ok(table[`settings.field.${key}`], `${locale} label of ${key}`)
      assert.ok(table[`settings.hint.${key}`], `${locale} hint of ${key}`)
      for (const value of ENUMS[key] || []) assert.ok(table[`settings.choice.${key}.${value}`], `${locale} ${key}: ${value}`)
    }
    for (const group of api.SETTING_GROUPS) assert.ok(table[`settings.group.${group.id}`] && table[`settings.group.${group.id}Hint`], `${locale} group ${group.id}`)
    for (const preset of ENUMS.securityPreset) assert.ok(table[`settings.preset.${preset}`] && table[`settings.preset.${preset}Hint`], `${locale} template ${preset}`)
  }
})

test('the page checks an edited field the way the host does', () => {
  const { api } = loadClient()
  const parse = (key, input) => plain(api.parseSetting(key, input))
  assert.deepEqual(parse('maxTabs', ' 12 '), { value: 12 })
  assert.match(parse('maxTabs', '0').error, /from 1 to 32/)
  assert.ok(parse('maxTabs', '2.5').error)
  assert.ok(parse('maxTabs', '').error)
  assert.deepEqual(parse('allowedHosts', 'example.com, *.test\n<local>'), { value: ['example.com', '*.test', '<local>'] })
  assert.match(parse('allowedHosts', ' \n ').error, /at least one site/)
  assert.deepEqual(parse('blockedHosts', ''), { value: [] })
  assert.deepEqual(parse('uploadRoots', 'C:\\My, Files\n*\n'), { value: ['C:\\My, Files', '*'] }, 'folders are split by lines only')
  assert.deepEqual(parse('toolPrefix', ' web_ '), { value: 'web_' })
  assert.ok(parse('toolPrefix', 'Web-').error)
  assert.ok(parse('searchUrl', 'https://example.com/').error)
  assert.ok(parse('captureDir', '   ').error)
  assert.ok(parse('userAgent', 'x'.repeat(513)).error)
  assert.deepEqual(parse('downloads', 'allow'), { value: 'allow' })
  assert.ok(parse('downloads', 'always').error)
  for (const [key, input] of [['maxTabs', '12'], ['allowedHosts', 'a.example'], ['toolPrefix', 'web_'], ['searchUrl', 'https://duckduckgo.com/?q=%s'], ['uploadRoots', '*'], ['userAgent', 'off']]) {
    assert.doesNotThrow(() => resolveConfig({ [key]: parse(key, input).value }), `${key} the page accepts passes the host check`)
  }
  assert.equal(api.amountNote('maxUploadBytes', 10 * 1024 * 1024), '10 MB')
  assert.equal(api.amountNote('commandTimeoutMs', '30000'), '30 s')
  assert.equal(api.amountNote('maxTabs', 8), '')
})

test('the page checks the proxy fields the way the host does, and the server mode needs an address', () => {
  const { api } = loadClient()
  const parse = (key, input) => plain(api.parseSetting(key, input))
  assert.deepEqual(parse('proxyMode', 'server'), { value: 'server' })
  assert.ok(parse('proxyMode', 'pac').error)
  assert.deepEqual(parse('proxyServer', ' socks5://127.0.0.1:1080 '), { value: 'socks5://127.0.0.1:1080' })
  assert.deepEqual(parse('proxyServer', '  '), { value: '' })
  for (const bad of ['proxy.test:3128', 'ftp://proxy.test', 'http://user:pw@proxy.test:3128', 'http://proxy.test:0', 'http://proxy.test:65536', 'http://proxy.test/path', 'socks5://']) {
    assert.equal(parse('proxyServer', bad).error, api.t('settings.error.proxyServer'), bad)
    assert.throws(() => resolveConfig({ proxyServer: bad }), /proxyServer/, `${bad} fails at the host too`)
  }
  assert.deepEqual(parse('proxyBypass', 'example.com, *.lan\n10.0.0.0/8 <local>'), { value: ['example.com', '*.lan', '10.0.0.0/8', '<local>'] })
  assert.ok(parse('proxyBypass', 'example.com <-loopback>').error)
  assert.ok(parse('proxyBypass', Array.from({ length: 65 }, (_, index) => `h${index}.test`).join(' ')).error)
  assert.deepEqual(parse('proxyUsername', ' office '), { value: 'office' })
  assert.ok(parse('proxyUsername', 'a\u0007b').error)
  for (const [key, input] of [['proxyMode', 'direct'], ['proxyServer', 'SOCKS5://Proxy.Test'], ['proxyServer', 'https://[::1]:8443/'], ['proxyBypass', 'example.com <local>'], ['proxyUsername', 'офис']]) {
    assert.doesNotThrow(() => resolveConfig({ [key]: parse(key, input).value }), `${key} the page accepts passes the host check`)
  }
  const plan = plain(api.draftOperations({ value: { proxyMode: 'system' } }, { proxyMode: 'server' }))
  assert.deepEqual(plan.errors, { proxyServer: api.t('settings.error.proxyServerNeeded') })
  assert.deepEqual(plain(api.draftOperations({ value: { proxyMode: 'server', proxyServer: 'http://proxy.test:3128' } }, { proxyServer: '' })).errors, { proxyServer: api.t('settings.error.proxyServerNeeded') })
  assert.deepEqual(plain(api.draftOperations({ value: { proxyMode: 'server' } }, { proxyServer: 'http://proxy.test:3128' })), { ops: [{ op: 'set', path: ['proxyServer'], value: 'http://proxy.test:3128' }], errors: {} })
  assert.deepEqual(plain(api.draftOperations({ value: { proxyMode: 'server', proxyServer: 'http://proxy.test:3128' } }, { proxyMode: 'direct', proxyServer: '' })).errors, {}, 'another mode needs no address')
})

test('the proxy password field asks the host, never shows a stored password, and sends a new one only to the host', async () => {
  const sent = []
  const client = loadClient({
    fetch: async (url, init) => {
      if (!String(url).endsWith('/proxy-password')) return hostJson({})
      const body = JSON.parse(init.body)
      sent.push(body)
      return hostJson({ available: true, configured: body.action !== 'clear', writable: true, ref: 'DSH_BETTER_BROWSER_PROXY_PASSWORD', source: 'file' })
    },
  })
  const { api, react } = client
  const render = () => react.render(react.React.createElement(api.ProxyPassword, { disabled: false }))
  const field = out => out.elements.find(element => element.props.id === 'dbb-setting-proxyPassword')
  const button = (out, action) => out.elements.find(element => element.props['data-action'] === action)

  let out = render()
  assert.ok(textOf(out).includes(api.t('settings.proxyPassword.offline')))
  assert.equal(field(out).props.disabled, true, 'nothing to set while the host is away')
  react.flush()
  assert.deepEqual(sent, [], 'nor anything asked')

  api.transport.epoch = 1
  api.transport.connected.set(true)
  out = render()
  react.flush()
  await until(() => sent.length === 1)
  assert.deepEqual(sent[0], { clientId: api.transport.clientId, epoch: 1, action: 'status' })

  react.forcedState.set('ProxyPassword', { 0: { available: true, configured: true, writable: true, source: 'file' }, 1: 'typed-secret' })
  out = render()
  const input = field(out)
  assert.deepEqual([input.props.type, input.props.autoComplete, input.props.placeholder, input.props.disabled], ['password', 'new-password', '••••••••', false])
  assert.ok(textOf(out).includes(api.t('settings.proxyPassword.stored', { source: api.t('settings.proxyPassword.source.file') })))
  button(out, 'proxy-password-save').props.onClick()
  await until(() => sent.length === 2)
  assert.deepEqual(sent[1], { clientId: api.transport.clientId, epoch: 1, action: 'set', value: 'typed-secret' })
  button(out, 'proxy-password-clear').props.onClick()
  await until(() => sent.length === 3)
  assert.deepEqual(sent[2], { clientId: api.transport.clientId, epoch: 1, action: 'clear' })

  react.forcedState.set('ProxyPassword', { 0: { available: true, configured: false, writable: true }, 1: '' })
  out = render()
  assert.equal(button(out, 'proxy-password-save').props.disabled, true, 'an empty password is never sent')
  assert.equal(button(out, 'proxy-password-clear'), undefined)
  assert.equal(field(out).props.placeholder, api.t('settings.proxyPassword.placeholder'))
  react.forcedState.set('ProxyPassword', { 0: { available: false, configured: false, writable: false } })
  out = render()
  assert.ok(textOf(out).includes(api.t('settings.proxyPassword.unavailable')))
  assert.equal(field(out).props.disabled, true)
  react.forcedState.delete('ProxyPassword')
  api.transport.connected.set(false)
})

test('the proxy group says what the patch, the local relay and the last proxy problem mean for the chosen proxy', () => {
  const plainClient = loadClient()
  const render = (client, state, draft = {}) => textOf(client.react.render(client.react.React.createElement(client.api.ProxyStatus, { state, draft })))
  assert.equal(render(plainClient, { value: {} }), '', 'the system proxy needs nothing')
  assert.match(render(plainClient, { value: { proxyMode: 'direct' } }), /need the proxy channel of the DSH patch/)
  const patched = loadClient({ frameProxy: async () => ({ applied: true }), patchLevel: 3 })
  assert.equal(render(patched, { value: { proxyMode: 'direct' } }), '')
  const relay = render(patched, { value: { proxyMode: 'server', proxyServer: 'socks5://proxy.test:1080' } }, { proxyUsername: 'office' })
  assert.match(relay, /Chromium sends no SOCKS5 login, so the plugin connects to this proxy itself, through a relay on 127\.0\.0\.1\. Other programs of this computer can use that local port too\./)
  assert.doesNotMatch(render(patched, { value: { proxyMode: 'server', proxyServer: 'http://proxy.test:3128', proxyUsername: 'office' } }), /relay/, 'an http proxy takes the login itself')
  patched.api.applySettings({ proxyProblem: 'the SOCKS5 proxy proxy.test:1080 refused the login and password' })
  assert.match(render(patched, { value: { proxyMode: 'server', proxyServer: 'socks5://proxy.test:1080' } }), /Last proxy problem: the SOCKS5 proxy proxy\.test:1080 refused the login and password/)
})

test('saving writes the fewest edits, and a reset follows how DSH unsets a field', () => {
  const { api } = loadClient()
  const state = { value: { downloads: 'allow', networkCapture: 'headers' }, base: { confirmActions: 'risky', networkCapture: 'headers' } }
  assert.deepEqual(plain(api.resetOperation(state, 'downloads')), { op: 'unset', path: ['downloads'] })
  assert.deepEqual(plain(api.resetOperation(state, 'confirmActions')), { op: 'unset', path: ['confirmActions'] }, 'the layer below holds the default')
  assert.deepEqual(plain(api.resetOperation(state, 'networkCapture')), { op: 'set', path: ['networkCapture'], value: 'off' }, 'an unset would bring back the layer below')
  assert.deepEqual(plain(api.customizedPermissions(state)), ['downloads', 'networkCapture'])
  const plan = plain(api.draftOperations(state, { maxTabs: '12', downloads: 'ask', blockedHosts: '', toolPrefix: 'Web-' }))
  assert.deepEqual(plan.ops, [{ op: 'set', path: ['maxTabs'], value: 12 }, { op: 'unset', path: ['downloads'] }])
  assert.deepEqual(Object.keys(plan.errors), ['toolPrefix'])
  const full = { value: { securityPreset: 'full', downloads: 'never' } }
  assert.deepEqual(plain(api.draftOperations(full, { downloads: 'allow', maxTabs: '9' }).ops), [{ op: 'set', path: ['maxTabs'], value: 9 }], 'the template decides the permission fields')
  assert.equal(api.effectiveSetting(full, 'downloads'), 'allow')
  assert.equal(api.ownSetting(full, 'downloads'), 'never')
  assert.equal(api.effectiveSetting(full, 'maxTabs'), 8)
})

test('the settings page finds the plugin entry and shows the templates and its fields', () => {
  const client = loadClient()
  const { api, react } = client
  const form = fakeForm({ value: { downloads: 'allow', evaluateHosts: ['<local>'] }, user: { downloads: 'allow' }, revision: 4 })
  const dict = Object.fromEntries(Object.keys(DEFAULTS).map(key => [key, {}]))
  const forms = fakeForms(form, [{ ns: 'other', value: { a: 1 } }, { ns: 'better-browser', value: { downloads: 'allow' }, schema: { dict } }])
  api.settingsPage.set({ forms })
  const out = react.render(react.React.createElement(api.SettingsSlot, { view: 'page' }))
  react.flush()
  assert.deepEqual(forms.asked, ['better-browser'])
  assert.equal(forms.mirror.ensured, 1)
  const text = textOf(out)
  for (const needle of ['Browser settings', 'Security template', 'Default', 'Full access', 'Permissions changed: 1', 'Downloads', 'Allowed sites', 'Sessions and tabs']) assert.ok(text.includes(needle), needle)
  assert.equal(byProp(out, 'data-preset', 'default').props['aria-checked'], 'true')
  assert.equal(byProp(out, 'data-preset', 'full').props['aria-checked'], 'false')
  assert.ok(byProp(out, 'data-reset', 'downloads'), 'a changed field offers its reset')
  assert.equal(byProp(out, 'data-reset', 'mode'), undefined)
  assert.equal(byProp(out, 'data-setting', 'maxTabs'), undefined, 'the closed groups render no rows')
  assert.equal(textOf(react.render(react.React.createElement(api.SettingsSlot, { view: 'summary' }))), api.STRINGS.en['settings.summary'])
  api.settingsPage.set({ forms: undefined })
})

test('full access is written only after the risks are acknowledged, and default needs no confirmation', async () => {
  const client = loadClient()
  const { api, react } = client
  const form = fakeForm({ revision: 2 })
  const render = target => react.render(react.React.createElement(api.PresetSection, { form: target, state: target.snapshot }))
  byProp(render(form), 'data-preset', 'full').props.onClick()
  await tick()
  assert.deepEqual(form.writes, [], 'choosing full access only opens the confirmation')
  react.forcedState.set('PresetSection', { 0: true, 1: false })
  let out = render(form)
  assert.ok(textOf(out).includes('Enable Full access?'))
  const enable = byProp(out, 'data-confirm', 'full')
  assert.equal(enable.props.disabled, true, 'nothing turns on before the risks are acknowledged')
  enable.props.onClick()
  await tick()
  assert.deepEqual(form.writes, [])
  react.forcedState.set('PresetSection', { 0: true, 1: true })
  out = render(form)
  byProp(out, 'data-confirm', 'full').props.onClick()
  await until(() => form.writes.length === 1)
  assert.deepEqual(form.writes[0].ops, [{ op: 'set', path: ['securityPreset'], value: 'full' }])
  react.forcedState.delete('PresetSection')

  const full = fakeForm({ value: { securityPreset: 'full' }, base: { securityPreset: 'default' }, user: { securityPreset: 'full' } })
  out = render(full)
  assert.ok(textOf(out).includes('Full access is on'))
  byProp(out, 'data-preset', 'default').props.onClick()
  await until(() => full.writes.length === 1)
  assert.deepEqual(full.writes[0].ops, [{ op: 'unset', path: ['securityPreset'] }])

  const custom = fakeForm({ value: { downloads: 'allow', networkCapture: 'headers' }, base: { networkCapture: 'headers' } })
  byProp(render(custom), 'data-action', 'restore').props.onClick()
  await until(() => custom.writes.length === 1)
  assert.deepEqual(custom.writes[0].ops, [{ op: 'unset', path: ['downloads'] }, { op: 'set', path: ['networkCapture'], value: 'off' }])

  const readOnly = fakeForm({ writable: false })
  assert.equal(byProp(render(readOnly), 'data-preset', 'full').props.disabled, true)
})

test('DSH\'s own risk dialog asks for full access when this DSH has it', () => {
  let shown
  const client = loadClient({ modules: { '@deepseek-ai/dsh-client-ui-primitives': { RiskConfirmation: function RiskConfirmation(props) { shown = props; return null } } } })
  const { api, react } = client
  const calls = []
  react.render(react.React.createElement(api.FullAccessConfirm, {
    acknowledged: false,
    disabled: false,
    onAcknowledgedChange: value => calls.push(['acknowledged', value]),
    onCancel: () => calls.push(['cancel']),
    onConfirm: () => calls.push(['confirm']),
  }))
  assert.equal(shown.open, true)
  assert.equal(shown.title, 'Enable Full access?')
  assert.equal(shown.acknowledgeLabel, 'I understand the risks and want to continue')
  assert.equal(shown.confirmLabel, 'Enable Full access')
  assert.equal(shown.acknowledged, false)
  shown.onAcknowledgedChange(true)
  shown.onConfirm()
  assert.deepEqual(calls, [['acknowledged', true], ['confirm']])
})

test('Save writes the staged edits with the revision the page showed; invalid edits write nothing', async () => {
  const client = loadClient()
  const { api, react } = client
  const form = fakeForm({ revision: 7 })
  const render = target => react.render(react.React.createElement(api.SettingsForm, { form: target, state: target.snapshot }))
  react.forcedState.set('SettingsForm', { 0: { maxTabs: '12', downloads: 'allow', mode: 'act' } })
  let out = render(form)
  assert.ok(textOf(out).includes('Unsaved changes: 2'))
  byProp(out, 'data-action', 'save').props.onClick()
  await until(() => form.writes.length === 1)
  assert.deepEqual(form.writes[0], { ops: [{ op: 'set', path: ['maxTabs'], value: 12 }, { op: 'set', path: ['downloads'], value: 'allow' }], revision: 7 })
  react.forcedState.set('SettingsForm', { 0: { maxTabs: '99' } })
  byProp(render(form), 'data-action', 'save').props.onClick()
  await tick()
  assert.equal(form.writes.length, 1, 'an invalid edit is not written')
  react.forcedState.delete('SettingsForm')

  const full = fakeForm({ value: { securityPreset: 'full', downloads: 'never' } })
  out = render(full)
  const downloads = byProp(out, 'id', 'dbb-setting-downloads')
  const checked = downloads.props.children.find(option => option.props['aria-checked'] === 'true')
  assert.equal(checked.props.children, 'Allow', 'the field shows what full access applies')
  assert.equal(checked.props.disabled, true)
  assert.ok(textOf(out).includes('Set by the Full access template'))
  assert.equal(byProp(out, 'id', 'dbb-setting-allowedHosts').props.disabled, false, 'the site lists stay editable')
})

test('the page says why it cannot show the settings', () => {
  const client = loadClient()
  const { api, react } = client
  const page = () => textOf(react.render(react.React.createElement(api.SettingsPage, null)))
  assert.match(page(), /does not give plugins a settings page/)
  api.settingsPage.set({ forms: fakeForms(fakeForm({}), [{ ns: 'other', value: { a: 1 } }]) })
  assert.match(page(), /host half is not running or did not load the settings schema/)
  api.settingsPage.set({ forms: fakeForms(fakeForm({ status: 'unavailable' })) })
  assert.match(page(), /host half is not running or did not load the settings schema/)
  api.settingsPage.set({ forms: fakeForms(fakeForm({ writable: false })) })
  assert.match(page(), /read-only/)
  const failed = { ensured: 0, getSnapshot: () => ({ status: 'idle', view: undefined, error: 'connection lost' }), subscribe: () => () => {}, ensure: () => { failed.ensured += 1 } }
  api.settingsPage.set({ forms: { describe: () => failed, get: () => assert.fail('there is no form before DSH answers') } })
  const out = react.render(react.React.createElement(api.SettingsPage, null))
  assert.match(textOf(out), /did not return the settings: connection lost/)
  out.elements.find(node => node.type === 'button' && node.props.children === 'Retry').props.onClick()
  assert.equal(failed.ensured, 1, 'Retry reads again through ensure, which restarts a failed first read')
  api.settingsPage.set({ forms: undefined })
})

test('the tab flags full access and opens the plugin page from its menu', async () => {
  const plainClient = loadClient()
  const { sidebar: plainSidebar } = await openTab(plainClient, 'https://example.com/')
  const badge = plainClient.api.STRINGS.en['full.badge']
  assert.equal(plainSidebar.mounted.get('dock-1').out.elements.some(node => node.props['aria-label'] === badge), false)

  const client = loadClient()
  client.api.applySettings({ securityPreset: 'full' })
  const { sidebar, tab } = await openTab(client, 'https://example.com/')
  const opened = []
  client.api.manager.ctx.get = name => (name === 'pluginNavigation' ? { openBundle: pkg => opened.push(pkg) } : undefined)
  const button = sidebar.mounted.get('dock-1').out.elements.find(node => node.props['aria-label'] === badge)
  assert.ok(button, 'full access shows in the toolbar')
  button.props.onClick()
  assert.deepEqual(opened, ['dsh-better-browser'])
  client.api.manager.ctx.get = () => undefined
  assert.equal(client.api.openBrowserSettings(), false)
  assert.deepEqual(plain(tab.toasts.get().map(item => item.text)), [])
  button.props.onClick()
  assert.deepEqual(plain(tab.toasts.get().map(item => item.text)), [client.api.STRINGS.en['settings.openHint']], 'without plugin navigation the tab says where the page is')
})
