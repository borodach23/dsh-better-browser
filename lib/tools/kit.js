/**
 * Shared machinery for the `browser_*` tools: registration with argument validation and coded
 * errors, chat resolution for subagents, the approval round-trip, and image/file persistence.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertResultUrl, RISKY_ACTION_SOURCE, truncate } from '../policy.js'
import { fail, toToolError } from '../errors.js'
import { validateArgs, outputSchema, str, obj, num, bool } from '../schema.js'
import { boundedJson, clean, text } from '../render.js'
import { captureRoot, safeStem, writeCapture } from '../captures.js'
import { TRACE_MAX_STEPS, TraceStore, traceArgs } from '../trace.js'

/** Shared parameter schemas. */
export const P = {
  tabId: str('Tab ID (e.g. "t2"); defaults to the active tab in this chat.'),
  ref: str('Element ref from the latest snapshot or find result, e.g. "e12".'),
  selector: str('Instead of ref: CSS, XPath ("xpath=" or "//"), or "host >>> inner" for a shadow root or accessible frame.'),
  element: str('Short description for the user, not a locator.'),
  region: obj({
    x: num('Left edge in CSS pixels of the viewport.', { minimum: 0 }),
    y: num('Top edge in CSS pixels of the viewport.', { minimum: 0 }),
    width: num('Width in CSS pixels.', { minimum: 1 }),
    height: num('Height in CSS pixels.', { minimum: 1 }),
  }, ['x', 'y', 'width', 'height'], 'Rectangle in viewport CSS pixels.'),
  screenshotAfter: bool('Request a viewport JPEG after the action. Capture failure does not undo the action.'),
}

/** What a Playwright export needs from a step's result besides its arguments. */
function replayValue(value) {
  const out = {}
  for (const key of ['tabId', 'url', 'navigated', 'openedTab', 'newTab', 'moved', 'via', 'emulation', 'environment', 'name', 'fullPage', 'mask', 'region']) {
    if (value[key] !== undefined) out[key] = value[key]
  }
  if (typeof value.mock?.id === 'string') out.mockId = value.mock.id
  if (typeof value.socketId === 'string') {
    out.socketId = value.socketId
    const socket = Array.isArray(value.sockets) ? value.sockets.find(item => item?.id === value.socketId) : undefined
    if (typeof socket?.mocked === 'string') out.socketMock = socket.mocked
  }
  if (Array.isArray(value.tabs)) out.tabs = value.tabs.map(tab => ({ tabId: tab?.tabId, active: tab?.active === true, profile: tab?.profile }))
  if (Array.isArray(value.results)) out.passed = value.results.map(result => result?.passed === true)
  if (Array.isArray(value.fields)) out.filled = value.fields.map(field => field?.ok === true)
  return out
}

/**
 * Chats that may own the browser tabs for a call: the calling chat first, then its ancestors, so a
 * subagent can use the browser of the chat the user is looking at.
 * @param {any} exec
 * @returns {string[]}
 */
export function sessionCandidates(exec) {
  const ids = []
  const push = (value) => {
    if (typeof value === 'string' && value !== '' && !ids.includes(value)) ids.push(value)
  }
  const read = (fn) => {
    try {
      return fn()
    } catch {
      return undefined
    }
  }
  const agent = read(() => exec?.agent)
  push(read(() => agent?.session?.id))
  let parent = read(() => agent?.parent)
  for (let depth = 0; parent && depth < 8; depth += 1) {
    push(read(() => parent.session?.id))
    parent = read(() => parent.parent)
  }
  push(read(() => agent?.session?.parent?.id))
  push(read(() => agent?.session?.parentId))
  push(read(() => agent?.session?.parentSessionId))
  push(read(() => agent?.root?.session?.id))
  return ids
}

/** @returns {boolean} whether a client value asks for the user's approval. */
function isApprovalRequest(value) {
  return value !== null && typeof value === 'object' && value.needsApproval !== null
    && typeof value.needsApproval === 'object' && typeof value.needsApproval.reason === 'string'
}

/**
 * @param {object} deps
 * @param {any} deps.ctx
 * @param {ReturnType<typeof import('../config.js').resolveConfig>} deps.config
 * @param {import('../bridge.js').BridgeCore} deps.core
 * @param {ReturnType<typeof import('../approval.js').createGate>} deps.gate
 * @param {import('../captures.js').CaptureStore} deps.captures
 * @param {import('../transfers.js').Transfers} [deps.transfers]
 * @param {import('../proxy.js').ProxyService} [deps.proxy]
 */
export function createKit({ ctx, config, core, gate, captures, transfers, proxy }) {
  const service = (name) => {
    try {
      const value = typeof ctx.get === 'function' ? ctx.get(name) : undefined
      return value === null ? undefined : value
    } catch {
      return undefined
    }
  }

  /** The chat's working directory; without one, the process directory, or undefined when `fallback` is false. */
  async function workspace(exec, fallback = true) {
    const workingDirectory = service('workingDirectory')
    if (typeof workingDirectory?.ensure === 'function' && exec?.agent !== undefined) {
      try {
        const dir = await workingDirectory.ensure(exec.agent, exec.signal)
        if (typeof dir === 'string' && dir !== '') return dir
        if (typeof dir?.path === 'string') return dir.path
      } catch {
        // The upload and capture checks still apply to the fallback.
      }
    }
    return fallback ? process.cwd() : undefined
  }

  /** Recording traces by chat, and the page picture the client attached during the current tool call. */
  const traces = new TraceStore()
  const steps = new AsyncLocalStorage()

  /** The guard the client evaluates against the real target element. */
  function guard() {
    return { actions: config.confirmActions, passwords: config.passwordFields, pattern: RISKY_ACTION_SOURCE }
  }

  /** Page scripts and storage values: the client asks unless the tab's site is in evaluateHosts. */
  function scriptPolicy() {
    return config.allowEvaluate === 'always' ? { ask: false } : { ask: true, hosts: [...config.evaluateHosts] }
  }

  /**
   * Send one command, running the approval round-trip the client may request.
   * @param {any} exec
   * @param {string} op
   * @param {object} args
   * @param {{guard?: boolean, timeoutMs?: number, checkUrl?: boolean, clientId?: string, sessionIds?: string[], signal?: AbortSignal, charge?: boolean}} [options]
   *   `signal` replaces the tool call's own; `charge: false` for a later step of one action.
   */
  async function run(exec, op, args, options = {}) {
    const request = {
      op,
      args,
      sessionIds: options.sessionIds ?? sessionCandidates(exec),
      ...(options.guard ? { guard: guard() } : {}),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.clientId === undefined ? {} : { clientId: options.clientId }),
      ...(options.charge === false ? { charge: false } : {}),
    }
    const signal = options.signal ?? exec.signal
    const step = steps.getStore()
    const send = async (body) => {
      try {
        const value = await core.enqueue(body, signal)
        if (value !== null && typeof value === 'object' && typeof value.traceShot === 'string') {
          if (step !== undefined) step.shot = value.traceShot
          delete value.traceShot
        }
        if (value !== null && typeof value === 'object' && value.traceLocator !== undefined) {
          if (step !== undefined) step.locator = value.traceLocator
          delete value.traceLocator
        }
        return value
      } catch (error) {
        if (step !== undefined && typeof error?.details?.traceShot === 'string') step.shot = error.details.traceShot
        throw error
      }
    }
    let value = await send(request)
    for (let round = 1; isApprovalRequest(value); round += 1) {
      const ask = value.needsApproval
      if (ask.refused === true) throw fail('POLICY_DENIED', `${ask.reason}${ask.setting ? ` (setting: ${ask.setting})` : ''}`)
      if (round > 3) throw fail('APPROVAL_LOOP', 'the page kept changing while approval was pending; take a new snapshot and retry')
      await gate.confirm(exec, ask.reason, ask.setting)
      const approvedArgs = { ...args, approved: typeof ask.token === 'string' ? ask.token : true }
      value = await send({ ...request, guard: options.guard ? guard() : undefined, args: approvedArgs, charge: false })
    }
    if (options.checkUrl !== false) assertResultUrl(value?.url, config)
    return value
  }

  /** `run` for a command that moves a file through `token`; it stops with TIMEOUT when nothing moves for a while. */
  async function runTransfer(exec, token, op, args, options = {}) {
    const watch = transfers.watch(token)
    const signal = exec.signal === undefined ? watch.signal : AbortSignal.any([exec.signal, watch.signal])
    try {
      return await run(exec, op, args, { ...options, signal })
    } catch (error) {
      if (watch.signal.aborted && exec.signal?.aborted !== true) throw watch.signal.reason
      throw error
    } finally {
      watch.stop()
    }
  }

  /** Add one finished tool call to a recording trace; a trace problem never fails the call. */
  async function recordStep(trace, step, entry) {
    try {
      if (trace.seq >= TRACE_MAX_STEPS) {
        trace.dropped += 1
        return
      }
      trace.seq += 1
      const index = trace.seq
      let image
      if (trace.screenshots && typeof step.shot === 'string' && step.shot !== '') {
        const file = `step-${String(index).padStart(3, '0')}.jpg`
        try {
          await writeFile(join(trace.folder, file), Buffer.from(step.shot, 'base64'))
          image = file
        } catch {
          // The step stays in the trace without its picture.
        }
      }
      let summary
      if (entry.error !== undefined) {
        const code = typeof entry.error?.code === 'string' ? entry.error.code : entry.error?.name === 'AbortError' ? 'ABORTED' : 'BROWSER_ERROR'
        const message = String(entry.error?.message ?? entry.error)
        summary = truncate(message.startsWith(`${code}:`) ? message : `${code}: ${message}`, 600)
      } else {
        const own = entry.traceSummary?.()
        summary = typeof own === 'string'
          ? truncate(own, 600)
          : truncate(entry.render().filter(block => block?.type === 'text').map(block => block.text).join('\n'), 600)
      }
      const value = entry.value !== null && typeof entry.value === 'object' ? entry.value : {}
      trace.steps.push({
        index,
        tool: entry.tool,
        at: entry.started - trace.startedAt,
        durationMs: Date.now() - entry.started,
        ok: entry.error === undefined,
        args: traceArgs(entry.args),
        summary,
        ...(typeof value.tabId === 'string' ? { tabId: value.tabId } : typeof entry.args?.tabId === 'string' ? { tabId: entry.args.tabId } : {}),
        ...(typeof value.url === 'string' && value.url !== '' ? { url: truncate(value.url, 2000) } : {}),
        ...(typeof value.title === 'string' && value.title !== '' ? { title: truncate(value.title, 300) } : {}),
        ...(step.locator === undefined ? {} : { locator: step.locator }),
        ...(image === undefined ? {} : { image }),
      })
      trace.replay.set(index, entry.error === undefined ? { suffix: entry.suffix, args: entry.args, value: replayValue(value) } : { suffix: entry.suffix })
    } catch {
      // A broken trace must not change the outcome of the tool call.
    }
  }

  /**
   * Persist a PNG/JPEG from the client: attachment for the model plus a file on disk (unless `file` is false).
   * @param {any} exec
   * @param {{base64: string, mediaType?: string, name: string, sessionId?: string, file?: boolean}} input
   */
  async function saveImage(exec, input) {
    const bytes = Buffer.from(typeof input.base64 === 'string' ? input.base64 : '', 'base64')
    if (bytes.byteLength === 0) throw fail('IMAGE_FAILED', 'the browser returned no image bytes')
    const mediaType = input.mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png'
    const extension = mediaType === 'image/jpeg' ? 'jpg' : 'png'
    let image
    let imageError
    const attachments = service('attachments')
    if (typeof attachments?.saveImage === 'function') {
      try {
        const ref = await attachments.saveImage({ data: new Uint8Array(bytes), mediaType, name: `${safeStem(input.name)}.${extension}` })
        image = {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType ?? mediaType,
          bytes: ref.bytes ?? bytes.byteLength,
          ...(Number.isFinite(ref.width) ? { width: ref.width } : {}),
          ...(Number.isFinite(ref.height) ? { height: ref.height } : {}),
          ...(typeof ref.name === 'string' ? { name: ref.name } : {}),
        }
      } catch (error) {
        imageError = truncate(String(error?.message ?? error), 200)
      }
    } else {
      imageError = 'the attachment service is not available'
    }
    let path
    let pathError
    if (input.file !== false) {
      try {
        const root = captureRoot(config.captureDir, await workspace(exec))
        path = await writeCapture(root, input.sessionId ?? sessionCandidates(exec)[0], `${safeStem(input.name)}-${Date.now().toString(36)}.${extension}`, bytes)
      } catch (error) {
        pathError = truncate(String(error?.message ?? error), 200)
      }
    }
    if (image === undefined && path === undefined) throw fail('IMAGE_FAILED', `the image could not be stored (${imageError}; ${pathError})`)
    return { image, imageError, path, pathError, bytes: bytes.byteLength }
  }

  /** Content blocks for a stored image. */
  function imageBlocks(caption, stored) {
    const blocks = text(caption)
    if (stored?.image?.attachmentId !== undefined) {
      blocks.push({ type: 'image', attachment: stored.image })
    }
    return blocks
  }

  /**
   * Optional "take a screenshot after this action" shared by the interaction/navigation tools.
   * Never throws: a capture failure is recorded on value.shot, it does not fail the action itself.
   * @param {any} exec
   * @param {any} args - the tool arguments (screenshotAfter opts in).
   * @param {any} value - the action result; its tabId selects the tab to capture.
   */
  async function afterShot(exec, args, value) {
    if (args?.screenshotAfter !== true) return value
    const tabId = value?.tabId
    try {
      const shot = await run(exec, 'screenshot', { tabId, fullPage: false, maxEdge: Math.min(config.screenshotMaxEdge, 4096), type: 'jpeg' }, { timeoutMs: 75_000 })
      const stored = await saveImage(exec, { base64: shot.imageBase64, mediaType: shot.mediaType, name: `browser-${shot.tabId ?? tabId ?? 'tab'}` })
      const { imageBase64: _drop, ...rest } = shot
      return { ...value, shot: { ...rest, ...stored } }
    } catch (error) {
      return { ...value, shot: { shotError: truncate(String(error?.message ?? error), 200) } }
    }
  }

  /** Append the after-action screenshot (if any) to a text render. */
  function withShot(caption, value) {
    const shot = value?.shot
    if (shot === undefined || shot === null) return text(String(caption))
    const note = shot.shotError
      ? `Screenshot after the action failed (${shot.shotError}).`
      : `Screenshot after the action${shot.path ? `, saved to ${shot.path}` : ''}${shot.image === undefined ? ` (image not attached: ${shot.imageError ?? 'no attachment service'})` : ''}.`
    return imageBlocks(`${caption}\n${note}`, shot)
  }

  /**
   * Build the DSH tool definition of one browser tool under the current prefix.
   * @param {object} def
   * @param {string} def.suffix - name without the prefix.
   * @param {string} def.description
   * @param {object} def.parameters - closed JSON Schema object.
   * @param {(args: any, exec: any) => Promise<any>} def.execute
   * @param {(args: any, value: any) => string | object[]} [def.render]
   * @param {(args: any, value: any) => string | undefined} [def.traceSummary] - what a trace keeps instead of the render, for results that hold secrets.
   * @param {(args: any) => object} [def.secretArgs] - the arguments a trace and its Playwright export keep, for arguments that hold secrets.
   * @param {object} [def.output]
   * @param {number} [def.timeoutMs]
   * @param {boolean} [def.concurrent]
   */
  function define(def) {
    const name = `${config.toolPrefix}${def.suffix}`
    const render = (args, value) => {
      try {
        const result = def.render === undefined ? boundedJson(value, 20_000) : def.render(args, value)
        return typeof result === 'string' ? text(result) : result
      } catch {
        return text(boundedJson(value, 20_000))
      }
    }
    const recorded = (input) => {
      if (def.secretArgs === undefined) return input
      try {
        return def.secretArgs(input)
      } catch {
        return {}
      }
    }
    const definition = {
      name,
      description: def.description,
      parameters: def.parameters,
      output: { schema: def.output ?? outputSchema(), render },
      timeoutMs: def.timeoutMs ?? config.commandTimeoutMs + 15_000,
      ...(def.concurrent ? { isConcurrencySafe: () => true } : {}),
      async execute(args, exec) {
        const trace = def.suffix === 'trace' ? undefined : traces.find(sessionCandidates(exec))
        if (trace === undefined) {
          try {
            const input = validateArgs(def.parameters, args)
            const value = await def.execute(input, exec)
            return clean(value ?? {})
          } catch (error) {
            throw toToolError(error)
          }
        }
        const step = { shot: undefined }
        const started = Date.now()
        return await steps.run(step, async () => {
          let input = args
          try {
            input = validateArgs(def.parameters, args)
            const value = await def.execute(input, exec)
            await recordStep(trace, step, {
              tool: name,
              suffix: def.suffix,
              args: recorded(input),
              started,
              value,
              render: () => render(input, value),
              ...(def.traceSummary ? { traceSummary: () => def.traceSummary(input, value) } : {}),
            })
            return clean(value ?? {})
          } catch (error) {
            await recordStep(trace, step, { tool: name, suffix: def.suffix, args: recorded(input), started, error })
            throw toToolError(error)
          }
        })
      },
    }
    return definition
  }

  /**
   * Register a definition from `define` with DSH.
   * @param {ReturnType<typeof define>} definition
   * @returns {(() => void) | undefined} the disposer, or undefined when DSH refused the tool.
   */
  function register(definition) {
    try {
      const dispose = ctx.tools.register(definition)
      return typeof dispose === 'function' ? dispose : () => {}
    } catch (error) {
      ctx.logger?.warn?.(`dsh-better-browser: tool ${definition.name} was not registered: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  return { ctx, config, core, gate, captures, transfers, proxy, traces, service, workspace, run, runTransfer, scriptPolicy, saveImage, imageBlocks, afterShot, withShot, define, register, name: suffix => `${config.toolPrefix}${suffix}` }
}

/**
 * Require at least one way to address an element.
 * @param {{ref?: string, selector?: string}} args
 * @param {string} [what]
 */
export function requireTarget(args, what = 'the element') {
  const hasRef = typeof args.ref === 'string' && args.ref.trim() !== ''
  const hasSelector = typeof args.selector === 'string' && args.selector.trim() !== ''
  if (!hasRef && !hasSelector) throw fail('INVALID_ARGS', `provide ref (from a fresh snapshot) or selector for ${what}`)
}

/** @returns {object} only the targeting fields of the arguments. */
export function targetOf(args) {
  return {
    ...(args.tabId === undefined ? {} : { tabId: args.tabId }),
    ...(args.ref === undefined ? {} : { ref: args.ref.trim() }),
    ...(args.selector === undefined ? {} : { selector: args.selector }),
    ...(args.element === undefined ? {} : { element: truncate(args.element, 200) }),
  }
}
