/** Assembles the `browser_*` tool set for the configured mode. */
import { createKit } from './kit.js'
import { navigationTools } from './navigation.js'
import { observeTools } from './observe.js'
import { interactTools } from './interact.js'
import { sessionTools } from './session.js'
import { visualTools } from './visual.js'
import { auditTools } from './audit.js'
import { traceTools } from './trace.js'
import { proxyTools } from './proxy.js'

/** Tools that change page state through input; `mode: read` leaves them out. */
export const ACTION_TOOLS = new Set([
  'click',
  'mouse_click_xy',
  'type',
  'fill_form',
  'select_option',
  'press_key',
  'drag',
  'file_upload',
  'handle_dialog',
  'evaluate',
  'mock',
  'lock',
])

function definitionsOf(kit) {
  return [
    ...navigationTools(kit),
    ...observeTools(kit),
    ...interactTools(kit),
    ...sessionTools(kit),
    ...visualTools(kit),
    ...auditTools(kit),
    ...traceTools(kit),
    ...proxyTools(kit),
  ]
}

/** What the model sees of a tool; a tool whose face is unchanged keeps its registration. */
function faceOf(definition) {
  return JSON.stringify([definition.description, definition.parameters, definition.output.schema, definition.timeoutMs])
}

/**
 * Register every tool the configuration allows, and keep the set in step with live settings edits.
 * @param {Parameters<typeof createKit>[0]} deps
 * @returns {{names: () => string[], sync: () => string[]}} `sync` registers again what changed and
 *   returns the names it added, replaced or removed.
 */
export function registerTools(deps) {
  const kit = createKit(deps)
  if (typeof deps.ctx?.effect === 'function') deps.ctx.effect(() => () => kit.traces.dispose(), 'dsh-better-browser: traces')
  /** @type {Map<string, {face: string, dispose: (() => void) | undefined}>} */
  const registered = new Map()
  const sync = () => {
    const wanted = new Map()
    for (const def of definitionsOf(kit)) {
      if (deps.config.mode === 'read' && ACTION_TOOLS.has(def.suffix)) continue
      const definition = kit.define(def)
      wanted.set(definition.name, definition)
    }
    const touched = []
    for (const [name, entry] of [...registered]) {
      const next = wanted.get(name)
      if (next !== undefined && entry.dispose !== undefined && faceOf(next) === entry.face) {
        wanted.delete(name)
        continue
      }
      registered.delete(name)
      entry.dispose?.()
      touched.push(name)
    }
    for (const [name, definition] of wanted) {
      registered.set(name, { face: faceOf(definition), dispose: kit.register(definition) })
      if (!touched.includes(name)) touched.push(name)
    }
    return touched
  }
  sync()
  return {
    names: () => [...registered].filter(([, entry]) => entry.dispose !== undefined).map(([name]) => name),
    sync,
  }
}

/** @returns {string[]} tool suffixes for documentation and tests. */
export function toolSuffixes(deps) {
  return definitionsOf(createKit(deps)).map(def => def.suffix)
}
