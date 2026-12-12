/**
 * Files moving between the host and one Desktop window a piece at a time, so that neither side
 * holds a whole file: an upload is read from the files the host opened, a download is written to
 * disk as it arrives. A transfer belongs to the window it was opened for; its token is useless to
 * any other.
 */
import { randomUUID } from 'node:crypto'
import { TRANSFER_BASE_MS, TRANSFER_IDLE_MS, TRANSFER_MIN_BYTES_PER_S, TRANSFER_PIECE_BYTES } from './constants.js'
import { fail } from './errors.js'

/** How long a tool call may take to move `bytes`. */
export function transferTimeoutMs(bytes) {
  return TRANSFER_BASE_MS + Math.ceil(Math.max(0, bytes) / TRANSFER_MIN_BYTES_PER_S) * 1000
}

export class Transfers {
  /** @param {{now?: () => number}} [options] */
  constructor({ now = Date.now } = {}) {
    this.now = now
    /** @type {Map<string, any>} */
    this.open = new Map()
  }

  /**
   * Let one window read files the host opened.
   * @param {string} clientId
   * @param {{handle: import('node:fs/promises').FileHandle, size: number}[]} files
   * @returns {string} token.
   */
  offer(clientId, files) {
    const token = randomUUID()
    this.open.set(token, { kind: 'upload', clientId, files, at: this.now(), busy: 0 })
    return token
  }

  /**
   * Let one window write a file in order, at most `maxBytes` of it.
   * @param {string} clientId
   * @param {{write: (bytes: Uint8Array) => Promise<void>}} sink
   * @param {number} maxBytes
   * @returns {string} token.
   */
  accept(clientId, sink, maxBytes) {
    const token = randomUUID()
    this.open.set(token, { kind: 'download', clientId, sink, maxBytes, written: 0, at: this.now(), busy: 0 })
    return token
  }

  entry(token, clientId, kind) {
    const entry = this.open.get(token)
    return entry !== undefined && entry.kind === kind && entry.clientId === clientId ? entry : undefined
  }

  /**
   * Up to `length` bytes of file `index` of an upload, from `offset`.
   * @returns {Promise<Uint8Array | undefined>} undefined for a token this window does not hold.
   */
  async read(token, clientId, index, offset, length) {
    const entry = this.entry(token, clientId, 'upload')
    if (entry === undefined) return undefined
    const file = Number.isSafeInteger(index) ? entry.files[index] : undefined
    if (file === undefined) throw fail('BAD_REQUEST', `the upload has no file ${index}`)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw fail('BAD_REQUEST', 'the offset is outside the file')
    const wanted = Number.isSafeInteger(length) && length > 0 ? length : TRANSFER_PIECE_BYTES
    const count = Math.min(wanted, TRANSFER_PIECE_BYTES, file.size - offset)
    const bytes = new Uint8Array(count)
    let filled = 0
    entry.busy += 1
    try {
      while (filled < count) {
        const { bytesRead } = await file.handle.read(bytes, filled, count - filled, offset + filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
    } finally {
      entry.busy -= 1
      entry.at = this.now()
    }
    return filled === count ? bytes : bytes.subarray(0, filled)
  }

  /**
   * Append the next piece of a download.
   * @returns {Promise<number | undefined>} bytes written so far; undefined for a token this window does not hold.
   */
  async write(token, clientId, offset, bytes) {
    const entry = this.entry(token, clientId, 'download')
    if (entry === undefined) return undefined
    if (entry.busy > 0) throw fail('BUSY', 'the previous piece of the download is still being written')
    if (offset !== entry.written) throw fail('OUT_OF_ORDER', `a piece of the download came for byte ${offset}, but ${entry.written} bytes are written`)
    if (entry.written + bytes.byteLength > entry.maxBytes) throw fail('TOO_LARGE', `the file is larger than the limit of ${entry.maxBytes} bytes (setting maxDownloadBytes)`)
    entry.busy += 1
    try {
      await entry.sink.write(bytes)
      entry.written += bytes.byteLength
    } finally {
      entry.busy -= 1
      entry.at = this.now()
    }
    return entry.written
  }

  /** Bytes a download has written. */
  written(token) {
    return this.open.get(token)?.written ?? 0
  }

  /**
   * A signal that aborts, with a TIMEOUT error as its reason, when the transfer moves nothing for `idleMs`.
   * @returns {{signal: AbortSignal, stop: () => void}}
   */
  watch(token, idleMs = TRANSFER_IDLE_MS) {
    const controller = new AbortController()
    const timer = setInterval(() => {
      const entry = this.open.get(token)
      if (entry === undefined || entry.busy > 0 || this.now() - entry.at <= idleMs) return
      clearInterval(timer)
      controller.abort(fail('TIMEOUT', `the file transfer stopped: nothing moved for ${Math.round(idleMs / 1000)} s; the page or the DSH window may be busy`))
    }, Math.max(10, Math.min(5000, Math.floor(idleMs / 4))))
    timer.unref?.()
    return { signal: controller.signal, stop: () => clearInterval(timer) }
  }

  /** Forget a transfer; its files stay with the tool that opened them. */
  close(token) {
    this.open.delete(token)
  }

  dispose() {
    this.open.clear()
  }
}
