/**
 * Saved sign-ins: the cookies and localStorage of a chat's browser in Playwright's storageState
 * format, kept in the project's .dsh/browser/state. The files hold login tokens, so the folder
 * carries a .gitignore and the model only ever sees counts and hosts.
 */
import { Buffer } from 'node:buffer'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fail } from './errors.js'

export const STATE_MAX_BYTES = 10 * 1024 * 1024
export const STATE_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/
const MAX_COOKIES = 3000
const MAX_ORIGINS = 200
const MAX_VALUES = 5000
const SAME_SITE = ['Strict', 'Lax', 'None']

/** Where saved sign-ins live; there is no fallback outside a project. */
export function stateFolder(workspace) {
  return join(workspace, '.dsh', 'browser', 'state')
}

/** The file name stem of a saved sign-in, or a refusal the model can act on. */
export function stateName(value) {
  const name = String(value ?? 'default').trim().toLowerCase()
  if (!STATE_NAME.test(name)) throw fail('INVALID_ARGS', 'a saved sign-in name is up to 40 letters, digits, - and _, starting with a letter or digit')
  return name
}

const text = (value, max) => typeof value === 'string' && value.length <= max

/**
 * Check a storageState object and keep only what a browser takes back.
 * @param {unknown} raw
 * @param {string} what - how the error names the source.
 * @returns {{cookies: object[], origins: {origin: string, localStorage: {name: string, value: string}[]}[]}}
 */
export function validState(raw, what = 'the saved sign-in') {
  const bad = reason => fail('INVALID_ARGS', `${what} is not a Playwright storageState file: ${reason}`)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw bad('it is not an object')
  const cookies = raw.cookies ?? []
  const origins = raw.origins ?? []
  if (!Array.isArray(cookies) || cookies.length > MAX_COOKIES) throw bad(`cookies must be a list of at most ${MAX_COOKIES}`)
  if (!Array.isArray(origins) || origins.length > MAX_ORIGINS) throw bad(`origins must be a list of at most ${MAX_ORIGINS}`)
  const outCookies = cookies.map((cookie, index) => {
    if (cookie === null || typeof cookie !== 'object') throw bad(`cookie ${index + 1} is not an object`)
    if (!text(cookie.name, 4096) || cookie.name === '' || !text(cookie.value, 16_384) || !text(cookie.domain, 253) || cookie.domain === '') throw bad(`cookie ${index + 1} needs a name, a value and a domain`)
    const path = cookie.path === undefined ? '/' : cookie.path
    if (!text(path, 1000) || !path.startsWith('/')) throw bad(`cookie ${index + 1} has a path that does not start with /`)
    const expires = cookie.expires === undefined ? -1 : cookie.expires
    if (typeof expires !== 'number' || !Number.isFinite(expires)) throw bad(`cookie ${index + 1} has an expiry that is not a number`)
    if (cookie.sameSite !== undefined && !SAME_SITE.includes(cookie.sameSite)) throw bad(`cookie ${index + 1} has sameSite other than Strict, Lax or None`)
    return {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain.toLowerCase(),
      path,
      expires,
      httpOnly: cookie.httpOnly === true,
      secure: cookie.secure === true,
      sameSite: cookie.sameSite ?? 'Lax',
    }
  })
  const outOrigins = origins.map((entry, index) => {
    if (entry === null || typeof entry !== 'object') throw bad(`origin ${index + 1} is not an object`)
    let origin
    try { origin = new URL(entry.origin).origin } catch { origin = '' }
    if (!/^https?:\/\//.test(origin) || origin !== entry.origin) throw bad(`origin ${index + 1} is not an http(s) origin like https://example.com`)
    const items = entry.localStorage ?? []
    if (!Array.isArray(items) || items.length > MAX_VALUES) throw bad(`the localStorage of ${origin} must be a list of at most ${MAX_VALUES}`)
    return {
      origin,
      localStorage: items.map((item, at) => {
        if (item === null || typeof item !== 'object' || !text(item.name, 10_000) || typeof item.value !== 'string') throw bad(`value ${at + 1} of ${origin} needs a name and a value`)
        return { name: item.name, value: item.value }
      }),
    }
  })
  return { cookies: outCookies, origins: outOrigins }
}

/** Counts and hosts of a state, what the model and the approval may see. */
export function stateSummary(state) {
  const hosts = [...new Set(state.cookies.map(cookie => cookie.domain.replace(/^\./, '')))].sort()
  return {
    cookies: state.cookies.length,
    httpOnly: state.cookies.filter(cookie => cookie.httpOnly).length,
    hosts,
    origins: state.origins.map(entry => ({ origin: entry.origin, values: entry.localStorage.length })),
  }
}

/** "8 cookies of app.example.com and 3 stored values of https://app.example.com" */
export function stateLine(summary) {
  const parts = []
  if (summary.cookies) parts.push(`${summary.cookies} cookie(s) of ${summary.hosts.join(', ')}${summary.httpOnly ? ` (${summary.httpOnly} HttpOnly)` : ''}`)
  const values = summary.origins.filter(entry => entry.values > 0)
  if (values.length) parts.push(`${values.reduce((sum, entry) => sum + entry.values, 0)} stored value(s) of ${values.map(entry => entry.origin).join(', ')}`)
  return parts.join(' and ') || 'nothing'
}

/**
 * Write a state as <name>.json, replacing an older one; the folder gets a .gitignore for everything.
 * @returns {Promise<string>} the file path.
 */
export async function writeState(folder, name, state) {
  const body = `${JSON.stringify(state, null, 2)}\n`
  if (Buffer.byteLength(body) > STATE_MAX_BYTES) throw fail('TOO_LARGE', `the sign-in takes more than ${STATE_MAX_BYTES / 1024 / 1024} MB; save fewer sites (sites)`)
  await mkdir(folder, { recursive: true })
  try {
    await writeFile(join(folder, '.gitignore'), '# saved sign-ins hold login tokens\n*\n', { flag: 'wx' })
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
  const path = join(folder, `${name}.json`)
  await writeFile(path, body, { mode: 0o600 })
  return path
}

/** Read and check <name>.json of the folder. */
export async function readState(folder, name) {
  const path = join(folder, `${name}.json`)
  let info
  try {
    info = await stat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') throw fail('NOT_FOUND', `there is no saved sign-in "${name}" in .dsh/browser/state; save one with action "save_state"`)
    throw error
  }
  if (info.size > STATE_MAX_BYTES) throw fail('TOO_LARGE', `the saved sign-in "${name}" is larger than ${STATE_MAX_BYTES / 1024 / 1024} MB`)
  let raw
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    throw fail('INVALID_ARGS', `the saved sign-in "${name}" is not valid JSON`)
  }
  return { path, state: validState(raw, `the saved sign-in "${name}"`) }
}

/** The saved sign-ins of the project, newest first. */
export async function listStates(folder) {
  let names
  try {
    names = await readdir(folder)
  } catch {
    return []
  }
  const out = []
  for (const file of names) {
    if (!file.endsWith('.json') || !STATE_NAME.test(file.slice(0, -5))) continue
    try {
      out.push({ name: file.slice(0, -5), savedAt: (await stat(join(folder, file))).mtimeMs })
    } catch {
      // removed meanwhile
    }
  }
  return out.sort((a, b) => b.savedAt - a.savedAt).slice(0, 50)
}
