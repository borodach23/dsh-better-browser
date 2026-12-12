/**
 * Files the browser produces (screenshots, PDFs, the user's element and region selections) and the
 * per-chat list of selections the agent can read back with `browser_user_selections`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { MAX_CAPTURES_PER_SESSION } from './constants.js'

export const TEMP_SUBDIR = 'dsh-better-browser'

/**
 * Resolve the capture root for a `captureDir` setting.
 * @param {string | undefined} setting - `temp`, `workspace`, `~/…`, an absolute or a relative path.
 * @param {string | undefined} workspace - the chat's working directory, when known.
 * @returns {string}
 */
export function captureRoot(setting, workspace) {
  const value = typeof setting === 'string' ? setting.trim() : ''
  const temp = join(tmpdir(), TEMP_SUBDIR)
  if (value === '' || value === 'temp') return temp
  if (value === 'workspace') return workspace ? join(workspace, '.dsh', 'browser') : temp
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  if (isAbsolute(value)) return value
  return resolve(workspace ?? temp, value)
}

/** @returns {string} a filesystem-safe folder name for a chat id. */
export function sessionFolder(sessionId) {
  return createHash('sha256').update(String(sessionId ?? 'anonymous')).digest('hex').slice(0, 16)
}

/** @returns {string} a filesystem-safe file stem. */
export function safeStem(value, fallback = 'capture') {
  const stem = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return stem === '' || stem === '.' || stem === '..' ? fallback : stem
}

/**
 * Write bytes under the capture root, creating folders as needed.
 * @param {string} root
 * @param {string | undefined} sessionId
 * @param {string} fileName - already safe.
 * @param {Uint8Array} bytes
 * @returns {Promise<string>} absolute path.
 */
export async function writeCapture(root, sessionId, fileName, bytes) {
  const folder = join(root, sessionFolder(sessionId))
  await mkdir(folder, { recursive: true })
  const target = join(folder, fileName)
  await writeFile(target, bytes)
  return target
}

const EXTENSIONS = {
  'application/json': '.json',
  'application/pdf': '.pdf',
  'application/xml': '.xml',
  'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/svg+xml': '.svg',
  'image/webp': '.webp',
  'text/calendar': '.ics',
  'text/csv': '.csv',
  'text/html': '.html',
  'text/markdown': '.md',
  'text/plain': '.txt',
  'text/xml': '.xml',
}

/** A file name from a web page that is safe on every OS: no folders, no reserved device names, at most 120 characters. */
export function safeFileName(value, fallback = 'download') {
  let name = String(value ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '-').replace(/\s+/g, ' ').trim()
  name = name.replace(/^[.\s-]+/, '').replace(/[.\s]+$/, '')
  if (name.length > 120) {
    const dot = name.lastIndexOf('.')
    const extension = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : ''
    name = name.slice(0, 120 - extension.length).replace(/[.\s]+$/, '') + extension
  }
  if (name === '' || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name.split('.')[0])) return fallback
  return name
}

/**
 * The name a downloaded file is saved under: the agent's choice or the page's, with an extension
 * from the page's name or the MIME type when the chosen name has none.
 */
export function downloadName(wanted, offered, mime) {
  const page = safeFileName(offered, '')
  const extensionOf = name => (/\.[A-Za-z0-9]{1,10}$/.exec(name) ?? [''])[0]
  const extension = extensionOf(page) || EXTENSIONS[String(mime ?? '').toLowerCase()] || ''
  const base = safeFileName(wanted, '') || page || 'download'
  return extensionOf(base) ? base : safeFileName(`${base}${extension}`)
}

/** Take a free name in `folder` with an empty file, never an existing one: `name (1).ext` and so on. */
async function claimName(folder, fileName) {
  const dot = fileName.lastIndexOf('.')
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName
  const extension = dot > 0 ? fileName.slice(dot) : ''
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const target = join(folder, attempt === 0 ? fileName : `${stem} (${attempt})${extension}`)
    try {
      await writeFile(target, new Uint8Array(0), { flag: 'wx' })
      return target
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  throw new Error(`too many files named ${fileName}`)
}

async function moveOnto(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      // On Windows a virus scanner may hold a file it just saw appear for a moment.
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

/**
 * Start saving a download into `folder` as it arrives, without replacing an existing file. The name
 * is taken at once; the bytes go to a `.part` file beside it until `commit` puts them under the
 * name, and `abort` removes both.
 * @returns {Promise<{path: string, write: (bytes: Uint8Array) => Promise<void>, commit: () => Promise<string>, abort: () => Promise<void>}>}
 */
export async function openDownload(folder, fileName) {
  await mkdir(folder, { recursive: true })
  const path = await claimName(folder, fileName)
  const partial = `${path}.${randomUUID().slice(0, 8)}.part`
  let handle
  try {
    handle = await open(partial, 'wx')
  } catch (error) {
    await rm(path, { force: true }).catch(() => {})
    throw error
  }
  let position = 0
  let closing
  const close = () => (closing ??= handle.close())
  return {
    path,
    async write(bytes) {
      let done = 0
      while (done < bytes.byteLength) {
        const { bytesWritten } = await handle.write(bytes, done, bytes.byteLength - done, position + done)
        done += bytesWritten
      }
      position += bytes.byteLength
    },
    async commit() {
      await close()
      await moveOnto(partial, path)
      return path
    },
    async abort() {
      await close().catch(() => {})
      await rm(partial, { force: true }).catch(() => {})
      await rm(path, { force: true }).catch(() => {})
    },
  }
}

/** Where browser_download saves: the project's .dsh/browser/downloads, or the temp folder without a project. */
export function downloadFolder(workspace) {
  return workspace ? join(workspace, '.dsh', 'browser', 'downloads') : join(tmpdir(), TEMP_SUBDIR, 'downloads')
}

/** Where browser_visual keeps baselines: the project's .dsh/browser/baselines, or the temp folder without a project. */
export function baselineFolder(workspace) {
  return workspace ? join(workspace, '.dsh', 'browser', 'baselines') : join(tmpdir(), TEMP_SUBDIR, 'baselines')
}

/** Where browser_trace writes its folders: the project's .dsh/browser/traces, or the temp folder without a project. */
export function traceFolder(workspace) {
  return workspace ? join(workspace, '.dsh', 'browser', 'traces') : join(tmpdir(), TEMP_SUBDIR, 'traces')
}

/**
 * @typedef {object} Capture
 * @property {string} id - `s1`, `s2`, … per chat.
 * @property {'element'|'region'|'text'|'console'|'screenshot'|'design-edit'|'flow-recording'} kind
 * @property {string} title
 * @property {string} url
 * @property {string} pageTitle
 * @property {number} at
 * @property {object} data - kind-specific details (selector, html, styles, component, text…).
 * @property {string} [imagePath]
 * @property {{width: number, height: number}} [imageSize]
 */

export class CaptureStore {
  /**
   * @param {object} options
   * @param {() => string} options.root - current capture root for UI-originated files.
   * @param {() => number} [options.now]
   */
  constructor({ root, now = Date.now }) {
    this.root = root
    this.now = now
    /** @type {Map<string, {seq: number, items: Capture[]}>} */
    this.sessions = new Map()
  }

  /**
   * Store one selection made by the user.
   * @param {string} sessionId
   * @param {{kind: Capture['kind'], title?: string, url?: string, pageTitle?: string, data?: object, image?: Uint8Array, imageSize?: {width: number, height: number}}} input
   * @returns {Promise<Capture>}
   */
  async add(sessionId, input) {
    let bucket = this.sessions.get(sessionId)
    if (bucket === undefined) {
      bucket = { seq: 0, items: [] }
      this.sessions.set(sessionId, bucket)
    }
    bucket.seq += 1
    const id = `s${bucket.seq}`
    /** @type {Capture} */
    const capture = {
      id,
      kind: input.kind,
      title: String(input.title ?? '').slice(0, 300),
      url: String(input.url ?? '').slice(0, 4000),
      pageTitle: String(input.pageTitle ?? '').slice(0, 300),
      at: this.now(),
      data: input.data !== null && typeof input.data === 'object' ? input.data : {},
    }
    if (input.image !== undefined && input.image.byteLength > 0) {
      capture.imagePath = await writeCapture(this.root(), sessionId, `${id}-${safeStem(input.kind)}-${this.now().toString(36)}.png`, input.image)
      if (input.imageSize !== undefined) capture.imageSize = input.imageSize
    }
    bucket.items.push(capture)
    while (bucket.items.length > MAX_CAPTURES_PER_SESSION) {
      const dropped = bucket.items.shift()
      if (dropped?.imagePath !== undefined) void rm(dropped.imagePath, { force: true }).catch(() => {})
    }
    return capture
  }

  /** @returns {Capture[]} newest last. */
  list(sessionId) {
    return [...(this.sessions.get(sessionId)?.items ?? [])]
  }

  /** @returns {Capture | undefined} */
  get(sessionId, id) {
    return this.sessions.get(sessionId)?.items.find(item => item.id === id)
  }

  /**
   * Forget the chat's selections; their image files are removed.
   * @returns {number} how many were removed.
   */
  clear(sessionId) {
    const bucket = this.sessions.get(sessionId)
    if (bucket === undefined) return 0
    const count = bucket.items.length
    for (const item of bucket.items) {
      if (item.imagePath !== undefined) void rm(item.imagePath, { force: true }).catch(() => {})
    }
    bucket.items = []
    return count
  }
}
