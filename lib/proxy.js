/**
 * The proxy of the browser tabs. The user picks it in the settings (proxyMode, proxyServer,
 * proxyBypass, proxyUsername) and keeps its password in the DSH credential store, never in the
 * settings. The agent may put the tabs of one cookie jar behind a proxy of its own choice
 * (browser_proxy, setting agentProxy): the choice is kept here in memory, by the storage key of the
 * jar, so it lasts as long as the jar's cookies in DSH, and a new chat or session, whose jar has
 * another key, starts with the proxy of the settings. The Desktop window asks for the plan of a
 * tab's jar before the tab loads anything and hands it to the main process of DSH through the
 * patch, which sets it on the tab's session. Chromium sends no SOCKS5 login, so a SOCKS5 proxy
 * with a login goes through a relay of `socks-relay.js`.
 */
import { createHash } from 'node:crypto'
import { SocksRelay } from './socks-relay.js'
import { fail } from './errors.js'

/** The credential reference the proxy password is stored under; the variable of that name works too. */
export const PROXY_PASSWORD_REF = 'DSH_BETTER_BROWSER_PROXY_PASSWORD'

export const PROXY_SCHEMES = Object.freeze(['socks5', 'socks4', 'http', 'https'])

const DEFAULT_PORTS = Object.freeze({ socks5: 1080, socks4: 1080, http: 80, https: 443 })

/** At most this many bypass rules; Chromium joins them into one list. */
export const MAX_BYPASS_RULES = 64

/** At most this many cookie jars keep a proxy the agent chose; one more drops the oldest choice. */
export const MAX_CHOICES = 32

const MAX_PASSWORD_CHARS = 1024

/** Room for the key of a workspace jar, which holds the folder's path. */
const MAX_KEY_CHARS = 4096

const SETTINGS_RELAY = 'settings'

/**
 * Parse the proxyServer setting.
 * @param {unknown} text - scheme://host:port with a scheme of PROXY_SCHEMES; the port may be left out.
 * @returns {{scheme: string, host: string, port: number, url: string}} `url` is the normalized scheme://host:port.
 * @throws {Error} whose message says what is wrong, to follow the setting name.
 */
export function parseProxyServer(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)?.[1]?.toLowerCase()
  if (scheme === undefined) throw new Error('must start with socks5://, socks4://, http:// or https://, like socks5://127.0.0.1:1080')
  if (!PROXY_SCHEMES.includes(scheme)) throw new Error(`uses ${scheme}://, but only socks5://, socks4://, http:// and https:// proxies work`)
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('is not an address like socks5://127.0.0.1:1080')
  }
  if (url.username !== '' || url.password !== '') throw new Error('holds a login or a password; put the login into proxyUsername and the password into the password field of the plugin\'s page, which keeps it in the DSH credential store')
  if ((url.pathname !== '' && url.pathname !== '/') || url.search !== '' || url.hash !== '') throw new Error('must be scheme://host:port only, without a path')
  const host = url.hostname.toLowerCase()
  if (!/^(?:\[[0-9a-f:.]{2,45}\]|[a-z0-9_](?:[a-z0-9_.-]{0,251}[a-z0-9_])?)$/.test(host)) throw new Error('has an invalid host name')
  const port = url.port === '' ? DEFAULT_PORTS[scheme] : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('has an invalid port')
  return { scheme, host, port, url: `${scheme}://${host}:${port}` }
}

/**
 * Check one proxyBypass rule: a host or a * pattern with an optional port, an IP range like
 * 10.0.0.0/8, or <local> for names without a dot. Loopback never goes through the proxy anyway,
 * and `<-loopback>`, which would send it through, is refused.
 * @param {string} rule
 * @returns {string} the rule trimmed.
 * @throws {Error}
 */
export function checkBypassRule(rule) {
  const value = String(rule).trim()
  if (value.startsWith('<-')) throw new Error(`refuses ${value}: local addresses never go through the proxy`)
  if (!/^[A-Za-z0-9_.*:/[\]<>-]{1,253}$/.test(value)) throw new Error(`has an invalid rule ${JSON.stringify(value)}; use example.com, *.example.com, 10.0.0.0/8 or <local>`)
  return value
}

/** @returns {number} the length of a text in UTF-8 bytes. */
function utf8Length(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Check the proxyUsername setting.
 * @returns {string}
 * @throws {Error}
 */
export function checkProxyUsername(value) {
  if (typeof value !== 'string') throw new Error('must be a string')
  if (utf8Length(value) > 255) throw new Error('must be at most 255 bytes')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('must not hold control characters')
  return value
}

/** Whether a window named the cookie jar of a tab: the storage key DSH keeps the jar under. */
export function isJarKey(key) {
  return typeof key === 'string' && key !== '' && key.length <= MAX_KEY_CHARS
}

/**
 * Check a proxy the agent chose for a cookie jar.
 * @param {{mode?: string, server?: unknown, username?: unknown, password?: unknown, bypass?: unknown}} input
 *   mode `server` (the proxy of `server`), `direct` (no proxy) or `system` (the system's proxy settings).
 * @returns {{mode: 'server' | 'direct' | 'system', server?: ReturnType<typeof parseProxyServer>, bypass: string[], username: string, password: string}}
 * @throws {Error} whose message names the argument, never the login or the password.
 */
export function checkChoice(input) {
  const mode = input?.mode
  if (mode === 'direct' || mode === 'system') return { mode, bypass: [], username: '', password: '' }
  if (mode !== 'server') throw new Error('mode must be server, direct or system')
  const raw = typeof input.server === 'string' ? input.server.trim() : ''
  if (raw === '') throw new Error('server is required: socks5://host:port, socks4://host:port, http://host:port or https://host:port')
  // A proxy address has no path, so any @ starts a login, even one with a / or a # in it.
  if (raw.includes('@')) throw new Error('server holds a login or a password; pass them as username and password instead')
  let server
  try {
    server = parseProxyServer(raw)
  } catch (error) {
    throw new Error(`server ${error.message}`)
  }
  let username = ''
  if (input.username !== undefined) {
    try {
      username = checkProxyUsername(input.username)
    } catch (error) {
      throw new Error(`username ${error.message}`)
    }
  }
  if (input.password !== undefined && typeof input.password !== 'string') throw new Error('password must be a string')
  const password = input.password ?? ''
  if (username === '' && password !== '') throw new Error('password needs the username of its login')
  if (username !== '' && password === '') throw new Error('username needs the password of its login')
  if (password.length > MAX_PASSWORD_CHARS || password.includes('\u0000')) throw new Error(`password must be at most ${MAX_PASSWORD_CHARS} characters, without NUL`)
  if (username !== '' && server.scheme === 'socks4') throw new Error('a SOCKS4 proxy takes no login; use socks5:// or an http(s) proxy for a proxy with a login')
  if (username !== '' && server.scheme === 'socks5' && utf8Length(password) > 255) throw new Error('password must be at most 255 bytes for a SOCKS5 proxy')
  if (input.bypass !== undefined && !Array.isArray(input.bypass)) throw new Error('bypass must be a list of sites')
  const bypass = (input.bypass ?? []).map(rule => String(rule).trim()).filter(rule => rule !== '')
  if (bypass.length > MAX_BYPASS_RULES) throw new Error(`bypass must have at most ${MAX_BYPASS_RULES} rules`)
  for (const rule of bypass) {
    try {
      checkBypassRule(rule)
    } catch (error) {
      throw new Error(`bypass ${error.message}`)
    }
  }
  return { mode, server, bypass, username, password }
}

/**
 * A proxy in one line for the agent: an agent's choice as `choiceOf` gives it.
 * @param {{mode: string, server?: string, login?: boolean, bypass?: string[]}} view
 */
export function describeChoice(view) {
  if (view.mode === 'system') return 'the proxy settings of the system (Windows or macOS)'
  if (view.mode === 'direct') return 'no proxy: the tabs connect directly'
  const relay = view.login && /^socks5:/.test(view.server ?? '') ? ' (through the plugin\'s local relay, because Chromium sends no SOCKS5 login)' : ''
  const bypass = Array.isArray(view.bypass) && view.bypass.length > 0 ? `, except ${view.bypass.join(', ')}` : ''
  return `${view.server}${view.login ? ' with a login' : ''}${relay}${bypass}`
}

/** What an agent's choice may show: never its login or password. */
function viewOf(choice) {
  return {
    mode: choice.mode,
    ...(choice.server === undefined ? {} : { server: choice.server.url }),
    login: choice.username !== '',
    bypass: [...choice.bypass],
    at: choice.at,
    ...(choice.problem === undefined ? {} : { problem: choice.problem }),
  }
}

/** What the plan of a jar tells the window about the agent's choice, for the notice above its tabs. */
function badgeOf(choice) {
  return { mode: choice.mode, ...(choice.server === undefined ? {} : { server: choice.server.url }), login: choice.username !== '' }
}

/** The name of the relay of an agent's choice. */
function relayOf(choice) {
  return `choice:${choice.id}`
}

/** What the settings say, before the password: undefined for system and direct. */
function serverOf(config) {
  if (config.proxyMode !== 'server' || config.proxyServer === '') return undefined
  return parseProxyServer(config.proxyServer)
}

export class ProxyService {
  /**
   * @param {object} deps
   * @param {any} deps.ctx - host context; `credentials` is read from it when needed.
   * @param {Readonly<Record<string, any>>} deps.config - resolved settings, read live.
   * @param {() => void} [deps.onChange] - the windows need the settings again (a new revision or problem).
   * @param {{warn?: (message: string) => void}} [deps.log]
   * @param {(options: object) => SocksRelay} [deps.createRelay]
   * @param {() => number} [deps.now]
   */
  constructor({ ctx, config, onChange = () => {}, log = {}, createRelay = options => new SocksRelay(options), now = Date.now }) {
    this.ctx = ctx
    this.config = config
    this.onChange = onChange
    this.log = log
    this.createRelay = createRelay
    this.now = now
    this.secretVersion = 0
    this.relayStops = 0
    this.relayEpoch = 0
    /** @type {Map<string, {key: string, instance: SocksRelay, epoch: number, ready: Promise<number>}>} the relay of the settings and of every choice that needs one. */
    this.relays = new Map()
    /** @type {Map<string, object>} the agent's choices by the storage key of the cookie jar, oldest first. */
    this.choices = new Map()
    this.choiceIds = 0
    this.choiceVersion = 0
    this.problem = undefined
    this.disposed = false
  }

  /** The credential service of DSH, when this composition has one. */
  credentials() {
    let store
    try {
      store = typeof this.ctx?.get === 'function' ? this.ctx.get('credentials') : undefined
    } catch {
      store = undefined
    }
    if (store === undefined || store === null) {
      try {
        store = Reflect.get(this.ctx ?? {}, 'credentials')
      } catch {
        store = undefined
      }
    }
    return store !== null && typeof store === 'object' && typeof store.resolve === 'function' ? store : undefined
  }

  /**
   * Changes whenever an earlier plan may no longer hold: the proxy settings, the stored password,
   * a choice of the agent, or a relay that stopped (its port is gone). Starting a relay does not
   * change it, so the plan that starts one answers the revision it was asked for.
   */
  revision() {
    const config = this.config
    const seed = JSON.stringify([config.proxyMode, config.proxyServer, config.proxyBypass, config.proxyUsername, this.secretVersion, this.relayStops, this.choiceVersion])
    return createHash('sha256').update(seed).digest('hex').slice(0, 16)
  }

  /** The proxy fields every window gets with the settings; never a password or a login. */
  clientState() {
    let server = ''
    try {
      server = serverOf(this.config)?.url ?? ''
    } catch {
      server = ''
    }
    return {
      proxyMode: this.config.proxyMode,
      proxyServer: server,
      proxyLogin: server !== '' && this.config.proxyUsername !== '',
      proxyRevision: this.revision(),
      proxyProblem: this.problem ?? '',
      proxyChoices: this.choices.size,
    }
  }

  /** A short line for the agent: what the proxy of the settings is. */
  describe() {
    const config = this.config
    if (config.proxyMode === 'system') return 'the proxy settings of the system (Windows or macOS), as DSH itself'
    if (config.proxyMode === 'direct') return 'none: tabs connect directly, even when the system has a proxy'
    let server
    try {
      server = serverOf(config)
    } catch {
      server = undefined
    }
    if (server === undefined) return 'a proxy server is chosen but not set, so tabs do not load'
    const login = config.proxyUsername !== '' ? ' with a login' : ''
    const relay = server.scheme === 'socks5' && login ? ' (through the plugin\'s local relay, because Chromium sends no SOCKS5 login)' : ''
    return `${server.url}${login}${relay}${config.proxyBypass.length > 0 ? `, except ${config.proxyBypass.join(', ')}` : ''}`
  }

  /** The agent's choice for a cookie jar, as the agent and the window may see it, or undefined. */
  choiceOf(key) {
    const choice = isJarKey(key) ? this.choices.get(key) : undefined
    return choice === undefined ? undefined : viewOf(choice)
  }

  /**
   * Put the tabs of a cookie jar behind a proxy the agent chose. The choice replaces an earlier one
   * of the jar; past MAX_CHOICES jars the oldest choice goes, and its jar is back on the settings.
   * @param {string} key - the storage key of the jar.
   * @param {ReturnType<typeof checkChoice>} checked
   * @returns {ReturnType<typeof viewOf>}
   */
  choose(key, checked) {
    if (!isJarKey(key)) throw fail('BAD_REQUEST', 'the cookie jar of the tab is not named')
    if (this.disposed) throw fail('UNAVAILABLE', 'the browser plugin is stopping')
    const previous = this.choices.get(key)
    if (previous !== undefined) this.closeRelay(relayOf(previous))
    this.choiceIds += 1
    const choice = { ...checked, bypass: [...checked.bypass], id: this.choiceIds, at: this.now(), problem: undefined }
    this.choices.delete(key)
    this.choices.set(key, choice)
    while (this.choices.size > MAX_CHOICES) {
      const [oldestKey, oldest] = this.choices.entries().next().value
      this.choices.delete(oldestKey)
      this.closeRelay(relayOf(oldest))
    }
    this.choiceVersion += 1
    this.onChange()
    return viewOf(choice)
  }

  /** Put a jar back on the proxy of the settings; false when it had no choice. */
  forget(key) {
    const choice = isJarKey(key) ? this.choices.get(key) : undefined
    if (choice === undefined) return false
    this.choices.delete(key)
    this.closeRelay(relayOf(choice))
    this.choiceVersion += 1
    if (!this.disposed) this.onChange()
    return true
  }

  /** Put every jar back on the proxy of the settings; how many had a choice. */
  forgetAll() {
    const count = this.choices.size
    if (count === 0) return 0
    for (const choice of this.choices.values()) this.closeRelay(relayOf(choice))
    this.choices.clear()
    this.choiceVersion += 1
    if (!this.disposed) this.onChange()
    return count
  }

  /**
   * The plan a window hands to the DSH patch for a tab's session: the agent's choice for the tab's
   * cookie jar, or else the proxy of the settings. It holds the password of an http(s) proxy, which
   * only the main process of DSH needs, to answer the proxy's sign-in.
   * @param {string} [key] - the storage key of the tab's cookie jar.
   * @returns {Promise<object>} `{revision, mode, ...}` or `{revision, error: {code, message}}`; with
   *   `choice` when the agent chose the proxy.
   */
  async plan(key) {
    const choice = isJarKey(key) ? this.choices.get(key) : undefined
    return choice === undefined ? await this.settingsPlan() : await this.choicePlan(choice)
  }

  async settingsPlan() {
    const config = this.config
    const revision = () => this.revision()
    if (config.proxyMode === 'system' || config.proxyMode === 'direct') {
      this.stopRelay(SETTINGS_RELAY)
      return { revision: revision(), mode: config.proxyMode }
    }
    let server
    try {
      server = serverOf(config)
    } catch (error) {
      return { revision: revision(), error: { code: 'PROXY_INVALID', message: `proxyServer ${error.message}` } }
    }
    if (server === undefined) {
      this.stopRelay(SETTINGS_RELAY)
      return { revision: revision(), error: { code: 'PROXY_NOT_SET', message: 'the proxy server is not set (setting proxyServer); the user sets it on the plugin\'s page in DSH' } }
    }
    const base = { mode: 'fixed', bypass: [...config.proxyBypass], server: server.url }
    const username = config.proxyUsername
    if (username === '') {
      this.stopRelay(SETTINGS_RELAY)
      return { revision: revision(), ...base, rules: server.url }
    }
    if (server.scheme === 'socks4') {
      this.stopRelay(SETTINGS_RELAY)
      return { revision: revision(), server: server.url, error: { code: 'PROXY_LOGIN_UNSUPPORTED', message: 'a SOCKS4 proxy takes no password; use socks5:// or an http(s) proxy for a proxy with a login' } }
    }
    const store = this.credentials()
    if (store === undefined) {
      this.stopRelay(SETTINGS_RELAY)
      return { revision: revision(), server: server.url, error: { code: 'PROXY_PASSWORD_MISSING', message: 'DSH has no credential store here, so the proxy password cannot be read' } }
    }
    const password = await this.password(store)
    if (password === undefined) {
      this.stopRelay(SETTINGS_RELAY)
      return { revision: revision(), server: server.url, error: { code: 'PROXY_PASSWORD_MISSING', message: `the proxy has a login (setting proxyUsername) but no password; the user enters it on the plugin's page in DSH (it is stored in the DSH credential store as ${PROXY_PASSWORD_REF})` } }
    }
    if (server.scheme === 'socks5') {
      let port
      try {
        port = await this.startRelay(SETTINGS_RELAY, this.relayKey(server), async () => ({ host: server.host, port: server.port, username: this.config.proxyUsername, password: await this.password() }), (problem) => {
          this.problem = problem
          if (problem !== undefined) this.log.warn?.(`dsh-better-browser: proxy: ${problem}`)
          this.onChange()
        })
      } catch (error) {
        return { revision: revision(), server: server.url, error: { code: 'PROXY_RELAY_FAILED', message: `the local SOCKS5 relay could not start: ${error?.message ?? error}` } }
      }
      return { revision: revision(), ...base, rules: `socks5://127.0.0.1:${port}`, relay: true }
    }
    this.stopRelay(SETTINGS_RELAY)
    return { revision: revision(), ...base, rules: server.url, username, password }
  }

  /** The plan of an agent's choice; its login stays in memory here and in the main process of DSH. */
  async choicePlan(choice) {
    const revision = () => this.revision()
    const shown = { choice: badgeOf(choice) }
    if (choice.mode !== 'server') return { revision: revision(), ...shown, mode: choice.mode }
    const server = choice.server
    const base = { mode: 'fixed', bypass: [...choice.bypass], server: server.url }
    if (choice.username === '') return { revision: revision(), ...shown, ...base, rules: server.url }
    if (server.scheme === 'socks5') {
      let port
      try {
        port = await this.startRelay(relayOf(choice), `choice:${choice.id}`, async () => ({ host: server.host, port: server.port, username: choice.username, password: choice.password }), (problem) => {
          choice.problem = problem
          if (problem !== undefined) this.log.warn?.(`dsh-better-browser: proxy chosen by the agent: ${problem}`)
        })
      } catch (error) {
        return { revision: revision(), ...shown, server: server.url, error: { code: 'PROXY_RELAY_FAILED', message: `the local SOCKS5 relay could not start: ${error?.message ?? error}` } }
      }
      return { revision: revision(), ...shown, ...base, rules: `socks5://127.0.0.1:${port}`, relay: true }
    }
    return { revision: revision(), ...shown, ...base, rules: server.url, username: choice.username, password: choice.password }
  }

  /** The stored password, or undefined while there is none. */
  async password(store = this.credentials()) {
    if (store === undefined) return undefined
    const hit = await store.resolve(PROXY_PASSWORD_REF)
    return hit !== undefined && typeof hit.value === 'string' && hit.value !== '' ? hit.value : undefined
  }

  /** Whether a password is stored, from where, and whether the page can change it; never the value. */
  async passwordInfo() {
    const store = this.credentials()
    if (store === undefined || typeof store.describe !== 'function') return { available: false, configured: false, writable: false, ref: PROXY_PASSWORD_REF }
    const info = await store.describe(PROXY_PASSWORD_REF)
    return {
      available: true,
      configured: info?.configured === true,
      writable: info?.writable !== false,
      ref: PROXY_PASSWORD_REF,
      ...(typeof info?.source === 'string' ? { source: info.source } : {}),
    }
  }

  /** Store a new password; an empty one is refused (clear it instead). */
  async setPassword(value) {
    const store = this.credentials()
    if (store === undefined || typeof store.set !== 'function') throw fail('PROXY_PASSWORD_UNAVAILABLE', 'DSH has no credential store here')
    if (typeof value !== 'string' || value === '') throw fail('BAD_REQUEST', 'the password is empty; clear it instead')
    if (value.length > MAX_PASSWORD_CHARS || value.includes('\u0000')) throw fail('BAD_REQUEST', `the password must be at most ${MAX_PASSWORD_CHARS} characters, without NUL`)
    try {
      await store.set(PROXY_PASSWORD_REF, value)
    } catch (error) {
      throw fail('PROXY_PASSWORD_FAILED', `the DSH credential store did not save the password: ${String(error?.message ?? error).replaceAll(value, '••••')}`)
    }
    this.passwordChanged()
    return await this.passwordInfo()
  }

  async clearPassword() {
    const store = this.credentials()
    if (store === undefined || typeof store.unset !== 'function') throw fail('PROXY_PASSWORD_UNAVAILABLE', 'DSH has no credential store here')
    try {
      await store.unset(PROXY_PASSWORD_REF)
    } catch (error) {
      throw fail('PROXY_PASSWORD_FAILED', `the DSH credential store did not clear the password: ${error?.message ?? error}`)
    }
    this.passwordChanged()
    return await this.passwordInfo()
  }

  /** The stored password changed (here or in the store itself): connections must sign in again. */
  passwordChanged() {
    this.secretVersion += 1
    this.stopRelay(SETTINGS_RELAY)
    this.onChange()
  }

  /**
   * After a settings edit: stop the relay of the settings when they no longer need it or it serves
   * another proxy or login, so no connection keeps going through the old one. The agent's choices
   * keep theirs.
   */
  sync() {
    const relay = this.relays.get(SETTINGS_RELAY)
    if (relay === undefined) return
    let server
    try {
      server = serverOf(this.config)
    } catch {
      server = undefined
    }
    if (server?.scheme !== 'socks5' || this.relayKey(server) !== relay.key) this.stopRelay(SETTINGS_RELAY)
  }

  relayKey(server) {
    return JSON.stringify([server.url, this.config.proxyUsername, this.secretVersion])
  }

  /**
   * The port of a relay, started for `key` unless it already runs for it.
   * @param {string} name - SETTINGS_RELAY or the relay of a choice.
   * @param {string} key - what the relay serves; another key replaces it.
   * @param {() => Promise<object>} upstream - the proxy and its login, read for every connection.
   * @param {(problem: string | undefined) => void} onProblem
   */
  async startRelay(name, key, upstream, onProblem) {
    const current = this.relays.get(name)
    if (current?.key === key) return await current.ready
    this.stopRelay(name)
    if (this.disposed) throw new Error('the plugin is stopping')
    const relay = this.createRelay({
      upstream,
      onProblem: (problem) => {
        if (this.relays.get(name)?.instance !== relay) return
        onProblem(problem)
      },
    })
    this.relayEpoch += 1
    const entry = { key, instance: relay, epoch: this.relayEpoch, ready: relay.listen() }
    this.relays.set(name, entry)
    try {
      return await entry.ready
    } catch (error) {
      // No window got a port of it, so the revision stays: a new one would make every window ask
      // again at once and fail again, without end.
      if (this.relays.get(name) === entry) {
        this.relays.delete(name)
        try {
          relay.close()
        } catch {
          // Nothing listens.
        }
      }
      throw error
    }
  }

  /** Close a relay and every connection through it; the caller tells the windows. */
  closeRelay(name) {
    const relay = this.relays.get(name)
    if (relay === undefined) return false
    this.relays.delete(name)
    this.relayStops += 1
    if (name === SETTINGS_RELAY) this.problem = undefined
    try {
      relay.instance.close()
    } catch {
      // A relay that failed to start has nothing to close.
    }
    return true
  }

  /** Close a relay and every connection through it; windows learn of it by a new revision. */
  stopRelay(name) {
    if (this.closeRelay(name) && !this.disposed) this.onChange()
  }

  dispose() {
    this.disposed = true
    for (const name of [...this.relays.keys()]) this.closeRelay(name)
    this.choices.clear()
  }
}
