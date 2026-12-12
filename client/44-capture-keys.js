/* ---------------- captures ---------------- */

/** NativeImage → PNG data URL. A sandboxed renderer has no Buffer, so toDataURL comes first. */
function encodeCapture(image) {
  try {
    const dataUrl = image.toDataURL()
    if (typeof dataUrl === 'string' && dataUrl.indexOf(',') > 0) return dataUrl
  } catch (_) { /* fall through */ }
  try {
    const png = image.toPNG()
    if (png && png.byteLength > 0) return `data:image/png;base64,${base64FromBytes(new Uint8Array(png))}`
  } catch (_) { /* no binary support */ }
  return ''
}

function decodeImage(source) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(fail('CAPTURE_FAILED', 'the capture could not be decoded'))
    image.src = source
  })
}

function newCanvas(width, height) {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  return canvas
}

/** An unpainted guest yields transparent pixels; a white page is opaque. */
function isTransparentCapture(image) {
  try {
    const probe = newCanvas(48, 48)
    const context = probe.getContext('2d', { willReadFrequently: true })
    context.drawImage(image, 0, 0, 48, 48)
    const pixels = context.getImageData(0, 0, 48, 48).data
    let clear = 0
    for (let index = 3; index < pixels.length; index += 4) if (pixels[index] < 8) clear += 1
    return clear / (pixels.length / 4) > 0.97
  } catch (_) {
    return false
  }
}

/** Crop a source image (in its pixel space) onto a white canvas. */
function cropImage(image, sx, sy, sw, sh) {
  const width = Math.max(1, Math.round(sw))
  const height = Math.max(1, Math.round(sh))
  const canvas = newCanvas(width, height)
  const context = canvas.getContext('2d')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, width, height)
  context.drawImage(image, Math.round(sx), Math.round(sy), width, height, 0, 0, width, height)
  return canvas
}

function fitCanvas(canvas, maxEdge) {
  const edge = Math.max(canvas.width, canvas.height)
  if (!maxEdge || edge <= maxEdge) return { canvas, scaled: false }
  const ratio = maxEdge / edge
  const out = newCanvas(canvas.width * ratio, canvas.height * ratio)
  const context = out.getContext('2d')
  context.imageSmoothingQuality = 'high'
  context.drawImage(canvas, 0, 0, out.width, out.height)
  return { canvas: out, scaled: true }
}

function canvasBase64(canvas, mediaType, quality) {
  const type = mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png'
  const url = type === 'image/jpeg'
    ? canvas.toDataURL(type, typeof quality === 'number' && quality > 0 && quality <= 1 ? quality : 0.9)
    : canvas.toDataURL(type)
  return url.slice(url.indexOf(',') + 1)
}

function canvasBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(fail('CAPTURE_FAILED', 'the image could not be encoded'))), 'image/png')
  })
}

/* ---------------- keys ---------------- */

const MODIFIER_NAMES = { control: 'control', ctrl: 'control', shift: 'shift', alt: 'alt', option: 'alt', meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta' }
const KEY_ALIASES = {
  esc: 'Escape', escape: 'Escape', return: 'Enter', enter: 'Enter', tab: 'Tab', space: ' ', spacebar: ' ',
  backspace: 'Backspace', delete: 'Delete', del: 'Delete', insert: 'Insert', home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
}
const ELECTRON_KEYS = {
  Escape: 'Escape', Enter: 'Enter', Tab: 'Tab', ' ': 'Space', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
}
const KEY_TEXT = { Enter: '\r', Tab: '\t', ' ': ' ' }
/** DOM code and Windows virtual key of named keys, for DevTools key events. */
const DEVTOOLS_KEYS = {
  Escape: ['Escape', 27], Enter: ['Enter', 13], Tab: ['Tab', 9], ' ': ['Space', 32], Backspace: ['Backspace', 8], Delete: ['Delete', 46], Insert: ['Insert', 45],
  Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39],
}
const DEVTOOLS_MODIFIERS = { alt: 1, control: 2, meta: 4, shift: 8 }
const DEVTOOLS_BUTTONS = { left: 1, right: 2, middle: 4 }
/** macOS runs editing shortcuts from the menu, which DevTools key events bypass. */
const MAC_EDIT_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' }

function devtoolsModifiers(modifiers) {
  return (modifiers || []).reduce((bits, name) => bits | (DEVTOOLS_MODIFIERS[String(name).toLowerCase()] || 0), 0)
}

/**
 * Mouse and touch commands with page CSS pixels turned into DevTools input points: a touch device
 * scaled to fit the panel takes its input in scaled points, unlike browser zoom.
 */
function scaledInput(commands, factor) {
  if (factor === 1) return commands
  return commands.map((command) => {
    const params = command.params
    if (command.method === 'Input.dispatchMouseEvent') return { method: command.method, params: { ...params, x: params.x * factor, y: params.y * factor } }
    if (command.method === 'Input.dispatchTouchEvent') return { method: command.method, params: { ...params, touchPoints: params.touchPoints.map(point => ({ ...point, x: point.x * factor, y: point.y * factor })) } }
    return command
  })
}

/** Input.dispatchKeyEvent commands for one key press with modifiers held. */
function devtoolsKeyCommands(key, modifiers) {
  const held = (modifiers || []).map(name => String(name).toLowerCase())
  let [code, keyCode] = DEVTOOLS_KEYS[key] || ['', 0]
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) [code, keyCode] = [key, 111 + Number(key.slice(1))]
  else if (/^[A-Za-z]$/.test(key)) [code, keyCode] = [`Key${key.toUpperCase()}`, key.toUpperCase().charCodeAt(0)]
  else if (/^[0-9]$/.test(key)) [code, keyCode] = [`Digit${key}`, key.charCodeAt(0)]
  const chord = held.includes('control') || held.includes('meta') || held.includes('alt')
  const text = chord ? '' : key === 'Enter' ? '\r' : [...key].length === 1 ? key : ''
  const base = { key, code, windowsVirtualKeyCode: keyCode, modifiers: devtoolsModifiers(held) }
  const down = text ? { type: 'keyDown', ...base, text, unmodifiedText: text } : { type: 'rawKeyDown', ...base }
  const command = MAC_EDIT_COMMANDS[key.toLowerCase()]
  if (command && held.length === 1 && held[0] === 'meta' && isMacPlatform()) down.commands = [command]
  return [
    { method: 'Input.dispatchKeyEvent', params: down },
    { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...base } },
  ]
}

function isMacPlatform() {
  try {
    return /mac/i.test(navigator.platform || navigator.userAgentData?.platform || '')
  } catch (_) {
    return false
  }
}

/** "Control+Shift+A" → { key: 'A', modifiers: ['control', 'shift'] } with DOM key names. */
function parseKey(combo) {
  const text = String(combo)
  const parts = text === '+' ? ['+'] : text.endsWith('++') ? [...text.slice(0, -2).split('+'), '+'] : text.split('+')
  const modifiers = []
  let key = ''
  parts.forEach((part, index) => {
    const lower = part.toLowerCase()
    if (index < parts.length - 1) {
      const name = lower === 'commandorcontrol' || lower === 'cmdorctrl' ? (isMacPlatform() ? 'meta' : 'control') : MODIFIER_NAMES[lower]
      if (!name) throw fail('INVALID_ARGS', `"${part}" is not a modifier key (use Control, Shift, Alt or Meta)`)
      if (!modifiers.includes(name)) modifiers.push(name)
      return
    }
    if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(part)) key = part.toUpperCase()
    else key = KEY_ALIASES[lower] || (part.length === 1 ? part : part.charAt(0).toUpperCase() + part.slice(1))
  })
  if (!key) throw fail('INVALID_ARGS', 'the key is empty')
  if (/^[A-Za-z]$/.test(key) && modifiers.length > 0) key = modifiers.includes('shift') ? key.toUpperCase() : key.toLowerCase()
  return { key, modifiers }
}
