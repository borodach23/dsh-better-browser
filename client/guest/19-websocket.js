  /* ---------------- WebSocket ---------------- */

  const SOCKET_LIMIT = 50
  const SOCKET_MESSAGES = 300
  const SOCKET_TEXT = 4000
  const SOCKET_STATES = ['connecting', 'open', 'closing', 'closed']
  /** What the agent can do to each logged socket, by id. */
  const socketControls = new Map()
  const watchedSockets = new WeakMap()
  const mockedSockets = new WeakSet()
  /** The socket a message from the agent is being delivered on, so its log entry is marked. */
  let pushingOn = null

  function utf8Length(text) {
    let length = 0
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (code < 0x80) length += 1
      else if (code < 0x800) length += 2
      else if (code >= 0xd800 && code <= 0xdbff) {
        length += 4
        i += 1
      } else length += 3
    }
    return length
  }

  /** The URL a WebSocket connects to, resolved the way the browser does (http → ws). */
  function socketUrl(url) {
    try {
      const parsed = new URL(String(url), location.href)
      if (parsed.protocol === 'http:') parsed.protocol = 'ws:'
      else if (parsed.protocol === 'https:') parsed.protocol = 'wss:'
      return parsed.href
    } catch (_) {
      return String(url)
    }
  }

  function socketOrigin(url) {
    try { return new URL(url).origin } catch (_) { return '' }
  }

  function socketRecord(url, protocols, extra) {
    state.socketSeq += 1
    const wanted = protocols === undefined ? [] : (Array.isArray(protocols) ? protocols : [protocols]).map(String)
    const record = { id: `w${state.socketSeq}`, url: clip(url, 2000), start: performance.now(), state: 'connecting', sent: 0, received: 0, dropped: 0, messages: [], ...(wanted.length ? { protocols: wanted.slice(0, 10).map(item => clip(item, 100)) } : {}), ...extra }
    state.sockets.push(record)
    if (state.sockets.length > SOCKET_LIMIT) {
      const at = state.sockets.findIndex(item => item.state === 'closed')
      const gone = state.sockets.splice(at >= 0 ? at : 0, 1)[0]
      socketControls.delete(gone.id)
    }
    state.lastActivity = Date.now()
    return record
  }

  /** One message in a socket's log: its size, and its text while bodies are captured (secrets taken out). */
  function socketLog(record, dir, data, agent) {
    if (dir === 'sent') record.sent += 1
    else record.received += 1
    const message = { dir, at: performance.now() }
    if (typeof data === 'string') {
      message.size = utf8Length(data)
      if (state.netBodies) message.text = clip(maskText(data), SOCKET_TEXT)
    } else {
      message.binary = true
      message.size = typeof Blob === 'function' && data instanceof Blob ? data.size : data && typeof data.byteLength === 'number' ? data.byteLength : 0
    }
    if (agent) message.agent = true
    record.messages.push(message)
    if (record.messages.length > SOCKET_MESSAGES) {
      record.messages.shift()
      record.dropped += 1
    }
    state.lastActivity = Date.now()
  }

  function socketClosed(record, code, reason, wasClean) {
    record.state = 'closed'
    record.closed = { code, reason: clip(String(reason || ''), 200), wasClean: wasClean === true }
    record.durationMs = performance.now() - record.start
    state.lastActivity = Date.now()
  }

  const notOpen = record => coded('INVALID_ARGS', `socket ${record.id} is ${record.state}, so it takes no messages; list the sockets with action "list"`)

  /** Log a real socket of the page from now on; `late` for one that was open before the runtime came. */
  function watchSocket(socket, url, protocols, late) {
    if (watchedSockets.has(socket)) return watchedSockets.get(socket)
    const record = socketRecord(url, protocols, late ? { late: true } : {})
    watchedSockets.set(socket, record)
    if (late) record.state = SOCKET_STATES[socket.readyState] || 'open'
    socket.addEventListener('open', () => {
      record.state = 'open'
      record.openMs = performance.now() - record.start
      if (socket.protocol) record.protocol = clip(socket.protocol, 100)
    })
    socket.addEventListener('message', event => socketLog(record, 'received', event.data, pushingOn === socket))
    socket.addEventListener('error', () => { record.error = record.state === 'connecting' ? 'the connection failed' : 'the connection broke' })
    socket.addEventListener('close', event => socketClosed(record, event.code, event.reason, event.wasClean))
    socketControls.set(record.id, {
      push(data) {
        if (socket.readyState !== 1) throw notOpen(record)
        pushingOn = socket
        try { socket.dispatchEvent(new MessageEvent('message', { data, origin: socketOrigin(url) })) } finally { pushingOn = null }
      },
      close(code, reason) {
        if (socket.readyState >= 2) throw notOpen(record)
        if (code !== 1000 && (code < 3000 || code > 4999)) throw coded('INVALID_ARGS', 'a real socket closes only with code 1000 or 3000–4999; a mocked one takes any code')
        record.state = 'closing'
        socket.close(code, reason)
      },
    })
    return record
  }

  /** The rule that answers this connection (its hit is counted), or undefined when it goes to the server. */
  function takeSocketMock(url) {
    for (const rule of state.socketMocks) {
      if (rule.left <= 0 || !rule.test(url)) continue
      rule.left -= 1
      report('mock', { id: rule.id })
      return rule
    }
    return undefined
  }

  /**
   * A socket a browser_mock rule answers as the server would: it opens, greets, replies to what the
   * page sends and closes on its own; nothing leaves the page. It is a WebSocket to the page's code.
   */
  function mockSocket(proto, url, protocols, rule) {
    const spec = rule.socket || {}
    const face = new EventTarget()
    Object.setPrototypeOf(face, proto)
    mockedSockets.add(face)
    const record = socketRecord(url, protocols, { mocked: rule.id })
    const wanted = record.protocols || []
    const protocol = typeof spec.protocol === 'string' && wanted.includes(spec.protocol) ? spec.protocol : (wanted[0] || '')
    const origin = socketOrigin(url)
    const handlers = {}
    const timers = new Set()
    let readyState = 0
    let binaryType = 'blob'
    const later = (fn, ms) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        fn()
      }, Math.max(0, Number(ms) || 0))
      timers.add(timer)
    }
    const define = (name, descriptor) => Object.defineProperty(face, name, { configurable: true, enumerable: true, ...descriptor })
    define('url', { get: () => url })
    define('readyState', { get: () => readyState })
    define('protocol', { get: () => (readyState === 0 ? '' : protocol) })
    define('extensions', { get: () => '' })
    define('bufferedAmount', { get: () => 0 })
    define('binaryType', { get: () => binaryType, set: (value) => { if (value === 'blob' || value === 'arraybuffer') binaryType = value } })
    for (const type of ['open', 'message', 'error', 'close']) {
      let listening = false
      define(`on${type}`, {
        get: () => handlers[type] || null,
        set: (value) => {
          handlers[type] = typeof value === 'function' ? value : null
          if (listening || !handlers[type]) return
          listening = true
          face.addEventListener(type, (event) => {
            const handler = handlers[type]
            if (handler) handler.call(face, event)
          })
        },
      })
    }
    const finish = (code, reason, wasClean) => {
      if (readyState === 3) return
      readyState = 3
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      socketClosed(record, code, reason, wasClean)
      face.dispatchEvent(new CloseEvent('close', { code, reason, wasClean }))
    }
    const broken = () => {
      readyState = 2
      record.state = 'closing'
      face.dispatchEvent(new Event('error'))
      finish(1006, '', false)
    }
    const deliver = (data, agent) => {
      if (readyState !== 1) return false
      socketLog(record, 'received', data, agent)
      face.dispatchEvent(new MessageEvent('message', { data, origin }))
      return true
    }
    const answer = (data) => {
      if (spec.echo) later(() => deliver(data), 0)
      const text = typeof data === 'string' ? data : undefined
      for (const reply of Array.isArray(spec.replies) ? spec.replies : []) {
        const match = String(reply.match || '')
        if (text === undefined ? match !== '' : !text.includes(match)) continue
        const sends = (Array.isArray(reply.send) ? reply.send : [reply.send]).map(item => String(item ?? ''))
        later(() => { for (const item of sends) deliver(item) }, reply.delayMs)
      }
    }
    define('send', {
      writable: true,
      value: function send(data) {
        if (arguments.length === 0) throw new TypeError('Failed to execute \'send\' on \'WebSocket\': 1 argument required, but only 0 present.')
        if (readyState === 0) throw new DOMException('Failed to execute \'send\' on \'WebSocket\': Still in CONNECTING state.', 'InvalidStateError')
        if (readyState !== 1) return
        const binary = (typeof Blob === 'function' && data instanceof Blob) || data instanceof ArrayBuffer || ArrayBuffer.isView(data)
        const payload = binary ? data : String(data)
        socketLog(record, 'sent', payload)
        answer(payload)
      },
    })
    define('close', {
      writable: true,
      value: function close(code, reason) {
        const number = code === undefined ? undefined : Number(code) & 0xffff
        if (number !== undefined && number !== 1000 && !(number >= 3000 && number <= 4999)) throw new DOMException(`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${number} is neither.`, 'InvalidAccessError')
        const why = reason === undefined ? '' : String(reason)
        if (utf8Length(why) > 123) throw new DOMException('Failed to execute \'close\' on \'WebSocket\': The close reason must not be greater than 123 UTF-8 bytes.', 'SyntaxError')
        if (readyState >= 2) return
        if (readyState === 0) {
          readyState = 2
          later(broken, 0)
          return
        }
        readyState = 2
        record.state = 'closing'
        later(() => finish(number === undefined ? 1005 : number, why, true), 0)
      },
    })
    later(() => {
      if (readyState !== 0) return
      if (spec.refuse) {
        record.error = 'refused by browser_mock'
        broken()
        return
      }
      readyState = 1
      record.state = 'open'
      record.openMs = performance.now() - record.start
      if (protocol) record.protocol = protocol
      face.dispatchEvent(new Event('open'))
      for (const text of Array.isArray(spec.greeting) ? spec.greeting : []) deliver(String(text))
      if (Number.isInteger(spec.closeAfterMs)) {
        const code = spec.closeCode || 1000
        later(() => finish(code, '', code !== 1006), spec.closeAfterMs)
      }
    }, rule.delayMs)
    socketControls.set(record.id, {
      mocked: true,
      push(data) {
        if (!deliver(data, true)) throw notOpen(record)
      },
      close(code, reason) {
        if (readyState >= 2) throw notOpen(record)
        if (readyState === 0) {
          broken()
          return
        }
        readyState = 2
        record.state = 'closing'
        later(() => finish(code, reason, code !== 1006), 0)
      },
    })
    return face
  }

  /**
   * Wrap WebSocket: every socket the page opens from now on is logged, and the ones a browser_mock
   * rule matches are answered in the page instead. Sockets opened before are logged from their next
   * send; with the patch's early script none are: it held them, and they connect through this wrapper.
   */
  function installSockets() {
    let early
    try {
      early = window.__dshEarlySockets ? window.__dshEarlySockets.take() : undefined
    } catch (_) {
      early = undefined
    }
    const NativeWebSocket = early && typeof early.Native === 'function' ? early.Native : window.WebSocket
    if (typeof NativeWebSocket !== 'function' || !NativeWebSocket.prototype) {
      if (early) early.handOver()
      return
    }
    const proto = NativeWebSocket.prototype
    const nativeSend = proto.send
    proto.send = function send(data) {
      try {
        if (!mockedSockets.has(this) && this instanceof NativeWebSocket) {
          const record = watchedSockets.get(this) || watchSocket(this, this.url, undefined, true)
          if (this.readyState === 1) socketLog(record, 'sent', data)
        }
      } catch (_) { /* not a socket: the browser's send throws */ }
      return nativeSend.apply(this, arguments)
    }
    function WebSocket(url, protocols) {
      if (!new.target) throw new TypeError('Failed to construct \'WebSocket\': Please use the \'new\' operator, this DOM object constructor cannot be called as a function.')
      const href = socketUrl(url)
      const rule = state.socketMocks.length && /^wss?:/.test(href) ? takeSocketMock(href) : undefined
      const target = new.target === WebSocket ? proto : new.target.prototype
      if (rule) return mockSocket(target, href, protocols, rule)
      const socket = Reflect.construct(NativeWebSocket, arguments.length > 1 ? [url, protocols] : [url], new.target === WebSocket ? NativeWebSocket : new.target)
      watchSocket(socket, socket.url, protocols, false)
      return socket
    }
    WebSocket.prototype = proto
    for (const name of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Object.defineProperty(WebSocket, name, { value: NativeWebSocket[name], enumerable: true })
    Object.setPrototypeOf(WebSocket, Object.getPrototypeOf(NativeWebSocket))
    try {
      Object.defineProperty(window, 'WebSocket', { value: WebSocket, writable: true, configurable: true, enumerable: false })
    } catch (_) {
      window.WebSocket = WebSocket
    }
    if (early) early.handOver(WebSocket)
  }

  function socketView(record, limit, search) {
    let messages = record.messages
    if (search) messages = messages.filter(message => typeof message.text === 'string' && message.text.includes(search))
    const view = { ...record, start: undefined, durationMs: record.state === 'closed' ? record.durationMs : performance.now() - record.start, matched: messages.length }
    view.messages = messages.slice(-limit).map(message => ({ ...message, at: Math.round(message.at - record.start) }))
    return view
  }

  /** The logged socket with this id, or the only open one when no id is given. */
  function pickSocket(id, open) {
    if (id) {
      const record = state.sockets.find(item => item.id === id)
      if (!record) throw coded('NOT_FOUND', `the page has no socket ${id}${state.sockets.length ? ` (it has ${state.sockets.map(item => item.id).join(', ')})` : ''}`)
      return record
    }
    const candidates = open ? state.sockets.filter(item => item.state === 'open') : state.sockets
    if (candidates.length === 1) return candidates[0]
    if (candidates.length === 0) throw coded('NOT_FOUND', open ? 'the page has no open socket' : 'the page has opened no socket since the runtime came')
    throw coded('INVALID_ARGS', `say which socket: ${candidates.map(item => `${item.id} ${clip(item.url, 80)}`).join(', ')}`)
  }

  function sockets(options) {
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), SOCKET_MESSAGES)
    const search = typeof options.search === 'string' ? options.search : ''
    const list = options.id ? [pickSocket(options.id)] : state.sockets
    const result = { url: location.href, title: document.title, sockets: list.map(record => socketView(record, limit, search)), capture: state.netBodies ? 'bodies' : 'off' }
    if (options.clear) {
      for (const record of list) {
        record.messages = []
        record.dropped = 0
      }
      state.sockets = state.sockets.filter(record => record.state !== 'closed' || !list.includes(record))
    }
    return result
  }

  function socketPush(options) {
    const record = pickSocket(options.id, true)
    const control = socketControls.get(record.id)
    if (!control) throw notOpen(record)
    control.push(String(options.data ?? ''))
    return { id: record.id, mocked: control.mocked === true }
  }

  function socketClose(options) {
    const record = pickSocket(options.id, true)
    const control = socketControls.get(record.id)
    if (!control) throw notOpen(record)
    const code = Number.isInteger(options.code) ? options.code : 1000
    control.close(code, clip(String(options.reason || ''), 120))
    return { id: record.id, mocked: control.mocked === true }
  }
