/* Desktop guest bridge and runtime capabilities. */

function desktopBridge() {
  try {
    const carrier = globalThis.dshDesktop
    return carrier && carrier.protocolVersion === 1 && carrier.browser ? carrier.browser : undefined
  } catch (_) {
    return undefined
  }
}

/**
 * The level of the installed DSH patch: 0 without it, 1 for the patch of plugin 1.6, 2 from 1.7 on
 * (JS coverage, Client Hints of devices, the socket, shadow and opener early scripts, real drag-and-drop),
 * 3 from 1.10 on (the proxy channel).
 */
function patchLevel() {
  const bridge = desktopBridge()
  if (!bridge || typeof bridge.input !== 'function') return 0
  const level = Number(bridge.patchLevel)
  return Number.isInteger(level) && level > 1 ? level : 1
}

/** The byte ranges of a script that ran, from V8's nested block counts (as Puppeteer's JS coverage does). */
function coveredRanges(functions) {
  const points = []
  for (const fn of functions) {
    for (const range of (fn && fn.ranges) || []) {
      points.push({ offset: range.startOffset, type: 0, range })
      points.push({ offset: range.endOffset, type: 1, range })
    }
  }
  points.sort((a, b) => {
    if (a.offset !== b.offset) return a.offset - b.offset
    if (a.type !== b.type) return b.type - a.type
    const aLength = a.range.endOffset - a.range.startOffset
    const bLength = b.range.endOffset - b.range.startOffset
    return a.type === 0 ? bLength - aLength : aLength - bLength
  })
  const counts = []
  const out = []
  let last = 0
  for (const point of points) {
    if (counts.length > 0 && last < point.offset && counts[counts.length - 1] > 0) {
      const previous = out[out.length - 1]
      if (previous && previous.end === last) previous.end = point.offset
      else out.push({ start: last, end: point.offset })
    }
    last = point.offset
    if (point.type === 0) counts.push(point.range.count)
    else counts.pop()
  }
  return out
}

function mergedLength(ranges) {
  let total = 0
  let end = -1
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    if (range.start > end) {
      total += range.end - range.start
      end = range.end
    } else if (range.end > end) {
      total += range.end - end
      end = range.end
    }
  }
  return total
}

/**
 * Reduce a precise coverage report (Profiler.takePreciseCoverage) to bytes per script address: used
 * and unused, the scripts with the most unused code first, each with its largest functions that never
 * ran. Scripts without an address (eval, handlers) are left out; entries of one address are merged.
 */
function summarizeCoverage(scripts, top) {
  const limit = Math.max(1, Math.min(Math.round(Number(top) || 15), 100))
  const byUrl = new Map()
  for (const script of Array.isArray(scripts) ? scripts : []) {
    const url = script && typeof script.url === 'string' ? script.url : ''
    if (!/^https?:/i.test(url)) continue
    const functions = Array.isArray(script.functions) ? script.functions : []
    const entry = byUrl.get(url) || { url, total: 0, used: [], functions: new Map() }
    for (const fn of functions) {
      for (const range of fn.ranges || []) entry.total = Math.max(entry.total, Number(range.endOffset) || 0)
      const range = (fn.ranges || [])[0]
      if (!range || !fn.functionName) continue
      const key = `${fn.functionName}@${range.startOffset}`
      const slot = entry.functions.get(key) || { name: fn.functionName, bytes: range.endOffset - range.startOffset, ran: false }
      if (range.count > 0) slot.ran = true
      entry.functions.set(key, slot)
    }
    entry.used.push(...coveredRanges(functions))
    byUrl.set(url, entry)
  }
  const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0)
  let totalBytes = 0
  let usedBytes = 0
  const files = [...byUrl.values()].map((entry) => {
    const used = Math.min(mergedLength(entry.used), entry.total)
    totalBytes += entry.total
    usedBytes += used
    const neverRan = [...entry.functions.values()].filter(slot => !slot.ran && slot.bytes >= 200).sort((a, b) => b.bytes - a.bytes).slice(0, 5)
    return { url: clip(entry.url, 500), totalBytes: entry.total, usedBytes: used, unusedBytes: entry.total - used, unusedPercent: percent(entry.total - used, entry.total), neverRan: neverRan.map(slot => ({ name: clip(slot.name, 120), bytes: slot.bytes })) }
  })
  files.sort((a, b) => b.unusedBytes - a.unusedBytes)
  return { scriptCount: files.length, totalBytes, usedBytes, unusedBytes: totalBytes - usedBytes, unusedPercent: percent(totalBytes - usedBytes, totalBytes), files: files.slice(0, limit) }
}

/** Reduce a CDP CPU profile (Profiler.stop) to the hottest functions by self time (idle excluded). */
function summarizeCpuProfile(profile, top) {
  const limit = Math.max(1, Math.min(Math.round(Number(top) || 15), 100))
  const nodes = new Map()
  for (const node of (profile && profile.nodes) || []) nodes.set(node.id, node)
  const samples = (profile && profile.samples) || []
  const deltas = (profile && profile.timeDeltas) || []
  const selfByNode = new Map()
  let totalUs = 0
  for (let index = 0; index < samples.length; index += 1) {
    const delta = Math.max(0, Number(deltas[index]) || 0)
    totalUs += delta
    selfByNode.set(samples[index], (selfByNode.get(samples[index]) || 0) + delta)
  }
  const byFunction = new Map()
  let idleUs = 0
  for (const [nodeId, us] of selfByNode) {
    const frame = (nodes.get(nodeId) || {}).callFrame || {}
    const name = frame.functionName || '(anonymous)'
    if (name === '(idle)') { idleUs += us; continue }
    const key = `${name}@${frame.url || ''}:${frame.lineNumber ?? -1}`
    const slot = byFunction.get(key) || { functionName: name, url: frame.url || '', line: Number.isInteger(frame.lineNumber) && frame.lineNumber >= 0 ? frame.lineNumber + 1 : undefined, selfUs: 0 }
    slot.selfUs += us
    byFunction.set(key, slot)
  }
  const activeUs = Math.max(0, totalUs - idleUs)
  const toMs = us => Math.round(us / 100) / 10
  const topFunctions = [...byFunction.values()]
    .sort((a, b) => b.selfUs - a.selfUs)
    .slice(0, limit)
    .map(slot => ({ functionName: slot.functionName, url: slot.url, line: slot.line, selfMs: toMs(slot.selfUs), selfPercent: activeUs > 0 ? Math.round((slot.selfUs / activeUs) * 1000) / 10 : 0 }))
  return { sampleCount: samples.length, totalMs: toMs(totalUs), activeMs: toMs(activeUs), idleMs: toMs(idleUs), topFunctions }
}

/**
 * Reduce a sampling heap profile (HeapProfiler.stopSampling) to the functions that allocated the
 * sampled memory still held, heaviest first, each with the chain of callers that held the most of
 * it. A stack without any script address is the browser itself or code run from outside the page
 * (the plugin's page runtime): its bytes are only summed up. The profile holds call frames and
 * sizes, never what the memory holds.
 */
function summarizeHeapProfile(profile, top) {
  const limit = Math.max(1, Math.min(Math.round(Number(top) || 15), 100))
  const frameOf = (node) => {
    const frame = (node && node.callFrame) || {}
    const line = Number.isInteger(frame.lineNumber) && frame.lineNumber >= 0 ? frame.lineNumber + 1 : undefined
    return { functionName: clip(frame.functionName || '(anonymous)', 200), url: clip(typeof frame.url === 'string' ? frame.url : '', 500), line }
  }
  const label = frame => `${frame.functionName}${frame.url ? ` — ${frame.url}${frame.line ? `:${frame.line}` : ''}` : ''}`
  const byFunction = new Map()
  let totalBytes = 0
  let outsideBytes = 0
  let visited = 0
  const pending = profile && profile.head ? [{ node: profile.head, callers: [], paged: false }] : []
  while (pending.length > 0 && visited < 200_000) {
    const item = pending.pop()
    visited += 1
    const frame = frameOf(item.node)
    const paged = item.paged || frame.url !== ''
    const self = Math.max(0, Number(item.node.selfSize) || 0)
    totalBytes += self
    if (self > 0 && !paged) outsideBytes += self
    else if (self > 0) {
      const key = `${frame.functionName}@${frame.url}:${frame.line || 0}`
      const slot = byFunction.get(key) || { ...frame, bytes: 0, paths: new Map() }
      slot.bytes += self
      const path = item.callers.slice(-3).reverse().map(label).join(' ← ')
      if (path) slot.paths.set(path, (slot.paths.get(path) || 0) + self)
      byFunction.set(key, slot)
    }
    const root = frame.functionName === '(root)' && !frame.url
    const callers = root ? item.callers : [...item.callers.slice(-2), frame]
    for (const child of Array.isArray(item.node.children) ? item.node.children : []) {
      if (child && typeof child === 'object') pending.push({ node: child, callers, paged })
    }
  }
  const percent = bytes => (totalBytes > 0 ? Math.round((bytes / totalBytes) * 1000) / 10 : 0)
  const topFunctions = [...byFunction.values()]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, limit)
    .map((slot) => {
      const via = [...slot.paths.entries()].sort((a, b) => b[1] - a[1])[0]
      return { functionName: slot.functionName, url: slot.url, line: slot.line, bytes: Math.round(slot.bytes), percent: percent(slot.bytes), ...(via ? { via: via[0] } : {}) }
    })
  const samples = profile && Array.isArray(profile.samples) ? profile.samples.length : 0
  return { sampledBytes: Math.round(totalBytes), outsideBytes: Math.round(outsideBytes), sampleCount: samples, functionCount: byFunction.size, topFunctions }
}
