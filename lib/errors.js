/**
 * Coded failures. A tool body that throws a `HarnessError` keeps its `code` on the recorded result;
 * any other throw loses it, so every failure leaving a tool goes through `toToolError`.
 */

import { importDshPackage } from './dsh-packages.js'

let HarnessErrorClass
let loading

/**
 * Resolve `HarnessError` from the running DSH once. When no copy of `@deepseek-ai/dsh-error` loads,
 * the code travels in the message text instead.
 * @returns {Promise<void>}
 */
export function preloadHarnessError() {
  loading ??= importDshPackage('@deepseek-ai/dsh-error')
    .then((module) => {
      HarnessErrorClass = typeof module?.HarnessError === 'function' ? module.HarnessError : undefined
    })
    .catch(() => {
      HarnessErrorClass = undefined
    })
  return loading
}

/** Failure with a stable, model-readable code. */
export class BrowserError extends Error {
  /**
   * @param {string} code - stable upper-case code such as `STALE_REF`.
   * @param {string} message - human-readable explanation with a next step.
   * @param {object} [details] - optional structured data kept for callers.
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'BrowserError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/**
 * @param {string} code
 * @param {string} message
 * @param {object} [details]
 * @returns {BrowserError}
 */
export function fail(code, message, details) {
  return new BrowserError(code, message, details)
}

/** @returns {boolean} whether the value is an abort signal reason or an AbortError. */
export function isAbort(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORTED'
}

/**
 * Convert any failure into what the tool registry records.
 * The code is always repeated in the message: the model only sees `Error: <message>`.
 * @param {unknown} error
 * @returns {Error}
 */
export function toToolError(error) {
  if (error?.name === 'AbortError') return error
  const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'BROWSER_ERROR'
  const message = typeof error?.message === 'string' ? error.message : String(error)
  const text = message.startsWith(`${code}:`) ? message : `${code}: ${message}`
  if (HarnessErrorClass !== undefined) {
    try {
      return new HarnessErrorClass(text, code)
    } catch {
      // A changed constructor shape must not hide the original failure.
    }
  }
  const plain = new Error(text)
  plain.code = code
  return plain
}

/** @returns {Error} a DOM-compatible AbortError. */
export function abortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const error = new Error(typeof reason === 'string' ? reason : 'tool call aborted')
  error.name = 'AbortError'
  return error
}
