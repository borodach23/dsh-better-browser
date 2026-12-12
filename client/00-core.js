/* ------------------------------------------------------------------ */
/* Core: identifiers, React handles, small utilities and a store.     */
/* Fragments in client/ are concatenated in file-name order into one  */
/* factory scope by scripts/build-client.mjs.                         */
/* ------------------------------------------------------------------ */

const PLUGIN_ID = 'dsh-better-browser'
const CLIENT_VERSION = '1.14.1'
const PROTOCOL_VERSION = 4
const API_PREFIX = '/api/better-browser'
const RUNTIME_VERSION = `${CLIENT_VERSION}+1`
const TAB_KIND = 'browser'
const FALLBACK_KIND = 'better-browser'
const STORE_KEY = 'dsh-better-browser.v1'
const LOG = '[dsh-better-browser]'

const React = require('react')
const h = React.createElement
const { Fragment, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useSyncExternalStore } = React

function tryRequire(id) {
  try {
    return require(id)
  } catch (_) {
    return undefined
  }
}

const noop = () => {}

class ClientError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const fail = (code, message) => new ClientError(code, message)

function errorCode(error) {
  return error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(error.code) ? error.code : 'CLIENT_ERROR'
}

function errorMessage(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

function abortReason(signal) {
  const reason = signal && signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('the operation was cancelled')
  error.name = 'AbortError'
  error.code = 'CANCELLED'
  return error
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(abortReason(signal)); return }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function withTimeout(promise, ms, code, message) {
  let timer
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(fail(code, message)), ms) }),
  ]).finally(() => clearTimeout(timer))
}

function clip(value, max) {
  const text = String(value == null ? '' : value)
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

function randomId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID().replace(/-/g, '')
  } catch (_) { /* fall back */ }
  let out = ''
  for (let index = 0; index < 32; index += 1) out += Math.floor(Math.random() * 16).toString(16)
  return out
}

/** FNV-1a, used for approval tokens that tie a confirmation to one concrete target. */
function fingerprint(text) {
  let hash = 0x811c9dc5
  const value = String(text)
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function hostOf(url) {
  try {
    return new URL(url).host
  } catch (_) {
    return ''
  }
}

function isWebUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url)
}

function base64FromBytes(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function bytesFromBase64(base64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/**
 * Minimal observable state with immutable snapshots.
 * @template T
 * @param {T} initial
 */
function createStore(initial) {
  let state = initial
  const listeners = new Set()
  const set = (next) => {
    const value = typeof next === 'function' ? next(state) : next
    if (Object.is(value, state)) return
    state = value
    for (const listener of [...listeners]) {
      try { listener() } catch (error) { console.error(LOG, 'store listener failed', error) }
    }
  }
  return {
    get: () => state,
    set,
    patch(partial) {
      // Avoid allocating a fresh snapshot and invalidating every subscriber for
      // repeated webview events that leave the rendered state unchanged.
      for (const key of Object.keys(partial)) {
        if (state != null && Object.is(state[key], partial[key]) && Object.hasOwn(state, key)) continue
        set({ ...state, ...partial })
        return true
      }
      return false
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

const EMPTY_STORE = createStore(undefined)

/** Subscribe a component to a store (or to nothing when the store is missing). */
function useStore(store) {
  const source = store || EMPTY_STORE
  return useSyncExternalStore(source.subscribe, source.get, source.get)
}

function cx(...names) {
  return names.filter(Boolean).join(' ')
}
