/**
 * Host half of the command bridge: per-window queues, long-poll delivery, result matching and the
 * per-chat rate budget. Pure state with injected time, so every rule is unit-tested without a server.
 *
 * Safety properties:
 * - command ids are random UUIDs, and a result is accepted only from the window (clientId) and
 *   page generation (epoch) the command was delivered to;
 * - a command is delivered at most once; a window that reloads loses its in-flight commands
 *   instead of executing them twice;
 * - a cancelled tool call removes a queued command and tells the window to stop a delivered one.
 *
 * The bridge also remembers which browser chats each agent turn drove, so a window can keep a
 * tab locked for the whole turn and release it when the turn ends.
 */
import { randomUUID } from 'node:crypto'
import { AGENT_PROXY_PROTOCOL, BLOB_TTL_MS, CLIENT_IDLE_MS, CLIENT_STALE_MS, MAX_QUEUE, MAX_TURNS, PROTOCOL_VERSION, PROXY_PROTOCOL, TURN_TTL_MS } from './constants.js'
import { abortError, fail } from './errors.js'

const CLIENT_ID = /^[A-Za-z0-9_-]{8,128}$/
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,47}$/
const MAX_SESSIONS = 256

/**
 * @typedef {object} Client
 * @property {string} clientId
 * @property {number} epoch
 * @property {string} version
 * @property {number} protocol - the protocol the window speaks, 0 when it did not say.
 * @property {Set<string>} sessions - chats that have browser tabs in this window.
 * @property {string | undefined} mounted - chat shown in the foreground.
 * @property {boolean} visible
 * @property {boolean} focused
 * @property {'en'|'ru'} locale - language of the window's interface.
 * @property {number} lastSeen
 * @property {object[]} queue - commands not yet delivered.
 * @property {Set<string>} inflight - delivered command ids.
 * @property {object[]} controls - cancel notices for delivered commands, turn-end notices and settings pushes.
 * @property {Set<() => void>} wakers - pending polls.
 */

/**
 * @typedef {object} Turn
 * @property {number} at - when the turn last sent a command.
 * @property {Map<string, Set<string>>} targets - window clientId → browser chats the turn drove there.
 */

export class BridgeCore {
  /**
   * @param {object} options
   * @param {{commandTimeoutMs: number, pollWaitMs: number, commandsPerMinute: number, allowedHosts: readonly string[], blockedHosts: readonly string[]}} options.config
   * @param {() => object} [options.settings] - client settings sent with every hello and poll.
   * @param {() => number} [options.now]
   */
  constructor({ config, settings = () => ({}), now = Date.now }) {
    this.config = config
    this.settings = settings
    this.now = now
    /** @type {Map<string, Client>} */
    this.clients = new Map()
    /** @type {Map<string, object>} */
    this.waiters = new Map()
    /** @type {Map<string, object>} */
    this.blobs = new Map()
    /** @type {Map<string, {tokens: number, at: number}>} */
    this.budgets = new Map()
    /** @type {Map<string, Turn>} agent session → its running turn */
    this.turns = new Map()
    /** Changes when the plugin restarts, so a window knows the turns it was shown are forgotten. */
    this.instance = randomUUID()
    /** Whether turn ends are reported (set once the host events are subscribed). */
    this.turnEvents = false
    this.disposed = false
  }

  /**
   * Register a window or start a new page generation for it.
   * @param {object} payload - `{clientId, version, protocol, sessions, mounted, visible, focused}`.
   * @returns {{epoch: number, protocol: number, settings: object, instance: string, turnEvents: boolean}}
   */
  hello(payload = {}) {
    if (this.disposed) throw fail('UNAVAILABLE', 'the browser plugin is unloading')
    const clientId = typeof payload.clientId === 'string' ? payload.clientId : ''
    if (!CLIENT_ID.test(clientId)) throw fail('BAD_REQUEST', 'clientId must be 8-128 URL-safe characters')
    const existing = this.clients.get(clientId)
    const client = existing ?? {
      clientId,
      epoch: 0,
      version: '',
      protocol: 0,
      sessions: new Set(),
      mounted: undefined,
      visible: false,
      focused: false,
      locale: 'en',
      lastSeen: 0,
      queue: [],
      inflight: new Set(),
      controls: [],
      wakers: new Set(),
    }
    // Invalidate pending polls before waking them. Otherwise they see their own
    // epoch, find an empty queue and wait for a timeout or the next command.
    client.epoch += 1
    if (existing !== undefined) this.restart(existing)
    client.version = typeof payload.version === 'string' ? payload.version.slice(0, 40) : ''
    client.protocol = Number.isInteger(payload.protocol) ? payload.protocol : 0
    this.presence(client, payload)
    this.clients.set(clientId, client)
    this.sweep()
    return { epoch: client.epoch, protocol: PROTOCOL_VERSION, settings: this.settings(), instance: this.instance, turnEvents: this.turnEvents }
  }

  /**
   * Long-poll for the next command or control notice.
   * @param {object} payload - `{clientId, epoch, waitMs, ...presence}`.
   * @param {AbortSignal} [signal] - the HTTP request's signal.
   * @returns {Promise<object>} `{kind: 'command'|'control'|'idle'|'reset', ...}`.
   */
  async poll(payload = {}, signal) {
    const client = this.clients.get(typeof payload.clientId === 'string' ? payload.clientId : '')
    if (this.disposed || client === undefined || client.epoch !== Number(payload.epoch)) return { kind: 'reset' }
    this.presence(client, payload)
    const requested = Number(payload.waitMs)
    const waitMs = Number.isFinite(requested) && requested >= 0 ? Math.min(requested, this.config.pollWaitMs) : this.config.pollWaitMs
    const immediate = this.deliver(client)
    if (immediate !== undefined) return immediate
    if (waitMs === 0) return this.idle()
    return await new Promise((resolve) => {
      let settled = false
      const finish = (message) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        client.wakers.delete(wake)
        signal?.removeEventListener('abort', onAbort)
        resolve(message)
      }
      const wake = () => {
        if (this.disposed || this.clients.get(client.clientId) !== client || client.epoch !== Number(payload.epoch)) {
          finish({ kind: 'reset' })
          return
        }
        const message = this.deliver(client)
        if (message !== undefined) finish(message)
      }
      const onAbort = () => finish(this.idle())
      const timer = setTimeout(() => finish(this.idle()), waitMs)
      client.wakers.add(wake)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Queue one command for the window that shows the chat and wait for its result.
   * @param {object} request
   * @param {string} request.op - client command name.
   * @param {object} request.args - validated arguments.
   * @param {readonly string[]} request.sessionIds - calling chat first, then its ancestors.
   * @param {object} [request.guard] - risky-action guard evaluated by the client.
   * @param {number} [request.timeoutMs] - overrides the configured deadline.
   * @param {boolean} [request.charge] - false for an approved re-send of an already charged command.
   * @param {string} [request.clientId] - pin the command to a window chosen earlier with `pick`.
   * @param {AbortSignal} [signal] - the tool call's signal.
   * @returns {Promise<unknown>} the client's value.
   */
  enqueue(request, signal) {
    if (this.disposed) return Promise.reject(fail('UNAVAILABLE', 'the browser plugin is unloading'))
    if (signal?.aborted) return Promise.reject(abortError(signal.reason))
    const sessionIds = (request.sessionIds ?? []).filter(id => typeof id === 'string' && id !== '')
    try {
      if (request.charge !== false) this.charge(sessionIds[0] ?? 'anonymous')
    } catch (error) {
      return Promise.reject(error)
    }
    const pinned = request.clientId === undefined ? undefined : this.clients.get(request.clientId)
    if (request.clientId !== undefined && (pinned === undefined || this.now() - pinned.lastSeen > CLIENT_STALE_MS)) {
      return Promise.reject(fail('NO_CLIENT', 'the DSH window that was preparing this command disconnected; retry'))
    }
    const target = pinned !== undefined ? { client: pinned, sessionId: sessionIds[0] } : this.pick(sessionIds)
    if (target === undefined) {
      return Promise.reject(fail('NO_CLIENT', 'DSH Desktop is not connected to the browser plugin: open DSH Desktop (the browser tab works only in the desktop app) and keep this chat on screen'))
    }
    const { client, sessionId } = target
    if ((this.config.proxyMode === 'direct' || this.config.proxyMode === 'server') && client.protocol < PROXY_PROTOCOL) {
      return Promise.reject(fail('CLIENT_OUTDATED', 'the DSH window runs an older version of the browser plugin, which would load pages past the proxy of the settings; restart DSH so that both halves match'))
    }
    if (client.protocol < AGENT_PROXY_PROTOCOL && (request.op === 'proxy' || Number(this.settings().proxyChoices) > 0)) {
      return Promise.reject(fail('CLIENT_OUTDATED', 'the DSH window runs an older version of the browser plugin, which cannot put the proxy chosen with browser_proxy on its tabs; restart DSH so that both halves match'))
    }
    if (client.queue.length >= MAX_QUEUE) return Promise.reject(fail('BUSY', 'the browser command queue is full; wait for the current actions to finish'))
    this.noteTurn(sessionIds[0], client.clientId, sessionId)
    const timeoutMs = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? request.timeoutMs : this.config.commandTimeoutMs
    const command = {
      id: randomUUID(),
      op: request.op,
      sessionId,
      args: request.args ?? {},
      timeoutMs,
      policy: { allowedHosts: [...this.config.allowedHosts], blockedHosts: [...this.config.blockedHosts] },
      ...(request.guard === undefined ? {} : { guard: request.guard }),
    }
    return new Promise((resolve, reject) => {
      const waiter = { id: command.id, op: command.op, clientId: client.clientId, epoch: client.epoch, resolve, reject, timer: undefined, signal, onAbort: undefined }
      this.waiters.set(command.id, waiter)
      waiter.timer = setTimeout(() => {
        this.finish(command.id, fail('TIMEOUT', `${request.op} did not finish within ${Math.round(timeoutMs / 1000)} s; the page may be busy or the DSH window hidden`), true)
      }, timeoutMs)
      if (signal !== undefined) {
        waiter.onAbort = () => this.finish(command.id, abortError(signal.reason), true)
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      client.queue.push(command)
      this.wake(client)
    })
  }

  /**
   * Accept one result from the window the command was delivered to.
   * @param {object} payload - `{clientId, epoch, id, ok, value?, error?}`.
   * @returns {{accepted: boolean, reason?: string}}
   */
  result(payload = {}) {
    const id = typeof payload.id === 'string' ? payload.id : ''
    const waiter = this.waiters.get(id)
    if (waiter === undefined) return { accepted: false, reason: 'unknown-or-settled' }
    if (payload.clientId !== waiter.clientId || Number(payload.epoch) !== waiter.epoch) {
      return { accepted: false, reason: 'foreign-client' }
    }
    const client = this.clients.get(waiter.clientId)
    if (client === undefined || !client.inflight.has(id)) return { accepted: false, reason: 'not-delivered' }
    if (payload.ok === true) {
      this.finish(id, undefined, false, payload.value)
    } else {
      const error = payload.error !== null && typeof payload.error === 'object' ? payload.error : {}
      const code = typeof error.code === 'string' && ERROR_CODE.test(error.code) ? error.code : 'CLIENT_ERROR'
      const message = typeof error.message === 'string' && error.message !== '' ? error.message.slice(0, 4000) : 'the browser reported a failure'
      const traceShot = typeof error.traceShot === 'string' && error.traceShot.length <= 4_000_000 ? error.traceShot : undefined
      this.finish(id, fail(code, message, traceShot === undefined ? undefined : { traceShot }))
    }
    return { accepted: true }
  }

  /**
   * Store bytes for one client fetch.
   * @param {{clientId: string, name: string, mime: string, bytes: Uint8Array}} input
   * @returns {string} one-time token.
   */
  putBlob(input) {
    const token = randomUUID()
    this.blobs.set(token, { ...input, at: this.now() })
    return token
  }

  /**
   * Consume one upload token; only the window it was issued for may read it.
   * @param {string} token
   * @param {string} clientId
   * @returns {{name: string, mime: string, bytes: Uint8Array} | undefined}
   */
  takeBlob(token, clientId) {
    const blob = this.blobs.get(token)
    if (blob === undefined || blob.clientId !== clientId) return undefined
    this.blobs.delete(token)
    if (this.now() - blob.at > BLOB_TTL_MS) return undefined
    return blob
  }

  /**
   * Choose the window for a command: the freshest one that has tabs of the chat, then the one
   * showing it, trying the calling chat before its ancestors. A chat no window knows goes to the
   * freshest window, which explains why it cannot serve it.
   * @param {readonly string[]} sessionIds
   * @returns {{client: Client, sessionId: string | undefined} | undefined}
   */
  pick(sessionIds) {
    const now = this.now()
    const live = [...this.clients.values()].filter(client => now - client.lastSeen <= CLIENT_STALE_MS)
    if (live.length === 0) return undefined
    const freshest = list => list.reduce((best, client) => (best === undefined || client.lastSeen > best.lastSeen ? client : best), undefined)
    for (const sessionId of sessionIds) {
      const owner = freshest(live.filter(client => client.sessions.has(sessionId)))
      if (owner !== undefined) return { client: owner, sessionId }
    }
    for (const sessionId of sessionIds) {
      const shown = freshest(live.filter(client => client.mounted === sessionId))
      if (shown !== undefined) return { client: shown, sessionId }
    }
    return { client: freshest(live), sessionId: sessionIds[0] }
  }

  /** @returns {object} diagnostic snapshot without secrets. */
  stats() {
    const now = this.now()
    return {
      clients: [...this.clients.values()].map(client => ({
        version: client.version,
        sessions: client.sessions.size,
        mounted: client.mounted !== undefined,
        visible: client.visible,
        focused: client.focused,
        idleMs: now - client.lastSeen,
        queued: client.queue.length,
        inflight: client.inflight.size,
      })),
      waiting: this.waiters.size,
      blobs: this.blobs.size,
      turns: this.turns.size,
    }
  }

  /**
   * Whether some live window has browser tabs for the chat or shows it.
   * @param {readonly string[]} sessionIds
   */
  connectedFor(sessionIds) {
    const now = this.now()
    return [...this.clients.values()].some(client => now - client.lastSeen <= CLIENT_STALE_MS
      && sessionIds.some(id => client.sessions.has(id) || client.mounted === id))
  }

  /**
   * A turn of an agent session ended (or the session went away): tell every window the turn drove
   * a browser chat in to release it, unless another running turn still drives the same chat there.
   * @param {string} agentSessionId
   */
  endTurn(agentSessionId) {
    const turn = this.turns.get(agentSessionId)
    if (turn === undefined) return
    this.turns.delete(agentSessionId)
    for (const [clientId, chats] of turn.targets) {
      const client = this.clients.get(clientId)
      if (client === undefined) continue
      let released = 0
      for (const chat of chats) {
        if (this.drivenByOtherTurn(clientId, chat)) continue
        client.controls.push({ type: 'turn-end', sessionId: chat })
        released += 1
      }
      if (released > 0) this.wake(client)
    }
  }

  /** Hand every window the current settings now instead of with its next poll answer. */
  pushSettings() {
    for (const client of this.clients.values()) {
      if (!client.controls.some(control => control.type === 'settings')) client.controls.push({ type: 'settings' })
      this.wake(client)
    }
  }

  /** Reject everything and release pending polls. */
  dispose() {
    this.disposed = true
    for (const id of [...this.waiters.keys()]) this.finish(id, fail('UNAVAILABLE', 'the browser plugin was unloaded'))
    for (const client of this.clients.values()) this.wake(client)
    this.clients.clear()
    this.blobs.clear()
    this.budgets.clear()
    this.turns.clear()
  }

  /** Token bucket per chat so one runaway turn cannot drive hundreds of actions. */
  charge(key) {
    const now = this.now()
    const capacity = Math.max(1, this.config.commandsPerMinute)
    let budget = this.budgets.get(key)
    if (budget === undefined) {
      budget = { tokens: capacity, at: now }
      this.budgets.set(key, budget)
    }
    budget.tokens = Math.min(capacity, budget.tokens + ((now - budget.at) / 60_000) * capacity)
    budget.at = now
    if (budget.tokens < 1) {
      const waitS = Math.ceil(((1 - budget.tokens) * 60) / capacity)
      throw fail('RATE_LIMITED', `the browser command budget (${capacity}/min) is exhausted; wait about ${waitS} s`)
    }
    budget.tokens -= 1
  }

  /** Drop idle windows, expired tokens and old budgets. */
  sweep() {
    const now = this.now()
    for (const [clientId, client] of this.clients) {
      if (client.queue.length === 0 && client.inflight.size === 0 && now - client.lastSeen > CLIENT_IDLE_MS) {
        this.clients.delete(clientId)
      }
    }
    for (const [token, blob] of this.blobs) {
      if (now - blob.at > BLOB_TTL_MS) this.blobs.delete(token)
    }
    for (const [key, budget] of this.budgets) {
      if (now - budget.at > 10 * 60_000) this.budgets.delete(key)
    }
    for (const [id, turn] of [...this.turns]) {
      if (now - turn.at > TURN_TTL_MS) this.endTurn(id)
    }
  }

  /**
   * Remember that a turn of `agentSessionId` drives browser chat `chat` in window `clientId`.
   * @private
   */
  noteTurn(agentSessionId, clientId, chat) {
    if (typeof agentSessionId !== 'string' || typeof chat !== 'string' || chat === '') return
    let turn = this.turns.get(agentSessionId)
    if (turn === undefined) {
      if (this.turns.size >= MAX_TURNS) {
        let oldest
        for (const [id, candidate] of this.turns) if (oldest === undefined || candidate.at < this.turns.get(oldest).at) oldest = id
        if (oldest !== undefined) this.endTurn(oldest)
      }
      turn = { at: 0, targets: new Map() }
      this.turns.set(agentSessionId, turn)
    }
    turn.at = this.now()
    let chats = turn.targets.get(clientId)
    if (chats === undefined) {
      chats = new Set()
      turn.targets.set(clientId, chats)
    }
    chats.add(chat)
  }

  /** @private */
  drivenByOtherTurn(clientId, chat) {
    for (const turn of this.turns.values()) {
      if (turn.targets.get(clientId)?.has(chat)) return true
    }
    return false
  }

  /** @private */
  presence(client, payload) {
    if (Array.isArray(payload.sessions)) {
      client.sessions = new Set(payload.sessions.filter(id => typeof id === 'string' && id !== '' && id.length <= 256).slice(0, MAX_SESSIONS))
    }
    if (typeof payload.mounted === 'string' && payload.mounted !== '' && payload.mounted.length <= 256) client.mounted = payload.mounted
    else if (payload.mounted === null || payload.mounted === '') client.mounted = undefined
    if (typeof payload.visible === 'boolean') client.visible = payload.visible
    if (typeof payload.focused === 'boolean') client.focused = payload.focused
    if (payload.locale === 'en' || payload.locale === 'ru') client.locale = payload.locale
    client.lastSeen = this.now()
  }

  /** @private */
  deliver(client) {
    if (client.controls.length > 0) {
      return { kind: 'control', controls: client.controls.splice(0), settings: this.settings() }
    }
    const command = client.queue.shift()
    if (command === undefined) return undefined
    client.inflight.add(command.id)
    client.lastSeen = this.now()
    return { kind: 'command', command, settings: this.settings() }
  }

  /** @private */
  idle() {
    return { kind: 'idle', settings: this.settings() }
  }

  /** @private */
  wake(client) {
    for (const wake of [...client.wakers]) wake()
  }

  /** A page reload ends every command delivered to the old page. @private */
  restart(client) {
    for (const id of [...client.inflight]) {
      this.finish(id, fail('CLIENT_RESTARTED', 'the DSH window reloaded while the command was running; check the page state and retry'))
    }
    for (const command of client.queue.splice(0)) {
      this.finish(command.id, fail('CLIENT_RESTARTED', 'the DSH window reloaded before the command started; retry'))
    }
    client.controls.length = 0
    this.wake(client)
  }

  /**
   * Settle one waiter exactly once.
   * @private
   * @param {string} id
   * @param {Error | undefined} error
   * @param {boolean} [cancelDelivered] - tell the window to stop a command it already received.
   * @param {unknown} [value]
   */
  finish(id, error, cancelDelivered = false, value = undefined) {
    const waiter = this.waiters.get(id)
    if (waiter === undefined) return
    this.waiters.delete(id)
    clearTimeout(waiter.timer)
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) waiter.signal.removeEventListener('abort', waiter.onAbort)
    const client = this.clients.get(waiter.clientId)
    if (client !== undefined) {
      const queued = client.queue.findIndex(command => command.id === id)
      if (queued >= 0) client.queue.splice(queued, 1)
      if (client.inflight.delete(id) && cancelDelivered && client.epoch === waiter.epoch) {
        client.controls.push({ type: 'cancel', id })
        this.wake(client)
      }
    }
    if (error === undefined) waiter.resolve(value)
    else waiter.reject(error)
  }
}
