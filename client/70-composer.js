/* ------------------------------------------------------------------ */
/* Composer bridge: picked elements, regions, screenshots, quotes and */
/* console messages go into the chat composer of the tab's chat. Each */
/* selection is also stored by the host so the agent can read its     */
/* full details with browser_user_selections.                         */
/* ------------------------------------------------------------------ */

const composers = new Map()

/** Invisible seat in conversation.composer.dock that keeps each chat's input actions. */
function ComposerSeat(props) {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const actions = props.inputActions
  const marker = useRef(null)
  useLayoutEffect(() => {
    if (!sessionId || !actions) return undefined
    const entry = { actions, marker }
    composers.set(sessionId, entry)
    return () => {
      if (composers.get(sessionId) === entry) composers.delete(sessionId)
    }
  }, [sessionId, actions])
  return h('span', { ref: marker, hidden: true, 'data-dsh-better-browser': 'seat', 'data-session': sessionId, style: { display: 'none' } })
}

function addressableCard(card) {
  if (!card || !card.isConnected) return false
  if (card.closest('[inert], [hidden]')) return false
  const box = card.getBoundingClientRect()
  return box.width >= 4 && box.height >= 4
}

/** The composer card that is really on screen (hidden chats stay mounted but do not hit-test). */
function onScreenCard() {
  const cards = [...document.querySelectorAll('[data-composer-card]')].filter(addressableCard)
  for (const card of cards) {
    const box = card.getBoundingClientRect()
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) continue
    const hit = document.elementFromPoint(x, y)
    if (hit && (hit === card || card.contains(hit))) return card
  }
  return cards[0]
}

/** The composer card of one chat: near its seat when that resolves, otherwise the one on screen. */
function cardFor(sessionId) {
  const entry = sessionId ? composers.get(sessionId) : undefined
  let node = entry?.marker?.current
  for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
    if (node.matches && node.matches('[data-composer-card]')) return addressableCard(node) ? node : undefined
    const found = node.querySelectorAll ? [...node.querySelectorAll('[data-composer-card]')] : []
    if (found.length === 1) return addressableCard(found[0]) ? found[0] : undefined
    if (found.length > 1) break
  }
  return manager.mountedSession() === sessionId ? onScreenCard() : undefined
}

function composerEditable(card) {
  if (!card) return null
  return card.querySelector('[contenteditable="true"]') || card.querySelector('textarea')
}

function focusComposer(sessionId) {
  try {
    const editable = composerEditable(cardFor(sessionId))
    if (editable) editable.focus({ preventScroll: true })
    return Boolean(editable)
  } catch (_) {
    return false
  }
}

function nextFrame() {
  return new Promise(resolve => requestAnimationFrame(() => resolve()))
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch (_) { /* fall back to a selection copy */ }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
  document.body.appendChild(area)
  try {
    area.select()
    return document.execCommand('copy') === true
  } catch (_) {
    return false
  } finally {
    area.remove()
  }
}

function insertPlain(actions, text) {
  try {
    const span = typeof actions.captureInsertion === 'function' ? actions.captureInsertion() : undefined
    return actions.insertText(text, span) !== false
  } catch (_) {
    return false
  }
}

/** Insert a quote into the chat's composer. Returns 'quote' | 'text' | 'clipboard' | 'failed'. */
async function sendQuote(sessionId, text, summary) {
  const entry = composers.get(sessionId)
  const actions = entry && entry.actions
  if (actions && typeof actions.insertQuote === 'function') {
    try {
      if (actions.insertQuote(text, summary) !== false) return 'quote'
    } catch (error) {
      console.warn(LOG, 'insertQuote failed', error)
    }
  }
  if (actions && typeof actions.insertText === 'function') {
    const block = `${text.split(/\r\n?|\n/).map(line => `> ${line}`).join('\n')}\n\n`
    focusComposer(sessionId)
    if (composers.get(sessionId)?.actions === actions && insertPlain(actions, block)) return 'text'
    await nextFrame()
    if (composers.get(sessionId)?.actions === actions && insertPlain(actions, block)) return 'text'
  }
  return (await copyText(text)) ? 'clipboard' : 'failed'
}

/**
 * Attach an image through DSH's document paste route, which addresses exactly one
 * visible composer: the one that last held focus. Focusing the chat's editor first
 * makes that the right one; the event starts outside any editable control.
 */
async function attachImage(sessionId, blob, name) {
  const card = cardFor(sessionId)
  if (!card) return false
  let transfer
  try {
    const file = new File([blob], name, { type: blob.type || 'image/png', lastModified: Date.now() })
    transfer = new DataTransfer()
    transfer.items.add(file)
  } catch (_) {
    return false
  }
  const editable = composerEditable(card)
  if (!editable) return false
  try { editable.focus({ preventScroll: true }) } catch (_) { return false }
  await nextFrame()
  try {
    // A chat switch during the frame must not paste into the newly focused draft.
    if (cardFor(sessionId) !== card || !editable.contains(document.activeElement)) return false
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: transfer })
    if (!event.clipboardData) return false
    return document.body.dispatchEvent(event) === false
  } catch (error) {
    console.warn(LOG, 'image paste failed', error)
    return false
  }
}

/* ---------------- selection payloads ---------------- */

function pageHeader(kindLabel, tab, extra, id) {
  const state = tab.state
  const title = clip(state.title || hostOf(state.url), 120)
  const page = title && title !== state.url ? `«${title}» (${state.url})` : state.url
  return `${id ? `[browser selection ${id}] ` : ''}${kindLabel}${extra ? ` ${extra}` : ''} — ${page}`
}

function fence(code, lang) {
  const text = String(code || '')
  let ticks = '```'
  for (const match of text.matchAll(/`{3,}/g)) {
    if (match[0].length >= ticks.length) ticks = `${match[0]}\``
  }
  return `${ticks}${lang || ''}\n${text}\n${ticks}`
}

function elementLabel(pick) {
  const tag = pick.tag || 'element'
  const id = pick.id ? `#${pick.id}` : ''
  const classes = Array.isArray(pick.classes) && pick.classes.length ? `.${pick.classes.slice(0, 2).join('.')}` : ''
  return `<${tag}${id}${classes}>`
}

function componentLine(component) {
  if (!component || !component.name) return ''
  return `<${component.name}>${component.framework ? ` (${component.framework})` : ''}${component.source ? ` — ${component.source}` : ''}`
}

function elementText(tab, pick, id) {
  const lines = [pageHeader(t('q.element'), tab, elementLabel(pick), id)]
  if (pick.selector) lines.push(`${t('q.selector')}: \`${pick.selector}\``)
  const component = componentLine(pick.component)
  if (component) lines.push(`${t('q.component')}: ${component}`)
  if (pick.role || pick.name) lines.push(`${pick.role || pick.tag || t('q.element')}${pick.name ? ` "${clip(pick.name, 120)}"` : ''}`)
  if (pick.box) lines.push(`${t('q.size')}: ${Math.round(pick.box.width)}×${Math.round(pick.box.height)}`)
  const text = String(pick.text || '').replace(/\s+/g, ' ').trim()
  if (text && text !== clip(pick.name || '', 120)) lines.push(`${t('q.textLabel')}: "${clip(text, 300)}"`)
  if (pick.html) lines.push(fence(clip(pick.html, 1500), 'html'))
  if (id) lines.push(t('q.details', { id }))
  return lines.join('\n')
}

function imageLine(id, path, attached) {
  if (attached) return `${t('q.image')}: ${t('q.imageAttached')}`
  if (path) return `${t('q.image')}: ${path}`
  return ''
}

async function storeSelection(tab, kind, title, data, image) {
  const state = tab.state
  try {
    return await postCapture({
      sessionId: tab.session.id,
      kind,
      title: clip(title, 300),
      url: state.url,
      pageTitle: state.title,
      data,
      ...(image ? { imageBase64: canvasBase64(image), imageSize: { width: image.width, height: image.height } } : {}),
    })
  } catch (error) {
    console.warn(LOG, 'the selection was not stored on the host', error)
    return {}
  }
}

function reportDelivery(tab, how, okText, imageWarning = '') {
  if (how === 'quote' || how === 'text') {
    if (imageWarning) tab.toast(imageWarning, { kind: 'error' })
    else tab.toast(okText)
    return
  }
  const message = t(how === 'clipboard' ? 'chat.unavailable' : 'chat.noComposer')
  tab.toast(message, { kind: 'error' })
}

/** Only claim a fallback file when the host actually returned one. */
function imageWarning(saved, attached) {
  if (attached) return ''
  if (!saved.path) return t('image.missing')
  return settings().attachScreenshots ? t('image.savedInstead') : ''
}

async function deliverImage(tab, canvas, id, name) {
  if (!settings().attachScreenshots) return false
  try {
    const blob = await canvasBlob(canvas)
    return await attachImage(tab.session.id, blob, name)
  } catch (_) {
    return false
  }
}

/** One picked element (from the picker or the context menu). */
async function sendElement(tab, pick) {
  const data = { ...pick }
  const saved = await storeSelection(tab, 'element', elementLabel(pick), data)
  const text = elementText(tab, pick, saved.id)
  const summary = {
    label: t('q.element'),
    title: pick.component && pick.component.name ? `<${pick.component.name}>` : elementLabel(pick),
    detail: hostOf(tab.state.url),
    body: text,
  }
  reportDelivery(tab, await sendQuote(tab.session.id, text, summary), t('picked'))
}

/** A dragged region: crop of the painted frame plus the elements and text inside it. */
async function sendRegion(tab, rect, frame) {
  let info
  try {
    info = await tab.call('region', rect)
  } catch (_) {
    info = { elements: [], text: '' }
  }
  const size = `${Math.round(rect.width)}×${Math.round(rect.height)}`
  const saved = await storeSelection(tab, 'region', size, { rect, elements: info.elements, text: info.text }, frame)
  const attached = await deliverImage(tab, frame, saved.id, `browser-region-${saved.id || Date.now().toString(36)}.png`)
  const lines = [pageHeader(t('q.region'), tab, size, saved.id)]
  const image = imageLine(saved.id, saved.path, attached)
  if (image) lines.push(image)
  if (Array.isArray(info.elements) && info.elements.length) {
    lines.push(`${t('q.elements')}:`)
    for (const el of info.elements.slice(0, 12)) lines.push(`- ${el.role || el.tag || t('q.element')}${el.name ? ` "${clip(el.name, 80)}"` : ''}${el.selector ? ` — \`${el.selector}\`` : ''}`)
  }
  if (info.text) lines.push(`${t('q.textLabel')}: "${clip(String(info.text).replace(/\s+/g, ' ').trim(), 600)}"`)
  if (saved.id) lines.push(t('q.details', { id: saved.id }))
  const text = lines.join('\n')
  const summary = { label: t('q.region'), title: size, detail: hostOf(tab.state.url), body: text }
  reportDelivery(tab, await sendQuote(tab.session.id, text, summary), t('region.added'), imageWarning(saved, attached))
}

/** A screenshot of the visible area or the whole page. */
async function sendScreenshot(tab, canvas, fullPage) {
  const size = `${canvas.width}×${canvas.height}`
  const saved = await storeSelection(tab, 'screenshot', size, { width: canvas.width, height: canvas.height, fullPage }, canvas)
  const attached = await deliverImage(tab, canvas, saved.id, `browser-screenshot-${saved.id || Date.now().toString(36)}.png`)
  const lines = [pageHeader(t('q.screenshot'), tab, size, saved.id)]
  const image = imageLine(saved.id, saved.path, attached)
  if (image) lines.push(image)
  const text = lines.join('\n')
  reportDelivery(tab, await sendQuote(tab.session.id, text, { label: t('q.screenshot'), title: size, detail: hostOf(tab.state.url), body: text }), t(attached ? 'shot.added' : 'shot.pathAdded'), imageWarning(saved, attached))
}

/** The page text the user selected. */
async function sendTextSelection(tab, selection) {
  const body = String(selection.text || '').trim()
  if (!body) {
    tab.toast(t('quote.empty'))
    return
  }
  const saved = await storeSelection(tab, 'text', clip(body.replace(/\s+/g, ' '), 120), { text: clip(body, 20_000), context: selection.context || '' })
  const state = tab.state
  const text = `${pageHeader(t('q.text'), tab, '', saved.id)}\n${clip(body, 20_000)}`
  const summary = { label: t('q.text'), title: clip(state.title || hostOf(state.url), 80), detail: hostOf(state.url), body: clip(body, 4000) }
  reportDelivery(tab, await sendQuote(tab.session.id, text, summary), t('quote.added'))
}

/** Console entries chosen in the console panel. */
async function sendConsole(tab, entries) {
  const list = entries.slice(-50)
  if (list.length === 0) return
  const rendered = list.map(entry => `[${entry.level}] ${clip(entry.text, 1500)}${entry.source ? ` (${clip(entry.source, 200)}${entry.line ? `:${entry.line}` : ''})` : ''}${entry.count > 1 ? ` ×${entry.count}` : ''}`)
  const saved = await storeSelection(tab, 'console', `${list.length}`, { entries: list.map(entry => ({ level: entry.level, text: clip(entry.text, 4000), source: entry.source, line: entry.line, count: entry.count })) })
  const lines = [pageHeader(t('q.console'), tab, `(${list.length})`, saved.id), fence(rendered.join('\n'), 'text')]
  const text = lines.join('\n')
  reportDelivery(tab, await sendQuote(tab.session.id, text, { label: t('q.console'), title: `${list.length}`, detail: hostOf(tab.state.url), body: text }), t('q.consoleAdded'))
}

/** Human-readable bullet lines for a design-mode result (pure, so it is unit-tested). */
function designEditLines(result) {
  const lines = []
  const edits = Array.isArray(result.edits) ? result.edits : []
  const annotations = Array.isArray(result.annotations) ? result.annotations : []
  for (const edit of edits.slice(0, 40)) {
    if (edit.kind === 'text') {
      const where = edit.component && edit.component.name ? ` (${componentLine(edit.component)})` : ''
      lines.push(`- ${t('q.textLabel')} \`${edit.selector}\`${where}: "${clip(edit.before, 160)}" → "${clip(edit.after, 160)}"`)
    } else if (edit.kind === 'style') {
      lines.push(`- ${t('q.style')} \`${edit.selector}\` ${edit.property}: ${clip(edit.before, 80)} → ${clip(edit.after, 80)}`)
    } else if (edit.kind === 'hide') {
      lines.push(`- ${t('q.hide')} \`${edit.selector}\``)
    }
  }
  for (const ann of annotations.slice(0, 40)) {
    if (ann.kind === 'note') lines.push(`- ${t('q.note')} @${ann.point.x},${ann.point.y}${ann.selector ? ` \`${ann.selector}\`` : ''}${ann.text ? `: ${clip(ann.text, 200)}` : ''}`)
    else if (ann.kind === 'box') lines.push(`- ${t('q.box')} ${ann.rect.width}×${ann.rect.height}${ann.selector ? ` \`${ann.selector}\`` : ''}${ann.text ? `: ${clip(ann.text, 200)}` : ''}`)
    else if (ann.kind === 'freehand') lines.push(`- ${t('q.freehand')} @${ann.rect.x},${ann.rect.y} ${ann.rect.width}×${ann.rect.height}${ann.selector ? ` \`${ann.selector}\`` : ''}`)
    else if (ann.kind === 'arrow') lines.push(`- ${t('q.arrow')}${ann.text ? `: ${clip(ann.text, 200)}` : ''}`)
  }
  return lines
}

/** Direct edits (text/style/hide) and annotations from design mode, with an annotated screenshot. */
async function sendDesignEdit(tab, result, frame) {
  const edits = Array.isArray(result.edits) ? result.edits : []
  const annotations = Array.isArray(result.annotations) ? result.annotations : []
  const note = clip(String(result.note || ''), 2000)
  const title = t('design.summary', { edits: edits.length, notes: annotations.length })
  const saved = await storeSelection(tab, 'design-edit', title, { edits, annotations, note }, frame)
  const attached = frame ? await deliverImage(tab, frame, saved.id, `browser-design-${saved.id || Date.now().toString(36)}.png`) : false
  const lines = [pageHeader(t('q.design'), tab, title, saved.id)]
  const image = imageLine(saved.id, saved.path, attached)
  if (image) lines.push(image)
  const body = designEditLines(result)
  if (body.length) lines.push(...body)
  if (note) lines.push(`${t('q.note')}: ${clip(note, 500)}`)
  if (saved.id) lines.push(t('q.details', { id: saved.id }))
  const text = lines.join('\n')
  reportDelivery(tab, await sendQuote(tab.session.id, text, { label: t('q.design'), title, detail: hostOf(tab.state.url), body: text }), t('design.added'), frame && imageWarning(saved, attached))
}

/** A recorded user flow as a numbered step list (pure, so it is unit-tested). */
function flowStepsText(result) {
  const steps = Array.isArray(result.steps) ? result.steps : []
  return steps.map((step, index) => {
    const seconds = ((Number(step.t) || 0) / 1000).toFixed(1)
    const at = currentLocale() === 'ru' ? `${seconds.replace('.', ',')} с` : `${seconds}s`
    const action = ['navigate', 'goto', 'input', 'submit', 'key', 'click'].includes(step.type) ? t(`q.step.${step.type}`) : step.type
    const prefix = `${index + 1}. [${at}] ${action}`
    const where = step.selector ? ` \`${step.selector}\`` : ''
    const label = step.name ? ` "${clip(step.name, 60)}"` : ''
    if (step.type === 'navigate' || step.type === 'goto') return `${prefix} → ${clip(step.url, 200)}`
    if (step.type === 'input') return `${prefix}${where}${label} = ${clip(String(step.value ?? ''), 120)}`
    if (step.type === 'key') return `${prefix} ${step.key}${where}`
    return `${prefix}${where}${label}${step.expanded != null && step.expanded !== '' ? ` (aria-expanded=${step.expanded})` : ''}`
  }).join('\n')
}

/** A recorded user flow: steps, network, console errors and a final screenshot. */
async function sendFlow(tab, result, frame) {
  const steps = Array.isArray(result.steps) ? result.steps : []
  let network = []
  try { network = ((await tab.call('network', { limit: 40 })) || {}).entries || [] } catch (_) { network = [] }
  const failures = network.filter(entry => Number(entry.status) >= 400 || entry.failed)
  const consoleErrors = (tab.console || []).filter(entry => entry.level === 'error' || entry.level === 'warning').slice(-20)
  const title = t('flow.summary', { steps: steps.length })
  const data = {
    startUrl: result.startUrl,
    url: result.url,
    durationMs: result.durationMs,
    steps,
    network: network.slice(-40).map(entry => ({ method: entry.method, url: entry.url, status: entry.status, type: entry.type, failed: entry.failed === true })),
    console: consoleErrors.map(entry => ({ level: entry.level, text: clip(entry.text, 500), source: entry.source, line: entry.line })),
  }
  const saved = await storeSelection(tab, 'flow-recording', title, data, frame)
  const attached = frame ? await deliverImage(tab, frame, saved.id, `browser-flow-${saved.id || Date.now().toString(36)}.png`) : false
  const lines = [pageHeader(t('q.flow'), tab, title, saved.id)]
  const image = imageLine(saved.id, saved.path, attached)
  if (image) lines.push(image)
  if (steps.length) lines.push(fence(flowStepsText(result), 'text'))
  if (failures.length) lines.push(`${t('flow.failed')}: ${failures.slice(0, 8).map(entry => `${entry.status || 'ERR'} ${clip(entry.url, 120)}`).join('; ')}`)
  if (consoleErrors.length) lines.push(`${t('q.console')}: ${consoleErrors.slice(0, 5).map(entry => `[${entry.level}] ${clip(entry.text, 160)}`).join(' | ')}`)
  if (saved.id) lines.push(t('q.details', { id: saved.id }))
  const text = lines.join('\n')
  reportDelivery(tab, await sendQuote(tab.session.id, text, { label: t('q.flow'), title, detail: hostOf(tab.state.url), body: text }), t('flow.added'), frame && imageWarning(saved, attached))
}

/** Page zoom between the guest's CSS pixels and the embedder's pixels. */
function pageZoom(tab) {
  const state = tab.state
  return (state.emulation ? state.fit : state.zoom) || 1
}

/**
 * Capture the painted frame, optionally cropped to a rectangle given in embedder
 * pixels relative to the webview, at device resolution capped by screenshotMaxEdge.
 */
async function captureVisible(tab, rect) {
  const image = await tab.captureFrame()
  const bounds = tab.requireElement().getBoundingClientRect()
  const scale = (image.naturalWidth || image.width) / Math.max(1, bounds.width)
  const area = rect || { x: 0, y: 0, width: bounds.width, height: bounds.height }
  const canvas = cropImage(image, area.x * scale, area.y * scale, area.width * scale, area.height * scale)
  return fitCanvas(canvas, Math.max(400, Number(settings().screenshotMaxEdge) || 1600)).canvas
}

async function captureFullPage(tab) {
  const { canvas } = await stitchFullPage(tab)
  const widthFactor = canvas.width > 2000 ? 2000 / canvas.width : 1
  const heightFactor = canvas.height * widthFactor > 8000 ? 8000 / (canvas.height * widthFactor) : 1
  return scaleCanvas(canvas, widthFactor * heightFactor)
}
