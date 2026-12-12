import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  COOKIES_CHANNEL, DRAG_CHANNEL, EARLY_CHANNEL, EARLY_SOURCES, EMULATION_CHANNEL, FETCH_CHANNEL, FOCUS_CHANNEL, FRAMES_CHANNEL, INPUT_CHANNEL, NETWORK_CHANNEL, PROFILE_CHANNEL, PROXY_CHANNEL, MAIN_ANCHOR, MAIN_SNIPPET, PATCH_LEVEL, PATCH_MARK, PRELOAD_ANCHOR, PatchError,
  apply, defaultArchivePath, fileIntegrity, inspectArchive, patchArchive, readArchive, revert, status, writeArchive,
} from '../scripts/dsh-patch.mjs'
import { loadClient, plain } from './support/client-env.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/dsh-patch.mjs', import.meta.url))
const BACKUP = '.dsh-better-browser.bak'
const TEMP = '.dsh-better-browser.tmp'

/* ---------------- a small DSH Desktop archive ---------------- */

const MAIN = [
  'import { createRequire } from "node:module";',
  'import { BrowserWindow, ipcMain, session, shell } from "electron";',
  'import fs, { existsSync } from "node:fs";',
  'import { createHash, randomUUID } from "node:crypto";',
  'const DESKTOP_IPC = { browserRelease: "dsh-desktop:browser-release" };',
  'function registerBrowserIpc(ipcMain, browserGuests, assertProductSender) {',
  `${MAIN_ANCHOR}}`,
  '',
].join('\n')

const PRELOAD = [
  'const electron = require("electron");',
  'const DESKTOP_IPC = { browserRelease: "dsh-desktop:browser-release" };',
  'const browser = {',
  '\t\tacquire: (workspace) => electron.ipcRenderer.invoke("dsh-desktop:browser-acquire", workspace),',
  `${PRELOAD_ANCHOR}\t\tprotocolVersion: 1`,
  '};',
  '',
].join('\n')

const dshFiles = (overrides = {}) => ({
  'package.json': JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.2.2-rc.5', type: 'module', main: 'lib/main.js' }),
  'lib/main.js': MAIN,
  'lib/preload-app.cjs': PRELOAD,
  'lib/other.js': 'export const other = 1\n',
  'native/addon.node': null,
  ...overrides,
})

/** An asar archive the way @electron/asar lays it out; null marks an unpacked file. */
function buildArchive(files) {
  const header = { files: {} }
  const chunks = []
  let offset = 0
  for (const [path, value] of Object.entries(files)) {
    const parts = path.split('/')
    let node = header
    for (const part of parts.slice(0, -1)) node = (node.files[part] ??= { files: {} })
    if (value === null) {
      node.files[parts.at(-1)] = { size: 4, unpacked: true }
      continue
    }
    const content = Buffer.from(value)
    node.files[parts.at(-1)] = { size: content.length, offset: String(offset), integrity: fileIntegrity(content) }
    chunks.push(content)
    offset += content.length
  }
  return writeArchive(header, Buffer.concat(chunks))
}

function entryOf(buffer, path) {
  let node = readArchive(buffer).header
  for (const part of path.split('/')) node = node.files[part]
  return node
}

function fileOf(buffer, path) {
  const entry = entryOf(buffer, path)
  const start = readArchive(buffer).dataOffset + Number(entry.offset)
  return buffer.subarray(start, start + entry.size)
}

const withMain = text => MAIN.replace(MAIN_ANCHOR, () => text)

/** DSH files carrying an earlier version of the patch: the same mark, other inserts. */
const olderPatch = (overrides = {}) => dshFiles({
  'lib/main.js': withMain(`${MAIN_ANCHOR}\t\t/* ${PATCH_MARK} */ ipcMain.handle("dsh-desktop:browser-input", async () => true);\n`),
  'lib/preload-app.cjs': PRELOAD.replace(PRELOAD_ANCHOR, () => `${PRELOAD_ANCHOR}\t\tinput: (lease, commands) => electron.ipcRenderer.invoke("dsh-desktop:browser-input", lease, commands), /* ${PATCH_MARK} */\n`),
  ...overrides,
})

/* ---------------- the archive ---------------- */

test('asar archives are read and written back byte for byte', () => {
  const buffer = buildArchive(dshFiles())
  const archive = readArchive(buffer)
  assert.ok(writeArchive(archive.header, buffer.subarray(archive.dataOffset)).equals(buffer))
  assert.equal(fileOf(buffer, 'lib/other.js').toString(), 'export const other = 1\n')
  assert.throws(() => readArchive(Buffer.from('this is not an asar archive')), PatchError)
  const block = 4 * 1024 * 1024
  assert.equal(fileIntegrity(Buffer.alloc(block + 10)).blocks.length, 2)
  assert.equal(fileIntegrity(Buffer.alloc(block)).blocks.length, 2, 'a trailing empty block is hashed too')
  assert.equal(fileIntegrity(Buffer.alloc(0)).blocks.length, 1)
})

test('the patch adds the input handler and bridge method and leaves every other file in place', () => {
  const original = buildArchive(dshFiles())
  const { buffer, version } = patchArchive(original)
  assert.equal(version, '0.2.2-rc.5')
  const patched = inspectArchive(buffer)
  assert.equal(patched.state, 'applied')
  assert.equal(patched.main, withMain(MAIN_ANCHOR + MAIN_SNIPPET))
  assert.match(patched.preload, /\t\tinput: \(lease, commands\) => electron\.ipcRenderer\.invoke\("dsh-desktop:browser-input", lease, commands\),/)
  for (const path of ['package.json', 'lib/other.js']) {
    assert.deepEqual(entryOf(buffer, path), entryOf(original, path))
    assert.ok(fileOf(buffer, path).equals(fileOf(original, path)))
  }
  assert.deepEqual(entryOf(buffer, 'native/addon.node'), { size: 4, unpacked: true })
  for (const path of ['lib/main.js', 'lib/preload-app.cjs']) assert.deepEqual(entryOf(buffer, path).integrity, fileIntegrity(fileOf(buffer, path)))

  assert.throws(() => patchArchive(buffer), /already patched/)
  assert.throws(() => patchArchive(buildArchive(dshFiles({ 'lib/main.js': 'function other() {}\n' }))), /not supported by the patch\. Nothing was changed/)
  assert.throws(() => patchArchive(buildArchive(dshFiles({ 'lib/main.js': MAIN + MAIN_ANCHOR }))), /not supported/, 'an ambiguous anchor is refused')
  assert.throws(() => patchArchive(buildArchive(dshFiles({ 'lib/main.js': MAIN.replace('createHash, ', '') }))), /lib\/main\.js: this DSH version does not import createHash from node:crypto, which the patch uses, so it is not supported by the patch\. Nothing was changed/)
  assert.throws(() => patchArchive(buildArchive(dshFiles({ 'lib/main.js': MAIN.replace(', session', '') }))), /does not import session from electron/)
  assert.throws(() => patchArchive(buildArchive(dshFiles({ 'lib/main.js': MAIN.replace(', session', ', session as electronSession') }))), /does not import session from electron/, 'under another name it is not there')
  assert.throws(() => inspectArchive(buildArchive(dshFiles({ 'package.json': JSON.stringify({ name: 'another-app', version: '1.0.0' }) }))), /another-app, not to DSH Desktop/)
  const partial = buildArchive(dshFiles({ 'lib/main.js': withMain(MAIN_ANCHOR + MAIN_SNIPPET) }))
  assert.equal(inspectArchive(partial).state, 'partial')
  assert.throws(() => patchArchive(partial), /partially patched/)
})

test('the patched preload exposes dshDesktop.browser.input, .profile, .focus, .emulate, .early, .drag, .cookies, .network, .fetch, .frames and .proxy on their channels, with .patchLevel', async () => {
  const { preload } = inspectArchive(patchArchive(buildArchive(dshFiles())).buffer)
  const invoked = []
  const electron = { ipcRenderer: { invoke: async (...args) => { invoked.push(args); return true } } }
  const browser = new Function('require', `${preload}\nreturn browser`)(() => electron)
  const commands = [{ method: 'Input.insertText', params: { text: 'x' } }]
  assert.equal(await browser.input('lease-1', commands), true)
  assert.deepEqual(invoked, [[INPUT_CHANNEL, 'lease-1', commands]])
  assert.equal(typeof browser.profile, 'function')
  const profileCommands = [{ method: 'Profiler.start', params: {} }]
  await browser.profile('lease-2', profileCommands)
  assert.deepEqual(invoked.at(-1), [PROFILE_CHANNEL, 'lease-2', profileCommands])
  assert.equal(await browser.focus('lease-3', true), true)
  assert.deepEqual(invoked.at(-1), [FOCUS_CHANNEL, 'lease-3', true])
  const emulation = [{ method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'Asia/Tokyo' } }]
  assert.equal(await browser.emulate('lease-4', emulation), true)
  assert.deepEqual(invoked.at(-1), [EMULATION_CHANNEL, 'lease-4', emulation])
  assert.equal(await browser.early('lease-5', ['network']), true)
  assert.deepEqual(invoked.at(-1), [EARLY_CHANNEL, 'lease-5', ['network']])
  const plan = { from: { x: 1, y: 2 }, to: { x: 30, y: 40 } }
  assert.equal(await browser.drag('lease-6', plan), true)
  assert.deepEqual(invoked.at(-1), [DRAG_CHANNEL, 'lease-6', plan])
  const request = { action: 'get', urls: ['https://example.com/'] }
  assert.equal(await browser.cookies('lease-7', request), true)
  assert.deepEqual(invoked.at(-1), [COOKIES_CHANNEL, 'lease-7', request])
  const listing = { action: 'list', after: 3 }
  assert.equal(await browser.network('lease-8', listing), true)
  assert.deepEqual(invoked.at(-1), [NETWORK_CHANNEL, 'lease-8', listing])
  assert.equal(await browser.fetch('lease-9', { action: 'stats' }), true)
  assert.deepEqual(invoked.at(-1), [FETCH_CHANNEL, 'lease-9', { action: 'stats' }])
  const reading = { action: 'read', path: [0], maxNodes: 100, maxText: 1000 }
  assert.equal(await browser.frames('lease-10', reading), true)
  assert.deepEqual(invoked.at(-1), [FRAMES_CHANNEL, 'lease-10', reading])
  assert.equal(await browser.proxy('lease-11', { mode: 'direct' }), true)
  assert.deepEqual(invoked.at(-1), [PROXY_CHANNEL, 'lease-11', { mode: 'direct' }])
  assert.equal(browser.patchLevel, PATCH_LEVEL)
  assert.equal(PATCH_LEVEL, 3)
  assert.equal(browser.protocolVersion, 1)
})

/* ---------------- the main-process handler ---------------- */

/** The patched lib/main.js wired to stand-ins of Electron and DSH's guest registry. */
function loadHandler() {
  // the imports of main.js are the parameters of the function the test builds
  const main = inspectArchive(patchArchive(buildArchive(dshFiles())).buffer).main.replace(/^import .*$/gm, '')
  const handlers = new Map()
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) }
  const sent = []
  const scripts = []
  const owner = { focused: 7, executeJavaScript: async (code) => { scripts.push(code); return owner.focused } }
  const other = { executeJavaScript: async () => 7 }
  const stranger = { executeJavaScript: async () => 7 }
  const guest = {
    id: 7,
    destroyed: false,
    isDestroyed() { return this.destroyed },
    debugger: {
      attached: 0,
      version: '',
      scriptSeq: 0,
      detachHandlers: [],
      listeners: [],
      isAttached() { return this.attached > 0 },
      attach(version) { this.attached += 1; this.version = version },
      once(name, handler) { if (name === 'detach') this.detachHandlers.push(handler) },
      detach() { this.attached = 0; for (const handler of this.detachHandlers.splice(0)) handler() },
      on(name, handler) { if (name === 'message') this.listeners.push(handler) },
      removeListener(name, handler) { if (name === 'message') this.listeners = this.listeners.filter(item => item !== handler) },
      emit(method, params, sessionId) { for (const handler of [...this.listeners]) handler({}, method, params, sessionId) },
      sendCommand: async (method, params, sessionId) => {
        sent.push(sessionId === undefined ? [method, params] : [method, params, sessionId])
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: String(++guest.debugger.scriptSeq) }
        return {}
      },
    },
    // Electron's session.cookies of the guest's partition
    session: {
      cookies: {
        store: [],
        calls: [],
        async get(filter) {
          this.calls.push(['get', { ...filter }])
          const host = filter.url ? new URL(filter.url).hostname : filter.domain
          return this.store.filter((cookie) => {
            const domain = cookie.domain.replace(/^\./, '')
            return filter.url ? host === domain || host.endsWith(`.${domain}`) : domain === host || domain.endsWith(`.${host}`)
          })
        },
        async set(details) {
          this.calls.push(['set', { ...details }])
          if (details.name === 'refused') throw new Error('Failed to set cookie')
        },
        async remove(url, name) { this.calls.push(['remove', url, name]) },
        async flushStore() { this.calls.push(['flush']) },
      },
    },
  }
  // Electron's login event of a guest and its WebRTC policy; DSH's own handler refuses every sign-in,
  // and the callback of a sign-in throws when it is called again, as in Electron 44
  const withLogin = target => Object.assign(target, {
    loginListeners: [function refuse(event, _details, _authInfo, callback) { event.preventDefault(); callback() }],
    webrtc: [],
    on(name, handler) { if (name === 'login') this.loginListeners.push(handler); return this },
    rawListeners(name) { return name === 'login' ? [...this.loginListeners] : [] },
    removeAllListeners(name) { if (name === 'login') this.loginListeners = []; return this },
    setWebRTCIPHandlingPolicy(policy) { this.webrtc.push(policy) },
    login(details, authInfo) {
      const answers = []
      const event = { prevented: false, preventDefault() { this.prevented = true } }
      const callback = (...args) => {
        if (answers.length > 0) throw new TypeError('One-time callback was called more than once')
        answers.push(args)
      }
      for (const listener of [...this.loginListeners]) listener.call(this, event, details, authInfo, callback)
      assert.equal(answers.length, 1, 'every sign-in gets one answer')
      assert.equal(event.prevented, true)
      return answers[0]
    },
  })
  withLogin(guest)
  const sameJar = withLogin({ id: 8, isDestroyed: () => false })
  const otherJar = withLogin({ id: 9, isDestroyed: () => false })
  // Electron's session module: one session per partition
  const sessions = new Map()
  const session = {
    fromPartition(partition) {
      if (!sessions.has(partition)) {
        sessions.set(partition, {
          calls: [],
          hold: undefined,
          async setProxy(config) {
            this.calls.push(['setProxy', config])
            if (this.hold) await this.hold
          },
          async closeAllConnections() { this.calls.push(['closeAllConnections']) },
          async clearAuthCache() { this.calls.push(['clearAuthCache']) },
        })
      }
      return sessions.get(partition)
    },
  }
  const browserGuests = {
    leases: new Map([
      ['mine', { owner, guest, partition: 'jar-1' }], ['theirs', { owner: other, guest, partition: 'jar-1' }], ['pending', { owner, guest: undefined, partition: 'jar-1' }],
      ['same-jar', { owner, guest: sameJar, partition: 'jar-1' }], ['other-jar', { owner, guest: otherJar, partition: 'jar-2' }],
    ]),
    release: () => true,
  }
  const assertProductSender = (event) => {
    if (event.sender === stranger) throw new Error('desktop: the sender is not the application window')
  }
  new Function('ipcMain', 'browserGuests', 'assertProductSender', 'createHash', 'session', `${main}\nregisterBrowserIpc(ipcMain, browserGuests, assertProductSender)`)(ipcMain, browserGuests, assertProductSender, createHash, session)
  const handler = handlers.get(INPUT_CHANNEL)
  const profileHandler = handlers.get(PROFILE_CHANNEL)
  const focusHandler = handlers.get(FOCUS_CHANNEL)
  const emulationHandler = handlers.get(EMULATION_CHANNEL)
  const earlyHandler = handlers.get(EARLY_CHANNEL)
  const dragHandler = handlers.get(DRAG_CHANNEL)
  const cookiesHandler = handlers.get(COOKIES_CHANNEL)
  const networkHandler = handlers.get(NETWORK_CHANNEL)
  const fetchHandler = handlers.get(FETCH_CHANNEL)
  const framesHandler = handlers.get(FRAMES_CHANNEL)
  const proxyHandler = handlers.get(PROXY_CHANNEL)
  return {
    invokeProxy: (sender, lease, plan) => proxyHandler({ sender }, lease, plan),
    sessions, sameJar, otherJar,
    invoke: (sender, lease, commands) => handler({ sender }, lease, commands),
    invokeProfile: (sender, lease, commands) => profileHandler({ sender }, lease, commands),
    invokeFocus: (sender, lease, enabled) => focusHandler({ sender }, lease, enabled),
    invokeEmulate: (sender, lease, commands) => emulationHandler({ sender }, lease, commands),
    invokeEarly: (sender, lease, features) => earlyHandler({ sender }, lease, features),
    invokeDrag: (sender, lease, plan) => dragHandler({ sender }, lease, plan),
    invokeCookies: (sender, lease, request) => cookiesHandler({ sender }, lease, request),
    invokeNetwork: (sender, lease, request) => networkHandler({ sender }, lease, request),
    invokeFetch: (sender, lease, request) => fetchHandler({ sender }, lease, request),
    invokeFrames: (sender, lease, request) => framesHandler({ sender }, lease, request),
    handlers, owner, other, stranger, guest, sent, scripts,
  }
}

const MOVE = { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10.5, y: 20 } }
const PRESS = { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10.5, y: 20, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 } }
const TAP_START = { method: 'Input.dispatchTouchEvent', params: { type: 'touchStart', touchPoints: [{ x: 10, y: 20 }] } }
const TAP_END = { method: 'Input.dispatchTouchEvent', params: { type: 'touchEnd', touchPoints: [] } }
const PROFILE_START = { method: 'Profiler.start', params: {} }

test('the DSH handler sends only whitelisted Input commands, and only to a guest the caller leased', async () => {
  const dsh = loadHandler()
  assert.equal(dsh.handlers.size, 12, 'input, profile, focus, emulation, early scripts, drag, cookies, network, fetch, frames and proxy, next to the release handler')
  assert.equal(await dsh.invoke(dsh.owner, 'mine', [MOVE, PRESS]), true)
  assert.deepEqual(dsh.sent, [['Input.dispatchMouseEvent', MOVE.params], ['Input.dispatchMouseEvent', PRESS.params]])
  assert.equal(dsh.guest.debugger.version, '1.3')
  await dsh.invoke(dsh.owner, 'mine', [MOVE])
  assert.equal(dsh.guest.debugger.attached, 1, 'the debugger is attached once')
  assert.deepEqual(dsh.scripts, [], 'mouse input does not look at the focus')

  const refused = async (sender, lease, commands, pattern) => {
    const before = dsh.sent.length
    await assert.rejects(dsh.invoke(sender, lease, commands), pattern)
    assert.equal(dsh.sent.length, before, 'a refused batch sends nothing')
  }
  await refused(dsh.stranger, 'mine', [MOVE], /not the application window/)
  await refused(dsh.other, 'mine', [MOVE], /guest is not attached/)
  await refused(dsh.owner, 'theirs', [MOVE], /guest is not attached/)
  await refused(dsh.owner, 'pending', [MOVE], /guest is not attached/)
  await refused(dsh.owner, 'missing', [MOVE], /guest is not attached/)
  await refused(dsh.owner, 42, [MOVE], /guest is not attached/)
  await refused(dsh.owner, 'mine', [], /invalid input batch/)
  await refused(dsh.owner, 'mine', Array(65).fill(MOVE), /invalid input batch/)
  await refused(dsh.owner, 'mine', 'Input.dispatchMouseEvent', /invalid input batch/)
  await refused(dsh.owner, 'mine', [{ method: 'Runtime.evaluate', params: { expression: 'document.cookie' } }], /unsupported input command/)
  await refused(dsh.owner, 'mine', [{ method: 'hasOwnProperty', params: {} }], /unsupported input command/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchMouseEvent' }], /unsupported input command/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchMouseEvent', params: [] }], /unsupported input command/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchMouseEvent', params: { ...MOVE.params, frameId: 'x' } }], /invalid input field frameId/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchMouseEvent', params: JSON.parse('{"type":"mouseMoved","x":1,"y":1,"__proto__":{"x":2}}') }], /invalid input field __proto__/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 1 } }], /missing input field y/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: Infinity, y: 1 } }], /invalid input field x/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseDragged', x: 1, y: 1 } }], /invalid input field type/)
  await refused(dsh.owner, 'mine', [MOVE, { method: 'Input.dispatchMouseEvent', params: { ...PRESS.params, clickCount: 9 } }], /invalid input field clickCount/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.insertText', params: { text: 'x'.repeat(10_001) } }], /invalid input field text/)
  assert.equal(await dsh.invoke(dsh.owner, 'mine', [TAP_START, TAP_END]), true)
  assert.deepEqual(dsh.sent.slice(-2), [['Input.dispatchTouchEvent', TAP_START.params], ['Input.dispatchTouchEvent', TAP_END.params]])
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchTouchEvent', params: { type: 'touchStart', touchPoints: { x: 1, y: 1 } } }], /invalid input field touchPoints/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchTouchEvent', params: { type: 'touchStart', touchPoints: [{ x: 1 }] } }], /invalid input field touchPoints/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchTouchEvent', params: { type: 'touchStart', touchPoints: [{ x: 1, y: 2, z: 3 }] } }], /invalid input field touchPoints/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchTouchEvent', params: { type: 'touchStart', touchPoints: Array(11).fill({ x: 1, y: 1 }) } }], /invalid input field touchPoints/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchTouchEvent', params: { type: 'touchHold', touchPoints: [{ x: 1, y: 1 }] } }], /invalid input field type/)
  await refused(dsh.owner, 'mine', [{ method: 'Input.dispatchTouchEvent', params: { type: 'touchStart' } }], /missing input field touchPoints/)
  dsh.guest.destroyed = true
  await refused(dsh.owner, 'mine', [MOVE], /guest is not attached/)
})

test('the DSH profile channel sends only whitelisted read-only commands, returns their results, and needs no focus', async () => {
  const dsh = loadHandler()
  const report = [{ scriptId: '1', url: 'https://app.test/app.js', functions: [{ functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 900, count: 1 }] }] }]
  dsh.guest.debugger.sendCommand = async (method) => {
    if (method === 'Profiler.stop') return { profile: { nodes: [], samples: [], timeDeltas: [] } }
    if (method === 'Performance.getMetrics') return { metrics: [{ name: 'ScriptDuration', value: 0.5 }] }
    if (method === 'Profiler.takePreciseCoverage') return { result: report, timestamp: 12 }
    if (method === 'Profiler.startPreciseCoverage') return { timestamp: 10 }
    return {}
  }
  dsh.owner.focused = -1
  assert.deepEqual(await dsh.invokeProfile(dsh.owner, 'mine', [{ method: 'Profiler.enable', params: {} }, PROFILE_START]), [{}, {}])
  assert.deepEqual(dsh.scripts, [], 'profiling never looks at the focus')
  assert.equal(dsh.guest.debugger.version, '1.3', 'it reuses the same debugger session as input')
  const [stop] = await dsh.invokeProfile(dsh.owner, 'mine', [{ method: 'Profiler.stop', params: {} }])
  assert.ok(stop.profile, 'the profile is returned to the caller')
  const [, metrics] = await dsh.invokeProfile(dsh.owner, 'mine', [{ method: 'Performance.enable', params: {} }, { method: 'Performance.getMetrics', params: {} }])
  assert.deepEqual(metrics.metrics, [{ name: 'ScriptDuration', value: 0.5 }])
  // JS coverage: script addresses, function names and byte ranges, never the source.
  const [started, taken] = await dsh.invokeProfile(dsh.owner, 'mine', [
    { method: 'Profiler.startPreciseCoverage', params: { callCount: false, detailed: true, allowTriggeredUpdates: false } },
    { method: 'Profiler.takePreciseCoverage', params: {} },
    { method: 'Profiler.stopPreciseCoverage', params: {} },
  ])
  assert.deepEqual(started, { timestamp: 10 })
  assert.deepEqual(taken.result, report)
  // Memory: allocation sampling (call frames and sizes) and a garbage collection, never a heap snapshot.
  const sent = []
  dsh.guest.debugger.sendCommand = async (method, params) => {
    sent.push([method, params])
    return method === 'HeapProfiler.stopSampling' ? { profile: { head: { callFrame: { functionName: '(root)' }, selfSize: 0, children: [] }, samples: [] } } : {}
  }
  const memory = await dsh.invokeProfile(dsh.owner, 'mine', [
    { method: 'HeapProfiler.enable', params: {} },
    { method: 'HeapProfiler.collectGarbage', params: {} },
    { method: 'HeapProfiler.startSampling', params: { samplingInterval: 16384, includeObjectsCollectedByMajorGC: false, includeObjectsCollectedByMinorGC: false } },
    { method: 'HeapProfiler.getSamplingProfile', params: {} },
    { method: 'HeapProfiler.stopSampling', params: {} },
    { method: 'HeapProfiler.disable', params: {} },
  ])
  assert.deepEqual(sent.map(([method]) => method), ['HeapProfiler.enable', 'HeapProfiler.collectGarbage', 'HeapProfiler.startSampling', 'HeapProfiler.getSamplingProfile', 'HeapProfiler.stopSampling', 'HeapProfiler.disable'])
  assert.deepEqual(memory[4].profile.samples, [], 'the sampling profile is returned to the caller')

  const refused = (sender, lease, commands, pattern) => assert.rejects(dsh.invokeProfile(sender, lease, commands), pattern)
  await refused(dsh.owner, 'mine', [{ method: 'Profiler.startPreciseCoverage', params: { detailed: 'yes' } }], /invalid input field detailed/)
  await refused(dsh.owner, 'mine', [{ method: 'Profiler.takePreciseCoverage', params: { scriptId: '1' } }], /invalid input field scriptId/)
  for (const method of ['Profiler.getBestEffortCoverage', 'Profiler.takeTypeProfile', 'Debugger.getScriptSource', 'HeapProfiler.takeHeapSnapshot', 'HeapProfiler.startTrackingHeapObjects', 'HeapProfiler.stopTrackingHeapObjects', 'HeapProfiler.getObjectByHeapObjectId', 'HeapProfiler.getHeapObjectId', 'HeapProfiler.addInspectedHeapObject', 'Tracing.start']) {
    await refused(dsh.owner, 'mine', [{ method, params: {} }], /unsupported input command/)
  }
  await refused(dsh.owner, 'mine', [{ method: 'HeapProfiler.startSampling', params: { samplingInterval: 8 } }], /invalid input field samplingInterval/)
  await refused(dsh.owner, 'mine', [{ method: 'HeapProfiler.startSampling', params: { stackDepth: 64 } }], /invalid input field stackDepth/)
  await refused(dsh.owner, 'mine', [{ method: 'HeapProfiler.collectGarbage', params: { objectId: '1' } }], /invalid input field objectId/)
  assert.equal(sent.length, 6, 'nothing refused reaches the debugger')
  await refused(dsh.stranger, 'mine', [PROFILE_START], /not the application window/)
  await refused(dsh.owner, 'theirs', [PROFILE_START], /guest is not attached/)
  await refused(dsh.owner, 'mine', [], /invalid input batch/)
  await refused(dsh.owner, 'mine', Array(17).fill(PROFILE_START), /invalid input batch/)
  await refused(dsh.owner, 'mine', [{ method: 'Runtime.evaluate', params: { expression: 'document.cookie' } }], /unsupported input command/)
  await refused(dsh.owner, 'mine', [{ method: 'Network.getAllCookies', params: {} }], /unsupported input command/)
  await refused(dsh.owner, 'mine', [{ method: 'Debugger.enable', params: {} }], /unsupported input command/)
  await refused(dsh.owner, 'mine', [MOVE], /unsupported input command/)
  await refused(dsh.owner, 'mine', [{ method: 'Profiler.setSamplingInterval', params: { interval: 0 } }], /invalid input field interval/)
  await refused(dsh.owner, 'mine', [{ method: 'Profiler.setSamplingInterval', params: {} }], /missing input field interval/)
  await refused(dsh.owner, 'mine', [{ method: 'Profiler.start', params: { extra: 1 } }], /invalid input field extra/)
  await refused(dsh.owner, 'mine', [{ method: 'Performance.getMetrics' }], /unsupported input command/)
})

test('the DSH focus channel only switches the focus emulation of a guest the caller leased, and needs no focus', async () => {
  const dsh = loadHandler()
  dsh.owner.focused = -1
  assert.equal(await dsh.invokeFocus(dsh.owner, 'mine', true), true)
  assert.equal(await dsh.invokeFocus(dsh.owner, 'mine', false), true)
  assert.deepEqual(dsh.sent, [['Emulation.setFocusEmulationEnabled', { enabled: true }], ['Emulation.setFocusEmulationEnabled', { enabled: false }]])
  assert.deepEqual(dsh.scripts, [], 'the switch never looks at the focus')
  assert.equal(dsh.guest.debugger.version, '1.3', 'it reuses the same debugger session as input')

  const refused = async (sender, lease, enabled, pattern) => {
    await assert.rejects(dsh.invokeFocus(sender, lease, enabled), pattern)
    assert.equal(dsh.sent.length, 2, 'a refused switch sends nothing')
  }
  await refused(dsh.stranger, 'mine', true, /not the application window/)
  await refused(dsh.other, 'mine', true, /guest is not attached/)
  await refused(dsh.owner, 'theirs', true, /guest is not attached/)
  await refused(dsh.owner, 'pending', true, /guest is not attached/)
  await refused(dsh.owner, 42, true, /guest is not attached/)
  for (const enabled of ['true', 1, null, undefined, { enabled: true }, [{ method: 'Runtime.evaluate', params: { expression: 'document.cookie' } }]]) {
    await refused(dsh.owner, 'mine', enabled, /invalid input field enabled/)
  }
  dsh.guest.destroyed = true
  await refused(dsh.owner, 'mine', true, /guest is not attached/)
})

test('the DSH emulation channel changes only how the page sees its environment, and turns the network domain on only to throttle', async () => {
  const dsh = loadHandler()
  dsh.owner.focused = -1
  const media = { method: 'Emulation.setEmulatedMedia', params: { media: 'print', features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] } }
  const zone = { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'America/Argentina/Buenos_Aires' } }
  const locale = { method: 'Emulation.setLocaleOverride', params: { locale: 'de-DE' } }
  const language = { method: 'Emulation.setUserAgentOverride', params: { userAgent: '', acceptLanguage: 'de-DE,de' } }
  const scale = { method: 'Emulation.setDeviceMetricsOverride', params: { width: 0, height: 0, deviceScaleFactor: 2, mobile: false } }
  const cpu = { method: 'Emulation.setCPUThrottlingRate', params: { rate: 4 } }
  const slow = { method: 'Network.emulateNetworkConditions', params: { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 } }
  const fast = { method: 'Network.emulateNetworkConditions', params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } }
  assert.equal(await dsh.invokeEmulate(dsh.owner, 'mine', [media, zone, locale, language, scale, cpu, slow]), true)
  assert.deepEqual(dsh.sent, [
    ['Emulation.setEmulatedMedia', media.params],
    ['Emulation.setTimezoneOverride', zone.params],
    ['Emulation.setLocaleOverride', locale.params],
    ['Emulation.setUserAgentOverride', language.params],
    ['Emulation.setDeviceMetricsOverride', scale.params],
    ['Emulation.setCPUThrottlingRate', cpu.params],
    ['Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 }],
    ['Network.emulateNetworkConditions', slow.params],
  ])
  assert.deepEqual(dsh.scripts, [], 'emulation never looks at the focus')
  assert.equal(dsh.guest.debugger.version, '1.3', 'it reuses the same debugger session as input')
  dsh.sent.length = 0
  await dsh.invokeEmulate(dsh.owner, 'mine', [fast, { method: 'Emulation.clearDeviceMetricsOverride', params: {} }, { method: 'Emulation.setLocaleOverride', params: {} }, { method: 'Emulation.setUserAgentOverride', params: { userAgent: '' } }])
  assert.deepEqual(dsh.sent.map(([method]) => method), ['Network.emulateNetworkConditions', 'Network.disable', 'Emulation.clearDeviceMetricsOverride', 'Emulation.setLocaleOverride', 'Emulation.setUserAgentOverride'])
  dsh.sent.length = 0
  await dsh.invokeEmulate(dsh.owner, 'mine', [{ method: 'Network.emulateNetworkConditions', params: { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } }])
  assert.deepEqual(dsh.sent.map(([method]) => method), ['Network.enable', 'Network.emulateNetworkConditions'], 'offline needs the network domain too')
  // A tablet in mobile mode, scaled to fit the panel, with real touch support.
  const tablet = { method: 'Emulation.setDeviceMetricsOverride', params: { width: 820, height: 1180, deviceScaleFactor: 0, mobile: true, scale: 0.5, screenWidth: 820, screenHeight: 1180 } }
  const touch = { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: true, maxTouchPoints: 5 } }
  dsh.sent.length = 0
  await dsh.invokeEmulate(dsh.owner, 'mine', [tablet, touch, { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false } }])
  assert.deepEqual(dsh.sent, [['Emulation.setDeviceMetricsOverride', tablet.params], ['Emulation.setTouchEmulationEnabled', touch.params], ['Emulation.setTouchEmulationEnabled', { enabled: false }]])
  // An emulated phone's user agent, only together with its Client Hints.
  const metadata = { brands: [{ brand: 'Chromium', version: '152' }, { brand: 'Not)A;Brand', version: '24' }], fullVersionList: [{ brand: 'Chromium', version: '152.0.7000.1' }], fullVersion: '152.0.7000.1', platform: 'Android', platformVersion: '14.0.0', architecture: '', model: 'Pixel 8', mobile: true, bitness: '', wow64: false }
  const phone = { method: 'Emulation.setUserAgentOverride', params: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Mobile Safari/537.36', platform: 'Linux armv81', acceptLanguage: 'de-DE,de', userAgentMetadata: metadata } }
  const iphone = { method: 'Emulation.setUserAgentOverride', params: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', platform: 'iPhone', userAgentMetadata: { brands: [], fullVersionList: [], platform: 'iOS', platformVersion: '17.5', architecture: '', model: 'iPhone', mobile: true, formFactors: ['Mobile'] } } }
  dsh.sent.length = 0
  await dsh.invokeEmulate(dsh.owner, 'mine', [phone, iphone])
  assert.deepEqual(dsh.sent, [['Emulation.setUserAgentOverride', phone.params], ['Emulation.setUserAgentOverride', iphone.params]])

  const refused = async (sender, lease, commands, pattern) => {
    const before = dsh.sent.length
    await assert.rejects(dsh.invokeEmulate(sender, lease, commands), pattern)
    assert.equal(dsh.sent.length, before, 'a refused batch sends nothing')
  }
  const agent = params => [{ method: 'Emulation.setUserAgentOverride', params: { ...phone.params, ...params } }]
  await refused(dsh.owner, 'mine', agent({ userAgent: '' }), /invalid emulation field userAgent/)
  await refused(dsh.owner, 'mine', agent({ userAgent: 'Mozilla/5.0\r\nCookie: sid=1' }), /invalid emulation field userAgent/)
  await refused(dsh.owner, 'mine', agent({ userAgent: 'M'.repeat(513) }), /invalid emulation field userAgent/)
  await refused(dsh.owner, 'mine', agent({ platform: 'Linux\u0000' }), /invalid emulation field platform/)
  const { model: _model, ...modelless } = metadata
  for (const userAgentMetadata of [modelless, { ...metadata, extra: 1 }, { ...metadata, platform: 'And\nroid' }, { ...metadata, mobile: 'yes' }, { ...metadata, brands: [{ brand: 'Chromium', version: '152', extra: 1 }] }, { ...metadata, brands: Array(11).fill({ brand: 'B', version: '1' }) }, { ...metadata, formFactors: ['Phone'] }, JSON.parse(`{"platform":"Android","platformVersion":"14","architecture":"","model":"x","mobile":true,"__proto__":{"brands":[]}}`), [], 'Android']) {
    await refused(dsh.owner, 'mine', agent({ userAgentMetadata }), /invalid emulation field userAgentMetadata/)
  }
  await refused(dsh.stranger, 'mine', [zone], /not the application window/)
  await refused(dsh.other, 'mine', [zone], /guest is not attached/)
  await refused(dsh.owner, 'theirs', [zone], /guest is not attached/)
  await refused(dsh.owner, 42, [zone], /guest is not attached/)
  await refused(dsh.owner, 'mine', [], /invalid emulation batch/)
  await refused(dsh.owner, 'mine', Array(9).fill(zone), /invalid emulation batch/)
  for (const method of ['Runtime.evaluate', 'Network.enable', 'Network.getAllCookies', 'Network.getResponseBody', 'Network.setExtraHTTPHeaders', 'Emulation.setGeolocationOverride', 'Emulation.setEmitTouchEventsForMouse', 'Emulation.setScriptExecutionDisabled', 'Page.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Browser.grantPermissions', 'Storage.getCookies', 'Fetch.enable', 'Input.insertText', 'hasOwnProperty']) {
    await refused(dsh.owner, 'mine', [{ method, params: {} }], /unsupported emulation command/)
  }
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setUserAgentOverride', params: { userAgent: 'Evil/1.0' } }], /invalid emulation field userAgent/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setUserAgentOverride', params: { userAgent: '', acceptLanguage: 'de;q=0.9' } }], /invalid emulation field acceptLanguage/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setUserAgentOverride', params: { userAgent: '', platform: 'MacIntel' } }], /invalid emulation field platform/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { ...tablet.params, width: 5000 } }], /invalid emulation field width/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { ...tablet.params, height: 390.5 } }], /invalid emulation field height/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { ...tablet.params, mobile: 'yes' } }], /invalid emulation field mobile/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { ...tablet.params, scale: 2 } }], /invalid emulation field scale/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { ...tablet.params, screenWidth: -1 } }], /invalid emulation field screenWidth/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { ...tablet.params, positionX: 10 } }], /invalid emulation field positionX/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { ...tablet.params, viewport: { x: 0, y: 0, width: 10, height: 10, scale: 1 } } }], /invalid emulation field viewport/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { ...scale.params, deviceScaleFactor: 9 } }], /invalid emulation field deviceScaleFactor/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setDeviceMetricsOverride', params: { width: 0, height: 0, mobile: false } }], /missing emulation field deviceScaleFactor/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setTouchEmulationEnabled', params: { enabled: true, maxTouchPoints: 50 } }], /invalid emulation field maxTouchPoints/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setTouchEmulationEnabled', params: { enabled: 1 } }], /invalid emulation field enabled/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setTouchEmulationEnabled', params: {} }], /missing emulation field enabled/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setCPUThrottlingRate', params: { rate: 0.5 } }], /invalid emulation field rate/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setCPUThrottlingRate', params: { rate: 21 } }], /invalid emulation field rate/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'Asia/Tokyo"; alert(1)' } }], /invalid emulation field timezoneId/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setLocaleOverride', params: { locale: 'x'.repeat(36) } }], /invalid emulation field locale/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setEmulatedMedia', params: { media: 'tv' } }], /invalid emulation field media/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setEmulatedMedia', params: { features: [{ name: 'scripting', value: 'none' }] } }], /invalid emulation field features/)
  await refused(dsh.owner, 'mine', [{ method: 'Emulation.setEmulatedMedia', params: { features: [JSON.parse('{"name":"forced-colors","value":"active","__proto__":{"x":1}}')] } }], /invalid emulation field features/)
  await refused(dsh.owner, 'mine', [{ method: 'Network.emulateNetworkConditions', params: { ...slow.params, latency: -5 } }], /invalid emulation field latency/)
  await refused(dsh.owner, 'mine', [{ method: 'Network.emulateNetworkConditions', params: { ...slow.params, connectionType: 'wifi' } }], /invalid emulation field connectionType/)
  await refused(dsh.owner, 'mine', [{ method: 'Network.emulateNetworkConditions', params: { offline: true } }], /missing emulation field latency/)
  await refused(dsh.owner, 'mine', [zone, { method: 'Runtime.evaluate', params: {} }], /unsupported emulation command/)
  dsh.guest.destroyed = true
  await refused(dsh.owner, 'mine', [zone], /guest is not attached/)
})

test('the DSH early channel registers only its fixed scripts, keeps the Page domain on while one is, and is serialized per guest', async () => {
  const dsh = loadHandler()
  dsh.owner.focused = -1
  const addOf = source => ['Page.addScriptToEvaluateOnNewDocument', { source }]
  assert.equal(await dsh.invokeEarly(dsh.owner, 'mine', ['network']), true)
  assert.deepEqual(dsh.sent, [['Page.enable', {}], addOf(EARLY_SOURCES.network)])
  assert.equal(dsh.guest.debugger.version, '1.3', 'it reuses the same debugger session as input')
  assert.deepEqual(dsh.scripts, [], 'it never looks at the focus')
  dsh.sent.length = 0
  await dsh.invokeEarly(dsh.owner, 'mine', ['network'])
  assert.deepEqual(dsh.sent, [], 'a registered script is not added twice')
  await dsh.invokeEarly(dsh.owner, 'mine', ['geolocation', 'network'])
  assert.deepEqual(dsh.sent, [addOf(EARLY_SOURCES.geolocation)])
  dsh.sent.length = 0
  await dsh.invokeEarly(dsh.owner, 'mine', ['geolocation'])
  assert.deepEqual(dsh.sent, [['Page.removeScriptToEvaluateOnNewDocument', { identifier: '1' }]])
  dsh.sent.length = 0
  await dsh.invokeEarly(dsh.owner, 'mine', [])
  assert.deepEqual(dsh.sent, [['Page.removeScriptToEvaluateOnNewDocument', { identifier: '2' }], ['Page.disable', {}]])

  // Overlapping calls run one after another, so a script is never registered twice.
  dsh.sent.length = 0
  await Promise.all([dsh.invokeEarly(dsh.owner, 'mine', ['network']), dsh.invokeEarly(dsh.owner, 'mine', ['network']), dsh.invokeEarly(dsh.owner, 'mine', [])])
  assert.deepEqual(dsh.sent.map(([method]) => method), ['Page.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument', 'Page.disable'])

  // A detached session loses its scripts; the next call registers them again.
  await dsh.invokeEarly(dsh.owner, 'mine', ['network'])
  dsh.guest.debugger.detach()
  dsh.sent.length = 0
  await dsh.invokeEarly(dsh.owner, 'mine', ['network'])
  assert.deepEqual(dsh.sent.map(([method]) => method), ['Page.enable', 'Page.addScriptToEvaluateOnNewDocument'])

  // Every fixed script at once.
  assert.deepEqual(Object.keys(EARLY_SOURCES), ['network', 'geolocation', 'sockets', 'shadow', 'opener'])
  dsh.sent.length = 0
  await dsh.invokeEarly(dsh.owner, 'mine', Object.keys(EARLY_SOURCES))
  assert.deepEqual(dsh.sent, ['geolocation', 'sockets', 'shadow', 'opener'].map(name => addOf(EARLY_SOURCES[name])))

  const refused = async (sender, lease, features, pattern) => {
    const before = dsh.sent.length
    await assert.rejects(dsh.invokeEarly(sender, lease, features), pattern)
    assert.equal(dsh.sent.length, before, 'a refused list sends nothing')
  }
  await refused(dsh.stranger, 'mine', ['network'], /not the application window/)
  await refused(dsh.other, 'mine', ['network'], /guest is not attached/)
  await refused(dsh.owner, 'theirs', ['network'], /guest is not attached/)
  await refused(dsh.owner, 'pending', ['network'], /guest is not attached/)
  await refused(dsh.owner, 42, ['network'], /guest is not attached/)
  for (const features of ['network', null, ['network', 'network'], ['network', 'geolocation', 'network'], [...Object.keys(EARLY_SOURCES), 'shadow'], ['camera'], ['toString'], ['__proto__'], [{ source: 'alert(1)' }], ['alert(document.cookie)'], [EARLY_SOURCES.network]]) {
    await refused(dsh.owner, 'mine', features, /invalid early script list/)
  }
  assert.ok(!MAIN_SNIPPET.includes('Runtime.evaluate'), 'the patch never evaluates a script in the page')
  dsh.guest.destroyed = true
  await refused(dsh.owner, 'mine', ['network'], /guest is not attached/)
})

/** A bare page world for an early script: fetch, XMLHttpRequest, geolocation and timers it can hold. */
function earlyWorld(protocol = 'https:') {
  const calls = []
  const timers = []
  class XMLHttpRequest {
    open(method, url) { calls.push(['open', method, url]) }
    send(body) { calls.push(['send', body]) }
    abort() { calls.push(['abort']) }
  }
  class Geolocation {
    getCurrentPosition() { calls.push(['current']) }
    watchPosition() { calls.push(['watch']); return 7 }
    clearWatch(id) { calls.push(['clear', id]) }
  }
  class Permissions {
    query(descriptor) { calls.push(['query', descriptor.name]); return Promise.resolve({ state: 'denied' }) }
  }
  const world = {
    location: { protocol },
    navigator: { geolocation: new Geolocation(), permissions: new Permissions() },
    XMLHttpRequest,
    Promise, Object, Map, WeakMap, String, Boolean,
    fetch(url) { calls.push(['fetch', url]); return Promise.resolve(`answer ${url}`) },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].fn = () => {} },
  }
  world.window = world
  world.top = world
  vm.createContext(world)
  return { world, calls, timers, run: source => vm.runInContext(source, world) }
}

test('the early network script holds the first requests of a page until the runtime takes them over', async () => {
  const { world, calls, run } = earlyWorld()
  const proto = world.XMLHttpRequest.prototype
  const native = { open: proto.open, send: proto.send, abort: proto.abort }
  run(EARLY_SOURCES.network)
  run(EARLY_SOURCES.network)
  const captured = world.fetch
  const first = world.fetch('/api/first')
  const request = new world.XMLHttpRequest()
  request.open('GET', '/api/xhr')
  request.send(null)
  const sync = new world.XMLHttpRequest()
  sync.open('GET', '/api/sync', false)
  sync.send(null)
  const dropped = new world.XMLHttpRequest()
  dropped.open('GET', '/api/dropped')
  dropped.send(null)
  dropped.abort()
  assert.deepEqual(calls, [['open', 'GET', '/api/xhr'], ['open', 'GET', '/api/sync'], ['send', null], ['open', 'GET', '/api/dropped'], ['abort']], 'asynchronous requests wait; a synchronous one cannot')
  assert.equal(Object.keys(world).includes('__dshEarlyNetwork'), false, 'the handle is not enumerable')

  const early = world.__dshEarlyNetwork.take()
  assert.equal(world.__dshEarlyNetwork.take(), undefined, 'only one runtime takes over')
  assert.deepEqual({ ...early.opened(request) }, { method: 'GET', url: '/api/xhr', async: true })
  assert.equal(early.open, native.open)
  const hooked = []
  const hooks = {
    fetch(url) { hooked.push(['fetch', url]); return early.fetch.call(this, url) },
    send(body) { hooked.push(['send', early.opened(this).url]); return early.send.call(this, body) },
  }
  early.handOver(hooks)
  assert.equal(await first, 'answer /api/first')
  assert.deepEqual(hooked, [['fetch', '/api/first'], ['send', '/api/xhr']], 'held requests go out through the runtime, in order')
  assert.deepEqual(calls.at(-1), ['send', null])
  assert.equal(world.fetch, hooks.fetch, 'the runtime hook replaces the early one')
  assert.equal(proto.send, hooks.send)
  assert.equal(proto.open, native.open)
  assert.equal(proto.abort, native.abort)
  assert.equal(await captured('/api/later'), 'answer /api/later', 'a fetch the page kept a reference to still works')
  assert.deepEqual(hooked.at(-1), ['fetch', '/api/later'], 'and goes through the runtime too')

  // Without a runtime, everything goes out on its own after 15 seconds.
  const lonely = earlyWorld()
  lonely.run(EARLY_SOURCES.network)
  const waiting = lonely.world.fetch('/api/alone')
  assert.equal(lonely.timers[0].ms, 15000)
  lonely.timers[0].fn()
  assert.equal(await waiting, 'answer /api/alone')
  assert.equal(lonely.world.__dshEarlyNetwork.take(), undefined)

  // Frames and non-web documents are left alone.
  for (const [protocol, framed] of [['file:', false], ['https:', true]]) {
    const other = earlyWorld(protocol)
    if (framed) other.world.top = {}
    const fetch = other.world.fetch
    other.run(EARLY_SOURCES.network)
    assert.equal(other.world.fetch, fetch)
    assert.equal('__dshEarlyNetwork' in other.world, false)
  }

  // A runtime that takes over but fails before handing over still lets the requests go.
  const broken = earlyWorld()
  broken.run(EARLY_SOURCES.network)
  const stuck = broken.world.fetch('/api/stuck')
  broken.world.__dshEarlyNetwork.take()
  broken.timers.at(-1).fn()
  assert.equal(await stuck, 'answer /api/stuck')
})

test('the early geolocation script holds position calls until the runtime releases them', async () => {
  const { world, calls, run } = earlyWorld()
  run(EARLY_SOURCES.geolocation)
  const geo = world.navigator.geolocation
  geo.getCurrentPosition(() => {})
  const watch = geo.watchPosition(() => {})
  const gone = geo.watchPosition(() => {})
  geo.clearWatch(gone)
  const permission = world.navigator.permissions.query({ name: 'geolocation' })
  await world.navigator.permissions.query({ name: 'notifications' })
  assert.deepEqual(calls, [['query', 'notifications']], 'only geolocation waits')
  assert.ok(watch > 1_000_000, 'a held watch gets an id of its own')

  world.__dshEarlyGeo.release()
  assert.deepEqual(calls.slice(1), [['current'], ['watch'], ['query', 'geolocation']])
  assert.deepEqual(await permission, { state: 'denied' })
  geo.clearWatch(watch)
  assert.deepEqual(calls.at(-1), ['clear', 7], 'the held id clears the watch it became')
  geo.getCurrentPosition(() => {})
  assert.deepEqual(calls.at(-1), ['current'], 'later calls go straight through')
})

/** A page world with a WebSocket of its own and timers the test runs by hand. */
function socketWorld({ protocol = 'https:', framed = false } = {}) {
  const sockets = []
  const timers = []
  class CloseEvent extends Event {
    constructor(type, init = {}) { super(type); Object.assign(this, { code: init.code, reason: init.reason, wasClean: init.wasClean }) }
  }
  class MessageEvent extends Event {
    constructor(type, init = {}) { super(type); Object.assign(this, { data: init.data, origin: init.origin, lastEventId: init.lastEventId }) }
  }
  class WebSocket extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url, protocols) {
      super()
      Object.assign(this, { url, protocols, readyState: 0, binaryType: 'blob', protocol: '', extensions: '', bufferedAmount: 0, sent: [] })
      sockets.push(this)
    }
    send(data) { this.sent.push(data) }
    close(code, reason) { this.closedWith = [code, reason] }
    accept(protocol) { Object.assign(this, { readyState: 1, protocol }); this.dispatchEvent(new Event('open')) }
    receive(data) { this.dispatchEvent(new MessageEvent('message', { data, origin: 'wss://app.test' })) }
  }
  const world = {
    location: { protocol, href: `${protocol}//app.test/page` },
    WebSocket, CloseEvent, MessageEvent, Event, EventTarget, DOMException, URL, TextEncoder, TypeError, Reflect, Array, Object, String, Number,
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].fn = () => {} },
  }
  world.window = world
  world.top = framed ? {} : world
  vm.createContext(world)
  const runTimers = () => { for (const timer of timers.splice(0)) timer.fn() }
  return { world, sockets, timers, runTimers, Native: WebSocket, run: source => vm.runInContext(source, world) }
}

test('the early socket script holds the WebSockets a page opens until the runtime connects them', () => {
  const { world, sockets, timers, runTimers, Native, run } = socketWorld()
  run(EARLY_SOURCES.sockets)
  run(EARLY_SOURCES.sockets)
  const events = []
  const socket = new world.WebSocket('/live', ['chat', 'v2'])
  assert.equal(sockets.length, 0, 'nothing connects before the runtime')
  assert.ok(socket instanceof world.WebSocket && socket instanceof Native)
  assert.equal(socket.url, 'wss://app.test/live')
  assert.equal(socket.readyState, 0)
  assert.equal(world.WebSocket.OPEN, 1)
  socket.onopen = () => events.push('open')
  socket.addEventListener('message', event => events.push(['message', event.data]))
  socket.binaryType = 'arraybuffer'
  assert.throws(() => socket.send('early'), { name: 'InvalidStateError' })
  assert.throws(() => socket.close(1001), { name: 'InvalidAccessError' })
  assert.throws(() => socket.close(1000, 'x'.repeat(124)), { name: 'SyntaxError' })
  assert.equal(socket.readyState, 0, 'a refused close changes nothing')
  // the constructor refuses what the browser's refuses
  for (const [url, protocols] of [['ftp://app.test/'], ['wss://app.test/#part'], ['wss://app.test/', ['a', 'a']], ['wss://app.test/', 'two words'], ['http://[bad']]) {
    assert.throws(() => (protocols === undefined ? new world.WebSocket(url) : new world.WebSocket(url, protocols)), { name: 'SyntaxError' })
  }
  assert.throws(() => world.WebSocket('wss://app.test/'), TypeError)
  assert.throws(() => new world.WebSocket(), TypeError)
  const dropped = new world.WebSocket('https://other.test/feed')
  assert.equal(dropped.url, 'wss://other.test/feed')
  dropped.onclose = event => events.push(['dropped', event.code])
  dropped.close(1000)
  assert.equal(dropped.readyState, 2)
  assert.equal(Object.keys(world).includes('__dshEarlySockets'), false, 'the handle is not enumerable')

  const early = world.__dshEarlySockets.take()
  assert.equal(world.__dshEarlySockets.take(), undefined, 'only one runtime takes over')
  assert.equal(early.Native, Native)
  const logged = []
  class Logged extends Native {
    constructor(...args) { super(...args); logged.push(args) }
  }
  early.handOver(Logged)
  assert.deepEqual(logged, [['wss://app.test/live', ['chat', 'v2']]], 'the held socket connects through the runtime, closed ones do not')
  assert.equal(sockets[0].binaryType, 'arraybuffer')
  sockets[0].accept('chat')
  sockets[0].receive('pong')
  assert.equal(socket.readyState, 1)
  assert.equal(socket.protocol, 'chat')
  socket.send('hi')
  assert.deepEqual(sockets[0].sent, ['hi'])
  socket.close(1000, 'bye')
  assert.deepEqual(sockets[0].closedWith, [1000, 'bye'])
  const later = new world.WebSocket('wss://app.test/next')
  assert.ok(later instanceof Logged, 'later sockets are the runtime\'s own')
  runTimers()
  assert.deepEqual(events, ['open', ['message', 'pong'], ['dropped', 1006]])
  assert.equal(logged.length, 2, 'the fallback does nothing once the runtime has the sockets')

  // Without a runtime the browser connects them itself after 15 seconds.
  const lonely = socketWorld()
  lonely.run(EARLY_SOURCES.sockets)
  const waiting = new lonely.world.WebSocket('wss://app.test/alone')
  assert.equal(lonely.timers[0].ms, 15000)
  lonely.runTimers()
  assert.equal(lonely.world.WebSocket, lonely.Native, 'the page gets the browser\'s WebSocket back')
  assert.equal(lonely.sockets.length, 1)
  lonely.sockets[0].accept('')
  assert.equal(waiting.readyState, 1)
  assert.equal(lonely.world.__dshEarlySockets.take(), undefined)
  assert.ok(timers.length === 0)

  // Frames and non-web documents are left alone.
  for (const options of [{ protocol: 'file:' }, { framed: true }]) {
    const other = socketWorld(options)
    other.run(EARLY_SOURCES.sockets)
    assert.equal(other.world.WebSocket, other.Native)
    assert.equal('__dshEarlySockets' in other.world, false)
  }
})

test('the early shadow script remembers closed shadow roots for the runtime, in frames too', () => {
  const make = (protocol = 'https:') => {
    class Element {
      attachShadow(init) { return { mode: init.mode, host: this } }
    }
    const world = { location: { protocol }, Element, WeakMap, Object }
    world.window = world
    world.top = {}
    vm.createContext(world)
    vm.runInContext(EARLY_SOURCES.shadow, world)
    vm.runInContext(EARLY_SOURCES.shadow, world)
    return world
  }
  const world = make()
  const host = new world.Element()
  const root = host.attachShadow({ mode: 'closed' })
  const open = new world.Element()
  open.attachShadow({ mode: 'open' })
  const memory = world.__dshEarlyShadow.take()
  assert.equal(world.__dshEarlyShadow.take(), undefined, 'only one runtime takes it')
  assert.equal(memory.rootOf(host), root)
  assert.equal(memory.rootOf(open), undefined, 'open roots need no memory')
  const later = new world.Element()
  assert.equal(memory.rootOf(later), undefined)
  const laterRoot = later.attachShadow({ mode: 'closed' })
  assert.equal(memory.rootOf(later), laterRoot, 'roots attached after the take are remembered too')
  const own = memory.attachShadow.call(new world.Element(), { mode: 'closed' })
  assert.equal(own.mode, 'closed', 'the runtime gets the original attachShadow for its own overlays')
  assert.equal(Object.keys(world).includes('__dshEarlyShadow'), false)
  const local = make('file:')
  assert.equal('__dshEarlyShadow' in local, false)
})

test('the early opener script gives a popup tab an opener whose messages wait for the runtime', () => {
  const make = ({ opener = null, framed = false } = {}) => {
    const timers = []
    const closed = []
    const world = {
      location: { protocol: 'https:' }, opener, structuredClone, Object, TypeError,
      setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length },
      close() { closed.push('native') },
    }
    world.window = world
    world.top = framed ? {} : world
    vm.createContext(world)
    vm.runInContext(EARLY_SOURCES.opener, world)
    return { world, timers, closed }
  }
  const { world, closed } = make()
  const stub = world.opener
  assert.ok(stub, 'the page sees an opener from its first script')
  assert.equal(stub.closed, false)
  const message = { type: 'oauth', code: 'abc' }
  stub.postMessage(message, 'https://app.test')
  message.code = 'changed'
  stub.postMessage('second', { targetOrigin: '*', transfer: [] })
  assert.throws(() => stub.postMessage(), TypeError)
  assert.equal(stub.location, undefined)
  world.close()
  assert.deepEqual(closed, [], 'the popup closing itself waits for the runtime too')

  const relayed = []
  const target = { postMessage: (...args) => relayed.push(args), closed: false, focus: () => relayed.push(['focus']), blur() {}, close() {}, location: 'https://app.test/' }
  const taken = world.__dshEarlyOpener.take(target)
  assert.deepEqual(plain(taken), { messages: [{ message: { type: 'oauth', code: 'abc' }, options: 'https://app.test' }, { message: 'second', options: { targetOrigin: '*' } }], close: true }, 'messages keep the value they had when posted')
  assert.equal(world.__dshEarlyOpener.take(target), undefined, 'only one runtime takes them')
  world.close()
  assert.deepEqual(closed, ['native'], 'after the take a close is the browser\'s again')
  stub.postMessage('third', '*')
  stub.focus()
  assert.deepEqual(relayed, [['third', '*'], ['focus']], 'later calls go to the runtime\'s opener')
  assert.equal(stub.location, 'https://app.test/')

  // Without a runtime the stand-in goes away after 15 seconds, with its messages.
  const lonely = make()
  lonely.world.opener.postMessage('lost', '*')
  assert.equal(lonely.timers[0].ms, 15000)
  lonely.timers[0].fn()
  assert.equal(lonely.world.opener, null)
  assert.equal(lonely.world.__dshEarlyOpener.take(target), undefined)

  // A page with a real opener, and frames, are left alone.
  const real = {}
  const withOpener = make({ opener: real })
  assert.equal(withOpener.world.opener, real)
  assert.equal('__dshEarlyOpener' in withOpener.world, false)
  withOpener.world.close()
  assert.deepEqual(withOpener.closed, ['native'])
  assert.equal('__dshEarlyOpener' in make({ framed: true }).world, false)
})

test('the DSH drag channel drags with the mouse, drops an HTML5 drag with the page\'s own data, and runs one drag at a time', async () => {
  const dsh = loadHandler()
  dsh.owner.focused = -1
  const base = dsh.guest.debugger.sendCommand
  const pageData = { items: [{ mimeType: 'text/plain', data: 'card-1' }], files: ['C:\\Users\\secret.txt'], dragOperationsMask: 17 }
  let html5 = false
  let failing
  dsh.guest.debugger.sendCommand = async (method, params) => {
    if (failing && failing(method, params)) throw new Error('the page went away')
    const result = await base(method, params)
    // the page starts an HTML5 drag once the pressed mouse has moved a little
    if (html5 && method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1 && params.x >= 20) dsh.guest.debugger.emit('Input.dragIntercepted', { data: pageData })
    return result
  }
  const kinds = () => dsh.sent.map(([method, params]) => `${method.split('.')[1]}:${params.type ?? params.enabled}`)
  const plan = { from: { x: 10, y: 10 }, to: { x: 50, y: 30 }, steps: 4 }

  assert.deepEqual(await dsh.invokeDrag(dsh.owner, 'mine', plan), { html5: false })
  assert.deepEqual(kinds(), ['setInterceptDrags:true', 'dispatchMouseEvent:mouseMoved', 'dispatchMouseEvent:mousePressed', ...Array(4).fill('dispatchMouseEvent:mouseMoved'), 'dispatchMouseEvent:mouseReleased', 'setInterceptDrags:false'])
  assert.deepEqual(dsh.sent[3][1], { type: 'mouseMoved', x: 20, y: 15, button: 'left', buttons: 1, modifiers: 0 })
  assert.deepEqual(dsh.sent.at(-2)[1], { type: 'mouseReleased', x: 50, y: 30, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 })
  assert.deepEqual(dsh.scripts, [], 'dragging never looks at the focus')
  assert.equal(dsh.guest.debugger.listeners.length, 0, 'the listener goes away')
  assert.equal(dsh.guest.debugger.version, '1.3', 'it reuses the same debugger session as input')

  html5 = true
  dsh.sent.length = 0
  assert.deepEqual(await dsh.invokeDrag(dsh.owner, 'mine', { ...plan, modifiers: 8 }), { html5: true })
  assert.deepEqual(kinds(), [
    'setInterceptDrags:true', 'dispatchMouseEvent:mouseMoved', 'dispatchMouseEvent:mousePressed', 'dispatchMouseEvent:mouseMoved',
    'dispatchDragEvent:dragEnter', 'dispatchDragEvent:dragOver', 'dispatchDragEvent:dragOver', 'dispatchDragEvent:dragOver', 'dispatchDragEvent:dragOver', 'dispatchDragEvent:drop',
    'dispatchMouseEvent:mouseReleased', 'setInterceptDrags:false',
  ])
  const drop = dsh.sent.find(([method, params]) => method === 'Input.dispatchDragEvent' && params.type === 'drop')[1]
  assert.deepEqual(drop, { type: 'drop', x: 50, y: 30, data: { items: pageData.items, dragOperationsMask: 17 }, modifiers: 8 }, 'the page\'s own data is dropped, never files')
  assert.equal(dsh.guest.debugger.listeners.length, 0)

  // A drag that fails on the way cancels the drop and lets the button go.
  dsh.sent.length = 0
  failing = (method, params) => method === 'Input.dispatchDragEvent' && params.type === 'drop'
  await assert.rejects(dsh.invokeDrag(dsh.owner, 'mine', plan), /the page went away/)
  assert.deepEqual(kinds().slice(-3), ['dispatchDragEvent:dragCancel', 'dispatchMouseEvent:mouseReleased', 'setInterceptDrags:false'])
  assert.equal(dsh.guest.debugger.listeners.length, 0)
  failing = undefined

  // Overlapping drags run one after another.
  html5 = false
  dsh.sent.length = 0
  const one = { ...plan, steps: 1 }
  await Promise.all([dsh.invokeDrag(dsh.owner, 'mine', one), dsh.invokeDrag(dsh.owner, 'mine', one)])
  const single = ['setInterceptDrags:true', 'dispatchMouseEvent:mouseMoved', 'dispatchMouseEvent:mousePressed', 'dispatchMouseEvent:mouseMoved', 'dispatchMouseEvent:mouseReleased', 'setInterceptDrags:false']
  assert.deepEqual(kinds(), [...single, ...single])

  const refused = async (sender, lease, value, pattern) => {
    const before = dsh.sent.length
    await assert.rejects(dsh.invokeDrag(sender, lease, value), pattern)
    assert.equal(dsh.sent.length, before, 'a refused drag sends nothing')
  }
  await refused(dsh.stranger, 'mine', plan, /not the application window/)
  await refused(dsh.other, 'mine', plan, /guest is not attached/)
  await refused(dsh.owner, 'theirs', plan, /guest is not attached/)
  await refused(dsh.owner, 'pending', plan, /guest is not attached/)
  await refused(dsh.owner, 42, plan, /guest is not attached/)
  for (const value of [null, [], 'drag', {}, { from: plan.from }, { ...plan, steps: 0 }, { ...plan, steps: 51 }, { ...plan, steps: 2.5 }, { ...plan, modifiers: 16 }, { ...plan, files: ['C:\\a.txt'] }, { ...plan, data: { items: [] } }, { ...plan, from: { x: 1, y: 2, z: 3 } }, { ...plan, to: { x: Infinity, y: 1 } }, { ...plan, to: { x: '1', y: 1 } }, JSON.parse('{"from":{"x":1,"y":1},"to":{"x":2,"y":2},"__proto__":{"steps":5}}')]) {
    await refused(dsh.owner, 'mine', value, /invalid drag/)
  }
  dsh.guest.destroyed = true
  await refused(dsh.owner, 'mine', plan, /guest is not attached/)
})

test('the DSH cookie channel reads the cookies of given addresses or domains from the guest\'s own jar, and sets or removes whitelisted ones there', async () => {
  const dsh = loadHandler()
  const jar = dsh.guest.session.cookies
  const sid = { name: 'sid', value: 'abc', domain: 'app.example.com', hostOnly: true, path: '/', secure: true, httpOnly: true, session: true, sameSite: 'lax' }
  const pref = { name: 'pref', value: 'dark', domain: '.example.com', hostOnly: false, path: '/', secure: false, httpOnly: false, session: false, expirationDate: 1_900_000_000.5, sameSite: 'unspecified' }
  jar.store.push(sid, { ...pref, priority: 'Medium' }, { name: 'other', value: 'x', domain: 'elsewhere.test', hostOnly: true, path: '/', secure: false, httpOnly: false, session: true, sameSite: 'lax' })

  assert.deepEqual(await dsh.invokeCookies(dsh.owner, 'mine', { action: 'get', urls: ['https://app.example.com/account'], domains: ['example.com'] }), { cookies: [sid, pref] }, 'each cookie once, with the fields of an Electron cookie only')
  assert.deepEqual(jar.calls, [['get', { url: 'https://app.example.com/account' }], ['get', { domain: 'example.com' }]])
  assert.deepEqual(dsh.sent, [], 'the page and the debugger are not involved')

  jar.calls.length = 0
  const cookie = { url: 'https://app.example.com/', name: 'sid', value: 'new', domain: '.example.com', path: '/', secure: true, httpOnly: true, expirationDate: 1_900_000_000, sameSite: 'strict' }
  assert.deepEqual(await dsh.invokeCookies(dsh.owner, 'mine', { action: 'set', cookies: [cookie, { url: 'http://localhost:3000/', name: 'refused', value: '' }] }), { set: 1, failed: [{ index: 1, error: 'Failed to set cookie' }] }, 'a cookie Chromium refuses does not stop the batch')
  assert.deepEqual(jar.calls, [['set', cookie], ['set', { url: 'http://localhost:3000/', name: 'refused', value: '' }], ['flush']])
  jar.calls.length = 0
  assert.deepEqual(await dsh.invokeCookies(dsh.owner, 'mine', { action: 'remove', cookies: [{ url: 'https://app.example.com/', name: 'sid' }] }), { removed: 1 })
  assert.deepEqual(jar.calls, [['remove', 'https://app.example.com/', 'sid'], ['flush']])

  const get = { action: 'get', urls: ['https://app.example.com/'] }
  const refused = async (sender, lease, request, pattern) => {
    const before = jar.calls.length
    await assert.rejects(dsh.invokeCookies(sender, lease, request), pattern)
    assert.equal(jar.calls.length, before, 'a refused request touches no cookie')
  }
  await refused(dsh.stranger, 'mine', get, /not the application window/)
  await refused(dsh.other, 'mine', get, /guest is not attached/)
  await refused(dsh.owner, 'theirs', get, /guest is not attached/)
  await refused(dsh.owner, 'pending', get, /guest is not attached/)
  const plainCookie = { url: 'https://example.com/', name: 'a', value: 'b' }
  for (const request of [
    null, [], 'get', {}, { action: 'getAll' },
    { action: 'get' },
    { action: 'get', urls: [] },
    { action: 'get', urls: Array(21).fill('https://example.com/') },
    { action: 'get', urls: ['file:///C:/secret.txt'] },
    { action: 'get', urls: ['https://user:pw@example.com/'] },
    { action: 'get', urls: ['chrome://settings'] },
    { action: 'get', domains: ['com'] },
    { action: 'get', domains: ['.example.com'] },
    { action: 'get', domains: ['Example.com'] },
    { action: 'get', urls: ['https://example.com/'], name: 'sid' },
    { action: 'set', cookies: [] },
    { action: 'set', cookies: Array(3001).fill(plainCookie) },
    { action: 'set', cookies: [{ url: 'https://example.com/', name: 'a' }] },
    { action: 'set', cookies: [{ ...plainCookie, value: 'b;c' }] },
    { action: 'set', cookies: [{ ...plainCookie, value: 'b\nc' }] },
    { action: 'set', cookies: [{ ...plainCookie, name: 'a=b' }] },
    { action: 'set', cookies: [{ ...plainCookie, name: '' }] },
    { action: 'set', cookies: [{ ...plainCookie, path: 'x' }] },
    { action: 'set', cookies: [{ ...plainCookie, domain: 'example.com/x' }] },
    { action: 'set', cookies: [{ ...plainCookie, sameSite: 'None' }] },
    { action: 'set', cookies: [{ ...plainCookie, expirationDate: -1 }] },
    { action: 'set', cookies: [{ ...plainCookie, httpOnly: 'yes' }] },
    { action: 'set', cookies: [{ ...plainCookie, priority: 'High' }] },
    { action: 'set', cookies: [plainCookie], all: true },
    { action: 'remove', cookies: [{ url: 'https://example.com/' }] },
    { action: 'remove', cookies: [{ ...plainCookie }] },
    JSON.parse('{"action":"set","cookies":[{"url":"https://example.com/","name":"a","value":"b","__proto__":{"httpOnly":true}}]}'),
  ]) await refused(dsh.owner, 'mine', request, /invalid cookie request/)
  dsh.guest.destroyed = true
  await refused(dsh.owner, 'mine', get, /guest is not attached/)
})

test('the DSH network channel logs the requests of a guest the caller leased and of its frames of other sites, hides credentials, and returns bodies of logged requests only', async () => {
  const dsh = loadHandler()
  const d = dsh.guest.debugger
  const bodies = { 'r-1': { body: '{"ok":true}', base64Encoded: false }, 'f-1': { body: 'iVBORw0KGgo=', base64Encoded: true }, 'nav-1': { body: '<p>pay</p>', base64Encoded: false } }
  const settled = () => new Promise(resolve => setImmediate(resolve))
  const base = d.sendCommand
  d.sendCommand = async (method, params, sessionId) => {
    await base(method, params, sessionId)
    if (method === 'Network.getResponseBody') return bodies[params.requestId]
    if (method === 'Network.getRequestPostData') return { postData: 'user=ann&password=hunter2' }
    return {}
  }
  const network = request => dsh.invokeNetwork(dsh.owner, 'mine', request)
  const zero = { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 }
  const kept = { maxTotalBufferSize: 5e7, maxResourceBufferSize: 1e7, maxPostDataSize: 0 }
  const follow = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'iframe' }, { type: 'worker' }] }
  const hidden = '\u2022\u2022\u2022\u2022'

  assert.deepEqual(await network({ action: 'list' }), { active: false, last: 0, dropped: 0, entries: [] }, 'no log until the window asks for one')
  assert.deepEqual(dsh.sent, [])
  assert.deepEqual(await network({ action: 'start', headers: true, bodies: true }), { active: true, last: 0 })
  assert.deepEqual(dsh.sent, [['Network.enable', kept], ['Target.setAutoAttach', follow]])
  assert.equal(d.version, '1.3', 'it shares the debugger session of input and emulation')
  assert.equal(d.listeners.length, 1)

  d.emit('Network.requestWillBeSent', { requestId: 'r-1', request: { url: 'https://api.example.com/login', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer abc' }, hasPostData: true }, type: 'Fetch', timestamp: 100, wallTime: 1_700_000_000, initiator: { type: 'script', url: 'https://app.example.com/app.js', lineNumber: 41 } })
  d.emit('Network.requestWillBeSentExtraInfo', { requestId: 'r-1', headers: { Cookie: 'sid=secret', 'User-Agent': 'UA' }, associatedCookies: [{ cookie: { name: 'sid', value: 'secret' } }] })
  d.emit('Network.responseReceived', { requestId: 'r-1', type: 'Fetch', response: { status: 200, statusText: 'OK', mimeType: 'application/json', protocol: 'h2', remoteIPAddress: '203.0.113.5', remotePort: 443, headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=new; HttpOnly' } } })
  d.emit('Network.responseReceivedExtraInfo', { requestId: 'r-1', statusCode: 200, headers: { 'set-cookie': 'sid=new; HttpOnly', 'x-trace': 't-1' }, blockedCookies: [] })
  d.emit('Network.loadingFinished', { requestId: 'r-1', timestamp: 100.25, encodedDataLength: 321 })
  d.emit('Network.requestWillBeSent', { requestId: 'r-2', request: { url: 'http://app.example.com/old', method: 'GET', headers: {} }, type: 'Document', timestamp: 101, wallTime: 1_700_000_001 })
  d.emit('Network.requestWillBeSent', { requestId: 'r-2', request: { url: 'https://app.example.com/new', method: 'GET', headers: {} }, redirectResponse: { status: 301, statusText: 'Moved', headers: { Location: 'https://app.example.com/new' } }, type: 'Document', timestamp: 101.1, wallTime: 1_700_000_001.1 })
  d.emit('Network.loadingFailed', { requestId: 'r-2', timestamp: 101.3, type: 'Document', errorText: 'net::ERR_FAILED', canceled: false, corsErrorStatus: { corsError: 'MissingAllowOriginHeader', failedParameter: '' } })
  d.emit('Network.webSocketCreated', { requestId: 'ws-1', url: 'wss://live.example.com/feed', initiator: { type: 'script' } })
  d.emit('Network.webSocketWillSendHandshakeRequest', { requestId: 'ws-1', timestamp: 102, wallTime: 1_700_000_002, request: { headers: { Cookie: 'sid=secret', Origin: 'https://app.example.com' } } })
  d.emit('Network.webSocketHandshakeResponseReceived', { requestId: 'ws-1', timestamp: 102.1, response: { status: 101, statusText: 'Switching Protocols', headers: {} } })
  d.emit('Network.webSocketFrameSent', { requestId: 'ws-1', timestamp: 102.2, response: { opcode: 1, mask: true, payloadData: '{"token":"t0p"}' } })
  d.emit('Network.webSocketFrameReceived', { requestId: 'ws-1', timestamp: 102.3, response: { opcode: 1, mask: false, payloadData: 'hello' } })
  d.emit('Network.webSocketFrameReceived', { requestId: 'ws-1', timestamp: 102.4, response: { opcode: 1, mask: false, payloadData: 'again' } })

  dsh.sent.length = 0
  d.emit('Target.attachedToTarget', { sessionId: 'S-frame', targetInfo: { targetId: 'T-1', type: 'iframe', url: 'https://pay.example.net/' }, waitingForDebugger: true })
  d.emit('Target.attachedToTarget', { sessionId: 'S-page', targetInfo: { targetId: 'T-2', type: 'page', url: 'https://elsewhere.test/' }, waitingForDebugger: true })
  await settled()
  assert.deepEqual(dsh.sent.filter(sent => sent[2] === 'S-frame'), [
    ['Network.enable', kept, 'S-frame'],
    ['Target.setAutoAttach', follow, 'S-frame'],
    ['Runtime.runIfWaitingForDebugger', {}, 'S-frame'],
  ], 'a frame of another site runs once its network domain is on')
  assert.deepEqual(dsh.sent.filter(sent => sent[2] === 'S-page' || sent[1]?.sessionId === 'S-page'), [
    ['Runtime.runIfWaitingForDebugger', {}, 'S-page'],
    ['Target.detachFromTarget', { sessionId: 'S-page' }],
  ], 'anything but frames and workers runs and is let go at once')
  assert.equal(dsh.sent.length, 5)
  d.emit('Network.requestWillBeSent', { requestId: 'f-1', request: { url: 'https://pay.example.net/logo.png', method: 'GET', headers: {} }, type: 'Image', timestamp: 103, wallTime: 1_700_000_003 }, 'S-frame')
  d.emit('Network.loadingFinished', { requestId: 'f-1', timestamp: 103.05, encodedDataLength: 2048 }, 'S-frame')
  d.emit('Network.requestWillBeSent', { requestId: 'x-1', request: { url: 'https://elsewhere.test/' }, type: 'Fetch', timestamp: 104 }, 'S-page')
  d.emit('Network.requestWillBeSent', { requestId: 'nav-1', request: { url: 'https://pay.example.net/', method: 'GET', headers: {} }, type: 'Document', timestamp: 105, wallTime: 1_700_000_005, initiator: { type: 'parser', url: 'https://app.example.com/' } })
  d.emit('Network.responseReceived', { requestId: 'nav-1', type: 'Document', response: { status: 200, mimeType: 'text/html', headers: {} } }, 'S-frame')
  d.emit('Network.loadingFinished', { requestId: 'nav-1', timestamp: 105.1, encodedDataLength: 900 }, 'S-frame')
  d.emit('Network.loadingFinished', { requestId: 'r-1', timestamp: 106, encodedDataLength: 1 }, 'S-frame')

  const log = await network({ action: 'list' })
  assert.equal(typeof log.entries[3].start, 'number')
  delete log.entries[3].start
  assert.deepEqual(log, {
    active: true, headers: true, bodies: true, last: 6, dropped: 0,
    entries: [
      {
        seq: 1, url: 'https://api.example.com/login', method: 'POST', type: 'Fetch', start: 1_700_000_000_000,
        initiator: { type: 'script', url: 'https://app.example.com/app.js', line: 42 },
        requestHeaders: { 'content-type': 'application/json', authorization: hidden, cookie: hidden, 'user-agent': 'UA' },
        hasPostData: true, done: true, status: 200, statusText: 'OK', mimeType: 'application/json', protocol: 'h2', remote: '203.0.113.5:443',
        responseHeaders: { 'content-type': 'application/json', 'set-cookie': hidden, 'x-trace': 't-1' }, durationMs: 250, size: 321,
      },
      {
        seq: 2, url: 'http://app.example.com/old', method: 'GET', type: 'Document', start: 1_700_000_001_000, initiator: { type: 'other' },
        requestHeaders: {}, hasPostData: false, done: true, status: 301, statusText: 'Moved', responseHeaders: { location: 'https://app.example.com/new' },
        redirectedTo: 'https://app.example.com/new', durationMs: 100,
      },
      {
        seq: 3, url: 'https://app.example.com/new', method: 'GET', type: 'Document', start: 1_700_000_001_100, initiator: { type: 'other' },
        requestHeaders: {}, hasPostData: false, done: true, error: 'net::ERR_FAILED', cors: 'MissingAllowOriginHeader', durationMs: 200,
      },
      {
        seq: 4, url: 'wss://live.example.com/feed', method: 'GET', type: 'WebSocket', initiator: { type: 'script' },
        requestHeaders: { cookie: hidden, origin: 'https://app.example.com' }, hasPostData: false, done: false,
        status: 101, statusText: 'Switching Protocols', responseHeaders: {}, sent: 1, received: 2,
      },
      {
        seq: 5, url: 'https://pay.example.net/logo.png', method: 'GET', type: 'Image', start: 1_700_000_003_000, initiator: { type: 'other' },
        requestHeaders: {}, hasPostData: false, from: 'iframe', done: true, size: 2048, durationMs: 50,
      },
      {
        seq: 6, url: 'https://pay.example.net/', method: 'GET', type: 'Document', start: 1_700_000_005_000, initiator: { type: 'parser', url: 'https://app.example.com/' },
        requestHeaders: {}, hasPostData: false, from: 'iframe', done: true, status: 200, mimeType: 'text/html', responseHeaders: {}, size: 900, durationMs: 100,
      },
    ],
  }, 'the frame finishes the request of its document on its own session')
  const text = JSON.stringify(log)
  for (const secret of ['secret', 'Bearer', 'sid=new', 't0p', 'hello', 'elsewhere', 'S-frame']) assert.doesNotMatch(text, new RegExp(secret), `${secret} never leaves the main process`)
  assert.deepEqual((await network({ action: 'list', after: 3, limit: 2 })).entries.map(entry => entry.seq), [5, 6])

  dsh.sent.length = 0
  assert.deepEqual(await network({ action: 'body', seq: 1, part: 'response' }), { body: '{"ok":true}', base64Encoded: false, truncated: false })
  assert.deepEqual(await network({ action: 'body', seq: 1, part: 'request' }), { body: 'user=ann&password=hunter2', truncated: false }, 'the window masks what it shows')
  assert.deepEqual(await network({ action: 'body', seq: 5, part: 'response' }), { body: 'iVBORw0KGgo=', base64Encoded: true, truncated: false })
  assert.deepEqual(await network({ action: 'body', seq: 6, part: 'response' }), { body: '<p>pay</p>', base64Encoded: false, truncated: false })
  assert.deepEqual(await network({ action: 'body', seq: 3, part: 'request' }), { body: '', truncated: false }, 'nothing to ask for without post data')
  assert.deepEqual(dsh.sent, [
    ['Network.getResponseBody', { requestId: 'r-1' }],
    ['Network.getRequestPostData', { requestId: 'r-1' }],
    ['Network.getResponseBody', { requestId: 'f-1' }, 'S-frame'],
    ['Network.getResponseBody', { requestId: 'nav-1' }, 'S-frame'],
  ], 'a frame of another site answers on its own session')
  bodies['r-1'] = { body: 'x'.repeat(2e6 + 5), base64Encoded: false }
  const big = await network({ action: 'body', seq: 1, part: 'response' })
  assert.equal(big.body.length, 2e6)
  assert.equal(big.truncated, true)
  await assert.rejects(network({ action: 'body', seq: 2, part: 'response' }), /a redirect has no body/)
  await assert.rejects(network({ action: 'body', seq: 99, part: 'response' }), /not in the network log/)
  d.emit('Target.detachedFromTarget', { sessionId: 'S-frame' })
  await assert.rejects(network({ action: 'body', seq: 5, part: 'response' }), /frame of this request is gone/)
  await assert.rejects(network({ action: 'body', seq: 6, part: 'response' }), /frame of this request is gone/)

  d.emit('Target.attachedToTarget', { sessionId: 'S-worker', targetInfo: { targetId: 'T-3', type: 'worker', url: 'https://app.example.com/w.js' }, waitingForDebugger: true })
  await settled()
  dsh.sent.length = 0
  assert.deepEqual(await network({ action: 'start', headers: false, bodies: false }), { active: true, last: 6 })
  assert.deepEqual(dsh.sent, [['Network.enable', zero], ['Network.enable', zero, 'S-worker']], 'Chromium stops keeping bodies, in the worker too')
  const bare = await network({ action: 'list' })
  assert.equal(bare.headers, false)
  assert.ok(bare.entries.every(entry => !('requestHeaders' in entry) && !('responseHeaders' in entry)), 'turning headers off drops the logged ones')
  await assert.rejects(network({ action: 'body', seq: 1, part: 'response' }), /keeps no bodies/)

  for (let index = 0; index < 1005; index++) d.emit('Network.requestWillBeSent', { requestId: `n-${index}`, request: { url: `https://app.example.com/${index}`, method: 'GET' }, type: 'XHR', timestamp: 200 + index })
  const ring = await network({ action: 'list' })
  assert.deepEqual([ring.entries.length, ring.last, ring.dropped, ring.entries[0].seq], [1000, 1011, 11, 12], 'the log keeps the last 1000 requests')

  const slow = { method: 'Network.emulateNetworkConditions', params: { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 } }
  const fast = { method: 'Network.emulateNetworkConditions', params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } }
  dsh.sent.length = 0
  await dsh.invokeEmulate(dsh.owner, 'mine', [slow])
  await dsh.invokeEmulate(dsh.owner, 'mine', [fast])
  await dsh.invokeEmulate(dsh.owner, 'mine', [slow])
  assert.deepEqual(dsh.sent.map(([method]) => method), Array(3).fill('Network.emulateNetworkConditions'), 'the log keeps the network domain on through throttling')
  dsh.sent.length = 0
  assert.deepEqual(await network({ action: 'stop' }), { active: false })
  assert.deepEqual(dsh.sent, [['Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }], ['Target.detachFromTarget', { sessionId: 'S-worker' }]], 'throttling keeps the domain on after the log')
  assert.equal(d.listeners.length, 0, 'the log stops listening')
  assert.deepEqual(await network({ action: 'list' }), { active: false, last: 0, dropped: 0, entries: [] })
  dsh.sent.length = 0
  await dsh.invokeEmulate(dsh.owner, 'mine', [fast])
  assert.deepEqual(dsh.sent.map(([method]) => method), ['Network.emulateNetworkConditions', 'Network.disable'])

  await network({ action: 'start', headers: true, bodies: false })
  d.detach()
  assert.equal(d.listeners.length, 0, 'a detached debugger takes the log with it')
  assert.deepEqual(await network({ action: 'list' }), { active: false, last: 0, dropped: 0, entries: [] })
  d.sendCommand = async (method, params, sessionId) => {
    await base(method, params, sessionId)
    if (method === 'Network.enable') throw new Error('Network.enable failed')
    return {}
  }
  await assert.rejects(network({ action: 'start', headers: true, bodies: true }), /Network\.enable failed/)
  assert.equal(d.listeners.length, 0, 'a start that fails leaves no listener behind')
  assert.equal((await network({ action: 'list' })).active, false)

  const refused = async (sender, lease, request, pattern) => {
    const before = dsh.sent.length
    await assert.rejects(dsh.invokeNetwork(sender, lease, request), pattern)
    assert.equal(dsh.sent.length, before, 'a refused request sends nothing')
  }
  const list = { action: 'list' }
  await refused(dsh.stranger, 'mine', list, /not the application window/)
  await refused(dsh.other, 'mine', list, /guest is not attached/)
  await refused(dsh.owner, 'theirs', list, /guest is not attached/)
  await refused(dsh.owner, 'pending', list, /guest is not attached/)
  for (const request of [
    null, [], 'list', {}, { action: 'clear' },
    { action: 'start' },
    { action: 'start', headers: true },
    { action: 'start', headers: 'yes', bodies: false },
    { action: 'start', headers: true, bodies: false, frames: true },
    { action: 'stop', now: true },
    { action: 'list', after: -1 },
    { action: 'list', after: 1.5 },
    { action: 'list', limit: 0 },
    { action: 'list', limit: 1001 },
    { action: 'list', filter: 'api' },
    { action: 'body', seq: 1 },
    { action: 'body', seq: 0, part: 'response' },
    { action: 'body', seq: 1, part: 'headers' },
    { action: 'body', requestId: 'r-1', part: 'response' },
    { action: 'body', seq: 1, part: 'response', requestId: 'r-1' },
    JSON.parse('{"action":"start","headers":true,"__proto__":{"bodies":true}}'),
  ]) await refused(dsh.owner, 'mine', request, /invalid network request/)
  dsh.guest.destroyed = true
  await refused(dsh.owner, 'mine', list, /guest is not attached/)
})

test('the DSH fetch channel answers or fails the paused requests its rules match, lets every other one go at once, and never leaves one waiting', async () => {
  const dsh = loadHandler()
  const d = dsh.guest.debugger
  const fetch = request => dsh.invokeFetch(dsh.owner, 'mine', request)
  const settled = () => new Promise(resolve => setImmediate(resolve))
  const byRequest = sent => [...sent].sort((a, b) => a[1].requestId.localeCompare(b[1].requestId))
  const base64 = text => Buffer.from(text, 'utf8').toString('base64')
  const page = { id: 'm1', url: '/dashboard', types: ['document'], status: 200, body: '<h1>Mocked</h1>', contentType: 'text/html' }
  const script = { id: 'm2', url: 'https://cdn.example.com/*.js', types: ['script'], status: 200, body: 'window.mocked = 1', headers: [{ name: 'Cache-Control', value: 'no-store' }], left: 1 }
  const image = { id: 'm3', url: 'logo.png', types: ['image', 'other'], block: true }
  const pixel = { id: 'm4', url: 'https://*.example.com/*/pixel.gif', types: ['image'], method: 'GET', status: 200, body: 'R0lGODlhAQABAAAAACw=', base64: true, contentType: 'image/gif', delayMs: 20 }
  const paused = (requestId, url, resourceType, extra = {}, sessionId) => d.emit('Fetch.requestPaused', { requestId, request: { url, method: 'GET', headers: {} }, frameId: 'F-1', resourceType, ...extra }, sessionId)

  assert.deepEqual(await fetch({ action: 'stats' }), { active: false, rules: [] })
  assert.deepEqual(dsh.sent, [], 'no rules, nothing paused')
  assert.deepEqual(await fetch({ action: 'set', rules: [page, script, image, pixel] }), { active: true, rules: [{ id: 'm1', hits: 0 }, { id: 'm2', hits: 0, left: 1 }, { id: 'm3', hits: 0 }, { id: 'm4', hits: 0 }] })
  assert.deepEqual(dsh.sent, [['Fetch.enable', {
    patterns: ['Document', 'Image', 'Script', 'Other'].map(resourceType => ({ urlPattern: '*', resourceType, requestStage: 'Request' })),
    handleAuthRequests: false,
  }]], 'only requests of the types of the rules pause')
  assert.equal(d.version, '1.3', 'it shares the debugger session of the other channels')
  assert.equal(d.listeners.length, 1)

  dsh.sent.length = 0
  paused('p1', 'https://app.example.com/dashboard?tab=2', 'Document')
  paused('p2', 'https://cdn.example.com/lib/app.js', 'Script')
  paused('p3', 'https://cdn.example.com/lib/app.js', 'Script')
  paused('p4', 'https://cdn.example.com/lib/app.jsx', 'Script')
  paused('p5', 'https://app.example.com/img/logo.png', 'Image')
  paused('p6', 'https://app.example.com/img/logo.png', 'Stylesheet')
  paused('p7', 'https://img.example.com/a/b/pixel.gif', 'Image')
  paused('p8', 'https://img.example.com/a/b/pixel.gif', 'Image', { request: { url: 'https://img.example.com/a/b/pixel.gif', method: 'POST', headers: {} } })
  paused('p9', 'https://pay.example.net/dashboard', 'Document', {}, 'S-frame')
  d.emit('Fetch.requestPaused', { request: { url: 'https://app.example.com/dashboard' }, resourceType: 'Document' })
  await settled()
  assert.deepEqual(byRequest(dsh.sent), [
    ['Fetch.fulfillRequest', { requestId: 'p1', responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: base64('<h1>Mocked</h1>') }],
    ['Fetch.fulfillRequest', { requestId: 'p2', responseCode: 200, responseHeaders: [{ name: 'Cache-Control', value: 'no-store' }], body: base64('window.mocked = 1') }],
    ['Fetch.continueRequest', { requestId: 'p3' }],
    ['Fetch.continueRequest', { requestId: 'p4' }],
    ['Fetch.failRequest', { requestId: 'p5', errorReason: 'Failed' }],
    ['Fetch.continueRequest', { requestId: 'p6' }],
    ['Fetch.continueRequest', { requestId: 'p8' }],
  ], 'a used-up rule, another address, another type or another method lets the request go; the frame of another site is not paused by this session')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(dsh.sent.at(-1), ['Fetch.fulfillRequest', { requestId: 'p7', responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/gif' }], body: 'R0lGODlhAQABAAAAACw=' }], 'a binary body is sent as given, after the delay')
  assert.deepEqual(await fetch({ action: 'stats' }), { active: true, rules: [{ id: 'm1', hits: 1 }, { id: 'm2', hits: 1, left: 0 }, { id: 'm3', hits: 1 }, { id: 'm4', hits: 1 }] })

  dsh.sent.length = 0
  const empty = { id: 'm5', url: '/empty', types: ['document'], status: 204, body: 'ignored' }
  assert.deepEqual(await fetch({ action: 'set', rules: [script, empty] }), { active: true, rules: [{ id: 'm2', hits: 1, left: 0 }, { id: 'm5', hits: 0 }] }, 'the counts of a rule stay when the list changes')
  assert.deepEqual(dsh.sent, [['Fetch.enable', { patterns: ['Document', 'Script'].map(resourceType => ({ urlPattern: '*', resourceType, requestStage: 'Request' })), handleAuthRequests: false }]])
  dsh.sent.length = 0
  paused('q1', 'https://app.example.com/empty', 'Document')
  assert.deepEqual(dsh.sent, [['Fetch.fulfillRequest', { requestId: 'q1', responseCode: 204, responseHeaders: [] }]], 'a 204 has no body')

  await dsh.invokeNetwork(dsh.owner, 'mine', { action: 'start', headers: false, bodies: false })
  d.emit('Network.requestWillBeSent', { requestId: 'n-1', request: { url: 'https://app.example.com/empty', method: 'GET' }, type: 'Document', timestamp: 1 })
  paused('q2', 'https://app.example.com/empty', 'Document', { networkId: 'n-1' })
  paused('q3', 'https://app.example.com/empty', 'Document', { networkId: 'n-2' })
  d.emit('Network.requestWillBeSent', { requestId: 'n-2', request: { url: 'https://app.example.com/empty', method: 'GET' }, type: 'Document', timestamp: 2 })
  d.emit('Network.requestWillBeSent', { requestId: 'n-3', request: { url: 'https://app.example.com/real', method: 'GET' }, type: 'Document', timestamp: 3 })
  const marked = await dsh.invokeNetwork(dsh.owner, 'mine', { action: 'list' })
  assert.deepEqual(marked.entries.map(entry => entry.mocked), ['m5', 'm5', undefined], 'the network log marks what a rule answered, whichever comes first')
  await dsh.invokeNetwork(dsh.owner, 'mine', { action: 'stop' })

  const send = d.sendCommand
  d.sendCommand = async (method, params, sessionId) => {
    await send(method, params, sessionId)
    if (method === 'Fetch.fulfillRequest') throw new Error('Invalid header value')
    return {}
  }
  dsh.sent.length = 0
  paused('q4', 'https://app.example.com/empty', 'Document')
  await settled()
  assert.deepEqual(dsh.sent.map(([method, params]) => [method, params.requestId]), [['Fetch.fulfillRequest', 'q4'], ['Fetch.continueRequest', 'q4']], 'a request a rule cannot answer goes out unchanged')
  d.sendCommand = () => { throw new Error('Debugger is not attached') }
  paused('q5', 'https://app.example.com/empty', 'Document')
  await settled()
  d.sendCommand = send

  dsh.sent.length = 0
  assert.deepEqual(await fetch({ action: 'set', rules: [] }), { active: false, rules: [] })
  assert.deepEqual(dsh.sent, [['Fetch.disable', {}]])
  assert.equal(d.listeners.length, 0, 'no rules, no listener')
  assert.deepEqual(await fetch({ action: 'set', rules: [] }), { active: false, rules: [] })
  assert.equal(dsh.sent.length, 1)

  await fetch({ action: 'set', rules: [page] })
  d.detach()
  assert.equal(d.listeners.length, 0, 'a detached debugger takes the rules with it')
  assert.deepEqual(await fetch({ action: 'stats' }), { active: false, rules: [] })
  d.sendCommand = async (method, params, sessionId) => {
    await send(method, params, sessionId)
    if (method === 'Fetch.enable') throw new Error('Fetch.enable failed')
    return {}
  }
  dsh.sent.length = 0
  await assert.rejects(fetch({ action: 'set', rules: [page] }), /Fetch\.enable failed/)
  assert.deepEqual(dsh.sent.map(([method]) => method), ['Fetch.enable', 'Fetch.disable'], 'a set that fails pauses nothing')
  assert.equal(d.listeners.length, 0)
  assert.deepEqual(await fetch({ action: 'stats' }), { active: false, rules: [] })
  d.sendCommand = send

  const refused = async (sender, lease, request, pattern) => {
    const before = dsh.sent.length
    await assert.rejects(dsh.invokeFetch(sender, lease, request), pattern)
    assert.equal(dsh.sent.length, before, 'a refused request sends nothing')
  }
  const stats = { action: 'stats' }
  await refused(dsh.stranger, 'mine', stats, /not the application window/)
  await refused(dsh.other, 'mine', stats, /guest is not attached/)
  await refused(dsh.owner, 'theirs', stats, /guest is not attached/)
  await refused(dsh.owner, 'pending', stats, /guest is not attached/)
  const rule = changes => ({ action: 'set', rules: [{ ...page, ...changes }] })
  for (const request of [
    null, [], 'stats', {}, { action: 'stats', rules: [] }, { action: 'clear' }, { action: 'set' }, { action: 'set', rules: {} }, { action: 'set', rules: [], now: true },
    { action: 'set', rules: Array.from({ length: 51 }, (_, index) => ({ ...page, id: `r${index}` })) },
    { action: 'set', rules: [page, page] },
    { action: 'set', rules: Array.from({ length: 6 }, (_, index) => ({ ...page, id: `b${index}`, body: 'x'.repeat(2e6) })) },
    { action: 'set', rules: [null] },
    rule({ id: 'bad id' }), rule({ id: 7 }), rule({ url: '' }), rule({ url: 'x'.repeat(2001) }), rule({ url: 7 }),
    rule({ types: [] }), rule({ types: 'document' }), rule({ types: ['xhr'] }), rule({ types: ['fetch'] }), rule({ types: ['document', 'document'] }), rule({ types: ['__proto__'] }), rule({ types: ['toString'] }),
    rule({ method: 'TRACE' }), rule({ method: 'get' }), rule({ status: 199 }), rule({ status: 600 }), rule({ status: 200.5 }), rule({ status: undefined }),
    rule({ body: 'x'.repeat(2e6 + 1) }), rule({ body: 7 }), rule({ base64: true, body: 'not base64!' }), rule({ base64: true, body: 'abc' }), rule({ base64: false }),
    rule({ contentType: 'text/html\r\nSet-Cookie: a=b' }), rule({ contentType: 'x'.repeat(201) }),
    rule({ headers: [{ name: 'X-Ok', value: 'a\nb' }] }), rule({ headers: [{ name: 'Bad Name', value: 'v' }] }), rule({ headers: [{ name: 'X', value: 'v', extra: 1 }] }),
    rule({ headers: Array(21).fill({ name: 'X', value: 'v' }) }), rule({ headers: { name: 'X', value: 'v' } }),
    rule({ delayMs: 60_001 }), rule({ delayMs: -1 }), rule({ left: -1 }), rule({ left: 1001 }), rule({ continue: true }), rule({ postData: 'x' }),
    { action: 'set', rules: [{ ...image, status: 200 }] }, { action: 'set', rules: [{ ...image, body: '' }] }, { action: 'set', rules: [{ ...image, block: false }] },
    { action: 'set', rules: [JSON.parse('{"id":"m9","url":"/x","types":["document"],"status":200,"body":"","__proto__":{"block":true}}')] },
  ]) await refused(dsh.owner, 'mine', request, /invalid fetch request/)
  for (const method of ['Fetch.getResponseBody', 'Fetch.takeResponseBodyAsStream', 'Fetch.continueResponse', 'Fetch.continueWithAuth']) {
    assert.ok(!MAIN_SNIPPET.includes(method), `the patch never sends ${method}`)
  }
  assert.ok(!/Fetch\.continueRequest", \{ requestId, /.test(MAIN_SNIPPET), 'a request that goes out is never changed')
  dsh.guest.destroyed = true
  await refused(dsh.owner, 'mine', stats, /guest is not attached/)
})

test('the DSH handler sends keys only while the focus of the DSH window is in that guest', async () => {
  const dsh = loadHandler()
  const key = { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4, commands: ['selectAll'] } }
  const text = { method: 'Input.insertText', params: { text: 'hello' } }
  assert.equal(await dsh.invoke(dsh.owner, 'mine', [key, text]), true)
  assert.equal(dsh.sent.length, 2)
  assert.equal(dsh.scripts.length, 1)
  dsh.owner.focused = -1
  await assert.rejects(dsh.invoke(dsh.owner, 'mine', [MOVE, text]), /keyboard focus is not in this browser tab/)
  assert.equal(dsh.sent.length, 2, 'a batch with keys is refused whole')
  await assert.rejects(dsh.invoke(dsh.owner, 'mine', [{ method: 'Input.dispatchKeyEvent', params: { ...key.params, commands: ['select all'] } }]), /invalid input field commands/)
  // Touch, like the mouse, is pointer input: it works with the focus away from the tab (background, cross-site frames).
  const touchFrom = dsh.sent.length
  assert.equal(await dsh.invoke(dsh.owner, 'mine', [TAP_START, TAP_END]), true)
  assert.equal(dsh.sent.length, touchFrom + 2, 'the touch batch went through with no focus in the tab')

  const script = JSON.parse(MAIN_SNIPPET.match(/const focusedGuestScript = (".*?");\n/)[1])
  const focusedGuest = document => new Function('document', `return ${script}`)(document)
  const webview = { localName: 'webview', getWebContentsId: () => 7, shadowRoot: { activeElement: { localName: 'iframe' } } }
  assert.equal(focusedGuest({ activeElement: { localName: 'dsh-dock', shadowRoot: { activeElement: webview } } }), 7, 'through shadow roots, stopping at the webview')
  assert.equal(focusedGuest({ activeElement: { localName: 'textarea', shadowRoot: null } }), -1, 'the DSH chat box')
  assert.equal(focusedGuest({ activeElement: null }), -1)
})

test('every command the client builds passes the DSH handler', async () => {
  const dsh = loadHandler()
  const client = loadClient()
  const { api } = client
  const batches = []
  const tab = {
    ripple() {},
    pulseCursor() {},
    keyGuardOn: false,
    keyHold: 0,
    beginKeyInput: api.BrowserTab.prototype.beginKeyInput,
    endKeyInput: api.BrowserTab.prototype.endKeyInput,
    holdKeyboard: api.BrowserTab.prototype.holdKeyboard,
    frameInput: async (commands) => {
      batches.push(commands.length)
      await dsh.invoke(dsh.owner, 'mine', plain(commands))
    },
  }
  const methods = api.BrowserTab.prototype
  await methods.frameClick.call(tab, 12.5, 640, 1.25, { button: 'right', clickCount: 3, modifiers: ['Alt', 'Control', 'Meta', 'Shift'] })
  await methods.frameClick.call(tab, 0, 0, 1, {})
  await methods.frameMove.call(tab, 300, 200, ['shift'])
  await methods.frameWheel.call(tab, 300, 200, 40, -120, ['Control'])
  await methods.frameTouch.call(tab, 'touchStart', [{ x: 12.5, y: 40 }], ['Shift'])
  await methods.frameTouch.call(tab, 'touchMove', [{ x: 80, y: 200 }], [])
  await methods.frameTouch.call(tab, 'touchEnd', [], [])
  const modifierSets = [[], ['control'], ['shift'], ['meta'], ['alt', 'control', 'meta', 'shift']]
  for (const platform of ['Win32', 'MacIntel']) {
    client.globals.navigator.platform = platform
    for (const key of ['a', 'A', 'z', 'Enter', 'Tab', ' ', 'Backspace', 'Delete', 'ArrowDown', 'PageUp', 'F12', 'F24', '7', 'ж', '😀', 'Escape', 'Insert']) {
      for (const modifiers of modifierSets) await methods.frameKey.call(tab, key, modifiers)
    }
  }
  const long = '😀ж'.repeat(6000)
  await methods.frameText.call(tab, long)
  const inserted = dsh.sent.filter(([method]) => method === 'Input.insertText').map(([, params]) => params.text)
  assert.equal(inserted.join(''), long, 'long text arrives whole, without split surrogate pairs')
  assert.ok(inserted.length > 1)
  assert.ok(batches.every(size => size <= 64))
  assert.ok(dsh.sent.some(([, params]) => Array.isArray(params.commands) && params.commands[0] === 'selectAll'), 'macOS select-all carries its editing command')
  client.api.manager.dispose()
})

test('every emulation batch the client builds passes the DSH handler', async () => {
  const dsh = loadHandler()
  const { api } = loadClient()
  const groups = new Set(['media', 'timezone', 'locale', 'scale', 'cpu', 'network'])
  const environments = [
    {},
    { colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active', contrast: 'more', media: 'print', timezone: 'America/Argentina/Buenos_Aires', locale: 'zh-Hant-TW', deviceScaleFactor: 0.5, cpuThrottling: 20, network: { preset: 'offline' } },
    { colorScheme: 'light', reducedMotion: 'no-preference', forcedColors: 'none', contrast: 'no-preference', media: 'screen', timezone: 'Etc/GMT+12', locale: 'en', deviceScaleFactor: 4, cpuThrottling: 1.5, network: { preset: 'custom', latencyMs: 60_000, downloadKbps: 1_000_000, uploadKbps: 1 } },
    ...Object.keys(api.NETWORK_PRESETS).map(preset => ({ network: { preset } })),
    { network: { preset: 'custom', latencyMs: 0 } },
  ]
  for (const env of environments) {
    const commands = plain(api.environmentCommands(env, groups))
    assert.ok(commands.length <= 8)
    await dsh.invokeEmulate(dsh.owner, 'mine', commands)
  }
  // Touch devices, from the smallest custom size to the largest, scaled down as far as the client goes.
  for (const device of [{ width: 200, height: 200, scale: 1 }, { width: 820, height: 1180, scale: 0.658 }, { width: 3840, height: 2160, scale: 0.1 }]) {
    for (const env of [{}, environments[1], environments[2]]) {
      const commands = plain(api.environmentCommands(env, groups, device))
      assert.ok(commands.length <= 8)
      await dsh.invokeEmulate(dsh.owner, 'mine', commands)
    }
  }
  // Back to a desktop view after a touch device.
  for (const env of environments) {
    const commands = plain(api.environmentCommands(env, groups, undefined, true))
    assert.ok(commands.length <= 8)
    await dsh.invokeEmulate(dsh.owner, 'mine', commands)
  }
  // Phones and tablets with their Client Hints (patch level 2), and back to the guest's own.
  const presets = Object.entries(api.DEVICES).filter(([, preset]) => preset.hints)
  assert.deepEqual(presets.map(([name]) => name), ['tablet', 'ipad', 'iphone-se', 'iphone-15', 'pixel-8'])
  for (const [name, preset] of presets) {
    const agent = api.deviceAgent({ device: name, userAgent: preset.userAgent, width: preset.width, height: preset.height })
    assert.ok(agent, name)
    assert.equal(api.deviceAgent({ device: name, userAgent: 'Custom/1.0' }), undefined, 'a custom user agent gets no hints of the preset')
    for (const [env, only] of [[{}, new Set(['scale'])], [environments[1], groups], [environments[2], new Set(['locale'])]]) {
      const commands = plain(api.environmentCommands(env, only, { width: preset.width, height: preset.height, scale: 0.5 }, false, { agent }))
      assert.equal(commands.filter(command => command.method === 'Emulation.setUserAgentOverride').length, 1)
      assert.ok(commands.length <= 8)
      await dsh.invokeEmulate(dsh.owner, 'mine', commands)
    }
  }
  const back = plain(api.environmentCommands({}, new Set(['scale']), undefined, true, { agent: undefined }))
  assert.deepEqual(back.find(command => command.method === 'Emulation.setUserAgentOverride'), { method: 'Emulation.setUserAgentOverride', params: { userAgent: '' } })
  await dsh.invokeEmulate(dsh.owner, 'mine', back)
  const hinted = dsh.sent.filter(([method, params]) => method === 'Emulation.setUserAgentOverride' && params.userAgentMetadata).map(([, params]) => params)
  const pixel = hinted.find(params => params.userAgentMetadata.model === 'Pixel 8')
  assert.equal(pixel.platform, 'Linux armv81')
  assert.deepEqual({ platform: pixel.userAgentMetadata.platform, mobile: pixel.userAgentMetadata.mobile }, { platform: 'Android', mobile: true })
  assert.match(pixel.userAgent, /Android 14; Pixel 8\).* Chrome\/\d+\.0\.0\.0 Mobile/)
  const iphone = hinted.find(params => params.userAgentMetadata.model === 'iPhone')
  assert.deepEqual({ platform: iphone.userAgentMetadata.platform, brands: iphone.userAgentMetadata.brands, navigator: iphone.platform }, { platform: 'iOS', brands: [], navigator: 'iPhone' })
  assert.equal(hinted.find(params => params.userAgentMetadata.model === 'SM-X710').userAgentMetadata.mobile, false, 'an Android tablet is not mobile')
  assert.ok(hinted.some(params => params.acceptLanguage === 'zh-Hant-TW,zh'), 'the locale goes along with the hints')
  assert.ok(dsh.sent.some(([method, params]) => method === 'Emulation.setDeviceMetricsOverride' && params.mobile === true && params.scale === 0.1))
  assert.ok(dsh.sent.some(([method, params]) => method === 'Emulation.setTouchEmulationEnabled' && params.enabled === true))
  assert.ok(dsh.sent.some(([method, params]) => method === 'Emulation.setTouchEmulationEnabled' && params.enabled === false))
  assert.ok(dsh.sent.some(([method, params]) => method === 'Emulation.setUserAgentOverride' && params.acceptLanguage === 'zh-Hant-TW,zh'))
  assert.ok(dsh.sent.some(([method, params]) => method === 'Emulation.setTimezoneOverride' && params.timezoneId === 'Etc/GMT+12'))
  api.manager.dispose()
})

test('the DSH frames channel runs only its own reading function in a frame of the leased guest, with checked numbers as its input', async () => {
  const dsh = loadHandler()
  const run = []
  const frame = (name, children = [], answer = { url: `https://${name}.example/`, nodes: [] }) => ({
    name,
    frames: children,
    destroyed: false,
    detached: false,
    isDestroyed() { return this.destroyed },
    async executeJavaScript(code, gesture) {
      run.push([name, code, gesture])
      return typeof answer === 'function' ? answer(code) : answer
    },
  })
  const pay = frame('pay')
  const inner = frame('inner')
  dsh.guest.mainFrame = frame('top', [pay, frame('ads', [inner])])
  const read = { action: 'read', path: [0], maxNodes: 500, maxText: 8000 }
  assert.deepEqual(await dsh.invokeFrames(dsh.owner, 'mine', read), { url: 'https://pay.example/', nodes: [] })
  assert.deepEqual([run[0][0], run[0][2]], ['pay', false])
  const call = code => /^\(function dshFrameReader\(options\) \{[^]*\}\)\((.*)\)$/.exec(code)
  assert.ok(call(run[0][1]), run[0][1].slice(0, 80))
  assert.deepEqual(JSON.parse(call(run[0][1])[1]), { mode: 'read', maxNodes: 500, maxText: 8000 })
  await dsh.invokeFrames(dsh.owner, 'mine', { action: 'locate', path: [1, 0], node: [2, 0, 5], scroll: true })
  assert.equal(run[1][0], 'inner', 'a path of child indexes from the top frame')
  assert.deepEqual(JSON.parse(call(run[1][1])[1]), { mode: 'locate', node: [2, 0, 5], scroll: true })
  const reader = code => code.slice(0, code.length - call(code)[1].length - 2)
  assert.equal(reader(run[1][1]), reader(run[0][1]), 'always the same function')

  await assert.rejects(dsh.invokeFrames(dsh.owner, 'theirs', read), /the guest is not attached/)
  await assert.rejects(dsh.invokeFrames(dsh.stranger, 'mine', read), /not the application window/)
  await assert.rejects(dsh.invokeFrames(dsh.owner, 'mine', { ...read, path: [2] }), /the frame is not there/)
  await assert.rejects(dsh.invokeFrames(dsh.owner, 'mine', { ...read, path: [0, 0] }), /the frame is not there/)
  pay.detached = true
  await assert.rejects(dsh.invokeFrames(dsh.owner, 'mine', read), /the frame is not there/)
  pay.detached = false
  const invalid = [
    undefined, null, [], 'read', {}, { action: 'read' },
    { ...read, path: [] }, { ...read, path: [0, 0, 0, 0, 0] }, { ...read, path: [-1] }, { ...read, path: [0.5] }, { ...read, path: [200] }, { ...read, path: '0' },
    { ...read, maxNodes: 0 }, { ...read, maxNodes: 3001 }, { ...read, maxText: 99 }, { ...read, maxText: 50_001 }, { ...read, extra: 1 },
    { action: 'read', path: [0], maxNodes: 10, source: 'alert(1)' },
    { action: 'locate', path: [0], node: [], scroll: true }, { action: 'locate', path: [0], node: [1], scroll: 'yes' },
    { action: 'locate', path: [0], node: new Array(201).fill(0), scroll: false }, { action: 'locate', path: [0], node: ['1'], scroll: false },
    { action: 'locate', path: [0], node: [1], scroll: false, code: 'alert(1)' }, { action: 'run', path: [0], maxNodes: 1, maxText: 100 },
  ]
  for (const request of invalid) await assert.rejects(dsh.invokeFrames(dsh.owner, 'mine', request), /invalid frames request/, JSON.stringify(request))
  assert.equal(run.length, 2, 'nothing invalid reaches a frame')

  for (const [answer, error] of [[null, /no answer/], ['text', /no answer/], [[1], /no answer/], [{ big: 'x'.repeat(2_000_001) }, /too much/]]) {
    dsh.guest.mainFrame.frames = [frame('odd', [], answer)]
    await assert.rejects(dsh.invokeFrames(dsh.owner, 'mine', read), error)
  }
  dsh.guest.mainFrame.frames = [frame('broken', [], () => { throw new Error('Script failed to execute') })]
  await assert.rejects(dsh.invokeFrames(dsh.owner, 'mine', read), /Script failed to execute/)
  assert.deepEqual(dsh.sent, [], 'and no DevTools command')
})

test('the DSH proxy channel takes only checked plans for a guest the caller leased, and changes a partition\'s proxy only when the plan changes', async () => {
  const dsh = loadHandler()
  await assert.rejects(dsh.invokeProxy(dsh.stranger, 'mine', { mode: 'direct' }), /not the application window/)
  await assert.rejects(dsh.invokeProxy(dsh.owner, 'theirs', { mode: 'direct' }), /not attached/)
  await assert.rejects(dsh.invokeProxy(dsh.owner, 'pending', { mode: 'direct' }), /not attached/)
  await assert.rejects(dsh.invokeProxy(dsh.owner, 'unknown', { mode: 'direct' }), /not attached/)
  const fixed = (rules, extra = {}) => ({ mode: 'fixed', rules, bypass: [], ...extra })
  for (const plan of [
    undefined, null, [], 'direct', {}, { mode: 'pac_script' }, { mode: 'auto_detect' }, { mode: 'system', rules: 'http://proxy.test:3128' },
    { mode: 'fixed', rules: 'http://proxy.test:3128' },
    fixed('http://proxy.test'), fixed('direct://'), fixed('http://proxy.test:3128;direct://'), fixed('http://proxy.test:3128,direct://'),
    fixed('http=proxy.test:3128'), fixed('http://user:pw@proxy.test:3128'), fixed('ftp://proxy.test:21'), fixed('quic://proxy.test:443'),
    fixed('http://proxy.test:0'), fixed('http://proxy.test:70000'), fixed('HTTP://PROXY.TEST:3128'), fixed(' http://proxy.test:3128'), fixed(42),
    fixed('http://proxy.test:3128', { bypass: ['<-loopback>'] }), fixed('http://proxy.test:3128', { bypass: ['a b'] }), fixed('http://proxy.test:3128', { bypass: 'example.com' }),
    fixed('http://proxy.test:3128', { bypass: Array.from({ length: 65 }, (_, index) => `h${index}.test`) }),
    fixed('socks5://proxy.test:1080', { username: 'user', password: 'secret' }), fixed('socks4://proxy.test:1080', { username: 'user', password: 'secret' }),
    fixed('http://proxy.test:3128', { username: 'user' }), fixed('http://proxy.test:3128', { password: 'secret' }),
    fixed('http://proxy.test:3128', { username: '', password: 'secret' }), fixed('http://proxy.test:3128', { username: 'user', password: '' }),
    fixed('http://proxy.test:3128', { username: 'user', password: 'x'.repeat(1025) }), fixed('http://proxy.test:3128', { server: 'http://proxy.test:3128' }),
  ]) await assert.rejects(dsh.invokeProxy(dsh.owner, 'mine', plan), /invalid proxy/, JSON.stringify(plan))
  assert.equal(dsh.sessions.size, 0, 'a refused plan touches no session')

  assert.deepEqual(await dsh.invokeProxy(dsh.owner, 'mine', { mode: 'system' }), { applied: false }, 'a partition starts with the system proxy')
  assert.equal(dsh.sessions.size, 0, 'and nothing of it is closed')
  assert.deepEqual(dsh.guest.webrtc, ['default'])

  const socks = fixed('socks5://127.0.0.1:49152', { bypass: ['example.com', '*.local.test', '10.0.0.0/8', '<local>'] })
  assert.deepEqual(await dsh.invokeProxy(dsh.owner, 'mine', socks), { applied: true })
  const jar = dsh.sessions.get('jar-1')
  assert.deepEqual(jar.calls, [
    ['setProxy', { mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:49152', proxyBypassRules: 'example.com,*.local.test,10.0.0.0/8,<local>' }],
    ['closeAllConnections'],
    ['clearAuthCache'],
  ])
  assert.deepEqual(dsh.guest.webrtc, ['default', 'disable_non_proxied_udp'], 'WebRTC sends no UDP past a proxy server')
  assert.deepEqual(await dsh.invokeProxy(dsh.owner, 'same-jar', socks), { applied: false }, 'another guest of the same partition does not break its connections')
  assert.equal(jar.calls.length, 3)
  assert.deepEqual(dsh.sameJar.webrtc, ['disable_non_proxied_udp'], 'but gets the WebRTC policy itself')
  assert.deepEqual(await dsh.invokeProxy(dsh.owner, 'other-jar', { mode: 'direct' }), { applied: true })
  assert.deepEqual(dsh.sessions.get('jar-2').calls.map(call => call[0] === 'setProxy' ? call[1] : call[0]), [{ mode: 'direct' }, 'closeAllConnections', 'clearAuthCache'])
  assert.equal(jar.calls.length, 3, 'each partition has its own proxy')

  assert.deepEqual(await dsh.invokeProxy(dsh.owner, 'mine', { mode: 'blocked' }), { applied: true })
  assert.deepEqual(jar.calls.slice(3), [['setProxy', { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '' }], ['closeAllConnections'], ['clearAuthCache']], 'blocked fails every request on a closed local port')
  assert.equal(dsh.guest.webrtc.at(-1), 'disable_non_proxied_udp')
  assert.deepEqual(await dsh.invokeProxy(dsh.owner, 'mine', { mode: 'system' }), { applied: true }, 'back to the system proxy once it was changed')
  assert.deepEqual(jar.calls.at(-3), ['setProxy', { mode: 'system' }])
  assert.equal(dsh.guest.webrtc.at(-1), 'default')

  // changes of one partition run one after another, and an equal plan waits for the change before it
  let release
  jar.hold = new Promise((resolve) => { release = resolve })
  const http = fixed('http://proxy.test:3128')
  const first = dsh.invokeProxy(dsh.owner, 'mine', http)
  const second = dsh.invokeProxy(dsh.owner, 'same-jar', http)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(jar.calls.filter(call => call[0] === 'setProxy').length, 4, 'the second waits for the first')
  release()
  assert.deepEqual([await first, await second], [{ applied: true }, { applied: false }])
  assert.equal(jar.calls.filter(call => call[0] === 'setProxy').length, 4)
})

test('the DSH proxy channel answers the sign-in of its own http(s) proxy once per request, and leaves every other sign-in to DSH, which refuses it', async () => {
  const dsh = loadHandler()
  const proxy = { isProxy: true, scheme: 'basic', host: 'proxy.test', port: 3128, realm: 'office' }
  const first = { firstAuthAttempt: true }
  assert.deepEqual(dsh.guest.login(first, proxy), [], 'before the channel, DSH refuses every sign-in')

  // a handler DSH or Electron had on the guest runs as before, in its order and with the guest as this
  const seen = []
  dsh.guest.loginListeners.push(function note(_event, details) { seen.push([this, details]) })
  await dsh.invokeProxy(dsh.owner, 'mine', { mode: 'fixed', rules: 'http://proxy.test:3128', bypass: [], username: 'user', password: 'secret' })
  assert.equal(dsh.guest.loginListeners.length, 1, 'one handler of the patch takes the place of the guest\'s handlers')
  assert.deepEqual(dsh.guest.login(first, proxy), ['user', 'secret'], 'the patch answers its proxy, once')
  assert.equal(seen.length, 0, 'and no other handler gets that sign-in')
  assert.deepEqual(dsh.guest.login(first, { ...proxy, host: 'PROXY.test' }), ['user', 'secret'], 'host names compare without case')
  assert.deepEqual(dsh.guest.login({ firstAuthAttempt: false }, proxy), [], 'a refused login is not sent again')
  assert.deepEqual(seen, [[dsh.guest, { firstAuthAttempt: false }]])
  assert.deepEqual(dsh.guest.login({}, proxy), [], 'nor a login of a sign-in Electron does not call the first')
  assert.deepEqual(dsh.guest.login(first, { ...proxy, isProxy: false }), [], 'a site never gets the proxy login')
  assert.deepEqual(dsh.guest.login(first, { ...proxy, host: 'evil.test' }), [], 'another proxy never gets it')
  assert.deepEqual(dsh.guest.login(first, { ...proxy, port: 8080 }), [], 'nor another port')
  assert.deepEqual(dsh.guest.login(first, null), [])
  assert.deepEqual(dsh.guest.login(null, proxy), [])

  await dsh.invokeProxy(dsh.owner, 'same-jar', { mode: 'fixed', rules: 'http://proxy.test:3128', bypass: [], username: 'user', password: 'secret' })
  assert.deepEqual(dsh.sameJar.login(first, proxy), ['user', 'secret'], 'every guest of the partition signs in')
  assert.deepEqual(dsh.otherJar.login(first, proxy), [], 'a guest of another partition does not')
  await dsh.invokeProxy(dsh.owner, 'mine', { mode: 'fixed', rules: 'http://proxy.test:3128', bypass: [] })
  assert.equal(dsh.guest.loginListeners.length, 1, 'one handler per guest')
  assert.deepEqual(dsh.guest.login(first, proxy), [], 'a plan without a login forgets it')
  await dsh.invokeProxy(dsh.owner, 'mine', { mode: 'fixed', rules: 'https://[::1]:8443', bypass: [], username: 'user', password: 'other' })
  assert.deepEqual(dsh.guest.login(first, { ...proxy, host: '[::1]', port: 8443 }), ['user', 'other'])
  assert.deepEqual(dsh.guest.login(first, { ...proxy, host: '::1', port: 8443 }), ['user', 'other'])
  assert.deepEqual(dsh.sessions.get('jar-1').calls.filter(call => call[0] === 'setProxy').at(-1), ['setProxy', { mode: 'fixed_servers', proxyRules: 'https://[::1]:8443', proxyBypassRules: '' }])
  await dsh.invokeProxy(dsh.owner, 'mine', { mode: 'direct' })
  assert.deepEqual(dsh.guest.login(first, { ...proxy, host: '[::1]', port: 8443 }), [], 'leaving the proxy forgets its login')
})

test('every proxy plan the host and the client build passes the DSH handler', async () => {
  const { resolveConfig } = await import('../lib/config.js')
  const { ProxyService } = await import('../lib/proxy.js')
  const { api } = loadClient()
  const dsh = loadHandler()
  const store = { resolve: async () => ({ value: 'pa:ss@/word', source: 'file' }) }
  const relay = () => ({ listen: async () => 40123, close() {} })
  const settings = [
    { proxyMode: 'system' },
    { proxyMode: 'direct' },
    { proxyMode: 'server', proxyServer: 'socks5://Proxy.test' },
    { proxyMode: 'server', proxyServer: 'socks4://10.0.0.1:1081', proxyBypass: ['<local>', '*.lan'] },
    { proxyMode: 'server', proxyServer: 'http://[2001:db8::1]:3128', proxyBypass: ['10.0.0.0/8', 'example.com:8080', '[::1]'] },
    { proxyMode: 'server', proxyServer: 'https://proxy.test', proxyUsername: 'офис user' },
    { proxyMode: 'server', proxyServer: 'socks5://proxy.test:1080', proxyUsername: 'office' },
    { proxyMode: 'server', proxyServer: 'http://proxy.test:3128', proxyUsername: 'u'.repeat(255), proxyBypass: Array.from({ length: 64 }, (_, index) => `h${index}.example.com`) },
  ]
  for (const raw of settings) {
    const proxy = new ProxyService({ ctx: { get: () => store }, config: resolveConfig(raw), createRelay: relay })
    const target = plain(api.proxyPlanOf(await proxy.plan()))
    assert.ok(target.plan, JSON.stringify(raw))
    await assert.doesNotReject(dsh.invokeProxy(dsh.owner, 'mine', target.plan), JSON.stringify(target.plan))
  }
  await assert.doesNotReject(dsh.invokeProxy(dsh.owner, 'mine', { mode: 'blocked' }))

  const { checkChoice } = await import('../lib/proxy.js')
  const proxy = new ProxyService({ ctx: { get: () => store }, config: resolveConfig({ proxyMode: 'server', proxyServer: 'http://office.test:3128' }), createRelay: relay })
  const choices = [
    { mode: 'direct' },
    { mode: 'system' },
    { mode: 'server', server: 'socks5://[::1]:9050' },
    { mode: 'server', server: 'socks4://gateway.lan', bypass: ['<local>'] },
    { mode: 'server', server: 'socks5://proxy.test', username: 'agent', password: 'pa:ss@/word' },
    { mode: 'server', server: 'https://proxy.test', username: 'офис user', password: 'pa:ss@/word', bypass: Array.from({ length: 64 }, (_, index) => `*.h${index}.test`) },
  ]
  for (const choice of choices) {
    proxy.choose('jar', checkChoice(choice))
    const target = plain(api.proxyPlanOf(await proxy.plan('jar')))
    assert.ok(target.plan && target.choice, JSON.stringify(choice))
    assert.equal('choice' in target.plan, false, 'what the window shows of the choice stays in the window')
    await assert.doesNotReject(dsh.invokeProxy(dsh.owner, 'mine', target.plan), JSON.stringify(target.plan))
  }
})

test('the frame reader of the DSH patch only reads the frame: no requests, messages, storage, events or changes', () => {
  const source = /function dshFrameReader\(options\) \{[^]*?\n\t\t\}\n/.exec(MAIN_SNIPPET)[0]
  assert.ok(source.length > 5000, 'the whole function')
  for (const banned of ['fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'postMessage', 'localStorage', 'sessionStorage', 'indexedDB', 'cookie', 'eval(', 'Function(', 'import(', 'setTimeout', 'setInterval', 'dispatchEvent', '.click(', '.focus(', '.submit(', 'setAttribute', 'innerHTML', 'outerHTML', 'insertAdjacent', 'appendChild', 'removeChild', '.remove(', 'location.assign', 'location.replace', 'open(', 'execCommand', 'clipboard', 'window.top', 'parent.']) {
    assert.ok(!source.includes(banned), banned)
  }
  assert.doesNotMatch(source, /\b(el|document|location|style)\.[\w.]+\s*=(?!=)/, 'no page property is assigned')
  assert.match(source, /"\\u2022"\.repeat\(Math\.min\(String\(value\)\.length, 12\)\)/, 'secret values become bullets in the frame')
})

test('every fetch rule set the client makes passes the DSH handler, and the hits come back to the tab', async () => {
  const dsh = loadHandler()
  const d = dsh.guest.debugger
  const asked = []
  const frameFetch = async (lease, request) => {
    asked.push(plain(request))
    return await dsh.invokeFetch(dsh.owner, lease, plain(request))
  }
  const { api } = loadClient({ frameInput: async () => true, frameFetch, patchLevel: 2 })
  api.applySettings({ fullMocks: true })
  const tab = Object.assign(Object.create(api.BrowserTab.prototype), {
    lease: 'mine', handle: 't1', fetchKey: undefined, fetchChain: Promise.resolve(), fetchLost: false,
    store: api.createStore({ url: 'https://app.example/', title: 'App', mockHits: 0 }),
    mocks: [
      { id: 'm1', url: '/api/users', status: 200, body: '[]', contentType: 'application/json', headers: [], hits: 0, left: Infinity },
      { id: 'm2', url: 'https://cdn.example/*.js', types: ['script'], status: 200, body: 'window.patched = true', contentType: 'text/javascript;charset=UTF-8', headers: [], hits: 0, left: 2, times: 2 },
      { id: 'm3', url: '/logo.png', types: ['image', 'other'], method: 'GET', block: true, delayMs: 50, hits: 0, left: Infinity },
      { id: 'm4', url: '/pixel.gif', types: ['image'], status: 200, body: 'R0lGODlhAQABAAAAACw=', base64: true, headers: [{ name: 'Cache-Control', value: 'no-store' }], hits: 0, left: Infinity },
      { id: 'm5', url: '/down', types: ['document'], status: 503, body: '<h1>Down</h1>', contentType: 'text/html;charset=UTF-8', headers: [], hits: 0, left: Infinity },
    ],
  })
  assert.equal(await tab.syncFetchRules(), true)
  assert.deepEqual(asked.at(-1).rules.map(rule => rule.id), ['m2', 'm3', 'm4', 'm5'], 'the page runtime answers the rule without types')
  assert.equal(await tab.syncFetchRules(), true)
  assert.equal(asked.length, 1, 'an unchanged list is not sent again')
  d.emit('Fetch.requestPaused', { requestId: 'p1', request: { url: 'https://cdn.example/app.js', method: 'GET' }, resourceType: 'Script' })
  d.emit('Fetch.requestPaused', { requestId: 'p2', request: { url: 'https://app.example/down', method: 'GET' }, resourceType: 'Document' })
  await tab.refreshFetchHits()
  assert.deepEqual(tab.mocks.map(rule => [rule.id, rule.hits, rule.left]), [['m1', 0, Infinity], ['m2', 1, 1], ['m3', 0, Infinity], ['m4', 0, Infinity], ['m5', 1, Infinity]])
  assert.equal(tab.state.mockHits, 2)
  d.detach()
  d.emit('Fetch.requestPaused', { requestId: 'p3', request: { url: 'https://cdn.example/app.js', method: 'GET' }, resourceType: 'Script' })
  await tab.refreshFetchHits()
  assert.deepEqual(asked.slice(-2).map(request => request.action), ['stats', 'set'], 'rules the guest lost are set again')
  assert.deepEqual(asked.at(-1).rules.find(rule => rule.id === 'm2').left, 1, 'with what is left of them')
  d.emit('Fetch.requestPaused', { requestId: 'p4', request: { url: 'https://cdn.example/app.js', method: 'GET' }, resourceType: 'Script' })
  await tab.refreshFetchHits()
  assert.deepEqual([tab.mocks[1].hits, tab.mocks[1].left, tab.state.mockHits], [2, 0, 3], 'the counts go on after the guest set them again')
  api.applySettings({ fullMocks: false })
  dsh.sent.length = 0
  assert.equal(await tab.syncFetchRules(), true)
  assert.deepEqual(asked.at(-1), { action: 'set', rules: [] })
  assert.deepEqual(dsh.sent, [['Fetch.disable', {}]], 'fullMocks off: the guest pauses nothing')
})

test('every network log request the client makes passes the DSH handler', async () => {
  const dsh = loadHandler()
  const d = dsh.guest.debugger
  const base = d.sendCommand
  d.sendCommand = async (method, params, sessionId) => {
    await base(method, params, sessionId)
    if (method === 'Network.getResponseBody') return { body: '{"ok":true,"token":"abc"}', base64Encoded: false }
    if (method === 'Network.getRequestPostData') return { postData: 'user=ann&password=hunter2' }
    return {}
  }
  const asked = []
  const frameNetwork = async (lease, request) => {
    asked.push(plain(request))
    return await dsh.invokeNetwork(dsh.owner, lease, plain(request))
  }
  const { api } = loadClient({ frameInput: async () => true, frameNetwork, patchLevel: 2 })
  const tab = Object.assign(Object.create(api.BrowserTab.prototype), {
    lease: 'mine', handle: 't1', networkKey: undefined, networkChain: Promise.resolve(), networkCleared: undefined, typedSecrets: [],
    store: api.createStore({ url: 'https://app.example/', title: 'App' }),
    call: async () => { throw new Error('no page runtime here') },
  })
  for (const capture of ['off', 'headers', 'bodies']) {
    api.applySettings({ fullNetwork: true, networkCapture: capture })
    assert.equal(await tab.syncNetworkLog(), true, capture)
  }
  d.emit('Network.requestWillBeSent', { requestId: 'r-1', request: { url: 'https://app.example/login', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, hasPostData: true }, type: 'Fetch', timestamp: 1, wallTime: 1_700_000_000 })
  d.emit('Network.responseReceived', { requestId: 'r-1', type: 'Fetch', response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: { 'Content-Type': 'application/json' } } })
  d.emit('Network.loadingFinished', { requestId: 'r-1', timestamp: 1.1, encodedDataLength: 40 })
  const listed = plain(await api.fullNetwork({ args: { includeHeaders: true, includeBodies: true, limit: 100 } }, tab))
  assert.deepEqual(listed.entries.map(entry => [entry.id, entry.reqBody, entry.body]), [[1, 'user=ann&password=••••', '{"ok":true,"token":"••••"}']])
  const one = plain(await api.fullNetwork({ args: { id: 1, offset: 6 } }, tab))
  assert.deepEqual([one.request.requestBody.text, one.request.responseBody.text], ['user=ann&password=••••', 'true,"token":"••••"}'])
  await api.fullNetwork({ args: { clear: true } }, tab)
  api.applySettings({ fullNetwork: false })
  assert.equal(await tab.syncNetworkLog(), false)
  assert.deepEqual([...new Set(asked.map(request => request.action))], ['start', 'list', 'body', 'stop'])
  assert.equal(asked.filter(request => request.action === 'start').length, 3)
  api.manager.dispose()
})

test('the DSH handler gives up on a guest that does not take the input', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dsh = loadHandler()
  dsh.guest.debugger.sendCommand = () => new Promise(() => {})
  const pending = dsh.invoke(dsh.owner, 'mine', [MOVE])
  t.mock.timers.tick(5000)
  await assert.rejects(pending, /the page did not take the input in time/)
})

/* ---------------- installing ---------------- */

test('apply keeps the original next to app.asar, and revert puts it back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbb-patch-'))
  try {
    const path = join(dir, 'app.asar')
    const original = buildArchive(dshFiles())
    writeFileSync(path, original)
    assert.deepEqual(status(path), { version: '0.2.2-rc.5', state: 'clean', outdated: false, backup: false })
    assert.deepEqual(apply(path), { version: '0.2.2-rc.5', changed: true })
    assert.deepEqual(status(path), { version: '0.2.2-rc.5', state: 'applied', outdated: false, backup: true })
    assert.ok(readFileSync(path + BACKUP).equals(original))
    assert.equal(existsSync(path + TEMP), false)
    assert.deepEqual(apply(path), { version: '0.2.2-rc.5', changed: false })
    assert.deepEqual(revert(path), { version: '0.2.2-rc.5', changed: true })
    assert.ok(readFileSync(path).equals(original))
    assert.equal(existsSync(path + BACKUP), false)
    assert.deepEqual(revert(path), { version: '0.2.2-rc.5', changed: false })

    apply(path)
    const updated = dshFiles({ 'package.json': JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.2.3' }) })
    writeFileSync(path, patchArchive(buildArchive(updated)).buffer)
    assert.throws(() => revert(path), /backup is of DSH 0\.2\.2-rc\.5, but 0\.2\.3 is installed/, 'a backup of another version is never restored')
    rmSync(path + BACKUP)
    assert.throws(() => revert(path), /no backup of the original app\.asar/)

    const unsupported = buildArchive(dshFiles({ 'lib/main.js': 'function other() {}\n' }))
    writeFileSync(path, unsupported)
    assert.throws(() => apply(path), PatchError)
    assert.ok(readFileSync(path).equals(unsupported), 'an unsupported DSH is left untouched')
    assert.equal(existsSync(path + BACKUP), false)
    assert.equal(existsSync(path + TEMP), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the previous package backup survives migration, retries and conflicting copies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dbb-rename-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'app.asar')
  const previous = 'dsh-cursor-browser'
  const backup = `${path}.${previous}.bak`
  const original = buildArchive(dshFiles())
  const files = olderPatch()
  for (const file of ['lib/main.js', 'lib/preload-app.cjs']) {
    files[file] = files[file].replaceAll(PATCH_MARK, `${previous}: guest-input v1`)
  }
  const oldArchive = buildArchive(files)
  writeFileSync(path, oldArchive)
  writeFileSync(backup, original)
  assert.deepEqual(status(path), { version: '0.2.2-rc.5', state: 'applied', outdated: true, backup: true })
  writeFileSync(path + BACKUP, 'different')
  assert.throws(() => apply(path), /backups differ/)
  assert.deepEqual(readFileSync(path), oldArchive)
  assert.equal(readFileSync(path + BACKUP, 'utf8'), 'different')
  rmSync(path + BACKUP)
  for (let i = 0; i < 2; i++) {
    writeFileSync(path, oldArchive)
    assert.equal(apply(path).updated, true)
    assert.deepEqual(readFileSync(path + BACKUP), original)
  }
  assert.equal(revert(path).changed, true)
  assert.deepEqual(readFileSync(path), original)
  assert.deepEqual(readFileSync(backup), original)
})

test('apply replaces an older version of the patch, starting again from the original it kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbb-patch-'))
  try {
    const path = join(dir, 'app.asar')
    const original = buildArchive(dshFiles())
    const older = buildArchive(olderPatch())
    writeFileSync(path, older)
    writeFileSync(path + BACKUP, original)
    assert.deepEqual(status(path), { version: '0.2.2-rc.5', state: 'applied', outdated: true, backup: true })
    assert.deepEqual(apply(path), { version: '0.2.2-rc.5', changed: true, updated: true })
    assert.ok(readFileSync(path).equals(patchArchive(original).buffer), 'the same archive a first apply makes')
    assert.ok(readFileSync(path + BACKUP).equals(original), 'the original stays kept')
    assert.equal(existsSync(path + TEMP), false)
    assert.deepEqual(status(path), { version: '0.2.2-rc.5', state: 'applied', outdated: false, backup: true })
    assert.deepEqual(apply(path), { version: '0.2.2-rc.5', changed: false })
    assert.deepEqual(revert(path), { version: '0.2.2-rc.5', changed: true })
    assert.ok(readFileSync(path).equals(original))

    const refused = (backup, pattern, message) => {
      writeFileSync(path, older)
      rmSync(path + BACKUP, { force: true })
      if (backup) writeFileSync(path + BACKUP, backup)
      assert.throws(() => apply(path), pattern, message)
      assert.ok(readFileSync(path).equals(older), 'the installed DSH is left as it was')
      assert.equal(existsSync(path + TEMP), false)
    }
    refused(null, /older version of the patch is applied, and there is no backup/)
    refused(buildArchive(dshFiles({ 'package.json': JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.2.1' }) })), /backup is of DSH 0\.2\.1/)
    refused(older, /the backup is patched too/, 'a patched backup is no original')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the command line reports the state and refuses unknown commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbb-patch-'))
  try {
    const path = join(dir, 'app.asar')
    writeFileSync(path, buildArchive(dshFiles()))
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
    const shown = run('status', '--app', path)
    assert.equal(shown.status, 0, shown.stderr)
    assert.match(shown.stdout, /DSH Desktop 0\.2\.2-rc\.5: frame input patch not applied/)
    assert.equal(run('explode', '--app', path).status, 2)

    writeFileSync(path + BACKUP, readFileSync(path))
    writeFileSync(path, buildArchive(olderPatch()))
    assert.match(run('status', '--app', path).stdout, /patch applied, an older version \(run apply to update it\)/)
    const updated = run('apply', '--app', path)
    assert.equal(updated.status, 0, updated.stderr)
    assert.match(updated.stdout, /DSH Desktop 0\.2\.2-rc\.5: patch updated\. Start DSH again/)
    const missing = run('status', '--app', join(dir, 'missing.asar'))
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /DSH Desktop was not found/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the default DSH Desktop location per platform', () => {
  const local = 'C:\\Users\\me\\AppData\\Local'
  assert.equal(defaultArchivePath('win32', { LOCALAPPDATA: local }), join(local, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'))
  assert.equal(defaultArchivePath('darwin', {}), '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar')
  assert.equal(defaultArchivePath('win32', {}), undefined)
  assert.equal(defaultArchivePath('linux', {}), undefined)
})

/* ---------------- the installed DSH, read only ---------------- */

const installed = process.env.DBB_DSH_ASAR || defaultArchivePath()

test('the patch fits the installed DSH Desktop', { skip: !(installed && existsSync(installed)) && 'DSH Desktop is not installed' }, () => {
  const buffer = readFileSync(installed)
  const current = inspectArchive(buffer)
  // with an older patch installed, check what apply would build from the original it kept
  const kept = current.outdated && existsSync(installed + BACKUP) ? readFileSync(installed + BACKUP) : null
  const original = current.state === 'clean' ? buffer : kept && inspectArchive(kept).version === current.version ? kept : null
  const patched = original ? inspectArchive(patchArchive(original).buffer) : current
  assert.equal(patched.state, 'applied', `DSH Desktop ${current.version}`)
  assert.equal(patched.outdated, false, `DSH Desktop ${current.version} carries an older patch and no original of the same version to update it from`)

  let largest
  const walk = (node, path) => {
    for (const [name, child] of Object.entries(node.files || {})) {
      if (child.files) walk(child, `${path}${name}/`)
      else if (child.integrity && !child.unpacked && !child.link && (!largest || child.size > largest.entry.size)) largest = { path: path + name, entry: child }
    }
  }
  walk(current.archive.header, '')
  const start = current.archive.dataOffset + Number(largest.entry.offset)
  assert.deepEqual(fileIntegrity(buffer.subarray(start, start + largest.entry.size)), largest.entry.integrity, `integrity of ${largest.path}`)

  const dir = mkdtempSync(join(tmpdir(), 'dbb-patch-'))
  try {
    for (const [name, text] of [['main.mjs', patched.main], ['preload.cjs', patched.preload]]) {
      writeFileSync(join(dir, name), text)
      const check = spawnSync(process.execPath, ['--check', join(dir, name)], { encoding: 'utf8' })
      assert.equal(check.status, 0, `${name}: ${check.stderr}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
