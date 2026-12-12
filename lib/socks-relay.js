/**
 * A SOCKS5 relay for a SOCKS5 proxy that wants a login and password, which Chromium cannot send.
 * The browser tabs speak SOCKS5 without a login to the relay on 127.0.0.1, and the relay opens each
 * of their connections through the user's proxy with the login (RFC 1928 and RFC 1929). It takes
 * only CONNECT requests, passes host names on unresolved so the proxy resolves them, and reads
 * nothing of what goes through once a connection is open. It listens on loopback only, on a port
 * the system picks, so other programs of this computer can reach it, but no other machine can.
 */
import net from 'node:net'

/** A connection that has not finished both handshakes in this time is closed. */
const HANDSHAKE_MS = 30_000

/** Connections open at once; Chromium itself keeps at most 32 per proxy. */
const MAX_CONNECTIONS = 256

const VERSION = 5
const NO_LOGIN = 0x00
const LOGIN = 0x02
const NO_METHOD = 0xff
const CONNECT = 0x01

/** RFC 1928 reply codes the relay sends itself. */
const REPLY = Object.freeze({ failure: 0x01, commandUnsupported: 0x07, addressUnsupported: 0x08 })

/**
 * The length of a SOCKS5 address (type, address and port) at `offset`, undefined while the
 * buffer does not hold all of it, or null for an unknown address type.
 */
function addressLength(buffer, offset) {
  if (buffer.length <= offset) return undefined
  const type = buffer[offset]
  let length
  if (type === 0x01) length = 1 + 4 + 2
  else if (type === 0x04) length = 1 + 16 + 2
  else if (type === 0x03) {
    if (buffer.length <= offset + 1) return undefined
    if (buffer[offset + 1] === 0) return null
    length = 1 + 1 + buffer[offset + 1] + 2
  } else return null
  return buffer.length < offset + length ? undefined : length
}

/** A SOCKS5 reply carrying only a code and an empty IPv4 address. */
function replyOf(code) {
  return Buffer.from([VERSION, code, 0, 0x01, 0, 0, 0, 0, 0, 0])
}

export class SocksRelay {
  /**
   * @param {object} options
   * @param {() => Promise<{host: string, port: number, username: string, password: string | undefined}>} options.upstream -
   *   the proxy and its login, read again for every connection.
   * @param {(problem: string | undefined) => void} [options.onProblem] - why the proxy refused or failed; undefined after a connection that worked.
   * @param {number} [options.handshakeMs]
   * @param {number} [options.maxConnections]
   */
  constructor({ upstream, onProblem = () => {}, handshakeMs = HANDSHAKE_MS, maxConnections = MAX_CONNECTIONS }) {
    this.upstream = upstream
    this.onProblem = onProblem
    this.handshakeMs = handshakeMs
    this.maxConnections = maxConnections
    this.sockets = new Set()
    this.closed = false
    this.server = net.createServer(client => this.accept(client))
    this.server.on('error', () => {})
  }

  /** Start listening on 127.0.0.1; resolves to the port. */
  listen() {
    return new Promise((resolve, reject) => {
      const failed = (error) => reject(error)
      this.server.once('error', failed)
      this.server.listen({ host: '127.0.0.1', port: 0 }, () => {
        this.server.off('error', failed)
        resolve(this.port)
      })
    })
  }

  /** @returns {number} the port, 0 before listen. */
  get port() {
    const address = this.server.address()
    return address !== null && typeof address === 'object' ? address.port : 0
  }

  /** Stop listening and close every connection through the relay. */
  close() {
    if (this.closed) return
    this.closed = true
    this.server.close()
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
  }

  track(socket) {
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
    socket.on('error', () => {})
  }

  accept(client) {
    if (this.closed || this.sockets.size >= this.maxConnections) {
      client.destroy()
      return
    }
    this.track(client)
    client.setNoDelay(true)
    const timer = setTimeout(() => client.destroy(), this.handshakeMs)
    client.once('close', () => clearTimeout(timer))
    let buffer = Buffer.alloc(0)
    let greeted = false
    const onData = (chunk) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      if (!greeted) {
        if (buffer.length < 2) return
        if (buffer[0] !== VERSION) {
          client.destroy()
          return
        }
        if (buffer.length < 2 + buffer[1]) return
        const methods = buffer.subarray(2, 2 + buffer[1])
        buffer = buffer.subarray(2 + buffer[1])
        if (!methods.includes(NO_LOGIN)) {
          client.end(Buffer.from([VERSION, NO_METHOD]))
          return
        }
        client.write(Buffer.from([VERSION, NO_LOGIN]))
        greeted = true
      }
      if (buffer.length < 4) return
      if (buffer[0] !== VERSION) {
        client.destroy()
        return
      }
      const length = addressLength(buffer, 3)
      if (length === undefined) return
      client.off('data', onData)
      client.pause()
      if (length === null) {
        client.end(replyOf(REPLY.addressUnsupported))
        return
      }
      if (buffer[1] !== CONNECT) {
        client.end(replyOf(REPLY.commandUnsupported))
        return
      }
      const address = buffer.subarray(3, 3 + length)
      const early = buffer.subarray(3 + length)
      void this.open(client, address, early, timer)
    }
    client.on('data', onData)
  }

  /** Open the connection a tab asked for through the user's proxy, then join the two. */
  async open(client, address, early, timer) {
    let upstream
    try {
      upstream = await this.upstream()
    } catch (error) {
      this.problem(`the proxy login could not be read: ${error?.message ?? error}`)
      client.end(replyOf(REPLY.failure))
      return
    }
    if (client.destroyed || this.closed) return
    const username = Buffer.from(String(upstream?.username ?? ''), 'utf8')
    const password = Buffer.from(String(upstream?.password ?? ''), 'utf8')
    if (username.length === 0 || password.length === 0) {
      this.problem('the SOCKS5 proxy needs a login and a password, and one of them is not set')
      client.end(replyOf(REPLY.failure))
      return
    }
    if (username.length > 255 || password.length > 255) {
      this.problem('the login or the password is longer than 255 bytes, which SOCKS5 does not allow')
      client.end(replyOf(REPLY.failure))
      return
    }
    const where = `${upstream.host}:${upstream.port}`
    const socket = net.connect({ host: upstream.host.replace(/^\[(.*)\]$/, '$1'), port: upstream.port })
    this.track(socket)
    socket.setNoDelay(true)
    let settled = false
    const refuse = (problem, code = REPLY.failure) => {
      if (settled) return
      settled = true
      if (problem !== undefined) this.problem(problem)
      socket.destroy()
      if (!client.destroyed) client.end(replyOf(code))
    }
    client.once('close', () => { if (!settled) socket.destroy() })
    socket.once('error', error => refuse(`the SOCKS5 proxy ${where} cannot be reached (${error?.code ?? error?.message ?? error})`))
    socket.once('close', () => refuse(`the SOCKS5 proxy ${where} closed the connection during the handshake`))
    socket.once('connect', () => socket.write(Buffer.from([VERSION, 2, NO_LOGIN, LOGIN])))
    let buffer = Buffer.alloc(0)
    let stage = 'method'
    const onData = (chunk) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      if (stage === 'method') {
        if (buffer.length < 2) return
        if (buffer[0] !== VERSION) return refuse(`${where} is not a SOCKS5 proxy`)
        const method = buffer[1]
        buffer = buffer.subarray(2)
        if (method === LOGIN) {
          socket.write(Buffer.concat([Buffer.from([1, username.length]), username, Buffer.from([password.length]), password]))
          stage = 'login'
        } else if (method === NO_LOGIN) {
          socket.write(Buffer.concat([Buffer.from([VERSION, CONNECT, 0]), address]))
          stage = 'reply'
        } else return refuse(`the SOCKS5 proxy ${where} accepts no sign-in method the relay offers`)
      }
      if (stage === 'login') {
        if (buffer.length < 2) return
        if (buffer[1] !== 0) return refuse(`the SOCKS5 proxy ${where} refused the login and password`)
        buffer = buffer.subarray(2)
        socket.write(Buffer.concat([Buffer.from([VERSION, CONNECT, 0]), address]))
        stage = 'reply'
      }
      if (stage === 'reply') {
        if (buffer.length < 4) return
        const length = addressLength(buffer, 3)
        if (length === undefined) return
        if (buffer[0] !== VERSION || length === null) return refuse(`the SOCKS5 proxy ${where} sent a broken answer`)
        const reply = buffer.subarray(0, 3 + length)
        const rest = buffer.subarray(3 + length)
        socket.off('data', onData)
        this.problem(undefined)
        // A refused site (unreachable, refused, not allowed) is the site's failure, not the proxy's.
        if (reply[1] !== 0) return refuse(undefined, reply[1])
        settled = true
        clearTimeout(timer)
        client.write(reply)
        if (rest.length > 0) client.write(rest)
        if (early.length > 0) socket.write(early)
        client.on('close', () => socket.destroy())
        socket.on('close', () => client.destroy())
        client.pipe(socket)
        socket.pipe(client)
        client.resume()
      }
    }
    socket.on('data', onData)
  }

  problem(text) {
    if (this.lastProblem === text) return
    this.lastProblem = text
    this.onProblem(text)
  }
}
