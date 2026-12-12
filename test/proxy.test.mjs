import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import net from 'node:net'
import { resolveConfig } from '../lib/config.js'
import { checkBypassRule, checkChoice, checkProxyUsername, describeChoice, isJarKey, parseProxyServer, PROXY_PASSWORD_REF, ProxyService } from '../lib/proxy.js'
import { SocksRelay } from '../lib/socks-relay.js'

const PASSWORD = 'pa$$-w0rd:/@#'

/* ---------------- settings ---------------- */

test('a proxy address is normalized to scheme://host:port, with the default port of its scheme', () => {
  const cases = [
    [' SOCKS5://Proxy.Example.COM:1080/ ', 'socks5://proxy.example.com:1080'],
    ['socks5://127.0.0.1', 'socks5://127.0.0.1:1080'],
    ['socks4://gateway.lan', 'socks4://gateway.lan:1080'],
    ['http://proxy.test', 'http://proxy.test:80'],
    ['https://proxy.test', 'https://proxy.test:443'],
    ['http://proxy.test:3128', 'http://proxy.test:3128'],
    ['socks5://[::1]:9050', 'socks5://[::1]:9050'],
    ['https://[2001:DB8::1]', 'https://[2001:db8::1]:443'],
  ]
  for (const [text, url] of cases) assert.equal(parseProxyServer(text).url, url, text)
  assert.deepEqual(parseProxyServer('socks5://Proxy.test:1081'), { scheme: 'socks5', host: 'proxy.test', port: 1081, url: 'socks5://proxy.test:1081' })
})

test('a proxy address with a login, a path or an unknown scheme is refused, and the message never repeats the password', () => {
  const refused = [
    ['', /must start with socks5:\/\//],
    ['proxy.test:3128', /must start with socks5:\/\//],
    ['ftp://proxy.test:21', /uses ftp:\/\/, but only/],
    ['socks://proxy.test', /uses socks:\/\//],
    ['http://proxy.test:0', /invalid port/],
    ['http://proxy.test:65536', /is not an address|invalid port/],
    ['http://proxy.test/path', /without a path/],
    ['http://proxy.test:3128?x=1', /without a path/],
    ['http://proxy.test:3128#x', /without a path/],
    ['http://', /is not an address/],
    [`http://user:${encodeURIComponent(PASSWORD)}@proxy.test:3128`, /holds a login or a password; put the login into proxyUsername/],
    ['socks5://user@proxy.test:1080', /holds a login/],
  ]
  for (const [text, message] of refused) {
    assert.throws(() => parseProxyServer(text), (error) => {
      assert.match(error.message, message, text)
      assert.equal(error.message.includes('user'), false, 'not even the login')
      assert.equal(error.message.includes(encodeURIComponent(PASSWORD)), false)
      return true
    })
  }
  assert.throws(() => parseProxyServer(42), /must start with/)
})

test('a bypass rule is a host, a pattern, a range or <local>, and loopback cannot be sent through the proxy', () => {
  for (const rule of ['example.com', '*.example.com', '.example.com', 'example.com:8080', '10.0.0.0/8', '[::1]', '<local>', 'fe80::/10']) assert.equal(checkBypassRule(` ${rule} `), rule)
  assert.throws(() => checkBypassRule('<-loopback>'), /refuses <-loopback>/)
  for (const rule of ['a b', 'https://example.com/path?x', 'exa"mple', '', 'x'.repeat(254)]) assert.throws(() => checkBypassRule(rule), /invalid rule/, rule)
})

test('a proxy login is at most 255 bytes of UTF-8, without control characters', () => {
  assert.equal(checkProxyUsername('офис-user'), 'офис-user')
  assert.equal(checkProxyUsername('я'.repeat(127)), 'я'.repeat(127))
  assert.throws(() => checkProxyUsername('я'.repeat(128)), /at most 255 bytes/)
  assert.throws(() => checkProxyUsername('user\nname'), /control characters/)
  assert.throws(() => checkProxyUsername(7), /must be a string/)
})

test('the proxy settings resolve, and an invalid one fails with the field name but without the address or the login', () => {
  const config = resolveConfig({ proxyMode: 'server', proxyServer: ' HTTP://Proxy.Test:3128 ', proxyBypass: [' example.com ', '', '<local>'], proxyUsername: 'office' })
  assert.deepEqual([config.proxyMode, config.proxyServer, [...config.proxyBypass], config.proxyUsername], ['server', 'http://proxy.test:3128', ['example.com', '<local>'], 'office'])
  assert.deepEqual([resolveConfig({}).proxyMode, resolveConfig({}).proxyServer, [...resolveConfig({}).proxyBypass], resolveConfig({}).proxyUsername], ['system', '', [], ''])
  assert.equal(resolveConfig({ proxyServer: '   ' }).proxyServer, '')
  assert.throws(() => resolveConfig({ proxyMode: 'pac' }), /proxyMode must be one of system, direct, server/)
  assert.throws(() => resolveConfig({ proxyBypass: ['<-loopback>'] }), /proxyBypass refuses <-loopback>/)
  assert.throws(() => resolveConfig({ proxyBypass: Array.from({ length: 65 }, (_, index) => `h${index}.test`) }), /at most 64 rules/)
  const secret = `http://office:${encodeURIComponent(PASSWORD)}@proxy.test:3128`
  assert.throws(() => resolveConfig({ proxyServer: secret }), (error) => {
    assert.match(error.message, /^dsh-better-browser: proxyServer holds a login or a password/)
    assert.equal(error.message.includes('office'), false)
    assert.equal(error.message.includes(encodeURIComponent(PASSWORD)), false)
    return true
  })
  assert.throws(() => resolveConfig({ proxyUsername: 'secret-login\u0007' }), (error) => {
    assert.match(error.message, /proxyUsername must not hold control characters$/)
    assert.equal(error.message.includes('secret-login'), false)
    return true
  })

  let server = 'socks5://proxy.test:1080'
  const warnings = []
  const live = resolveConfig({ proxyServer: { get: () => server } }, { warn: message => warnings.push(message) })
  assert.equal(live.proxyServer, 'socks5://proxy.test:1080')
  server = secret
  assert.equal(live.proxyServer, 'socks5://proxy.test:1080', 'an edit with a login keeps the previous address')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /proxyServer holds a login or a password.*keeping the previous value/)
  assert.equal(warnings[0].includes(encodeURIComponent(PASSWORD)), false)
})

/* ---------------- the plan of the tabs ---------------- */

/** A credential store of DSH holding the proxy password, or nothing. */
function credentialStore(initial) {
  const values = new Map(initial === undefined ? [] : [[PROXY_PASSWORD_REF, initial]])
  return {
    values,
    calls: [],
    failSet: undefined,
    async resolve(ref) {
      this.calls.push(['resolve', ref])
      return values.has(ref) ? { value: values.get(ref), source: 'file' } : undefined
    },
    async describe(ref) {
      return values.has(ref) ? { configured: true, source: 'user-env', writable: true, masked: `${values.get(ref).slice(0, 2)}••••` } : { configured: false, writable: true }
    },
    async set(ref, value) {
      this.calls.push(['set', ref])
      if (this.failSet) throw new Error(this.failSet(value))
      values.set(ref, value)
    },
    async unset(ref) {
      this.calls.push(['unset', ref])
      values.delete(ref)
    },
  }
}

/** A relay stand-in that records how it was made and closed. */
function relayFactory({ fail } = {}) {
  const made = []
  let port = 40_000
  const create = (options) => {
    const relay = {
      options,
      closed: false,
      listen: async () => {
        if (fail) throw new Error(fail)
        port += 1
        relay.port = port
        return port
      },
      close() { relay.closed = true },
    }
    made.push(relay)
    return relay
  }
  return { made, create }
}

/** A ProxyService over a plain, editable settings object. */
function service({ settings = {}, store, createRelay, ctx } = {}) {
  const config = { ...resolveConfig({}), ...settings }
  const changes = []
  const warnings = []
  const proxy = new ProxyService({
    ctx: ctx ?? (store === undefined ? {} : { get: name => (name === 'credentials' ? store : undefined) }),
    config,
    onChange: () => changes.push(proxy.revision()),
    log: { warn: message => warnings.push(message) },
    ...(createRelay ? { createRelay } : {}),
  })
  return { proxy, config, changes, warnings }
}

test('the system proxy and no proxy need nothing but their mode', async () => {
  const { proxy, config } = service()
  assert.deepEqual(await proxy.plan(), { revision: proxy.revision(), mode: 'system' })
  assert.match(proxy.describe(), /proxy settings of the system/)
  config.proxyMode = 'direct'
  assert.deepEqual(await proxy.plan(), { revision: proxy.revision(), mode: 'direct' })
  assert.match(proxy.describe(), /none: tabs connect directly/)
  assert.deepEqual(proxy.clientState(), { proxyMode: 'direct', proxyServer: '', proxyLogin: false, proxyRevision: proxy.revision(), proxyProblem: '', proxyChoices: 0 })
})

test('a proxy server without a login goes straight into the plan; a missing or broken one is a problem, not a direct connection', async () => {
  const { proxy, config } = service({ settings: { proxyMode: 'server' } })
  const missing = await proxy.plan()
  assert.equal(missing.error.code, 'PROXY_NOT_SET')
  assert.equal(missing.mode, undefined, 'no mode, so the window blocks the tabs')
  assert.match(proxy.describe(), /not set, so tabs do not load/)
  config.proxyServer = 'not a proxy'
  assert.equal((await proxy.plan()).error.code, 'PROXY_INVALID')
  assert.equal(proxy.clientState().proxyServer, '')
  config.proxyServer = 'http://proxy.test:3128'
  config.proxyBypass = Object.freeze(['example.com', '<local>'])
  const plan = await proxy.plan()
  assert.deepEqual(plan, { revision: proxy.revision(), mode: 'fixed', bypass: ['example.com', '<local>'], server: 'http://proxy.test:3128', rules: 'http://proxy.test:3128' })
  assert.equal(proxy.describe(), 'http://proxy.test:3128, except example.com, <local>')
  assert.deepEqual(proxy.clientState(), { proxyMode: 'server', proxyServer: 'http://proxy.test:3128', proxyLogin: false, proxyRevision: proxy.revision(), proxyProblem: '', proxyChoices: 0 })
})

test('an http(s) proxy with a login gets the stored password in its plan, only when there is one', async () => {
  const store = credentialStore()
  const { proxy, config } = service({ settings: { proxyMode: 'server', proxyServer: 'https://proxy.test:8443', proxyUsername: 'office' }, store })
  const missing = await proxy.plan()
  assert.equal(missing.error.code, 'PROXY_PASSWORD_MISSING')
  assert.match(missing.error.message, /DSH_BETTER_BROWSER_PROXY_PASSWORD/)
  store.values.set(PROXY_PASSWORD_REF, PASSWORD)
  assert.deepEqual(await proxy.plan(), { revision: proxy.revision(), mode: 'fixed', bypass: [], server: 'https://proxy.test:8443', rules: 'https://proxy.test:8443', username: 'office', password: PASSWORD })
  assert.equal(proxy.describe(), 'https://proxy.test:8443 with a login')
  const state = JSON.stringify(proxy.clientState())
  assert.equal(state.includes(PASSWORD), false, 'the settings of the windows never hold the password')
  assert.equal(state.includes('office'), false, 'nor the login')
  assert.equal(proxy.clientState().proxyLogin, true)
  config.proxyServer = 'socks4://proxy.test:1080'
  assert.equal((await proxy.plan()).error.code, 'PROXY_LOGIN_UNSUPPORTED')
  const bare = service({ settings: { proxyMode: 'server', proxyServer: 'http://proxy.test:3128', proxyUsername: 'office' } })
  const noStore = await bare.proxy.plan()
  assert.equal(noStore.error.code, 'PROXY_PASSWORD_MISSING')
  assert.match(noStore.error.message, /no credential store/)
})

test('a SOCKS5 proxy with a login goes through one local relay, which reads the password for every connection and never hands it to the window', async () => {
  const store = credentialStore(PASSWORD)
  const relays = relayFactory()
  const { proxy, config, changes } = service({ settings: { proxyMode: 'server', proxyServer: 'socks5://proxy.test:1080', proxyUsername: 'office', proxyBypass: Object.freeze(['example.com']) }, store, createRelay: relays.create })
  const revision = proxy.revision()
  const plan = await proxy.plan()
  assert.deepEqual(plan, { revision, mode: 'fixed', bypass: ['example.com'], server: 'socks5://proxy.test:1080', rules: 'socks5://127.0.0.1:40001', relay: true })
  assert.equal(proxy.revision(), revision, 'starting the relay keeps the revision the plan was asked for')
  assert.equal(JSON.stringify(plan).includes(PASSWORD), false)
  assert.match(proxy.describe(), /socks5:\/\/proxy\.test:1080 with a login \(through the plugin's local relay/)
  assert.deepEqual(await relays.made[0].options.upstream(), { host: 'proxy.test', port: 1080, username: 'office', password: PASSWORD })
  store.values.set(PROXY_PASSWORD_REF, 'next')
  assert.equal((await relays.made[0].options.upstream()).password, 'next', 'read again for the next connection')
  assert.deepEqual(changes, [])

  assert.equal((await proxy.plan()).rules, 'socks5://127.0.0.1:40001', 'the same relay serves the next plan')
  assert.equal(relays.made.length, 1)

  relays.made[0].options.onProblem('the SOCKS5 proxy proxy.test:1080 refused the login and password')
  assert.equal(proxy.problem, 'the SOCKS5 proxy proxy.test:1080 refused the login and password')
  assert.equal(proxy.clientState().proxyProblem, proxy.problem)
  assert.equal(changes.length, 1, 'the windows hear of the problem')
  relays.made[0].options.onProblem(undefined)
  assert.equal(proxy.clientState().proxyProblem, '')

  config.proxyBypass = Object.freeze([])
  proxy.sync()
  assert.equal(relays.made[0].closed, false, 'the bypass rules do not change the relay')
  config.proxyUsername = 'other'
  const before = proxy.revision()
  proxy.sync()
  assert.equal(relays.made[0].closed, true, 'another login closes every connection through the old one')
  assert.notEqual(proxy.revision(), before, 'a stopped relay changes the revision: its port is gone')
  assert.equal((await proxy.plan()).rules, 'socks5://127.0.0.1:40002')
  relays.made[0].options.onProblem('late news of the old relay')
  assert.equal(proxy.problem, undefined, 'an old relay is not heard any more')

  const second = proxy.revision()
  proxy.passwordChanged()
  assert.equal(relays.made[1].closed, true, 'a new password closes the connections signed in with the old one')
  assert.notEqual(proxy.revision(), second)
  await proxy.plan()
  assert.equal(relays.made.length, 3)
  config.proxyServer = 'http://proxy.test:3128'
  proxy.sync()
  assert.equal(relays.made[2].closed, true, 'an http proxy needs no relay')
})

test('a relay that cannot start is a problem of the plan that keeps the revision, and the next plan tries again', async () => {
  const store = credentialStore(PASSWORD)
  const relays = relayFactory({ fail: 'listen EACCES 127.0.0.1' })
  const { proxy, changes } = service({ settings: { proxyMode: 'server', proxyServer: 'socks5://proxy.test:1080', proxyUsername: 'office' }, store, createRelay: relays.create })
  const revision = proxy.revision()
  assert.deepEqual(await proxy.plan(), { revision, server: 'socks5://proxy.test:1080', error: { code: 'PROXY_RELAY_FAILED', message: 'the local SOCKS5 relay could not start: listen EACCES 127.0.0.1' } })
  assert.equal(proxy.relays.size, 0)
  assert.equal(relays.made[0].closed, true)
  assert.deepEqual(changes, [], 'the windows are not sent to ask again at once, which would fail again without end')
  assert.equal(proxy.revision(), revision)
  await proxy.plan()
  assert.equal(relays.made.length, 2)
})

test('the revision follows the settings and the password, and nothing else', async () => {
  const { proxy, config } = service()
  const first = proxy.revision()
  assert.match(first, /^[0-9a-f]{16}$/)
  assert.equal(proxy.revision(), first)
  assert.equal(service().proxy.revision(), first, 'equal settings give an equal revision in every host')
  for (const [key, value] of [['proxyMode', 'direct'], ['proxyServer', 'http://proxy.test:80'], ['proxyBypass', Object.freeze(['example.com'])], ['proxyUsername', 'office']]) {
    const before = proxy.revision()
    config[key] = value
    assert.notEqual(proxy.revision(), before, key)
  }
  const before = proxy.revision()
  config.maxTabs = 3
  assert.equal(proxy.revision(), before, 'other settings do not touch it')
  proxy.passwordChanged()
  assert.notEqual(proxy.revision(), before)
})

test('the password goes to the DSH credential store and back as a description only, never as a value', async () => {
  const store = credentialStore()
  const { proxy, changes } = service({ store })
  assert.deepEqual(await proxy.passwordInfo(), { available: true, configured: false, writable: true, ref: PROXY_PASSWORD_REF })
  const saved = await proxy.setPassword(PASSWORD)
  assert.deepEqual(saved, { available: true, configured: true, writable: true, ref: PROXY_PASSWORD_REF, source: 'user-env' })
  assert.equal(JSON.stringify(saved).includes('••••'), false, 'not even the masked start of it')
  assert.equal(store.values.get(PROXY_PASSWORD_REF), PASSWORD)
  assert.equal(changes.length, 1, 'the windows hear of the new password')
  await assert.rejects(proxy.setPassword(''), { code: 'BAD_REQUEST' })
  await assert.rejects(proxy.setPassword('x'.repeat(1025)), { code: 'BAD_REQUEST' })
  await assert.rejects(proxy.setPassword('a\u0000b'), { code: 'BAD_REQUEST' })
  await assert.rejects(proxy.setPassword(42), { code: 'BAD_REQUEST' })
  store.failSet = value => `cannot write ${value} to the store file`
  await assert.rejects(proxy.setPassword('new-secret'), (error) => {
    assert.equal(error.code, 'PROXY_PASSWORD_FAILED')
    assert.equal(error.message.includes('new-secret'), false)
    assert.match(error.message, /cannot write •••• to the store file/)
    return true
  })
  assert.equal(changes.length, 1, 'a password that was not saved changes nothing')
  assert.deepEqual(await proxy.clearPassword(), { available: true, configured: false, writable: true, ref: PROXY_PASSWORD_REF })
  assert.equal(store.values.has(PROXY_PASSWORD_REF), false)
  assert.equal(changes.length, 2)

  const none = service()
  assert.deepEqual(await none.proxy.passwordInfo(), { available: false, configured: false, writable: false, ref: PROXY_PASSWORD_REF })
  await assert.rejects(none.proxy.setPassword(PASSWORD), { code: 'PROXY_PASSWORD_UNAVAILABLE' })
  await assert.rejects(none.proxy.clearPassword(), { code: 'PROXY_PASSWORD_UNAVAILABLE' })
})

/* ---------------- a proxy the agent chose for a cookie jar ---------------- */

const JAR = 'dsh-better-browser:chat:s1:g1'
const OTHER_JAR = 'dsh-better-browser:chat:s2:g1'

test('a proxy the agent chose is checked, and no message repeats its login or its password', () => {
  assert.deepEqual(checkChoice({ mode: 'direct', server: 'ignored' }), { mode: 'direct', bypass: [], username: '', password: '' })
  assert.deepEqual(checkChoice({ mode: 'system' }), { mode: 'system', bypass: [], username: '', password: '' })
  assert.deepEqual(checkChoice({ mode: 'server', server: ' SOCKS5://Proxy.test ', username: 'office', password: PASSWORD, bypass: [' example.com ', ''] }), {
    mode: 'server', server: { scheme: 'socks5', host: 'proxy.test', port: 1080, url: 'socks5://proxy.test:1080' }, bypass: ['example.com'], username: 'office', password: PASSWORD,
  })
  const refused = [
    [{ mode: 'pac' }, /mode must be server, direct or system/],
    [{ mode: 'server' }, /server is required: socks5:\/\/host:port/],
    [{ mode: 'server', server: `http://office:${encodeURIComponent(PASSWORD)}@proxy.test:3128` }, /server holds a login or a password; pass them as username and password instead/],
    [{ mode: 'server', server: `socks5://office:${PASSWORD}@proxy.test` }, /server holds a login or a password/],
    [{ mode: 'server', server: 'ftp://proxy.test' }, /^server .*uses ftp:\/\//],
    [{ mode: 'server', server: 'http://proxy.test', password: PASSWORD }, /password needs the username of its login/],
    [{ mode: 'server', server: 'http://proxy.test', username: 'office' }, /username needs the password of its login/],
    [{ mode: 'server', server: 'http://proxy.test', username: 'office\u0007', password: PASSWORD }, /username must not hold control characters/],
    [{ mode: 'server', server: 'http://proxy.test', username: 'office', password: 7 }, /password must be a string/],
    [{ mode: 'server', server: 'http://proxy.test', username: 'office', password: `${PASSWORD}\u0000` }, /without NUL/],
    [{ mode: 'server', server: 'http://proxy.test', username: 'office', password: 'x'.repeat(1025) }, /at most 1024 characters/],
    [{ mode: 'server', server: 'socks4://proxy.test', username: 'office', password: PASSWORD }, /a SOCKS4 proxy takes no login/],
    [{ mode: 'server', server: 'socks5://proxy.test', username: 'office', password: 'я'.repeat(128) }, /at most 255 bytes for a SOCKS5 proxy/],
    [{ mode: 'server', server: 'http://proxy.test', bypass: 'example.com' }, /bypass must be a list of sites/],
    [{ mode: 'server', server: 'http://proxy.test', bypass: ['<-loopback>'] }, /bypass refuses <-loopback>/],
    [{ mode: 'server', server: 'http://proxy.test', bypass: Array.from({ length: 65 }, (_, index) => `h${index}.test`) }, /at most 64 rules/],
  ]
  for (const [input, message] of refused) {
    assert.throws(() => checkChoice(input), (error) => {
      assert.match(error.message, message, JSON.stringify(input).slice(0, 80))
      for (const secret of [PASSWORD, encodeURIComponent(PASSWORD), 'office']) assert.equal(error.message.includes(secret), false, secret)
      return true
    })
  }
  assert.equal(isJarKey(JAR), true)
  for (const key of ['', 42, undefined, 'x'.repeat(4097)]) assert.equal(isJarKey(key), false, String(key).slice(0, 20))
  assert.equal(isJarKey(`cwd:${'C:/projects/'.repeat(300)}`), true, 'a workspace jar holds the folder path')
})

test('a jar the agent chose a proxy for gets that proxy in its plan; every other jar keeps the settings', async () => {
  let now = 1000
  const config = { ...resolveConfig({}), proxyMode: 'server', proxyServer: 'http://office.test:3128' }
  const changes = []
  const proxy = new ProxyService({ ctx: {}, config, onChange: () => changes.push(proxy.revision()), log: { warn() {} }, now: () => now })
  const settings = await proxy.plan(JAR)
  const revision = proxy.revision()
  assert.deepEqual(settings, { revision, mode: 'fixed', bypass: [], server: 'http://office.test:3128', rules: 'http://office.test:3128' })
  assert.equal(proxy.choiceOf(JAR), undefined)

  const view = proxy.choose(JAR, checkChoice({ mode: 'server', server: 'socks5://Proxy.test:9050', bypass: ['intranet.test'] }))
  assert.deepEqual(view, { mode: 'server', server: 'socks5://proxy.test:9050', login: false, bypass: ['intranet.test'], at: 1000 })
  assert.notEqual(proxy.revision(), revision, 'every window asks again')
  assert.deepEqual(changes, [proxy.revision()])
  assert.equal(proxy.clientState().proxyChoices, 1)
  assert.deepEqual(await proxy.plan(JAR), { revision: proxy.revision(), choice: { mode: 'server', server: 'socks5://proxy.test:9050', login: false }, mode: 'fixed', bypass: ['intranet.test'], server: 'socks5://proxy.test:9050', rules: 'socks5://proxy.test:9050' })
  assert.deepEqual(await proxy.plan(OTHER_JAR), { ...settings, revision: proxy.revision() })
  assert.deepEqual(await proxy.plan(), { ...settings, revision: proxy.revision() }, 'a window that names no jar gets the settings')
  assert.match(describeChoice(view), /^socks5:\/\/proxy\.test:9050, except intranet\.test$/)

  now = 2000
  proxy.choose(JAR, checkChoice({ mode: 'direct' }))
  assert.deepEqual(await proxy.plan(JAR), { revision: proxy.revision(), choice: { mode: 'direct', login: false }, mode: 'direct' })
  assert.equal(proxy.choiceOf(JAR).at, 2000, 'the newer choice replaces the older one')
  assert.equal(describeChoice(proxy.choiceOf(JAR)), 'no proxy: the tabs connect directly')
  proxy.choose(OTHER_JAR, checkChoice({ mode: 'system' }))
  assert.deepEqual(await proxy.plan(OTHER_JAR), { revision: proxy.revision(), choice: { mode: 'system', login: false }, mode: 'system' })
  assert.equal(proxy.clientState().proxyChoices, 2)

  const before = proxy.revision()
  assert.equal(proxy.forget(JAR), true)
  assert.notEqual(proxy.revision(), before)
  assert.equal(proxy.forget(JAR), false, 'nothing left to forget')
  assert.deepEqual(await proxy.plan(JAR), { ...settings, revision: proxy.revision() })
  assert.equal(proxy.forgetAll(), 1)
  assert.equal(proxy.forgetAll(), 0)
  assert.equal(proxy.clientState().proxyChoices, 0)
  assert.equal(changes.length, 5, 'choose, choose, choose, forget, forget all')

  config.proxyMode = 'direct'
  proxy.choose(JAR, checkChoice({ mode: 'server', server: 'http://proxy.test:8080' }))
  assert.equal((await proxy.plan(JAR)).rules, 'http://proxy.test:8080', 'the settings changing keeps the agent\'s choice')
  assert.throws(() => proxy.choose('', checkChoice({ mode: 'direct' })), { code: 'BAD_REQUEST' })
  proxy.dispose()
  assert.equal(proxy.clientState().proxyChoices, 0)
  assert.throws(() => proxy.choose(JAR, checkChoice({ mode: 'direct' })), { code: 'UNAVAILABLE' })
})

test('a SOCKS5 proxy with a login the agent was given gets a relay of its own, which the window never learns the login of', async () => {
  const relays = relayFactory()
  const { proxy, warnings } = service({ settings: { proxyMode: 'server', proxyServer: 'socks5://office.test:1080', proxyUsername: 'office' }, store: credentialStore(PASSWORD), createRelay: relays.create })
  proxy.choose(JAR, checkChoice({ mode: 'server', server: 'socks5://proxy.test:1080', username: 'agent-login', password: 'agent-secret' }))
  const plan = await proxy.plan(JAR)
  assert.deepEqual(plan, { revision: proxy.revision(), choice: { mode: 'server', server: 'socks5://proxy.test:1080', login: true }, mode: 'fixed', bypass: [], server: 'socks5://proxy.test:1080', rules: 'socks5://127.0.0.1:40001', relay: true })
  assert.deepEqual(await relays.made[0].options.upstream(), { host: 'proxy.test', port: 1080, username: 'agent-login', password: 'agent-secret' })
  assert.equal((await proxy.plan(OTHER_JAR)).rules, 'socks5://127.0.0.1:40002', 'the proxy of the settings has its own relay')
  assert.equal((await relays.made[1].options.upstream()).password, PASSWORD)
  assert.equal((await proxy.plan(JAR)).rules, 'socks5://127.0.0.1:40001', 'the same relay serves the next plan of the jar')
  assert.equal(relays.made.length, 2)
  for (const text of [JSON.stringify(plan), JSON.stringify(proxy.choiceOf(JAR)), JSON.stringify(proxy.clientState()), describeChoice(proxy.choiceOf(JAR))]) {
    assert.equal(text.includes('agent-secret'), false)
    assert.equal(text.includes('agent-login'), false)
  }
  assert.match(describeChoice(proxy.choiceOf(JAR)), /^socks5:\/\/proxy\.test:1080 with a login \(through the plugin's local relay/)

  relays.made[0].options.onProblem('the SOCKS5 proxy proxy.test:1080 refused the login and password')
  assert.equal(proxy.choiceOf(JAR).problem, 'the SOCKS5 proxy proxy.test:1080 refused the login and password')
  assert.equal(proxy.problem, undefined, 'the problem is the choice\'s, not the settings\'')
  assert.match(warnings.at(-1), /^dsh-better-browser: proxy chosen by the agent: the SOCKS5 proxy/)

  proxy.choose(JAR, checkChoice({ mode: 'server', server: 'http://proxy.test:3128', username: 'agent-login', password: 'agent-secret' }))
  assert.equal(relays.made[0].closed, true, 'a new choice closes the connections through the old one')
  assert.deepEqual(await proxy.plan(JAR), { revision: proxy.revision(), choice: { mode: 'server', server: 'http://proxy.test:3128', login: true }, mode: 'fixed', bypass: [], server: 'http://proxy.test:3128', rules: 'http://proxy.test:3128', username: 'agent-login', password: 'agent-secret' }, 'an http proxy signs in through the main process of DSH')
  proxy.choose(JAR, checkChoice({ mode: 'server', server: 'socks5://proxy.test:1080', username: 'agent-login', password: 'agent-secret' }))
  await proxy.plan(JAR)
  assert.equal(proxy.forget(JAR), true)
  assert.equal(relays.made[2].closed, true, 'going back to the settings closes the relay of the choice')
  assert.equal(relays.made[1].closed, false, 'and leaves the one of the settings')
})

test('past 32 jars the oldest choice goes, with its relay', async () => {
  const relays = relayFactory()
  const { proxy } = service({ createRelay: relays.create })
  proxy.choose('jar-0', checkChoice({ mode: 'server', server: 'socks5://proxy.test', username: 'u', password: 'p' }))
  await proxy.plan('jar-0')
  for (let index = 1; index < 32; index += 1) proxy.choose(`jar-${index}`, checkChoice({ mode: 'direct' }))
  proxy.choose('jar-0', checkChoice({ mode: 'server', server: 'socks5://proxy.test', username: 'u', password: 'p' }))
  assert.equal(relays.made[0].closed, true)
  await proxy.plan('jar-0')
  proxy.choose('jar-32', checkChoice({ mode: 'direct' }))
  assert.equal(proxy.clientState().proxyChoices, 32)
  assert.equal(proxy.choiceOf('jar-1'), undefined, 'the jar chosen longest ago is back on the settings')
  assert.equal(proxy.choiceOf('jar-0').mode, 'server', 'choosing again made it the newest')
  assert.equal(relays.made[1].closed, false)
  proxy.dispose()
  assert.equal(relays.made[1].closed, true, 'dispose closes the relays of the choices')
})

test('the credential store is found through ctx.get and, failing that, as a property of the context', async () => {
  const store = credentialStore(PASSWORD)
  const thrower = { get() { throw new Error('credentials is not provided') }, credentials: store }
  const { proxy } = service({ ctx: thrower })
  assert.equal(proxy.credentials(), store)
  assert.equal(await proxy.password(), PASSWORD)
  assert.equal(service({ ctx: { get: () => ({ resolve: 'no function' }) } }).proxy.credentials(), undefined)
  assert.equal(service({ ctx: undefined }).proxy.credentials(), undefined)
})

test('after dispose the relay is closed and nobody is told', async () => {
  const relays = relayFactory()
  const { proxy, changes } = service({ settings: { proxyMode: 'server', proxyServer: 'socks5://proxy.test:1080', proxyUsername: 'office' }, store: credentialStore(PASSWORD), createRelay: relays.create })
  await proxy.plan()
  proxy.dispose()
  assert.equal(relays.made[0].closed, true)
  assert.deepEqual(changes, [])
  const plan = await proxy.plan()
  assert.equal(plan.error.code, 'PROXY_RELAY_FAILED', 'a stopping plugin starts no relay')
})

/* ---------------- the SOCKS5 relay ---------------- */

/** Reads exact byte counts from a socket. */
function reader(socket) {
  let buffer = Buffer.alloc(0)
  let closed = false
  let wake = () => {}
  socket.on('data', (chunk) => { buffer = Buffer.concat([buffer, chunk]); wake() })
  socket.on('close', () => { closed = true; wake() })
  socket.on('error', () => {})
  return {
    async read(count, ms = 3000) {
      const deadline = Date.now() + ms
      while (buffer.length < count) {
        if (closed) throw new Error(`closed after ${buffer.length} of ${count} bytes`)
        if (Date.now() > deadline) throw new Error(`timed out after ${buffer.length} of ${count} bytes`)
        await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 20) })
      }
      const out = buffer.subarray(0, count)
      buffer = buffer.subarray(count)
      return out
    },
    async closed(ms = 3000) {
      const deadline = Date.now() + ms
      while (!closed) {
        if (Date.now() > deadline) return false
        await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 20) })
      }
      return true
    },
    rest: () => buffer,
  }
}

/** A server whose sockets are destroyed on close, so close never waits. */
async function serve(handler) {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    handler(socket)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    close: () => {
      for (const socket of sockets) socket.destroy()
      return new Promise(resolve => server.close(resolve))
    },
  }
}

/** A SOCKS5 proxy that wants a login (RFC 1929) and joins every CONNECT to `target`. */
async function loginProxy({ username, password, target, reply = 0 }) {
  const seen = []
  const proxy = await serve((socket) => {
    const input = reader(socket)
    ;(async () => {
      const head = await input.read(2)
      const methods = [...await input.read(head[1])]
      const entry = { methods }
      seen.push(entry)
      if (!methods.includes(2)) return socket.end(Buffer.from([5, 0xff]))
      socket.write(Buffer.from([5, 2]))
      const auth = await input.read(2)
      entry.username = (await input.read(auth[1])).toString()
      entry.password = (await input.read((await input.read(1))[0])).toString()
      if (entry.username !== username || entry.password !== password) return socket.end(Buffer.from([1, 1]))
      socket.write(Buffer.from([1, 0]))
      const request = await input.read(4)
      entry.command = request[1]
      if (request[3] === 3) entry.host = (await input.read((await input.read(1))[0])).toString()
      else if (request[3] === 1) entry.host = [...await input.read(4)].join('.')
      entry.port = (await input.read(2)).readUInt16BE(0)
      if (reply !== 0) return socket.end(Buffer.from([5, reply, 0, 1, 0, 0, 0, 0, 0, 0]))
      const out = net.connect({ host: '127.0.0.1', port: target })
      out.on('error', () => socket.destroy())
      out.once('connect', () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        if (input.rest().length > 0) out.write(input.rest())
        socket.pipe(out)
        out.pipe(socket)
      })
    })().catch(() => socket.destroy())
  })
  return { ...proxy, seen }
}

const domain = (host, port) => {
  const name = Buffer.from(host)
  const tail = Buffer.alloc(2)
  tail.writeUInt16BE(port)
  return Buffer.concat([Buffer.from([3, name.length]), name, tail])
}

/** Speak SOCKS5 without a login to the relay, as Chromium does. */
async function socksClient(port, { methods = [0], command = 1, address = domain('site.test', 443) } = {}) {
  const socket = net.connect({ host: '127.0.0.1', port })
  const input = reader(socket)
  await once(socket, 'connect')
  socket.write(Buffer.from([5, methods.length, ...methods]))
  const greeting = await input.read(2)
  if (greeting[1] !== 0) return { socket, input, greeting }
  socket.write(Buffer.concat([Buffer.from([5, command, 0]), address]))
  const reply = await input.read(10)
  return { socket, input, greeting, reply }
}

async function relayOver(upstream, options = {}) {
  const problems = []
  const relay = new SocksRelay({ upstream, onProblem: problem => problems.push(problem), ...options })
  const port = await relay.listen()
  return { relay, port, problems }
}

test('the relay joins a tab to the site through the proxy with the login, and leaves the site name for the proxy to resolve', async (t) => {
  const echo = await serve(socket => socket.pipe(socket))
  const upstream = await loginProxy({ username: 'office', password: PASSWORD, target: echo.port })
  t.after(() => Promise.all([echo.close(), upstream.close()]))
  let password = PASSWORD
  const { relay, port, problems } = await relayOver(async () => ({ host: '127.0.0.1', port: upstream.port, username: 'office', password }))
  t.after(() => relay.close())
  assert.equal(relay.server.address().address, '127.0.0.1', 'no other machine can reach it')
  assert.equal(relay.port, port)

  const client = await socksClient(port, { address: domain('site.test', 443) })
  assert.deepEqual([...client.greeting], [5, 0], 'the tab speaks to the relay without a login')
  assert.equal(client.reply[1], 0)
  client.socket.write('hello through the proxy')
  assert.equal((await client.input.read(23)).toString(), 'hello through the proxy')
  assert.deepEqual(upstream.seen[0], { methods: [0, 2], username: 'office', password: PASSWORD, command: 1, host: 'site.test', port: 443 })
  assert.deepEqual(problems, [])

  password = 'wrong'
  const refused = await socksClient(port)
  assert.equal(refused.reply[1], 1, 'a general failure for the tab')
  assert.equal(await refused.input.closed(), true)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /^the SOCKS5 proxy 127\.0\.0\.1:\d+ refused the login and password$/)
  assert.equal(problems.join().includes('wrong'), false)
  assert.equal(problems.join().includes('office'), false)

  password = PASSWORD
  const again = await socksClient(port)
  assert.equal(again.reply[1], 0, 'the login is read again for every connection')
  assert.deepEqual(problems, [problems[0], undefined], 'a connection that works clears the problem')

  relay.close()
  assert.equal(await client.input.closed(), true, 'closing the relay closes every connection through it')
  assert.equal(await again.input.closed(), true)
  await assert.rejects(socksClient(port), /ECONNREFUSED|closed/)
})

test('the relay answers what it cannot do itself, and a site the proxy refuses is not a problem of the proxy', async (t) => {
  const refusing = await loginProxy({ username: 'office', password: PASSWORD, target: 1, reply: 5 })
  t.after(() => refusing.close())
  const { relay, port, problems } = await relayOver(async () => ({ host: '127.0.0.1', port: refusing.port, username: 'office', password: PASSWORD }))
  t.after(() => relay.close())

  const noMethod = await socksClient(port, { methods: [2] })
  assert.deepEqual([...noMethod.greeting], [5, 0xff], 'the tab must not sign in to the relay')
  const bind = await socksClient(port, { command: 2 })
  assert.equal(bind.reply[1], 7, 'only CONNECT')
  const udp = await socksClient(port, { command: 3 })
  assert.equal(udp.reply[1], 7)
  const unknown = await socksClient(port, { address: Buffer.from([5, 0, 0, 0, 0, 0, 0]) })
  assert.equal(unknown.reply[1], 8, 'an unknown address type')
  const empty = await socksClient(port, { address: Buffer.from([3, 0, 1, 187]) })
  assert.equal(empty.reply[1], 8, 'an empty host name')
  assert.equal(refusing.seen.length, 0, 'none of them reached the proxy')

  const site = await socksClient(port, { address: Buffer.from([1, 10, 0, 0, 1, 0, 80]) })
  assert.equal(site.reply[1], 5, 'the proxy\'s own answer for the site')
  assert.equal(refusing.seen[0].host, '10.0.0.1')
  assert.deepEqual(problems, [], 'the proxy works')
})

test('the relay reports an unreachable proxy or a missing password without the login, and closes idle and surplus connections', async (t) => {
  const closed = await serve(() => {})
  const deadPort = closed.port
  await closed.close()
  let upstream = { host: '127.0.0.1', port: deadPort, username: 'office', password: PASSWORD }
  const { relay, port, problems } = await relayOver(async () => upstream)
  t.after(() => relay.close())

  const unreachable = await socksClient(port)
  assert.equal(unreachable.reply[1], 1)
  assert.match(problems.at(-1), new RegExp(`^the SOCKS5 proxy 127\\.0\\.0\\.1:${deadPort} cannot be reached \\(ECONNREFUSED\\)$`))

  upstream = { ...upstream, password: undefined }
  const missing = await socksClient(port)
  assert.equal(missing.reply[1], 1)
  assert.equal(problems.at(-1), 'the SOCKS5 proxy needs a login and a password, and one of them is not set')
  upstream = { ...upstream, password: 'x'.repeat(256) }
  await socksClient(port)
  assert.equal(problems.at(-1), 'the login or the password is longer than 255 bytes, which SOCKS5 does not allow')
  assert.equal(problems.join().includes(PASSWORD), false)

  const failing = await relayOver(async () => { throw new Error('store locked') })
  t.after(() => failing.relay.close())
  const unread = await socksClient(failing.port)
  assert.equal(unread.reply[1], 1)
  assert.deepEqual(failing.problems, ['the proxy login could not be read: store locked'])

  const small = await relayOver(async () => upstream, { handshakeMs: 200, maxConnections: 2 })
  t.after(() => small.relay.close())
  const idle = net.connect({ host: '127.0.0.1', port: small.port })
  const idleInput = reader(idle)
  await once(idle, 'connect')
  const second = net.connect({ host: '127.0.0.1', port: small.port })
  const secondInput = reader(second)
  await once(second, 'connect')
  const third = net.connect({ host: '127.0.0.1', port: small.port })
  const thirdInput = reader(third)
  assert.equal(await thirdInput.closed(1000), true, 'no more connections than maxConnections')
  assert.equal(await idleInput.closed(1000), true, 'a tab that does not finish the handshake in time is closed')
  assert.equal(await secondInput.closed(1000), true)
})
