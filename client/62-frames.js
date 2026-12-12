/* ---------------- frames of other sites (frames channel of the patch) ---------------- */

/** Roles a frame read shows with interactiveOnly; iframe lines carry the frames nested in them. */
const FRAME_INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'gridcell', 'generic', 'iframe'])
/** Frames read per snapshot, and how deep frames of other sites inside them are followed. */
const FRAME_LIMIT = 10
const FRAME_LEVELS = 3

const isFrameRef = ref => typeof ref === 'string' && FRAME_REF.test(ref)
const quoteName = value => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const samePath = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index])
const sameSize = (viewport, layout) => Boolean(viewport && layout) && Math.abs(viewport.width - layout.width) <= 2 && Math.abs(viewport.height - layout.height) <= 2
const overlap = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) })

function frameSiteOf(url) {
  return isWebUrl(url) ? hostOf(url) : 'the page itself'
}

/** A frame's address the agent may see: a web page its site policy allows, or a document the page wrote itself. */
function frameAllowed(url, policy) {
  if (url === 'about:blank' || url === 'about:srcdoc') return { allowed: true }
  return isWebUrl(url) ? agentDecision(url, policy) : { allowed: false, reason: 'the frame holds no web page' }
}

/** The f<frame>e<element> ref of an element a frame read showed; the same frame and element path keep their ref. */
function frameRefFor(tab, key, entry) {
  let frame = tab.frameNumbers.get(key)
  if (!frame) {
    if (tab.frameNumbers.size >= 100) {
      tab.frameNumbers.clear()
      tab.frameRefs.clear()
    }
    tab.frameSeq += 1
    frame = { number: tab.frameSeq, elements: new Map() }
    tab.frameNumbers.set(key, frame)
  }
  const at = entry.node.join('.')
  let element = frame.elements.get(at)
  if (element === undefined) {
    element = frame.elements.size + 1
    frame.elements.set(at, element)
  }
  const ref = `f${frame.number}e${element}`
  tab.frameRefs.set(ref, entry)
  return ref
}

/**
 * Read one frame of another site through the patch and turn what it holds into snapshot lines, the
 * frames of other sites inside it too, FRAME_LEVELS deep. The patch runs only its own reading function
 * in the frame, which masks passwords, card numbers and one-time codes before anything leaves it.
 * The read must come from the frame the page shows (same window.frames path and viewport size) and
 * from a site the agent may open. Returns {lines, site} or {note} saying why there is nothing to show.
 */
async function readFrame(tab, c, frame, state) {
  state.frames += 1
  let answer
  try {
    answer = await tab.framesRequest({ action: 'read', path: frame.path, maxNodes: 1500, maxText: Math.max(100, Math.min(50_000, state.budget)) })
  } catch (error) {
    return { note: `its content could not be read (${clip(errorMessage(error), 200)})` }
  }
  const url = typeof answer.url === 'string' ? answer.url : ''
  const site = frameSiteOf(url)
  const decision = frameAllowed(url, c.policy)
  if (!decision.allowed) return { site, note: `its content is not shown: ${decision.reason}` }
  if (!sameSize(answer.viewport, frame.layout)) return { site, note: 'its content could not be matched to it; click inside it at points from a screenshot' }
  const flat = state.options.interactiveOnly
  const plain = flat || state.options.compact
  const out = []
  const names = []
  const add = (depth, text) => {
    const size = text.length + 2 * depth + 3
    if (size > state.budget) {
      state.truncated = true
      return false
    }
    state.budget -= size
    out.push([flat ? frame.depth : depth, text])
    return true
  }
  if (!plain && !add(frame.depth, `/url: ${clip(url, 200)}`)) return { site, lines: out }
  for (const node of Array.isArray(answer.nodes) ? answer.nodes : []) {
    if (state.truncated) break
    if (!node || typeof node.role !== 'string' || !Number.isInteger(node.d)) continue
    const level = Math.max(0, Math.min(node.d, 60))
    const depth = frame.depth + level
    names.length = level
    const name = typeof node.name === 'string' ? node.name : ''
    if (node.role === 'text') {
      if (!plain && name !== '' && names[level - 1] !== name) add(depth, `text: ${name}`)
      continue
    }
    names[level] = name
    const nested = node.role === 'iframe' && Array.isArray(node.frame) && Array.isArray(node.content)
    if (flat && !(node.ref === true && FRAME_INTERACTIVE.has(node.role))) continue
    let ref = ''
    if (node.ref === true && Array.isArray(node.node) && node.node.length > 0 && node.node.length <= 200) {
      ref = frameRefFor(tab, frame.key, { top: frame.top, topPath: frame.topPath, hops: frame.hops, path: frame.path, node: node.node, role: node.role, name, site, url })
    }
    let text = `${node.role}${name ? ` ${quoteName(name)}` : ''}${ref ? ` [ref=${ref}]` : ''}`
    for (const flag of Array.isArray(node.states) ? node.states : []) text += ` [${flag}]`
    if (typeof node.value === 'string' && node.value !== '') text += `: ${node.value}`
    else if (typeof node.text === 'string' && node.text !== '') text += `: ${node.text}`
    if (!nested) {
      if (add(depth, text) && typeof node.href === 'string' && !plain) add(depth + 1, `/url: ${clip(node.href, 200)}`)
      continue
    }
    const path = frame.path.concat(node.frame)
    if (frame.level >= FRAME_LEVELS || state.frames >= FRAME_LIMIT || path.length > 4) {
      add(depth, `${text} (a frame of another site inside it, not read)`)
      continue
    }
    const inner = await readFrame(tab, c, {
      top: frame.top,
      topPath: frame.topPath,
      key: `${frame.key}|${node.node.join('.')}`,
      hops: frame.hops.concat([{ path: frame.path, node: node.node }]),
      path,
      layout: { width: node.content[4], height: node.content[5] },
      depth: (flat ? frame.depth : depth) + 1,
      level: frame.level + 1,
    }, state)
    if (!inner.lines) {
      add(depth, `${text} (a frame from ${inner.site || 'another site'}: ${inner.note})`)
      continue
    }
    if (!add(depth, `${text} (a frame from ${inner.site})`)) break
    for (const line of inner.lines) out.push(line)
  }
  if (answer.truncated === true) state.truncated = true
  return { site, lines: out }
}

/** Lines of [depth, text] as the outline shows them: a line with deeper lines below it ends with a colon. */
function outlineLines(items) {
  return items.map(([depth, text], index) => {
    const next = items[index + 1]
    return `${'  '.repeat(depth)}- ${text}${next && next[0] > depth && !text.endsWith(':') ? ':' : ''}`
  })
}

/**
 * Fill the frames of other sites a snapshot found in, through the frames channel of the patch (the
 * setting crossSiteFrames): each gets the lines of what it holds, with refs for browser_click,
 * browser_hover and browser_type; a frame that is not read keeps a line saying why.
 */
async function fillFrames(tab, c, value) {
  const lines = String(value.outline).split('\n')
  const state = {
    budget: Math.max(2000, Math.min(Number(c.args.maxChars) || 12_000, 40_000)),
    frames: 0,
    truncated: false,
    options: { interactiveOnly: c.args.interactiveOnly === true, compact: c.args.compact === true },
  }
  const replaced = new Map()
  for (const frame of value.frames) {
    if (!frame || !Number.isInteger(frame.line) || typeof lines[frame.line] !== 'string' || !Array.isArray(frame.path)) continue
    const head = lines[frame.line]
    const note = reason => head.replace(/\):$/, `: ${reason})`)
    if (state.frames >= FRAME_LIMIT || state.budget < 200 || (c.signal && c.signal.aborted)) {
      replaced.set(frame.line, [frame.fallback])
      continue
    }
    if (frame.site !== 'another site' && !agentDecision(`http://${frame.site}/`, c.policy).allowed) {
      replaced.set(frame.line, [note(`its content is not shown: ${agentDecision(`http://${frame.site}/`, c.policy).reason}`)])
      continue
    }
    const read = await readFrame(tab, c, { top: frame.ref, topPath: frame.path, key: frame.ref, hops: [], path: frame.path, layout: frame.layout, depth: frame.depth + 1, level: 1 }, state)
    if (!read.lines) replaced.set(frame.line, [note(read.note)])
    else if (read.lines.length === 0) replaced.set(frame.line, [note('it shows nothing')])
    else replaced.set(frame.line, [head, ...outlineLines(read.lines)])
  }
  const outline = lines.flatMap((line, index) => replaced.get(index) || [line]).join('\n')
  return { ...value, outline, truncated: value.truncated || state.truncated }
}

/**
 * Aim at an element inside a frame of another site by its ref: where the frame is on the page (the page
 * runtime) and where the element is inside it (the patch's reading function, which scrolls it into
 * view), checked against what the snapshot showed. Gives what `prepare` gives for an element of the page.
 */
async function prepareFrameRef(tab, c, ref, force) {
  const entry = tab.frameRefs.get(ref)
  if (!entry) throw fail('STALE_REF', `ref ${ref} is unknown on this page; take a new browser_snapshot`)
  if (!tab.canReadFrames()) throw fail('FRAMES_UNREACHABLE', `ref ${ref} is inside a frame of another site, and acting inside such frames by ref needs the setting crossSiteFrames with the DSH patch of plugin 1.7 or later`)
  const decision = frameAllowed(entry.url, c.policy)
  if (!decision.allowed) throw fail('POLICY_DENIED', `${decision.reason}; the plugin settings decide which sites the agent may use`)
  const what = `${entry.role}${entry.name ? ` ${quoteName(clip(entry.name, 60))}` : ''} in the frame from ${entry.site}`
  const stale = () => fail('STALE_REF', `ref ${ref} (${what}) is no longer there: the frame changed or loaded another page; take a new browser_snapshot`)
  const outer = await tab.call('frameBox', { ref: entry.top, scroll: true })
  if (!samePath(outer.path, entry.topPath)) throw stale()
  const located = await tab.framesRequest({ action: 'locate', path: entry.path, node: entry.node, scroll: true })
  if (!located || located.found !== true || !Array.isArray(located.self) || located.self[0] !== entry.role || String(located.self[1] || '') !== entry.name) throw stale()
  if (!Array.isArray(located.box) || located.box.length !== 4 || !located.meta) throw stale()
  const box = await tab.call('frameBox', { ref: entry.top })
  if (entry.hops.length === 0 && !sameSize(located.viewport, box.layout)) throw stale()
  let x = box.x
  let y = box.y
  let scale = box.scale > 0 ? box.scale : 1
  let visible = { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height }
  for (const hop of entry.hops) {
    const parent = await tab.framesRequest({ action: 'locate', path: hop.path, node: hop.node, scroll: false })
    if (!parent || parent.found !== true || !Array.isArray(parent.content) || parent.content.length !== 6) throw stale()
    const [left, top, width, height, layoutWidth] = parent.content
    x += left * scale
    y += top * scale
    visible = overlap(visible, { left: x, top: y, right: x + width * scale, bottom: y + height * scale })
    scale *= layoutWidth > 0 ? width / layoutWidth : 1
  }
  const [left, top, width, height] = located.box
  if (width <= 0 && height <= 0) throw fail('NOT_VISIBLE', `${what} is not visible (hidden or zero-size); open the menu or section that contains it first`)
  const rect = { left: x + left * scale, top: y + top * scale, right: x + (left + width) * scale, bottom: y + (top + height) * scale }
  const shown = overlap(overlap(rect, visible), { left: 0, top: 0, right: box.viewport.width, bottom: box.viewport.height })
  if (shown.right - shown.left < 1 || shown.bottom - shown.top < 1) throw fail('OUT_OF_VIEW', `${what} is outside the visible part of its frame; scroll the page or the frame (browser_scroll), then try again`)
  const point = { x: (shown.left + shown.right) / 2, y: (shown.top + shown.bottom) / 2 }
  let obscuredBy = ''
  if (!force) {
    obscuredBy = (await tab.call('frameBox', { ref: entry.top, probe: point })).obscuredBy || ''
    if (!obscuredBy && Array.isArray(located.covered)) obscuredBy = `${located.covered[0]}${located.covered[1] ? ` ${quoteName(clip(located.covered[1], 60))}` : ''} inside the frame`
  }
  const meta = located.meta
  const control = meta.tag === 'select' ? 'select'
    : ['checkbox', 'radio', 'range'].includes(meta.type) ? meta.type
      : ['checkbox', 'switch', 'radio'].includes(meta.role) ? meta.role : undefined
  const peers = Array.isArray(located.peers) ? located.peers : [0, -1]
  const locator = entry.hops.length > 0 || !entry.name || entry.name.length > 100 || entry.name.includes('\u2022') || entry.role === 'generic' ? undefined : {
    frames: outer.selectors,
    kind: 'role',
    role: entry.role,
    name: entry.name,
    exact: true,
    ...(peers[0] > 1 && peers[1] >= 0 ? { nth: peers[1] } : {}),
    ...(control ? { control } : {}),
  }
  return {
    ...point,
    box: { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top },
    inViewport: true,
    visible: true,
    obscuredBy,
    meta: { ...meta, description: what, frameField: true },
    description: what,
    viewport: box.viewport,
    foreignFrame: entry.site,
    entry,
    ...(locating(c) && locator ? { locator } : {}),
  }
}

/**
 * Typing into a field inside a frame of another site by its ref: a DevTools click focuses it, the keys
 * go to it, and the frame's reading function checks the result, by length for a field whose value
 * never leaves the frame (passwords, card numbers, codes).
 */
async function typeIntoFrameRef(tab, prepared, text, append, slowly, c) {
  if (!tab.canFrameInput()) throw frameUnreachable(prepared.description, prepared.foreignFrame)
  const entry = prepared.entry
  const look = () => tab.framesRequest({ action: 'locate', path: entry.path, node: entry.node, scroll: false })
  const focused = answer => Boolean(answer && answer.found === true && answer.meta && answer.meta.focused)
  let before = prepared.meta.focused ? await look() : undefined
  // A frame that has only just drawn may let the first click through to the page around it; a
  // second click on a text field changes nothing else, so the focus gets one more try.
  for (let attempt = 0; attempt < 2 && !focused(before); attempt += 1) {
    await tab.frameClick(prepared.x, prepared.y, tab.safeInputScale(prepared.viewport.width), {})
    await sleep(attempt === 0 ? 80 : 250, c.signal)
    before = await look()
  }
  const focus = await tab.call('focusIn', { ref: entry.top })
  if (!focused(before) || !focus.focused) {
    throw fail('FOCUS_REQUIRED', `${prepared.description} did not take the keyboard focus; click it with browser_click, then type again`)
  }
  await tab.holdKeyboard(async () => {
    if (append) {
      await tab.frameKey(isMacPlatform() ? 'Down' : 'End', [isMacPlatform() ? 'meta' : 'control'])
    } else if (before.meta.valueLength > 0) {
      await tab.frameKey('a', [isMacPlatform() ? 'meta' : 'control'])
      if (text === '') await tab.frameKey('Backspace', [])
    }
    if (slowly) {
      for (const char of [...text]) {
        await tab.frameKey(char === '\n' ? 'Enter' : char, [])
        await sleep(30, c.signal)
      }
    } else if (text !== '') {
      await tab.frameText(text)
    }
  }, { borrow: true })
  const after = await look().catch(() => undefined)
  if (!after || after.found !== true || !after.meta) return { method: 'devtools', verified: false }
  const expected = append ? `${before.meta.value}${text}` : text
  const verified = after.meta.valueLength === (append ? before.meta.valueLength : 0) + text.length
    || (!after.meta.secret && !before.meta.secret && squashText(after.meta.value) === squashText(expected))
  return { method: 'devtools', verified }
}

function evalWrapper(source) {
  const body = source.trim().replace(/;\s*$/, '')
  if (/^(async\s+)?function\b/.test(body) || /^(async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(body)) return body
  if (/\breturn\b/.test(body) || /;/.test(body)) return `async () => { ${body} }`
  return `() => (${body})`
}
