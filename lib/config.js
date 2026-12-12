/**
 * Plugin configuration: defaults, the schemastery schema DSH serves to its settings forms, and the
 * validated view every other module reads. Every field is volatile: an edit on the plugin's page in
 * DSH (Plugins → dsh-better-browser) or in the profile reaches the running plugin without a reload,
 * and the host registers again the tools whose description depends on it. The security template
 * decides the permission fields: `default` uses their own values, `full` allows everything.
 */
import { MAX_BYPASS_RULES, checkBypassRule, checkProxyUsername, parseProxyServer } from './proxy.js'

/** Every setting with its default. */
export const DEFAULTS = Object.freeze({
  securityPreset: 'default',
  mode: 'act',
  cookieScope: 'chat',
  allowedHosts: Object.freeze(['*']),
  blockedHosts: Object.freeze([]),
  confirmNavigation: 'never',
  confirmActions: 'risky',
  allowEvaluate: 'ask',
  evaluateHosts: Object.freeze([]),
  passwordFields: 'ask',
  uploads: 'ask',
  uploadRoots: Object.freeze([]),
  maxUploadBytes: 32 * 1024 * 1024,
  downloads: 'ask',
  maxDownloadBytes: 32 * 1024 * 1024,
  storageState: 'ask',
  toolPrefix: 'browser_',
  commandsPerMinute: 120,
  commandTimeoutMs: 30_000,
  pollWaitMs: 20_000,
  maxTabs: 8,
  maxSnapshotChars: 12_000,
  maxContentChars: 30_000,
  screenshotMaxEdge: 1600,
  captureDir: 'temp',
  takeoverTimeoutMs: 10 * 60_000,
  searchUrl: 'https://www.google.com/search?q=%s',
  attachScreenshots: true,
  autoLock: true,
  showAgentCursor: true,
  cursorAnimationMs: 400,
  userAgent: 'auto',
  networkCapture: 'off',
  popupLink: 'ask',
  httpOnlyCookies: false,
  fullNetwork: false,
  fullMocks: false,
  crossSiteFrames: false,
  memoryProfiling: false,
  proxyMode: 'system',
  proxyServer: '',
  proxyBypass: Object.freeze([]),
  proxyUsername: '',
  agentProxy: 'ask',
})

/**
 * The permission fields under the full-access template: no prompts, every capability on. The site
 * lists, the limits and the interface settings keep their own values, and the structural
 * protections (credential files never uploaded, secrets masked in what the agent reads, page text
 * marked untrusted) do not depend on any setting.
 */
export const FULL_ACCESS = Object.freeze({
  mode: 'act',
  confirmNavigation: 'never',
  confirmActions: 'never',
  allowEvaluate: 'always',
  passwordFields: 'allow',
  uploads: 'allow',
  uploadRoots: Object.freeze(['*']),
  downloads: 'allow',
  storageState: 'allow',
  networkCapture: 'bodies',
  popupLink: 'always',
  httpOnlyCookies: true,
  fullNetwork: true,
  fullMocks: true,
  crossSiteFrames: true,
  memoryProfiling: true,
  agentProxy: 'allow',
})

/** Fields the security template decides. */
export const SECURITY_KEYS = Object.freeze(Object.keys(FULL_ACCESS))

/** Fields read on every use, so a settings edit applies to the next command: all of them. */
export const VOLATILE_KEYS = Object.freeze(Object.keys(DEFAULTS))

/** Allowed values of the choice settings. */
export const ENUMS = {
  securityPreset: ['default', 'full'],
  mode: ['act', 'read'],
  cookieScope: ['chat', 'workspace', 'tab'],
  confirmNavigation: ['never', 'new-host', 'always'],
  confirmActions: ['never', 'risky', 'always'],
  allowEvaluate: ['never', 'ask', 'always'],
  passwordFields: ['never', 'ask', 'allow'],
  uploads: ['never', 'ask', 'allow'],
  downloads: ['never', 'ask', 'allow'],
  storageState: ['never', 'ask', 'allow'],
  networkCapture: ['off', 'headers', 'bodies'],
  popupLink: ['ask', 'always', 'off'],
  proxyMode: ['system', 'direct', 'server'],
  agentProxy: ['never', 'ask', 'allow'],
}

/** Inclusive [min, max] of the integer settings. */
export const LIMITS = {
  maxUploadBytes: [1, 100 * 1024 ** 3],
  maxDownloadBytes: [1, 100 * 1024 ** 3],
  commandsPerMinute: [1, 10_000],
  commandTimeoutMs: [1_000, 300_000],
  pollWaitMs: [1_000, 60_000],
  maxTabs: [1, 32],
  maxSnapshotChars: [1_000, 200_000],
  maxContentChars: [1_000, 500_000],
  screenshotMaxEdge: [320, 4096],
  takeoverTimeoutMs: [10_000, 60 * 60_000],
  cursorAnimationMs: [0, 2000],
}

const LIST_KEYS = ['allowedHosts', 'blockedHosts', 'evaluateHosts', 'uploadRoots', 'proxyBypass']

/** @returns {boolean} whether a parsed config value is a schemastery volatile reference. */
function isVolatile(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.get === 'function'
}

/**
 * Validate one field and return its normalized value.
 * @param {string} key
 * @param {unknown} value - raw value; `undefined` selects the default.
 * @returns {unknown}
 * @throws {Error} with a message naming the field.
 */
function validateField(key, value) {
  if (value === undefined || value === null) return DEFAULTS[key]
  // A proxy address may hold a login and password, and the proxy login is the user's own: neither is repeated.
  const shown = key === 'proxyServer' || key === 'proxyUsername' ? '' : ` (got ${JSON.stringify(value)})`
  const bad = (expectation) => new Error(`dsh-better-browser: ${key} ${expectation}${shown}`)
  if (ENUMS[key] !== undefined) {
    if (!ENUMS[key].includes(value)) throw bad(`must be one of ${ENUMS[key].join(', ')}`)
    return value
  }
  if (LIST_KEYS.includes(key)) {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw bad('must be an array of strings')
    const list = Object.freeze(value.map(item => item.trim()).filter(item => item !== ''))
    if (key === 'allowedHosts' && list.length === 0) throw bad('is empty; list at least one host or use "*"')
    if (key === 'proxyBypass') {
      if (list.length > MAX_BYPASS_RULES) throw bad(`must have at most ${MAX_BYPASS_RULES} rules`)
      for (const rule of list) {
        try {
          checkBypassRule(rule)
        } catch (error) {
          throw bad(error.message)
        }
      }
    }
    return list
  }
  if (LIMITS[key] !== undefined) {
    const [min, max] = LIMITS[key]
    const number = Number(value)
    if (!Number.isInteger(number) || number < min || number > max) throw bad(`must be an integer between ${min} and ${max}`)
    return number
  }
  switch (key) {
    case 'toolPrefix':
      if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(value)) throw bad('must be lower-case letters, digits or "_" (max 24)')
      return value
    case 'captureDir':
      if (typeof value !== 'string' || value.trim() === '') throw bad('must be "temp", "workspace" or a path')
      return value.trim()
    case 'searchUrl':
      if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || !value.includes('%s')) throw bad('must be an http(s) URL containing %s')
      return value
    case 'attachScreenshots':
    case 'autoLock':
    case 'showAgentCursor':
    case 'httpOnlyCookies':
    case 'fullNetwork':
    case 'fullMocks':
    case 'crossSiteFrames':
    case 'memoryProfiling':
      if (typeof value !== 'boolean') throw bad('must be a boolean')
      return value
    case 'userAgent':
      if (value === 'auto' || value === 'off') return value
      if (typeof value !== 'string') throw bad('must be "auto", "off", or a user-agent string')
      if (value.length > 512) throw bad('must be at most 512 characters')
      return value
    case 'proxyServer':
      if (typeof value !== 'string') throw bad('must be a string')
      if (value.trim() === '') return ''
      try {
        return parseProxyServer(value).url
      } catch (error) {
        throw bad(error.message)
      }
    case 'proxyUsername':
      try {
        return checkProxyUsername(value)
      } catch (error) {
        throw bad(error.message)
      }
    default:
      throw new Error(`dsh-better-browser: unknown setting ${key}`)
  }
}

/**
 * Build the schemastery schema DSH validates settings edits with and serves to its forms. It
 * carries the limits and string shapes `validateField` checks, so DSH refuses a bad edit instead of
 * writing a value the plugin would ignore.
 * @param {any} z - the schemastery default export.
 * @returns {any}
 */
export function createConfigSchema(z) {
  const live = schema => (typeof schema.volatile === 'function' ? schema.volatile() : schema)
  const oneOf = (key, text) => live(z.union(ENUMS[key].map(value => z.const(value))).default(DEFAULTS[key]).description(text))
  const natural = (key, text) => live(z.natural().min(LIMITS[key][0]).max(LIMITS[key][1]).default(DEFAULTS[key]).description(text))
  const flag = (key, text) => live(z.boolean().default(DEFAULTS[key]).description(text))
  const hosts = (key, text, min = 0) => live(z.array(z.string().pattern(/\S/)).min(min).default([...DEFAULTS[key]]).description(text))
  return z.object({
    securityPreset: oneOf('securityPreset', 'Security template. default — the permission settings below with their own values (by default the agent asks before risky actions, scripts and stored values, password fields, uploads, downloads and saved sign-ins). full — everything is allowed without prompts: every action, scripts and stored values on every site, password fields, uploads from any folder, downloads, saved sign-ins, sign-in popups, request and response bodies, every channel of the DSH patch and a proxy the agent chooses for the tabs of its chat. The site lists, the limits and the interface settings apply under both, and credential files are never uploaded. Switch it on the plugin\'s page in DSH (Plugins → dsh-better-browser); the browser tools cannot change it.'),
    mode: oneOf('mode', 'act — the agent may act on pages; read — navigation and reading only.'),
    cookieScope: oneOf('cookieScope', 'Cookie and storage isolation: chat — a separate session per chat; workspace — shared across the project; tab — a separate session per tab. Applies to tabs opened afterwards.'),
    allowedHosts: hosts('allowedHosts', 'Sites the agent may open: *, example.com, *.example.com, =host, host:port, <local>, <private>.', 1),
    blockedHosts: hosts('blockedHosts', 'Sites the agent may not open. A block overrides an allow.'),
    confirmNavigation: oneOf('confirmNavigation', 'Ask before the agent opens a site: never, new-host (each new site in a chat), always.'),
    confirmActions: oneOf('confirmActions', 'Action confirmation: risky — deleting, paying, ordering, publishing; always — every click and input; never — no prompts.'),
    allowEvaluate: oneOf('allowEvaluate', 'Let the agent run arbitrary JavaScript (browser_evaluate) and read or change cookies and web storage values (browser_storage): ask — with confirmation, except on the sites in evaluateHosts; always — no prompts; never — removes browser_evaluate and the value actions of browser_storage.'),
    evaluateHosts: hosts('evaluateHosts', 'Sites where browser_evaluate and browser_storage values run without asking while allowEvaluate is ask, e.g. <local> for your dev server: example.com, *.example.com, =host, host:port, <local>, <private>.'),
    passwordFields: oneOf('passwordFields', 'Typing into password fields: never — forbidden, ask — with confirmation, allow — no prompts.'),
    uploads: oneOf('uploads', 'Uploading local files to sites: ask — with confirmation, allow — no prompts, never — removes the tool.'),
    uploadRoots: hosts('uploadRoots', 'Extra folders uploads are allowed from (the project folder is always allowed); * allows any folder. Credential files are refused whatever this says.'),
    maxUploadBytes: natural('maxUploadBytes', 'Maximum total size of a single upload, in bytes (at most 100 GB; a browser tab of DSH holds about 2 GB of files at once).'),
    downloads: oneOf('downloads', 'Saving files the page offers (browser_download) into the project folder .dsh/browser/downloads: ask — with confirmation, allow — no prompts, never — removes the tool.'),
    maxDownloadBytes: natural('maxDownloadBytes', 'Maximum size of one downloaded file, in bytes (at most 100 GB).'),
    storageState: oneOf('storageState', 'Saving and restoring sign-ins (browser_session save_state and load_state): the cookies and localStorage of the chat\'s sites in a file of the project folder .dsh/browser/state, in Playwright\'s storageState format, so a login survives a restart of DSH and can feed Playwright tests. The file holds login tokens: ask — every save and load asks you first; allow — no prompts; never — turns it off. The agent never sees the values.'),
    toolPrefix: live(z.string().pattern(/^[a-z][a-z0-9_]{0,23}$/).default(DEFAULTS.toolPrefix).description('Tool-name prefix (lower-case letters, digits and _). Change it if another plugin already registers browser_*; the tools are registered again under the new names.')),
    commandsPerMinute: natural('commandsPerMinute', 'Browser-command rate limit per minute per chat.'),
    commandTimeoutMs: natural('commandTimeoutMs', 'Timeout for a single command, in ms.'),
    pollWaitMs: natural('pollWaitMs', 'Duration of the interface long-poll request, in ms.'),
    maxTabs: natural('maxTabs', 'Maximum browser tabs the agent may open in one chat.'),
    maxSnapshotChars: natural('maxSnapshotChars', 'Maximum page-snapshot size, in characters.'),
    maxContentChars: natural('maxContentChars', 'Maximum extracted-text size, in characters.'),
    screenshotMaxEdge: natural('screenshotMaxEdge', 'Maximum long edge of the screenshot the model sees, in px.'),
    captureDir: live(z.string().pattern(/\S/).default(DEFAULTS.captureDir).description('Where to save screenshots, PDFs and selections: temp, workspace, or an absolute path.')),
    takeoverTimeoutMs: natural('takeoverTimeoutMs', 'How long to wait for the user in browser_request_user_action, in ms.'),
    searchUrl: live(z.string().pattern(/^https?:\/\/.*%s/i).default(DEFAULTS.searchUrl).description('Search from the address bar; %s is replaced by the query.')),
    attachScreenshots: flag('attachScreenshots', 'Attach a screenshot of the picked element or region to the message as an image.'),
    autoLock: flag('autoLock', 'While the agent works in a tab (for its whole turn, not a single command) the page stays visible but the mouse and the tab bar are locked. "Take control" pauses the agent; "Give back to agent" resumes it.'),
    showAgentCursor: flag('showAgentCursor', 'Show the agent cursor: where it points, clicks, types, scrolls and drags, with element highlight and a label.'),
    cursorAnimationMs: natural('cursorAnimationMs', 'Travel time of the agent cursor to its target, in ms (0–2000). 0 makes the cursor jump instantly, without delaying actions.'),
    userAgent: live(z.string().max(512).default(DEFAULTS.userAgent).description('Tab User-Agent: auto — the engine\'s own Chrome version with the DSH/Electron/AI tokens removed, so it stays consistent with Client Hints; off — the native Electron User-Agent; or a custom string. Applied on the next page load.')),
    networkCapture: oneOf('networkCapture', 'What browser_network_requests and browser_websocket keep of the page\'s traffic: off — no headers or bodies; headers — response headers (request headers too with fullNetwork); bodies — also truncated response and request bodies and WebSocket message texts, with passwords and tokens masked. Applied on the next page load.'),
    popupLink: oneOf('popupLink', 'Windows a page opens with window.open (sign-in popups) open as tabs; this links each to its page the way a browser does: the page gets a handle (closed, close(), postMessage, the address while it is on the same origin) and the tab gets window.opener. ask — pages of one origin talk freely, and messages between different origins (a sign-in provider and your app) wait until you allow the pair once in the chat; always — no questions, like a browser for pages without Cross-Origin-Opener-Policy; off — window.open gives null, as DSH does. Applied on the next page load.'),
    httpOnlyCookies: flag('httpOnlyCookies', 'Work with the tab\'s cookie jar itself through the cookie channel of the DSH patch (npm run dsh:patch, plugin 1.7 or later), HttpOnly cookies included: browser_storage lists them with domain, path, expiry and flags and changes them (values only with your approval, as for every stored value), and browser_session save_state and load_state keep a sign-in held in HttpOnly cookies. Off: only the cookies a page can read, as without the patch. Only the sites the agent may open are touched.'),
    fullNetwork: flag('fullNetwork', 'Log every request of the tab and of its frames of other sites through the network channel of the DSH patch (npm run dsh:patch, plugin 1.7 or later) for browser_network_requests: documents, scripts, styles, images, fonts, sockets and calls to other sites, with status, timing, size and why a request failed (CORS included). networkCapture still decides the rest: headers adds request and response headers (never the values of Cookie, Set-Cookie and Authorization), bodies adds response and request bodies of any type, with passwords and tokens masked. Off: only the requests the page itself can see, as without the patch.'),
    fullMocks: flag('fullMocks', 'Let browser_mock rules with types answer or block the tab\'s page loads, frames, scripts, styles, images, fonts and media through the fetch channel of the DSH patch (npm run dsh:patch, plugin 1.7 or later): the browser answers them in place of the network from the first request, to try a changed script, a missing image or a failing page without touching the server. Adding a rule asks you as every mock does (allowEvaluate). Off: only fetch/XHR, sendBeacon and WebSocket are mocked, inside the page, as without the patch.'),
    crossSiteFrames: flag('crossSiteFrames', 'Show what frames of other sites hold (payment and sign-in widgets, embedded forms, captchas) in browser_snapshot, with refs that browser_click, browser_hover and browser_type take, through the frames channel of the DSH patch (npm run dsh:patch, plugin 1.7 or later). Only frames of sites the agent may open are read; passwords, card numbers and one-time codes are masked inside the frame, before anything leaves it, and typing into such a frame still asks you (confirmActions). Off: a frame of another site is a box whose content the agent does not see, as without the patch.'),
    memoryProfiling: flag('memoryProfiling', 'Let browser_profile look for memory leaks through the profile channel of the DSH patch (npm run dsh:patch, plugin 1.7 or later): it collects garbage in the tab, compares the JS heap, DOM nodes and event listeners before and after the agent repeats an action, and samples which functions allocated the memory that is still held. It sees function names, script addresses and sizes, as in a CPU profile, never what the memory holds. Off: browser_profile records CPU profiles and JavaScript coverage only.'),
    proxyMode: oneOf('proxyMode', 'Proxy of the browser tabs: system — the proxy settings of the system, as before; direct — no proxy, even when the system has one; server — the proxy of proxyServer. A tab loads nothing until its proxy is in place, so with server no page goes out directly, and WebRTC sends nothing past the proxy. direct and server need the proxy channel of the DSH patch (npm run dsh:patch, plugin 1.10 or later). Applies to open tabs at once, and every new chat starts with it; the agent can put the tabs of its own chat behind another proxy only as agentProxy allows.'),
    proxyServer: live(z.string().pattern(/^\s*(?:(?:socks[45]|https?):\/\/[^\s/?#@]+\/?\s*)?$/i).default(DEFAULTS.proxyServer).description('The proxy for proxyMode server: socks5://host:port, socks4://host:port, http://host:port or https://host:port. A SOCKS5 proxy resolves the site names itself. The login goes into proxyUsername and the password into the password field of the plugin\'s page, which keeps it in the DSH credential store, never in the settings.')),
    proxyBypass: hosts('proxyBypass', 'Sites that skip the proxy: example.com, *.example.com, 10.0.0.0/8, or <local> for names without a dot. Local addresses (localhost, 127.0.0.1) always skip it.'),
    proxyUsername: live(z.string().max(255).default(DEFAULTS.proxyUsername).description('Login of the proxy, if it has one. Its password is kept in the DSH credential store (as DSH_BETTER_BROWSER_PROXY_PASSWORD), set on the plugin\'s page. An http(s) proxy gets the login when it asks for one; a SOCKS5 proxy with a login goes through a relay of the plugin on 127.0.0.1, because Chromium sends no SOCKS5 login. A SOCKS4 proxy takes none.')),
    agentProxy: oneOf('agentProxy', 'Whether the agent may put the tabs of its chat behind another proxy (browser_proxy): any socks5, socks4, http or https proxy with a login it was given, for example in the chat, no proxy, the system proxy, or back to the proxy above. ask — every change asks you first; allow — no prompts; never — removes the tool. The choice lasts as long as the cookies of the chat\'s tabs: a new chat, a new session of the chat or a restart of DSH starts with the proxy above again (with cookieScope workspace the chats of a project share it, as they share cookies). It is never saved; the plugin never shows back a password the agent was given, but the chat keeps the message that gave it. Needs the proxy channel of the DSH patch.'),
  })
}

/**
 * Validate a raw config row and fill defaults. Throws a readable error at load time instead of
 * failing on the first tool call. Volatile references become getters that re-read the live value
 * and keep the last valid one when an edit is invalid. Under the full-access template the
 * permission fields read as FULL_ACCESS, while their own values stay for the default template.
 * @param {Record<string, unknown> | undefined} raw
 * @param {{warn?: (message: string) => void}} [log]
 * @returns {Readonly<typeof DEFAULTS>}
 */
export function resolveConfig(raw, log = {}) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  /** @type {Record<string, () => unknown>} */
  const own = {}
  for (const key of Object.keys(DEFAULTS)) {
    const source = input[key]
    if (isVolatile(source)) {
      let lastGood = validateField(key, source.get())
      let reported
      own[key] = () => {
        const value = source.get()
        try {
          lastGood = validateField(key, value)
          reported = undefined
        } catch (error) {
          const text = JSON.stringify(value)
          if (text !== reported) log.warn?.(`${error.message}; keeping the previous value`)
          reported = text
        }
        return lastGood
      }
    } else {
      const value = validateField(key, source)
      own[key] = () => value
    }
  }
  const out = {}
  for (const key of Object.keys(DEFAULTS)) {
    const read = own[key]
    const get = Object.hasOwn(FULL_ACCESS, key) ? () => (own.securityPreset() === 'full' ? FULL_ACCESS[key] : read()) : read
    Object.defineProperty(out, key, { enumerable: true, get })
  }
  return Object.freeze(out)
}

/**
 * Settings the Desktop interface needs. Sent on every hello and poll, so live edits reach the UI.
 * @param {ReturnType<typeof resolveConfig>} config
 */
export function clientSettings(config) {
  return {
    securityPreset: config.securityPreset,
    mode: config.mode,
    cookieScope: config.cookieScope,
    maxTabs: config.maxTabs,
    pollWaitMs: config.pollWaitMs,
    searchUrl: config.searchUrl,
    attachScreenshots: config.attachScreenshots,
    screenshotMaxEdge: config.screenshotMaxEdge,
    allowedHosts: [...config.allowedHosts],
    blockedHosts: [...config.blockedHosts],
    autoLock: config.autoLock,
    showAgentCursor: config.showAgentCursor,
    cursorAnimationMs: config.cursorAnimationMs,
    userAgent: config.userAgent,
    networkCapture: config.networkCapture,
    popupLink: config.popupLink,
    httpOnlyCookies: config.httpOnlyCookies,
    fullNetwork: config.fullNetwork,
    fullMocks: config.fullMocks,
    crossSiteFrames: config.crossSiteFrames,
    memoryProfiling: config.memoryProfiling,
    agentProxy: config.agentProxy,
  }
}
