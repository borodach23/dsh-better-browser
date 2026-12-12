/* ---------------- DSH keyboard focus ----------------
 * A click, el.focus() or autofocus in a webview moves the DSH window's keyboard focus into the page,
 * so an agent at work there takes it from the chat field the user types in. A tab remembers the field
 * it was taken from and hands the focus back: at once while the user has a draft there they typed
 * into lately, on the first key the page lock swallows otherwise (until then the page keeps the focus
 * its widgets need), and when the agent is done with the tab. The agent's text goes in without the
 * focus (insertText, native keys, DOM); only DevTools keys need it, because the patch requires it.
 * With the patch's focus emulation the page stays focused for itself, so the focus goes back at once
 * every time and DevTools keys borrow it for the moment they are sent. */

/** A draft typed into this recently means the user is writing in DSH. */
const TYPING_MS = 30_000
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'email', 'tel', 'password', 'number'])

/** The DSH text field the user focused last, its caret when it lost focus, and when they typed or hit the lock. */
const hostFocus = { field: null, caret: null, typedAt: 0, blockedAt: 0, stop: undefined }

/** The element with the DSH window's keyboard focus, through open shadow roots; a webview ends the walk. */
function deepActiveElement() {
  try {
    let el = document.activeElement
    while (el && el.localName !== 'webview' && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement
    return el || null
  } catch (_) {
    return null
  }
}

function isTextField(el) {
  if (!el || el.disabled || el.readOnly) return false
  if (el.isContentEditable) return true
  const tag = String(el.localName || el.tagName || '').toLowerCase()
  return tag === 'textarea' || (tag === 'input' && TEXT_INPUT_TYPES.has(String(el.type || '').toLowerCase()))
}

function hasDraft(el) {
  try {
    return String((typeof el.value === 'string' ? el.value : el.textContent) || '').trim() !== ''
  } catch (_) {
    return false
  }
}

/** Whether the user writes in DSH now: a draft they typed into lately, or keys the page lock just swallowed. */
function userTypesInDsh() {
  const now = Date.now()
  if (now - hostFocus.blockedAt < TYPING_MS) return true
  return now - hostFocus.typedAt < TYPING_MS && Boolean(hostFocus.field) && hasDraft(hostFocus.field)
}

function selectionOf(el) {
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document
  return root && typeof root.getSelection === 'function' ? root.getSelection() : null
}

function saveCaret(el) {
  try {
    if (typeof el.selectionStart === 'number') return { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }
    const selection = selectionOf(el)
    if (selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0)
      if (el.contains(range.startContainer)) return { range: range.cloneRange() }
    }
  } catch (_) { /* no caret to keep */ }
  return null
}

/** Focus a DSH text field with its caret where the user left it; false when it cannot take focus (gone, hidden, inert). */
function focusField(el, caret) {
  try {
    if (!el || !el.isConnected) return false
    if (caret && caret.range && el.contains(caret.range.startContainer)) {
      // an editable keeps a selection that is inside it when focused, instead of jumping to the start
      const selection = selectionOf(el)
      if (selection) {
        selection.removeAllRanges()
        selection.addRange(caret.range)
      }
    }
    el.focus({ preventScroll: true })
    if (caret && typeof caret.start === 'number' && typeof el.setSelectionRange === 'function') el.setSelectionRange(caret.start, caret.end, caret.direction || 'none')
    return deepActiveElement() === el
  } catch (_) {
    return false
  }
}

function chatComposer(sessionId) {
  try {
    return composerEditable(cardFor(sessionId))
  } catch (_) {
    return null
  }
}

/** The DSH text field the user is in right now, to put the focus back after something moves it. */
function typingSpot() {
  const field = deepActiveElement()
  return isTextField(field) ? { field, caret: saveCaret(field) } : null
}

function backToTyping(spot) {
  if (spot && deepActiveElement() !== spot.field && !isTextField(deepActiveElement())) focusField(spot.field, spot.caret)
}

/** Follow the DSH text field the user types in; installed with the first tab, removed with the manager. */
function watchHostFocus() {
  if (hostFocus.stop) return
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  const note = () => {
    const el = deepActiveElement()
    if (isTextField(el)) hostFocus.field = el
  }
  note()
  document.addEventListener('focusin', note, options)
  document.addEventListener('focusout', (event) => {
    const el = typeof event.composedPath === 'function' ? event.composedPath()[0] : event.target
    if (el && el === hostFocus.field) hostFocus.caret = saveCaret(el)
  }, options)
  document.addEventListener('keydown', () => {
    const el = deepActiveElement()
    if (!isTextField(el)) return
    hostFocus.field = el
    hostFocus.typedAt = Date.now()
  }, options)
  hostFocus.stop = () => {
    controller.abort()
    Object.assign(hostFocus, { field: null, caret: null, typedAt: 0, blockedAt: 0, stop: undefined })
  }
}
