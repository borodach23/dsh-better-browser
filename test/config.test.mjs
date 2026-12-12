import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clientSettings, createConfigSchema, DEFAULTS, FULL_ACCESS, resolveConfig, SECURITY_KEYS, VOLATILE_KEYS } from '../lib/config.js'

/** A recording stand-in for schemastery: every node keeps its type, meta and children. */
function fakeSchemastery() {
  const node = (type, extra = {}) => {
    const self = { type, meta: {}, ...extra }
    for (const key of ['default', 'description', 'min', 'max', 'pattern']) {
      self[key] = (value) => {
        self.meta[key] = value
        return self
      }
    }
    self.volatile = () => {
      if (self.meta.volatile) throw new TypeError('volatile schema is already wrapped')
      self.meta.volatile = true
      return self
    }
    return self
  }
  return {
    object: dict => node('object', { dict }),
    union: list => node('union', { list }),
    const: value => node('const', { value }),
    natural: () => node('number').min(0),
    boolean: () => node('boolean'),
    string: () => node('string'),
    array: inner => node('array', { inner }),
  }
}

test('an empty row resolves to the defaults', () => {
  const config = resolveConfig(undefined)
  assert.deepEqual({ ...config }, { ...DEFAULTS })
  assert.equal(Object.isFrozen(config), true)
})

test('invalid values fail at load time with the field name', () => {
  assert.throws(() => resolveConfig({ mode: 'write' }), /mode must be one of act, read/)
  assert.throws(() => resolveConfig({ allowedHosts: [] }), /allowedHosts is empty/)
  assert.throws(() => resolveConfig({ maxTabs: 0 }), /maxTabs must be an integer between 1 and 32/)
  assert.equal(resolveConfig({ maxDownloadBytes: 100 * 1024 ** 3 }).maxDownloadBytes, 107_374_182_400)
  assert.throws(() => resolveConfig({ maxUploadBytes: 100 * 1024 ** 3 + 1 }), /maxUploadBytes must be an integer between 1 and 107374182400/)
  assert.throws(() => resolveConfig({ toolPrefix: 'Browser-' }), /toolPrefix/)
  assert.throws(() => resolveConfig({ searchUrl: 'https://example.com/' }), /searchUrl/)
})

test('list values are trimmed and empty entries dropped', () => {
  const config = resolveConfig({ blockedHosts: [' bank.example.com ', ''], allowedHosts: ['*'] })
  assert.deepEqual([...config.blockedHosts], ['bank.example.com'])
})

test('volatile fields re-read the live value and keep the last valid one', () => {
  let current = ['example.com']
  const warnings = []
  const config = resolveConfig({ allowedHosts: { get: () => current } }, { warn: message => warnings.push(message) })
  assert.deepEqual([...config.allowedHosts], ['example.com'])
  current = ['*']
  assert.deepEqual([...config.allowedHosts], ['*'])
  current = []
  assert.deepEqual([...config.allowedHosts], ['*'])
  assert.deepEqual([...config.allowedHosts], ['*'])
  assert.equal(warnings.length, 1, 'the same invalid value is reported once')
  current = ['example.com']
  assert.deepEqual([...config.allowedHosts], ['example.com'])
})

test('every field is volatile, and the schema carries the limits and string shapes the plugin checks', () => {
  assert.deepEqual([...VOLATILE_KEYS].sort(), Object.keys(DEFAULTS).sort())
  const schema = createConfigSchema(fakeSchemastery())
  assert.deepEqual(Object.keys(schema.dict).sort(), Object.keys(DEFAULTS).sort())
  for (const [key, field] of Object.entries(schema.dict)) {
    assert.equal(field.meta.volatile, true, `${key} is volatile`)
    assert.deepEqual(field.meta.default, Array.isArray(DEFAULTS[key]) ? [...DEFAULTS[key]] : DEFAULTS[key], `${key} default`)
    assert.equal(typeof field.meta.description, 'string', `${key} is described`)
  }
  assert.deepEqual([schema.dict.maxTabs.meta.min, schema.dict.maxTabs.meta.max], [1, 32])
  assert.deepEqual([schema.dict.cursorAnimationMs.meta.min, schema.dict.cursorAnimationMs.meta.max], [0, 2000])
  for (const key of ['maxUploadBytes', 'maxDownloadBytes']) {
    assert.deepEqual([schema.dict[key].meta.min, schema.dict[key].meta.max, DEFAULTS[key]], [1, 100 * 1024 ** 3, 32 * 1024 * 1024], `${key}: at most 100 GB, 32 MB by default`)
  }
  assert.deepEqual(schema.dict.securityPreset.list.map(item => item.value), ['default', 'full'])
  assert.deepEqual(schema.dict.storageState.list.map(item => item.value), ['never', 'ask', 'allow'])
  assert.equal(schema.dict.allowedHosts.meta.min, 1)
  assert.ok(schema.dict.toolPrefix.meta.pattern.test('web_'))
  assert.ok(!schema.dict.toolPrefix.meta.pattern.test('Web-'))
  assert.ok(schema.dict.searchUrl.meta.pattern.test(DEFAULTS.searchUrl))
  assert.ok(!schema.dict.searchUrl.meta.pattern.test('https://example.com/'))
  assert.equal(schema.dict.userAgent.meta.max, 512)
  assert.deepEqual(schema.dict.proxyMode.list.map(item => item.value), ['system', 'direct', 'server'])
  for (const good of ['', 'socks5://127.0.0.1:1080', 'SOCKS4://gateway.lan', 'http://proxy.test:3128/', ' https://[::1]:8443 ']) assert.ok(schema.dict.proxyServer.meta.pattern.test(good), good)
  for (const bad of ['proxy.test:3128', 'ftp://proxy.test', 'http://user:pw@proxy.test', 'http://proxy.test/path', 'http://proxy.test?x']) assert.ok(!schema.dict.proxyServer.meta.pattern.test(bad), bad)
  assert.equal(schema.dict.proxyUsername.meta.max, 255)
  assert.match(schema.dict.proxyUsername.meta.description, /DSH credential store/)
})

test('the full-access template allows everything while it is on and keeps the own values for the default one', () => {
  assert.equal(DEFAULTS.securityPreset, 'default')
  assert.throws(() => resolveConfig({ securityPreset: 'all' }), /securityPreset must be one of default, full/)
  let preset = 'default'
  const config = resolveConfig({ securityPreset: { get: () => preset }, confirmActions: 'always', uploadRoots: ['C:/data'], allowedHosts: ['example.com'], blockedHosts: ['bank.example'], maxTabs: 4, storageState: 'never' })
  assert.equal(config.confirmActions, 'always')
  assert.equal(config.storageState, 'never')
  preset = 'full'
  for (const [key, value] of Object.entries(FULL_ACCESS)) assert.deepEqual(config[key], value, key)
  assert.deepEqual([...config.allowedHosts], ['example.com'], 'the site lists stay the user\'s')
  assert.deepEqual([...config.blockedHosts], ['bank.example'])
  assert.equal(config.maxTabs, 4, 'limits stay')
  assert.equal(clientSettings(config).securityPreset, 'full')
  assert.equal(clientSettings(config).networkCapture, 'bodies')
  preset = 'default'
  assert.equal(config.confirmActions, 'always', 'the own values come back')
  assert.deepEqual([...config.uploadRoots], ['C:/data'])
  assert.equal(config.storageState, 'never')
  for (const key of ['allowedHosts', 'blockedHosts', 'evaluateHosts', 'commandsPerMinute', 'maxUploadBytes', 'maxDownloadBytes', 'autoLock', 'toolPrefix', 'cookieScope']) {
    assert.equal(SECURITY_KEYS.includes(key), false, `${key} is not decided by the template`)
  }
})

test('saved sign-ins can run without prompts and uploads can come from any folder', () => {
  assert.equal(DEFAULTS.storageState, 'ask')
  assert.equal(resolveConfig({ storageState: 'allow' }).storageState, 'allow')
  assert.throws(() => resolveConfig({ storageState: 'always' }), /storageState must be one of never, ask, allow/)
  assert.deepEqual([...resolveConfig({ uploadRoots: ['*'] }).uploadRoots], ['*'])
})

test('client settings carry only what the Desktop interface needs', () => {
  const settings = clientSettings(resolveConfig({ cookieScope: 'workspace' }))
  assert.equal(settings.cookieScope, 'workspace')
  assert.deepEqual(Object.keys(settings).sort(), ['agentProxy', 'allowedHosts', 'attachScreenshots', 'autoLock', 'blockedHosts', 'cookieScope', 'crossSiteFrames', 'cursorAnimationMs', 'fullMocks', 'fullNetwork', 'httpOnlyCookies', 'maxTabs', 'memoryProfiling', 'mode', 'networkCapture', 'pollWaitMs', 'popupLink', 'screenshotMaxEdge', 'searchUrl', 'securityPreset', 'showAgentCursor', 'userAgent'])
})

test('the agent may change the proxy of its chat only as agentProxy says: asking by default, without asking under full access', () => {
  assert.equal(DEFAULTS.agentProxy, 'ask')
  assert.ok(SECURITY_KEYS.includes('agentProxy'), 'the template decides it')
  let preset = 'full'
  const config = resolveConfig({ securityPreset: { get: () => preset }, agentProxy: 'never' })
  assert.equal(config.agentProxy, 'allow')
  assert.equal(clientSettings(config).agentProxy, 'allow')
  preset = 'default'
  assert.equal(config.agentProxy, 'never', 'the own value comes back')
  assert.throws(() => resolveConfig({ agentProxy: 'always' }), /agentProxy must be one of never, ask, allow/)
})

test('the cookie jar, full network, full mocks, cross-site frames and memory profiling settings are off by default, validated and apply live', () => {
  for (const key of ['httpOnlyCookies', 'fullNetwork', 'fullMocks', 'crossSiteFrames', 'memoryProfiling']) {
    assert.equal(DEFAULTS[key], false)
    assert.throws(() => resolveConfig({ [key]: 'on' }), new RegExp(`${key} must be a boolean`))
    let value = false
    const config = resolveConfig({ [key]: { get: () => value } })
    assert.equal(clientSettings(config)[key], false)
    value = true
    assert.equal(clientSettings(config)[key], true)
  }
})

test('popups are linked to their page, asking between different origins, unless the setting says otherwise', () => {
  assert.equal(DEFAULTS.popupLink, 'ask')
  assert.equal(resolveConfig({ popupLink: 'always' }).popupLink, 'always')
  assert.throws(() => resolveConfig({ popupLink: 'yes' }), /popupLink must be one of ask, always, off/)
  let link = 'ask'
  const config = resolveConfig({ popupLink: { get: () => link } })
  link = 'off'
  assert.equal(clientSettings(config).popupLink, 'off')
})

test('the user agent setting accepts auto, off or a custom string, and applies live', () => {
  assert.equal(DEFAULTS.userAgent, 'auto')
  assert.equal(resolveConfig({ userAgent: 'auto' }).userAgent, 'auto')
  assert.equal(resolveConfig({ userAgent: 'off' }).userAgent, 'off')
  assert.equal(resolveConfig({ userAgent: 'Mozilla/5.0 Custom' }).userAgent, 'Mozilla/5.0 Custom')
  assert.throws(() => resolveConfig({ userAgent: 123 }), /userAgent must be "auto", "off", or a user-agent string/)
  assert.throws(() => resolveConfig({ userAgent: 'x'.repeat(513) }), /userAgent must be at most 512 characters/)
  let ua = 'auto'
  const config = resolveConfig({ userAgent: { get: () => ua } })
  assert.equal(clientSettings(config).userAgent, 'auto')
  ua = 'off'
  assert.equal(clientSettings(config).userAgent, 'off')
})

test('the network capture setting is off by default, validated and applies live', () => {
  assert.equal(DEFAULTS.networkCapture, 'off')
  assert.equal(resolveConfig({ networkCapture: 'headers' }).networkCapture, 'headers')
  assert.equal(resolveConfig({ networkCapture: 'bodies' }).networkCapture, 'bodies')
  assert.throws(() => resolveConfig({ networkCapture: 'all' }), /networkCapture must be one of off, headers, bodies/)
  let capture = 'off'
  const config = resolveConfig({ networkCapture: { get: () => capture } })
  assert.equal(clientSettings(config).networkCapture, 'off')
  capture = 'bodies'
  assert.equal(clientSettings(config).networkCapture, 'bodies')
})

test('the lock and cursor settings are validated and apply live', () => {
  assert.deepEqual([DEFAULTS.autoLock, DEFAULTS.showAgentCursor, DEFAULTS.cursorAnimationMs], [true, true, 400])
  assert.throws(() => resolveConfig({ autoLock: 'yes' }), /autoLock must be a boolean/)
  assert.throws(() => resolveConfig({ cursorAnimationMs: 2500 }), /cursorAnimationMs must be an integer between 0 and 2000/)
  assert.equal(resolveConfig({ cursorAnimationMs: 0 }).cursorAnimationMs, 0)
  let autoLock = true
  const config = resolveConfig({ autoLock: { get: () => autoLock } })
  assert.equal(clientSettings(config).autoLock, true)
  autoLock = false
  assert.equal(clientSettings(config).autoLock, false)
})
