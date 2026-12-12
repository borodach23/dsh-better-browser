/* ------------------------------------------------------------------ */
/* Page runtime. Serialized with Function#toString and installed into */
/* the guest page's main world through webview.executeJavaScript, so  */
/* it must not reference anything outside its own body.               */
/* ------------------------------------------------------------------ */

/**
 * How captured traffic hides secrets. The page runtime gets it serialized next to it (so it must
 * not reference anything outside its own body either) for what its hooks capture; the client uses
 * it for what the network channel of the DSH patch returns, which never goes into the page.
 * `typed` is what the user typed into the password, one-time code and card fields of the page.
 */
function secretKit() {
  'use strict'
  /** Field names whose values captured traffic never shows, matched on the name split at camelCase. */
  const SECRET_FIELD = /pass(?:word|wd|phrase|code)|^pass$|pwd|secret|token|credential|^auth(?:orization)?$|(?:api|private|access|client)[_-]?key|session[_-]?(?:id|key)|card[_-]?num|cc[_-]?num|cvc|cvv|csc|security[_-]?code|(?:^|[^a-z])(?:otp|ssn|pin)(?:$|[^a-z])/
  const secretField = name => SECRET_FIELD.test(String(name).replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase())
  const MASK = '••••'

  function withoutTyped(text, typed) {
    let out = text
    for (const secret of Array.isArray(typed) ? typed : []) {
      if (typeof secret !== 'string' || secret.length < 3) continue
      for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) out = out.split(form).join(MASK)
    }
    return out
  }

  /** A JSON string or number after a key; the text is masked in place, so long numbers and broken JSON stay as they were. */
  const JSON_FIELD = /"((?:[^"\\\n]|\\.){1,200})"(\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*)/g

  /** Form-encoded pairs with the values of secret fields taken out. */
  function maskPairs(text) {
    return text.split('&').map((pair) => {
      const at = pair.indexOf('=')
      if (at <= 0) return pair
      let key = pair.slice(0, at)
      try { key = decodeURIComponent(key.replace(/\+/g, ' ')) } catch (_) { /* keep it encoded */ }
      return secretField(key) && at < pair.length - 1 ? `${pair.slice(0, at)}=${MASK}` : pair
    }).join('&')
  }

  /** Captured text (its first `max` characters) with secret fields (JSON or form fields) and typed secrets taken out. */
  function maskText(text, typed, max = 262144) {
    let out = String(text).slice(0, max)
    const trimmed = out.trim()
    if (out.includes('"')) {
      out = out.replace(JSON_FIELD, (match, key, colon, value) => {
        let name = key
        try { name = JSON.parse(`"${key}"`) } catch (_) { /* keep it escaped */ }
        return value !== '""' && secretField(name) ? `"${key}"${colon}"${MASK}"` : match
      })
    } else if (/^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(trimmed)) {
      out = maskPairs(trimmed)
    }
    return withoutTyped(out, typed)
  }

  /** An address with the values of secret query and fragment parameters and typed secrets taken out. */
  function maskUrl(url, typed) {
    const text = String(url)
    const query = text.indexOf('?')
    const hash = text.indexOf('#')
    const end = hash < 0 ? text.length : hash
    let out = query >= 0 && query < end ? `${text.slice(0, query + 1)}${maskPairs(text.slice(query + 1, end))}` : text.slice(0, end)
    if (hash >= 0) out += `#${maskPairs(text.slice(hash + 1))}`
    return withoutTyped(out, typed)
  }

  return { MASK, secretField, withoutTyped, maskText, maskUrl }
}

function guestRuntime(NONCE, VERSION, OPTIONS, SECRETS) {
  'use strict'
  const KEY = '__dshBetterBrowser'
  const previous = window[KEY]
  if (previous && previous.version === VERSION) return { installed: false }
  const netMode = (OPTIONS && OPTIONS.networkCapture) || 'off'

  const debug = typeof console.debug === 'function' ? console.debug.bind(console) : () => {}
  const report = (type, payload) => {
    try { debug(`__dshbb:${NONCE}:${type}:${JSON.stringify(payload)}`) } catch (_) { /* best effort */ }
  }

  const state = {
    refs: new Map(),
    elementRefs: new WeakMap(),
    seq: 0,
    dialogs: [],
    dialogsSinceSnapshot: 0,
    dialogPolicy: { mode: 'default', accept: false, promptText: undefined },
    network: [],
    networkClearedAt: 0,
    netHeaders: netMode === 'headers' || netMode === 'bodies',
    netBodies: netMode === 'bodies',
    pending: 0,
    lastActivity: Date.now(),
    blobs: new Map(),
    highlight: null,
    lastElement: null,
    probe: null,
    perf: freshPerf(),
    design: freshDesign(),
    freeze: null,
    flow: null,
    lastPointer: null,
    lock: { on: false, armed: false, armTimer: 0, reportedAt: 0, handlers: [] },
    objectUrls: new Map(),
    downloadIntents: [],
    downloads: new Map(),
    mocks: [],
    socketMocks: [],
    sockets: [],
    socketSeq: 0,
    visual: undefined,
    tracing: Boolean(OPTIONS && OPTIONS.trace),
    geo: undefined,
    geoWatches: undefined,
  }
  // Requests the patch's early script held since the document started; the runtime sends them on.
  let earlyNetwork
  try {
    earlyNetwork = window.__dshEarlyNetwork ? window.__dshEarlyNetwork.take() : undefined
  } catch (_) {
    earlyNetwork = undefined
  }
  const pageFetch = earlyNetwork && typeof earlyNetwork.fetch === 'function' ? earlyNetwork.fetch : window.fetch
  const nativeFetch = typeof pageFetch === 'function' ? pageFetch.bind(window) : undefined
  // Closed shadow roots: the patch's early script remembers the ones attached before the runtime came, the runtime the later ones.
  let earlyShadow
  try {
    earlyShadow = window.__dshEarlyShadow ? window.__dshEarlyShadow.take() : undefined
  } catch (_) {
    earlyShadow = undefined
  }
  const closedRoots = new WeakMap()
  const ownHosts = new WeakSet()
  const frameShadows = new WeakMap()
  const nativeAttachShadow = earlyShadow && typeof earlyShadow.attachShadow === 'function'
    ? earlyShadow.attachShadow
    : (typeof Element === 'function' ? Element.prototype.attachShadow : undefined)

  class Coded extends Error {
    constructor(code, message) { super(message); this.code = code }
  }
  const coded = (code, message) => new Coded(code, message)

  /* ---------------- generic helpers ---------------- */

  const clip = (value, max) => {
    const text = String(value == null ? '' : value)
    return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
  }
  const squash = value => String(value == null ? '' : value).replace(/[\s\u00a0\u200b]+/g, ' ').trim()
  const quote = value => `"${squash(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  const isElement = node => node != null && node.nodeType === 1
  const cssEscape = value => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(String(value)) : String(value).replace(/[^\w-]/g, '\\$&'))

  function viewportOf(win) {
    const w = win || window
    return { width: w.innerWidth, height: w.innerHeight }
  }

  /** A host's shadow root, closed ones included (as DevTools sees them), but never the plugin's own. */
  function shadowOf(host) {
    if (!host) return null
    const open = host.shadowRoot
    if (open) return open
    if (ownHosts.has(host)) return null
    return closedRoots.get(host) || (earlyShadow && earlyShadow.rootOf(host)) || frameShadowOf(host) || null
  }

  /** A closed root in a same-origin frame, which the early script of that frame remembered. */
  function frameShadowOf(host) {
    const view = host.ownerDocument && host.ownerDocument.defaultView
    if (!view || view === window) return undefined
    let lookup = frameShadows.get(view)
    if (lookup === undefined) {
      try {
        lookup = (view.__dshEarlyShadow && view.__dshEarlyShadow.take()) || null
      } catch (_) {
        lookup = null
      }
      frameShadows.set(view, lookup)
    }
    return lookup ? lookup.rootOf(host) : undefined
  }

  /** A closed shadow root for the plugin's own overlay, which page walks never enter. */
  function ownShadow(host) {
    ownHosts.add(host)
    return nativeAttachShadow ? nativeAttachShadow.call(host, { mode: 'closed' }) : host.attachShadow({ mode: 'closed' })
  }

  /** Remember the closed shadow roots the page attaches from now on. */
  function installShadowMemory() {
    const proto = typeof Element === 'function' ? Element.prototype : undefined
    const current = proto && proto.attachShadow
    if (typeof current !== 'function') return
    proto.attachShadow = function attachShadow(init) {
      const root = current.apply(this, arguments)
      if (root && root.mode === 'closed') closedRoots.set(this, root)
      return root
    }
  }

  function pageInfo() {
    const doc = document.scrollingElement || document.documentElement
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      viewport: viewportOf(window),
      scroll: { x: window.scrollX, y: window.scrollY, width: doc ? doc.scrollWidth : 0, height: doc ? doc.scrollHeight : 0 },
      dpr: window.devicePixelRatio || 1,
    }
  }

  /* ---------------- element addressing ---------------- */

  function refFor(el) {
    const known = state.elementRefs.get(el)
    if (known !== undefined) {
      const held = state.refs.get(known)
      if (held && held.deref() === el) return known
    }
    state.seq += 1
    const ref = `e${state.seq}`
    state.refs.set(ref, new WeakRef(el))
    state.elementRefs.set(el, ref)
    if (state.refs.size > 20000) pruneRefs()
    return ref
  }

  function pruneRefs() {
    for (const [ref, held] of state.refs) {
      const el = held.deref()
      if (!el || !el.isConnected) state.refs.delete(ref)
    }
  }

  function byRef(ref) {
    const held = state.refs.get(String(ref))
    const el = held && held.deref()
    if (!el) throw coded('STALE_REF', `ref ${ref} is unknown on this page; take a new browser_snapshot`)
    if (!el.isConnected) throw coded('STALE_REF', `ref ${ref} is no longer on the page (it was re-rendered or removed); take a new browser_snapshot`)
    return el
  }

  /** @returns {string | undefined} the XPath expression of an `xpath=` or `//` selector. */
  function xpathOf(selector) {
    const text = String(selector).trim()
    if (/^xpath=/i.test(text)) return text.slice(6).trim()
    if (text.startsWith('//') || text.startsWith('(//')) return text
    return undefined
  }

  function xpathAll(root, expression, limit) {
    const doc = root.nodeType === 9 ? root : root.ownerDocument
    let result
    try {
      result = doc.evaluate(expression, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
    } catch (_) {
      throw coded('INVALID_SELECTOR', `invalid XPath: ${clip(expression, 200)}`)
    }
    const found = []
    for (let index = 0; index < result.snapshotLength && found.length < limit; index += 1) {
      const node = result.snapshotItem(index)
      if (isElement(node)) found.push(node)
    }
    return found
  }

  function queryIn(root, selector) {
    const xpath = xpathOf(selector)
    if (xpath !== undefined) return xpathAll(root, xpath, 1)[0] || null
    let found = null
    try {
      found = root.querySelector(selector)
    } catch (_) {
      throw coded('INVALID_SELECTOR', `invalid CSS selector: ${clip(selector, 200)}`)
    }
    if (found) return found
    const hosts = root.querySelectorAll('*')
    let scanned = 0
    for (const host of hosts) {
      if (++scanned > 20000) break
      const shadow = shadowOf(host)
      if (shadow) {
        const inner = queryIn(shadow, selector)
        if (inner) return inner
      }
    }
    return null
  }

  /** Every match of one selector step: the light DOM first, then open shadow roots. */
  function queryAllIn(root, selector, limit, out) {
    const xpath = xpathOf(selector)
    if (xpath !== undefined) {
      for (const el of xpathAll(root, xpath, limit - out.length)) out.push(el)
      return out
    }
    let list
    try {
      list = root.querySelectorAll(selector)
    } catch (_) {
      throw coded('INVALID_SELECTOR', `invalid CSS selector: ${clip(selector, 200)}`)
    }
    for (const el of list) {
      if (out.length >= limit) return out
      out.push(el)
    }
    let scanned = 0
    for (const host of root.querySelectorAll('*')) {
      if (out.length >= limit || ++scanned > 20000) break
      const shadow = shadowOf(host)
      if (shadow) queryAllIn(shadow, selector, limit, out)
    }
    return out
  }

  /** All elements a selector (with `>>>` steps) addresses, up to `limit`. */
  function selectAll(selector, limit) {
    const parts = String(selector).split('>>>').map(part => part.trim()).filter(Boolean)
    if (parts.length === 0) throw coded('INVALID_SELECTOR', 'the selector is empty')
    let roots = [document]
    for (let index = 0; index < parts.length - 1; index += 1) {
      const next = []
      for (const root of roots) {
        for (const el of queryAllIn(root, parts[index], 50, [])) {
          const shadow = shadowOf(el)
          if (shadow) next.push(shadow)
          else if (el.contentDocument) next.push(el.contentDocument)
        }
      }
      roots = next
      if (roots.length === 0) return []
    }
    const out = []
    for (const root of roots) {
      queryAllIn(root, parts[parts.length - 1], limit, out)
      if (out.length >= limit) break
    }
    return out
  }

  function bySelector(selector) {
    const parts = String(selector).split('>>>').map(part => part.trim()).filter(Boolean)
    if (parts.length === 0) throw coded('INVALID_SELECTOR', 'the selector is empty')
    let root = document
    let el = null
    for (let index = 0; index < parts.length; index += 1) {
      el = queryIn(root, parts[index])
      if (!el) break
      if (index < parts.length - 1) {
        const shadow = shadowOf(el)
        if (shadow) root = shadow
        else if (el.contentDocument) root = el.contentDocument
        else { el = null; break }
      }
    }
    if (!el) throw coded('NOT_FOUND', `no element matches ${clip(selector, 200)}`)
    return el
  }

  function resolve(target) {
    if (target && target.ref) return byRef(target.ref)
    if (target && target.selector) return bySelector(target.selector)
    throw coded('INVALID_ARGS', 'provide ref or selector')
  }

  /* ---------------- accessibility ---------------- */

  const INPUT_ROLES = {
    button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio',
    range: 'slider', number: 'spinbutton', search: 'searchbox', email: 'textbox', tel: 'textbox', url: 'textbox',
    text: 'textbox', password: 'textbox', date: 'textbox', 'datetime-local': 'textbox', month: 'textbox', time: 'textbox',
    week: 'textbox', color: 'button', file: 'button',
  }
  const NAME_FROM_CONTENT = new Set(['button', 'link', 'heading', 'option', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'treeitem', 'cell', 'gridcell', 'columnheader', 'rowheader', 'checkbox', 'radio', 'switch', 'tooltip', 'label', 'legend', 'summary', 'caption'])
  const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'slider',
    'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'gridcell', 'scrollbar'])
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title', 'base'])

  function landmarkInsideSection(el) {
    let node = el.parentElement
    while (node) {
      const tag = node.localName
      if (tag === 'article' || tag === 'aside' || tag === 'main' || tag === 'nav' || tag === 'section') return true
      node = node.parentElement
    }
    return false
  }

  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0]
    if (explicit) return explicit
    const tag = el.localName
    switch (tag) {
      case 'a': case 'area': return el.hasAttribute('href') ? 'link' : 'generic'
      case 'button': return 'button'
      case 'input': {
        const type = (el.getAttribute('type') || 'text').toLowerCase()
        if (type === 'hidden') return 'none'
        if ((type === 'text' || type === 'search' || type === 'email' || type === 'tel' || type === 'url') && el.hasAttribute('list')) return 'combobox'
        return INPUT_ROLES[type] || 'textbox'
      }
      case 'textarea': return 'textbox'
      case 'select': return el.multiple || el.size > 1 ? 'listbox' : 'combobox'
      case 'option': return 'option'
      case 'optgroup': return 'group'
      case 'img': return el.getAttribute('alt') === '' ? 'presentation' : 'img'
      case 'svg': return el.getAttribute('aria-label') || el.querySelector('title') ? 'img' : 'none'
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return 'heading'
      case 'nav': return 'navigation'
      case 'main': return 'main'
      case 'header': return landmarkInsideSection(el) ? 'generic' : 'banner'
      case 'footer': return landmarkInsideSection(el) ? 'generic' : 'contentinfo'
      case 'aside': return 'complementary'
      case 'form': return 'form'
      case 'search': return 'search'
      case 'section': return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : 'generic'
      case 'article': return 'article'
      case 'ul': case 'ol': case 'menu': return 'list'
      case 'li': return 'listitem'
      case 'dl': return 'list'
      case 'dt': return 'term'
      case 'dd': return 'definition'
      case 'table': return 'table'
      case 'thead': case 'tbody': case 'tfoot': return 'rowgroup'
      case 'tr': return 'row'
      case 'td': return 'cell'
      case 'th': return el.getAttribute('scope') === 'row' ? 'rowheader' : 'columnheader'
      case 'caption': return 'caption'
      case 'dialog': return 'dialog'
      case 'details': return 'group'
      case 'summary': return 'button'
      case 'fieldset': return 'group'
      case 'legend': return 'legend'
      case 'label': return 'label'
      case 'progress': return 'progressbar'
      case 'meter': return 'meter'
      case 'hr': return 'separator'
      case 'p': return 'paragraph'
      case 'blockquote': return 'blockquote'
      case 'pre': case 'code': return 'code'
      case 'iframe': case 'frame': return 'iframe'
      case 'video': return 'video'
      case 'audio': return 'audio'
      case 'figure': return 'figure'
      case 'figcaption': return 'caption'
      case 'output': return 'status'
      case 'strong': case 'b': return 'strong'
      case 'em': case 'i': return 'emphasis'
      default: return 'generic'
    }
  }

  function textOf(el, max) {
    let text = ''
    try { text = el.innerText !== undefined ? el.innerText : el.textContent } catch (_) { text = el.textContent }
    return clip(squash(text), max || 200)
  }

  const INLINE_TAGS = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'i', 'kbd', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var'])
  const SKIPPED_TAGS = new Set(['script', 'style', 'template', 'noscript', 'datalist', 'option', 'optgroup'])

  /** What an embedded control contributes to a label: its visible value, never a secret. */
  function embeddedValue(el) {
    if (el.localName === 'select') return el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : ''
    if (el.localName === 'textarea') return el.value
    if (el.localName === 'input' && !['password', 'hidden', 'checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image'].includes(el.type)) return el.value
    return ''
  }

  /** Label text without the labelled control itself (a wrapped <select> must not add its options). */
  function labelText(label, control) {
    const parts = []
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          parts.push(child.nodeValue)
          continue
        }
        if (child.nodeType !== 1 || child === control || SKIPPED_TAGS.has(child.localName)) continue
        if (child.hidden || child.getAttribute('aria-hidden') === 'true') continue
        if (child.localName === 'select' || child.localName === 'textarea' || child.localName === 'input') {
          parts.push(` ${embeddedValue(child)} `)
          continue
        }
        try { if (getComputedStyle(child).display === 'none') continue } catch (_) { /* detached */ }
        const spaced = !INLINE_TAGS.has(child.localName)
        if (spaced) parts.push(' ')
        walk(child)
        if (spaced) parts.push(' ')
      }
    }
    walk(label)
    return clip(squash(parts.join('')), 200)
  }

  function labelsText(el) {
    const parts = []
    if (el.labels && el.labels.length) {
      for (const label of el.labels) parts.push(labelText(label, el))
    } else if (el.id) {
      try {
        const label = el.ownerDocument.querySelector(`label[for="${cssEscape(el.id)}"]`)
        if (label) parts.push(labelText(label, el))
      } catch (_) { /* invalid id */ }
    }
    const wrapping = el.closest && el.closest('label')
    if (wrapping && parts.length === 0) parts.push(labelText(wrapping, el))
    return squash(parts.join(' '))
  }

  function nameOf(el, role) {
    const labelledby = el.getAttribute('aria-labelledby')
    if (labelledby) {
      const doc = el.ownerDocument
      const text = labelledby.split(/\s+/).map(id => doc.getElementById(id)).filter(Boolean).map(node => textOf(node, 200)).join(' ')
      if (squash(text)) return clip(squash(text), 200)
    }
    const aria = el.getAttribute('aria-label')
    if (aria && squash(aria)) return clip(squash(aria), 200)
    const tag = el.localName
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const type = (el.getAttribute('type') || '').toLowerCase()
      if (type === 'submit' || type === 'button' || type === 'reset') return clip(squash(el.value || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '')), 200)
      if (type === 'image') return clip(squash(el.getAttribute('alt') || el.value || 'Submit'), 200)
      const label = labelsText(el)
      if (label) return clip(label, 200)
      const placeholder = el.getAttribute('placeholder')
      if (placeholder) return clip(squash(placeholder), 200)
    }
    if (tag === 'img' || tag === 'area' || (tag === 'input' && el.type === 'image')) {
      const alt = el.getAttribute('alt')
      if (alt) return clip(squash(alt), 200)
    }
    if (tag === 'svg') {
      const title = el.querySelector('title')
      if (title) return clip(squash(title.textContent), 200)
    }
    if (tag === 'fieldset') {
      const legend = el.querySelector('legend')
      if (legend) return textOf(legend, 200)
    }
    if (tag === 'table') {
      const caption = el.querySelector('caption')
      if (caption) return textOf(caption, 200)
    }
    if (tag === 'iframe') {
      const title = el.getAttribute('title')
      if (title) return clip(squash(title), 200)
    }
    if (NAME_FROM_CONTENT.has(role)) {
      const text = textOf(el, 200)
      if (text) return text
      const img = el.querySelector && el.querySelector('img[alt], svg[aria-label], [aria-label]')
      if (img) return clip(squash(img.getAttribute('alt') || img.getAttribute('aria-label') || ''), 200)
    }
    const title = el.getAttribute('title')
    if (title) return clip(squash(title), 200)
    return ''
  }

  function isHiddenByStyle(el) {
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkVisibilityCSS: true })) {
          const style = getComputedStyle(el)
          return style.display !== 'contents'
        }
        return false
      } catch (_) { /* fall back */ }
    }
    const style = getComputedStyle(el)
    return style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
  }

  function isVisible(el) {
    if (!el.isConnected) return false
    if (isHiddenByStyle(el)) return false
    const style = getComputedStyle(el)
    if (style.display === 'contents') return true
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  function isDisabled(el) {
    if (el.disabled === true) return true
    if (el.getAttribute('aria-disabled') === 'true') return true
    const fieldset = el.closest && el.closest('fieldset[disabled]')
    return Boolean(fieldset && !(fieldset.querySelector('legend') && fieldset.querySelector('legend').contains(el)))
  }

  function isEditable(el) {
    if (el.isContentEditable) return true
    if (el.localName === 'textarea') return !el.readOnly && !el.disabled
    if (el.localName === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color', 'hidden'].includes(type) && !el.readOnly && !el.disabled
    }
    return false
  }

  function isClickableGeneric(el) {
    if (el.hasAttribute('onclick')) return true
    if (typeof el.onclick === 'function') return true
    const tabindex = el.getAttribute('tabindex')
    if (tabindex !== null && Number(tabindex) >= 0) return true
    try {
      if (getComputedStyle(el).cursor === 'pointer') {
        const parent = el.parentElement
        return !parent || getComputedStyle(parent).cursor !== 'pointer'
      }
    } catch (_) { /* detached */ }
    return false
  }

  function statesOf(el, role) {
    const out = []
    const aria = name => el.getAttribute(name)
    if (role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'menuitemcheckbox' || role === 'menuitemradio') {
      const mixed = aria('aria-checked') === 'mixed' || el.indeterminate === true
      const checked = el.checked === true || aria('aria-checked') === 'true'
      if (mixed) out.push('checked=mixed')
      else if (checked) out.push('checked')
    }
    if (aria('aria-pressed') === 'true') out.push('pressed')
    const expanded = aria('aria-expanded')
    if (expanded === 'true') out.push('expanded')
    else if (expanded === 'false') out.push('expanded=false')
    if (aria('aria-selected') === 'true' || (el.localName === 'option' && el.selected)) out.push('selected')
    if (role === 'heading') {
      const level = aria('aria-level') || (/^h([1-6])$/.exec(el.localName) || [])[1]
      if (level) out.push(`level=${level}`)
    }
    if (isDisabled(el)) out.push('disabled')
    if (el.required === true || aria('aria-required') === 'true') out.push('required')
    if (aria('aria-invalid') === 'true' || (el.validity && el.validity.valid === false && el.value)) out.push('invalid')
    if (el.readOnly === true || aria('aria-readonly') === 'true') out.push('readonly')
    if (el === el.ownerDocument.activeElement && el !== el.ownerDocument.body) out.push('focused')
    const current = aria('aria-current')
    if (current && current !== 'false') out.push('current')
    return out
  }

  function valueOf(el, role) {
    if (el.localName === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      if (type === 'password') return el.value ? '•'.repeat(Math.min(el.value.length, 12)) : ''
      if (type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return ''
      if (type === 'file') return el.files && el.files.length ? [...el.files].map(file => file.name).join(', ') : ''
      return el.value || ''
    }
    if (el.localName === 'textarea') return el.value || ''
    if (el.localName === 'select') return [...el.selectedOptions].map(option => squash(option.label || option.text)).join(', ')
    if (role === 'slider' || role === 'spinbutton' || role === 'progressbar' || role === 'meter') return el.getAttribute('aria-valuetext') || el.getAttribute('aria-valuenow') || (el.value !== undefined ? String(el.value) : '')
    if (role === 'combobox' || role === 'textbox' || role === 'searchbox') {
      if (el.isContentEditable) return textOf(el, 300)
      return el.getAttribute('aria-valuetext') || ''
    }
    return ''
  }

  function describe(el) {
    const role = roleOf(el)
    const name = nameOf(el, role)
    const label = role === 'generic' || role === 'none' ? el.localName : role
    return name ? `${label} ${quote(clip(name, 80))}` : label
  }

  /* ---------------- snapshot ---------------- */

  function childNodesOf(node) {
    if (isElement(node)) {
      if (node.localName === 'slot') {
        const assigned = node.assignedNodes({ flatten: true })
        if (assigned.length) return assigned
      }
      const shadow = shadowOf(node)
      if (shadow) return [...shadow.childNodes]
    }
    return [...node.childNodes]
  }

  function snapshot(options) {
    const maxChars = Math.max(500, Number(options.maxChars) || 12000)
    const interactiveOnly = options.interactiveOnly === true
    const compact = options.compact === true
    const maxDepth = Number.isFinite(Number(options.maxDepth)) ? Math.max(0, Math.floor(Number(options.maxDepth))) : Infinity
    const foreignNote = options.frameInput === true
      ? 'its content is not inspected; click inside it at points from a screenshot, and type after clicking a field'
      : 'its content is not inspected and agent input cannot reach it'
    const root = options.ref || options.selector ? resolve(options) : document.body || document.documentElement
    const lines = []
    // frames of other sites the client fills in through the frames channel of the patch
    const frames = []
    let used = 0
    let truncated = false
    const push = (depth, text) => {
      if (truncated) return false
      const line = `${'  '.repeat(depth)}- ${text}`
      if (used + line.length + 1 > maxChars) {
        truncated = true
        return false
      }
      used += line.length + 1
      lines.push(line)
      return true
    }
    const context = []

    const visit = (node, depth, inheritedHidden) => {
      if (truncated) return
      if (depth > maxDepth) return
      if (node.nodeType === 3) {
        if (interactiveOnly || compact) return
        const text = squash(node.textContent)
        if (text) push(depth, `text: ${clip(text, 300)}`)
        return
      }
      if (!isElement(node)) {
        if (node.nodeType === 11) for (const child of childNodesOf(node)) visit(child, depth, inheritedHidden)
        return
      }
      const el = node
      const tag = el.localName
      if (SKIP_TAGS.has(tag)) return
      if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert') || el.hidden) return
      if (el.hasAttribute('data-dsh-better-browser')) return
      if (isHiddenByStyle(el)) return
      const role = roleOf(el)
      if (role === 'none' && tag === 'input') return
      const style = getComputedStyle(el)
      const rect = el.getBoundingClientRect()
      const zeroSize = style.display !== 'contents' && rect.width === 0 && rect.height === 0 && style.overflow !== 'visible'
      if (zeroSize && !el.querySelector('*')) return
      let emittedAt = -1
      let childDepth = depth
      const generic = role === 'generic' || role === 'none' || role === 'presentation' || role === 'strong' || role === 'emphasis'
      const clickable = generic && isClickableGeneric(el)
      const interactive = INTERACTIVE.has(role) || clickable
      if (tag === 'iframe' || tag === 'frame') {
        const name = nameOf(el, role)
        let doc = null
        try { doc = el.contentDocument } catch (_) { doc = null }
        const head = `iframe${name ? ` ${quote(name)}` : ''} [ref=${refFor(el)}]`
        if (!doc || !doc.body) {
          if (isForeignFrame(el)) {
            const fallback = `${head} (a frame from ${foreignSite(el)}: ${foreignNote})`
            const path = options.frameRead === true && frames.length < 10 ? framePathOf(el) : undefined
            if (!path) push(depth, fallback)
            else if (push(depth, `${head} (a frame from ${foreignSite(el)}):`)) {
              frames.push({ line: lines.length - 1, depth, ref: refFor(el), site: foreignSite(el), path, layout: frameLayoutOf(el), fallback: `${'  '.repeat(depth)}- ${fallback}` })
            }
          } else if (!interactiveOnly) push(depth, `${head} (empty)`)
          return
        }
        if (!interactiveOnly) push(depth, `${head}:`)
        for (const child of childNodesOf(doc.body)) visit(child, interactiveOnly ? depth : depth + 1, false)
        return
      }
      if (!generic || clickable) {
        const name = nameOf(el, role)
        const states = statesOf(el, role)
        const value = valueOf(el, role)
        const wantsRef = interactive || role === 'heading' || role === 'img' || role === 'dialog' || role === 'tabpanel' || role === 'row' || role === 'cell' || role === 'listitem' || role === 'option'
        if (interactiveOnly && !interactive) {
          if (role === 'heading' || role === 'dialog' || role === 'navigation' || role === 'main' || role === 'form' || role === 'region') {
            context.push(`${role}${name ? ` ${quote(clip(name, 60))}` : ''}`)
            for (const child of childNodesOf(el)) visit(child, depth, inheritedHidden)
            context.pop()
            return
          }
        } else {
          let text = `${clickable ? 'generic' : role}${name ? ` ${quote(name)}` : ''}`
          if (wantsRef || clickable) text += ` [ref=${refFor(el)}]`
          for (const s of states) text += ` [${s}]`
          if (clickable) text += ' [cursor=pointer]'
          if (value !== '' && value !== name) text += `: ${clip(squash(value), 300)}`
          if (interactiveOnly && context.length) text += ` (in ${context[context.length - 1]})`
          const leafByName = NAME_FROM_CONTENT.has(role) && name !== '' && !el.querySelector('a[href], button, input, select, textarea, [role=button], [role=link], [tabindex]')
          const href = role === 'link' && el.getAttribute('href') ? el.href : ''
          const children = childNodesOf(el)
          const onlyText = !leafByName && !value && children.length > 0 && children.every(child => child.nodeType === 3 || (isElement(child) && ['b', 'strong', 'i', 'em', 'span', 'code', 'small', 'mark', 'sub', 'sup', 'br', 'abbr', 'time'].includes(child.localName) && !child.querySelector('*')))
          if (onlyText && !interactiveOnly && (role === 'paragraph' || role === 'listitem' || role === 'cell' || role === 'term' || role === 'definition' || role === 'code' || role === 'blockquote' || role === 'caption' || role === 'label' || role === 'status' || role === 'legend')) {
            const inner = textOf(el, 400)
            if (inner && inner !== name) text += `: ${inner}`
            push(depth, text)
            return
          }
          const opensBlock = !interactiveOnly && (href !== '' || (!leafByName && children.length > 0))
          if (!push(depth, opensBlock ? `${text}:` : text)) return
          emittedAt = lines.length - 1
          if (href && !interactiveOnly && !compact) push(depth + 1, `/url: ${clip(href, 200)}`)
          if (leafByName) return
          childDepth = interactiveOnly ? depth : depth + 1
        }
      }
      for (const child of childNodesOf(el)) visit(child, childDepth, inheritedHidden)
      if (emittedAt >= 0 && emittedAt === lines.length - 1 && lines[emittedAt].endsWith(':')) {
        lines[emittedAt] = lines[emittedAt].slice(0, -1)
      }
    }

    visit(root, 0, false)
    const dialogs = state.dialogsSinceSnapshot
    state.dialogsSinceSnapshot = 0
    return { ...pageInfo(), outline: lines.join('\n') || '(the page has no visible content)', truncated, maxChars, dialogs, ...(frames.length > 0 ? { frames } : {}) }
  }

  /* ---------------- find ---------------- */

  function* walkElements(root, limit) {
    const stack = [root]
    let count = 0
    while (stack.length) {
      const node = stack.pop()
      if (!node) continue
      if (isElement(node)) {
        if (++count > limit) return
        yield node
        const shadow = shadowOf(node)
        if (shadow) stack.push(...[...shadow.children].reverse())
        if (node.localName === 'iframe') {
          try { if (node.contentDocument && node.contentDocument.body) stack.push(node.contentDocument.body) } catch (_) { /* cross-origin */ }
        }
      }
      const kids = node.children ? [...node.children].reverse() : []
      stack.push(...kids)
    }
  }

  function contextOf(el) {
    let node = el.parentElement
    while (node) {
      const role = roleOf(node)
      if (['dialog', 'navigation', 'main', 'form', 'region', 'banner', 'contentinfo', 'complementary', 'list', 'table', 'row', 'menu', 'tabpanel', 'article'].includes(role)) {
        const name = nameOf(node, role)
        return name ? `${role} "${clip(name, 60)}"` : role
      }
      node = node.parentElement
    }
    return ''
  }

  /** Attribute values for find; a password field's value is never read. */
  function pickAttributes(el, names) {
    const out = {}
    for (const name of names) {
      let value
      if (name === 'value' && 'value' in el && typeof el.value === 'string') {
        value = el.localName === 'input' && el.type === 'password' ? (el.value ? '••••' : '') : el.value
      } else if (name === 'checked' && 'checked' in el) {
        value = el.checked
      } else {
        value = el.getAttribute(name)
      }
      out[name] = typeof value === 'string' ? clip(value, 300) : value
    }
    return out
  }

  function find(options) {
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100)
    const offset = Math.min(Math.max(Math.floor(Number(options.offset) || 0), 0), 100000)
    const names = Array.isArray(options.attributes) ? options.attributes.map(String).filter(Boolean).slice(0, 10) : []
    const exact = options.exact === true
    const match = (haystack, needle) => {
      if (!needle) return true
      const a = squash(haystack).toLowerCase()
      const b = squash(needle).toLowerCase()
      return exact ? a === b : a.includes(b)
    }
    const candidates = options.selector ? selectAll(options.selector, 60000) : walkElements(document.body || document.documentElement, 60000)
    const matches = []
    let total = 0
    for (const el of candidates) {
      if (SKIP_TAGS.has(el.localName)) continue
      const role = roleOf(el)
      if (options.role && role !== options.role) continue
      if (options.text) {
        const text = textOf(el, 2000)
        if (!match(text, options.text)) continue
        if (!exact && [...el.children].some(child => match(textOf(child, 2000), options.text))) continue
      }
      const name = nameOf(el, role)
      if (options.name && !match(name, options.name)) continue
      if (!options.selector && !options.role && !options.name && role === 'generic' && !isClickableGeneric(el) && !options.text) continue
      total += 1
      if (total > offset && matches.length < limit) {
        matches.push({
          ref: refFor(el), index: total - 1, role, tag: el.localName, name: name || textOf(el, 120), visible: isVisible(el), disabled: isDisabled(el), context: contextOf(el),
          ...(names.length ? { attributes: pickAttributes(el, names) } : {}),
        })
      }
    }
    return { ...pageInfo(), matches, total, offset }
  }

  /* ---------------- geometry ---------------- */

  function frameOffset(el) {
    let x = 0
    let y = 0
    let win = el.ownerDocument.defaultView
    while (win && win !== window && win.frameElement) {
      const frame = win.frameElement
      const rect = frame.getBoundingClientRect()
      const style = getComputedStyle(frame)
      x += rect.left + (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0)
      y += rect.top + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0)
      win = frame.ownerDocument.defaultView
    }
    return { x, y }
  }

  function boxOf(el) {
    const rect = el.getBoundingClientRect()
    const offset = frameOffset(el)
    return { x: rect.left + offset.x, y: rect.top + offset.y, width: rect.width, height: rect.height }
  }

  function hitElement(el, x, y) {
    const offset = frameOffset(el)
    const root = el.getRootNode && el.getRootNode()
    const surface = root && typeof root.elementFromPoint === 'function' ? root : el.ownerDocument
    return surface.elementFromPoint(x - offset.x, y - offset.y)
  }

  function interceptor(el, x, y) {
    const hit = hitElement(el, x, y)
    if (!hit) return 'nothing (the point is outside the page)'
    if (hit === el || el.contains(hit)) return ''
    if (hit.contains && hit.contains(el) && hit.localName === 'label') return ''
    if (el.labels && [...el.labels].some(label => label === hit || label.contains(hit))) return ''
    return describe(hit)
  }

  function inViewport(box) {
    return box.x + box.width > 0 && box.y + box.height > 0 && box.x < window.innerWidth && box.y < window.innerHeight
  }

  /** The element's box for the agent's cursor, when it is on screen. */
  function visibleBox(el) {
    try {
      const box = boxOf(el)
      if (!isVisible(el) || !inViewport(box)) return {}
      return { box, viewport: viewportOf(window) }
    } catch (_) {
      return {}
    }
  }

  function scrollIntoViewIfNeeded(el) {
    const box = boxOf(el)
    const fully = box.x >= 0 && box.y >= 0 && box.x + box.width <= window.innerWidth && box.y + box.height <= window.innerHeight
    if (!fully) {
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }) } catch (_) { el.scrollIntoView() }
    }
  }

  function clickPoint(el) {
    const rects = [...el.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
    const offset = frameOffset(el)
    const vw = window.innerWidth
    const vh = window.innerHeight
    for (const rect of rects.length ? rects : [el.getBoundingClientRect()]) {
      const left = Math.max(rect.left + offset.x, 0)
      const top = Math.max(rect.top + offset.y, 0)
      const right = Math.min(rect.right + offset.x, vw)
      const bottom = Math.min(rect.bottom + offset.y, vh)
      if (right > left && bottom > top) return { x: (left + right) / 2, y: (top + bottom) / 2 }
    }
    const box = boxOf(el)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }

  /* ---------------- guard metadata ---------------- */

  function metaOf(el) {
    const role = roleOf(el)
    const type = el.localName === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : ''
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase()
    const fieldName = `${el.getAttribute('name') || ''} ${el.id || ''} ${el.getAttribute('placeholder') || ''}`.toLowerCase()
    const form = el.form || (el.closest && el.closest('form'))
    let submitLabel = ''
    if (form) {
      const submit = form.querySelector('button[type=submit], input[type=submit], button:not([type])')
      if (submit) submitLabel = nameOf(submit, 'button')
    }
    const clickTarget = el.closest && el.closest('a[href], button, [role=button], [role=link], input[type=submit], input[type=button]')
    const source = clickTarget || el
    return {
      role,
      tag: el.localName,
      type,
      name: nameOf(source, roleOf(source)),
      text: textOf(source, 200),
      password: type === 'password' || autocomplete === 'current-password' || autocomplete === 'new-password',
      card: /^cc-/.test(autocomplete) || /\b(card.?number|cardnum|cvc|cvv|security.?code)\b/.test(fieldName),
      submitLabel,
      editable: isEditable(el),
      disabled: isDisabled(el),
      description: describe(el),
    }
  }

  function prepare(options) {
    const el = resolve(options)
    const located = options.locate ? locate(el) : {}
    if (!isVisible(el)) {
      if (options.allowHidden) return { meta: metaOf(el), visible: false, description: describe(el), ...located }
      throw coded('NOT_VISIBLE', `${describe(el)} is not visible (hidden or zero-size); open the menu or section that contains it first`)
    }
    if (options.scroll !== false) scrollIntoViewIfNeeded(el)
    const box = boxOf(el)
    const point = clickPoint(el)
    const obscuredBy = options.force ? '' : interceptor(el, point.x, point.y)
    state.lastElement = el
    return {
      ...point,
      box,
      inViewport: inViewport(box),
      visible: true,
      obscuredBy,
      meta: metaOf(el),
      description: describe(el),
      viewport: viewportOf(window),
      ...foreignFrameOf(el),
      ...located,
    }
  }

  function pointInfo(options) {
    const el = deepElementFromPoint(Number(options.x), Number(options.y))
    if (!el) throw coded('NOT_FOUND', `nothing is at (${options.x}, ${options.y}); the point is outside the page`)
    state.lastElement = el
    return { meta: metaOf(el), description: describe(el), viewport: viewportOf(window), x: Number(options.x), y: Number(options.y), box: boxOf(el), ...foreignFrameOf(el) }
  }

  /** A frame element whose document is out of reach: another site, or a sandbox without same-origin. */
  function isForeignFrame(el) {
    if (!el || (el.localName !== 'iframe' && el.localName !== 'frame')) return false
    try { return !el.contentDocument } catch (_) { return true }
  }

  function foreignSite(el) {
    try { return new URL(el.getAttribute('src') || '', el.ownerDocument.baseURI).host || 'another site' } catch (_) { return 'another site' }
  }

  function foreignFrameOf(el) {
    return isForeignFrame(el) ? { foreignFrame: foreignSite(el) } : {}
  }

  /** The window.frames indexes from the top window down to the frame element's window, as the patch walks the frame tree. */
  function framePathOf(el) {
    const path = []
    let frame = el
    for (let guard = 0; frame && guard < 8; guard += 1) {
      const owner = frame.ownerDocument.defaultView
      if (!owner) return undefined
      let index = -1
      for (let i = 0; i < owner.length; i += 1) {
        if (owner[i] === frame.contentWindow) {
          index = i
          break
        }
      }
      if (index < 0) return undefined
      path.unshift(index)
      if (owner === window) return path
      frame = owner.frameElement
    }
    return undefined
  }

  /** The frame element's content box in its own CSS pixels: the size of the viewport inside it. */
  function frameLayoutOf(el) {
    const style = getComputedStyle(el)
    return {
      width: el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0),
      height: el.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0),
    }
  }

  /**
   * Where a frame of another site shows its content, for acting inside it through the frames channel
   * of the patch: the content box in page coordinates and its CSS transform scale, the window.frames
   * path, and the Playwright frame selectors down to it. `probe` tells what covers a point, if anything.
   */
  function frameBox(options) {
    const el = byRef(options.ref)
    if (!isForeignFrame(el)) throw coded('STALE_REF', `ref ${options.ref} is no longer a frame of another site; take a new browser_snapshot`)
    if (!isVisible(el)) throw coded('NOT_VISIBLE', `${describe(el)} is not visible (hidden or zero-size); open the section that contains it first`)
    if (options.scroll === true) scrollIntoViewIfNeeded(el)
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    const offset = frameOffset(el)
    const scale = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1
    const layout = frameLayoutOf(el)
    const selectors = []
    for (let doc = el.ownerDocument, guard = 0; doc && doc !== document && guard < 8; guard += 1) {
      const outer = doc.defaultView && doc.defaultView.frameElement
      if (!outer) break
      selectors.unshift(cssChainOf(outer).join(' '))
      doc = outer.ownerDocument
    }
    selectors.push(cssChainOf(el).join(' '))
    let obscuredBy
    if (options.probe && Number.isFinite(Number(options.probe.x)) && Number.isFinite(Number(options.probe.y))) {
      const hit = deepElementFromPoint(Number(options.probe.x), Number(options.probe.y))
      obscuredBy = !hit ? 'nothing (the point is outside the page)' : hit === el || el.contains(hit) ? '' : describe(hit)
    }
    return {
      x: rect.left + offset.x + ((parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0)) * scale,
      y: rect.top + offset.y + ((parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0)) * scale,
      width: layout.width * scale,
      height: layout.height * scale,
      scale,
      layout,
      viewport: viewportOf(window),
      site: foreignSite(el),
      path: framePathOf(el) || null,
      selectors,
      description: describe(el),
      ...(obscuredBy === undefined ? {} : { obscuredBy }),
    }
  }

  function bbox(options) {
    const el = resolve(options)
    const box = boxOf(el)
    const visible = isVisible(el)
    const point = clickPoint(el)
    return {
      ...pageInfo(),
      description: describe(el),
      box,
      visible,
      inViewport: inViewport(box),
      obscuredBy: visible && inViewport(box) ? interceptor(el, point.x, point.y) || undefined : undefined,
    }
  }

  function deepElementFromPoint(x, y) {
    let doc = document
    let offsetX = 0
    let offsetY = 0
    let el = doc.elementFromPoint(x, y)
    for (let guard = 0; el && guard < 16; guard += 1) {
      const shadow = shadowOf(el)
      if (shadow) {
        const inner = shadow.elementFromPoint(x - offsetX, y - offsetY)
        if (inner && inner !== el) { el = inner; continue }
      }
      if (el.localName === 'iframe' || el.localName === 'frame') {
        let inner = null
        try { inner = el.contentDocument } catch (_) { inner = null }
        if (inner) {
          const rect = el.getBoundingClientRect()
          const style = getComputedStyle(el)
          offsetX += rect.left + (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0)
          offsetY += rect.top + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0)
          doc = inner
          const next = doc.elementFromPoint(x - offsetX, y - offsetY)
          if (next) { el = next; continue }
        }
      }
      break
    }
    while (el && el.hasAttribute && el.hasAttribute('data-dsh-better-browser')) el = el.parentElement
    return el
  }

  /* ---------------- selectors and frameworks ---------------- */

  const GENERATED_CLASS = /^(css|sc|jsx|emotion|svelte|tw|chakra|mui|Mui[A-Z]\w*-root)-|[_-][a-z0-9]{5,}$|\d{3,}|^_/i

  function uniqueIn(root, selector, el) {
    try {
      const found = root.querySelectorAll(selector)
      return found.length === 1 && found[0] === el
    } catch (_) {
      return false
    }
  }

  function localSelector(el) {
    const root = el.getRootNode()
    const scope = root && root.querySelectorAll ? root : el.ownerDocument
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && !/\d{4,}/.test(el.id) && uniqueIn(scope, `#${cssEscape(el.id)}`, el)) return `#${cssEscape(el.id)}`
    for (const attr of ['data-testid', 'data-test', 'data-qa', 'data-cy', 'data-test-id', 'name', 'aria-label']) {
      const value = el.getAttribute(attr)
      if (value && value.length < 80) {
        const candidate = `${el.localName}[${attr}="${value.replace(/"/g, '\\"')}"]`
        if (uniqueIn(scope, candidate, el)) return candidate
      }
    }
    const parts = []
    let node = el
    while (node && isElement(node) && node !== el.ownerDocument.documentElement) {
      let part = node.localName
      if (node !== el && node.id && /^[A-Za-z][\w-]*$/.test(node.id) && !/\d{4,}/.test(node.id)) {
        parts.unshift(`#${cssEscape(node.id)}`)
        const candidate = parts.join(' > ')
        if (uniqueIn(scope, candidate, el)) return candidate
        parts.shift()
      }
      const classes = [...node.classList].filter(name => /^[A-Za-z_-][\w-]*$/.test(name) && !GENERATED_CLASS.test(name)).slice(0, 2)
      if (classes.length) part += classes.map(name => `.${cssEscape(name)}`).join('')
      const parent = node.parentElement
      if (parent) {
        const same = [...parent.children].filter(child => child.localName === node.localName)
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`
      }
      parts.unshift(part)
      const candidate = parts.join(' > ')
      if (uniqueIn(scope, candidate, el)) return candidate
      node = parent
      if (!node && root && root.host) break
    }
    return parts.join(' > ')
  }

  function selectorOf(el) {
    const chain = []
    let node = el
    for (let guard = 0; node && guard < 8; guard += 1) {
      chain.unshift(localSelector(node))
      const root = node.getRootNode()
      if (root && root.host) node = root.host
      else if (node.ownerDocument !== document && node.ownerDocument.defaultView && node.ownerDocument.defaultView.frameElement) node = node.ownerDocument.defaultView.frameElement
      else break
    }
    return chain.join(' >>> ')
  }

  /* ---------------- playwright locators ---------------- */

  /** Roles whose name Playwright reads the way nameOf does: from content, a label or alt text. */
  const PW_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'heading', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'img', 'cell', 'columnheader', 'rowheader', 'gridcell', 'dialog', 'alertdialog', 'tabpanel'])
  const PW_TEST_IDS = ['data-test-id', 'data-test', 'data-qa', 'data-cy']
  const PW_SCAN = 8000

  /** The elements of a document and its open shadow roots, which Playwright's locators search alike. */
  function pierced(doc) {
    const out = []
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (out.length >= PW_SCAN) return
        out.push(el)
        const shadow = shadowOf(el)
        if (shadow) walk(shadow)
      }
    }
    walk(doc)
    return out
  }

  /** Whether role and text locators see the element: not hidden by CSS and not inside aria-hidden. */
  function exposed(el) {
    try {
      if (isHiddenByStyle(el)) return false
    } catch (_) {
      return false
    }
    for (let node = el; node; node = composedParent(node)) if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return false
    return true
  }

  /** The element's place among the elements that pass the test, and how many pass it. */
  function tally(list, el, test) {
    let count = 0
    let index = -1
    for (const node of list) {
      if (!test(node)) continue
      if (node === el) index = count
      count += 1
    }
    return { count, index }
  }

  const cssString = value => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

  /** CSS selectors from the element up through the shadow roots around it, within its document. */
  function cssChainOf(el) {
    const chain = []
    let node = el
    for (let guard = 0; node && guard < 8; guard += 1) {
      chain.unshift(localSelector(node))
      const root = node.getRootNode()
      if (root && root.host) node = root.host
      else break
    }
    return chain
  }

  /**
   * How a Playwright test finds the element: the frames to enter, then the steadiest locator that
   * matches this element alone — a test id, a role with its name, a label, a placeholder, alt or
   * title text, the text itself, and a CSS selector when nothing else does. Names match the way
   * Playwright's do by default (a case-insensitive part); exact is set only when that is ambiguous.
   * avoidText leaves out the role name and the text, for an element whose text a check compares:
   * found by that text, a changed text would fail the lookup instead of the comparison.
   */
  function locatorFor(el, secret, avoidText) {
    const frames = []
    for (let doc = el.ownerDocument, guard = 0; doc && doc !== document && guard < 8; guard += 1) {
      const frame = doc.defaultView && doc.defaultView.frameElement
      if (!frame) break
      frames.unshift(cssChainOf(frame).join(' '))
      doc = frame.ownerDocument
    }
    const base = { frames, ...(secret ? { secret: true } : {}) }
    const all = pierced(el.ownerDocument)
    const unique = test => tally(all, el, test).count === 1 && test(el)
    const named = (kind, value, values) => {
      if (!value || value.length > 100 || /[\u0000-\u001f]/.test(value)) return undefined
      const lower = value.toLowerCase()
      if (unique(node => (values(node) || '').toLowerCase().includes(lower))) return { ...base, kind, value }
      if (unique(node => values(node) === value)) return { ...base, kind, value, exact: true }
      return undefined
    }

    const testId = el.getAttribute('data-testid')
    if (testId && testId.length <= 100 && unique(node => node.getAttribute('data-testid') === testId)) return { ...base, kind: 'testid', value: testId }
    for (const attr of PW_TEST_IDS) {
      const value = el.getAttribute(attr)
      if (value && value.length <= 100 && !/[\u0000-\u001f]/.test(value) && unique(node => node.getAttribute(attr) === value)) return { ...base, kind: 'css', value: `[${attr}=${cssString(value)}]` }
    }

    const visible = exposed(el)
    let numbered
    if (visible) {
      const role = roleOf(el)
      const name = PW_ROLES.has(role) && !avoidText ? nameOf(el, role) : ''
      if (name && name.length <= 100) {
        const peers = all.filter(node => node === el || (roleOf(node) === role && exposed(node)))
        const names = new Map(peers.map(node => [node, node === el ? name : nameOf(node, role)]))
        const lower = name.toLowerCase()
        if (tally(peers, el, node => names.get(node).toLowerCase().includes(lower)).count === 1) return { ...base, kind: 'role', role, name }
        const exact = tally(peers, el, node => names.get(node) === name)
        if (exact.count === 1) return { ...base, kind: 'role', role, name, exact: true }
        if (exact.index >= 0 && exact.count <= 5) numbered = { ...base, kind: 'role', role, name, exact: true, nth: exact.index }
      }
      const tag = el.localName
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const controls = node => node.localName === 'input' || node.localName === 'textarea' || node.localName === 'select'
        const found = named('label', labelsText(el), node => (controls(node) ? labelsText(node) : ''))
          || named('placeholder', el.getAttribute('placeholder'), node => node.getAttribute('placeholder'))
        if (found) return found
      }
      if (tag === 'img' || tag === 'area' || (tag === 'input' && el.type === 'image')) {
        const found = named('alt', el.getAttribute('alt'), node => node.getAttribute('alt'))
        if (found) return found
      }
      const titled = named('title', el.getAttribute('title'), node => node.getAttribute('title'))
      if (titled) return titled
      if (el.childElementCount === 0 && !avoidText) {
        const text = squash(el.textContent)
        if (text && text.length <= 60 && unique(node => node.childElementCount === 0 && squash(node.textContent) === text && exposed(node))) return { ...base, kind: 'text', value: text, exact: true }
      }
    }
    if (numbered) return numbered
    return { ...base, kind: 'css', value: cssChainOf(el).join(' ') }
  }

  /**
   * The locator of an element for a recording trace, with the kind of control it is; nothing when it
   * cannot be worked out. A frame of another site is a secret: the field typed into inside it is unknown.
   */
  function locate(el, avoidText) {
    try {
      const meta = metaOf(el)
      const control = meta.tag === 'select' ? 'select'
        : meta.type === 'checkbox' || meta.type === 'radio' || meta.type === 'range' ? meta.type
          : meta.role === 'checkbox' || meta.role === 'switch' || meta.role === 'radio' ? meta.role
            : undefined
      const foreign = isForeignFrame(el)
      return { locator: { ...locatorFor(el, meta.password || meta.card || foreign, avoidText === true), ...(control ? { control } : {}), ...(foreign ? { foreign: foreignSite(el) } : {}) } }
    } catch (_) {
      return {}
    }
  }

  /** Locators of several targets at once; null for a target that is not on the page. */
  function locateAll(options) {
    const targets = Array.isArray(options.targets) ? options.targets.slice(0, 20) : []
    return {
      locators: targets.map((target) => {
        if (!target || (!target.ref && !target.selector)) return null
        try {
          return locate(resolve(target), target.avoidText).locator || null
        } catch (_) {
          return null
        }
      }),
    }
  }

  function sourceOf(file, line, column) {
    if (!file) return undefined
    const clean = String(file).replace(/^webpack:\/\/\/?/, '').replace(/^\/@fs\//, '/').replace(/\?.*$/, '')
    return `${clean}${line ? `:${line}` : ''}${line && column ? `:${column}` : ''}`
  }

  function reactComponent(el) {
    let key = null
    for (const name in el) {
      if (name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$')) { key = name; break }
    }
    if (!key) return undefined
    let fiber = el[key]
    const owners = []
    let first
    for (let guard = 0; fiber && guard < 200; guard += 1) {
      const type = fiber.type
      if (type && typeof type !== 'string') {
        const name = type.displayName || type.name || (type.render && (type.render.displayName || type.render.name)) || (type.type && (type.type.displayName || type.type.name))
        if (name && !/^(Anonymous|Fragment|Suspense|Provider|Consumer|ForwardRef|Memo)$/.test(name)) {
          if (!first) {
            const debug = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource)
            first = { framework: 'react', name, source: debug ? sourceOf(debug.fileName, debug.lineNumber, debug.columnNumber) : undefined, props: propsPreview(fiber.memoizedProps) }
          } else if (owners.length < 6 && !owners.includes(name)) {
            owners.push(name)
          }
        }
      }
      fiber = fiber.return
    }
    if (first) first.owners = owners
    return first
  }

  function propsPreview(props) {
    if (!props || typeof props !== 'object') return undefined
    const out = {}
    let count = 0
    for (const [key, value] of Object.entries(props)) {
      if (key === 'children' || ++count > 12) continue
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) out[key] = typeof value === 'string' ? clip(value, 80) : value
      else if (typeof value === 'function') out[key] = 'ƒ'
      else out[key] = Array.isArray(value) ? `[${value.length}]` : '{…}'
    }
    return out
  }

  function vueComponent(el) {
    let node = el
    for (let guard = 0; node && guard < 50; guard += 1) {
      const instance = node.__vueParentComponent
      if (instance && instance.type) {
        const type = instance.type
        const name = type.name || type.__name || (type.__file ? type.__file.split('/').pop().replace(/\.vue$/, '') : '')
        const owners = []
        let parent = instance.parent
        while (parent && owners.length < 6) {
          const t = parent.type
          const n = t && (t.name || t.__name)
          if (n) owners.push(n)
          parent = parent.parent
        }
        return { framework: 'vue', name: name || 'Anonymous', source: sourceOf(type.__file), owners, props: propsPreview(instance.props) }
      }
      const legacy = node.__vue__
      if (legacy && legacy.$options) {
        return { framework: 'vue2', name: legacy.$options.name || legacy.$options._componentTag || 'Anonymous', source: sourceOf(legacy.$options.__file) }
      }
      node = node.parentElement
    }
    return undefined
  }

  function svelteComponent(el) {
    let node = el
    for (let guard = 0; node && guard < 50; guard += 1) {
      const meta = node.__svelte_meta
      if (meta && meta.loc) {
        const file = meta.loc.file || ''
        return { framework: 'svelte', name: file.split('/').pop().replace(/\.svelte$/, '') || 'Component', source: sourceOf(file, meta.loc.line + 1, meta.loc.column + 1) }
      }
      node = node.parentElement
    }
    return undefined
  }

  function angularComponent(el) {
    const ng = window.ng
    if (!ng || typeof ng.getComponent !== 'function') return undefined
    let node = el
    for (let guard = 0; node && guard < 50; guard += 1) {
      try {
        const component = ng.getComponent(node) || (typeof ng.getOwningComponent === 'function' ? ng.getOwningComponent(node) : null)
        if (component) return { framework: 'angular', name: component.constructor && component.constructor.name ? component.constructor.name : 'Component' }
      } catch (_) { return undefined }
      node = node.parentElement
    }
    return undefined
  }

  function componentOf(el) {
    try {
      return reactComponent(el) || vueComponent(el) || svelteComponent(el) || angularComponent(el)
    } catch (_) {
      return undefined
    }
  }

  /* ---------------- inspect ---------------- */

  const DEFAULT_STYLES = ['display', 'position', 'top', 'left', 'right', 'bottom', 'width', 'height', 'margin', 'padding', 'box-sizing',
    'flex-direction', 'justify-content', 'align-items', 'gap', 'grid-template-columns', 'color', 'background-color', 'background-image',
    'font-family', 'font-size', 'font-weight', 'line-height', 'text-align', 'border', 'border-radius', 'box-shadow', 'opacity',
    'z-index', 'overflow', 'cursor', 'transform', 'transition']

  function stylesOf(el, wanted) {
    const style = getComputedStyle(el)
    const out = {}
    if (Array.isArray(wanted) && wanted.length === 1 && wanted[0] === '*') {
      const probe = el.ownerDocument.createElement(el.localName)
      probe.setAttribute('data-dsh-better-browser', 'probe')
      probe.style.display = 'none'
      ;(el.parentElement || el.ownerDocument.body).appendChild(probe)
      const base = getComputedStyle(probe)
      for (let index = 0; index < style.length && Object.keys(out).length < 150; index += 1) {
        const name = style[index]
        const value = style.getPropertyValue(name)
        if (name !== 'display' && value === base.getPropertyValue(name)) continue
        out[name] = clip(value, 200)
      }
      probe.remove()
      return out
    }
    for (const name of Array.isArray(wanted) && wanted.length ? wanted : DEFAULT_STYLES) {
      const value = style.getPropertyValue(String(name))
      if (value !== '') out[name] = clip(value, 200)
    }
    return out
  }

  function attributesOf(el) {
    const out = {}
    for (const attr of [...el.attributes].slice(0, 40)) out[attr.name] = clip(attr.value, 300)
    return out
  }

  function trimmedHtml(el, max) {
    let html = el.outerHTML || ''
    html = html.replace(/(\s(?:style|d|points|srcset|class)="[^"]{120})[^"]*"/g, '$1…"')
    html = html.replace(/<script[\s\S]*?<\/script>/gi, '<script>…</script>').replace(/<style[\s\S]*?<\/style>/gi, '<style>…</style>')
    return clip(html, max)
  }

  function boxModel(el) {
    const style = getComputedStyle(el)
    const box = boxOf(el)
    const sides = prefix => ['top', 'right', 'bottom', 'left'].map(side => parseFloat(style.getPropertyValue(`${prefix}-${side}${prefix === 'border' ? '-width' : ''}`)) || 0)
    return { ...box, margin: sides('margin'), border: sides('border'), padding: sides('padding') }
  }

  function inspect(options) {
    const el = resolve(options)
    const role = roleOf(el)
    return {
      ...pageInfo(),
      description: describe(el),
      selector: selectorOf(el),
      role,
      name: nameOf(el, role),
      tag: el.localName,
      attributes: attributesOf(el),
      box: boxModel(el),
      styles: stylesOf(el, options.styles),
      component: componentOf(el),
      text: textOf(el, 500),
      html: options.includeHtml === false ? undefined : trimmedHtml(el, 4000),
      visible: isVisible(el),
    }
  }

  /** Everything the chat needs about an element the user picked. */
  function pick(options) {
    const el = options.ref ? byRef(options.ref) : deepElementFromPoint(Number(options.x), Number(options.y))
    if (!el) throw coded('NOT_FOUND', 'nothing is under the pointer')
    const role = roleOf(el)
    const ancestors = []
    let node = el.parentElement
    while (node && ancestors.length < 6 && node !== document.body) {
      ancestors.unshift(node.localName + (node.id ? `#${node.id}` : '') + [...node.classList].filter(name => !GENERATED_CLASS.test(name)).slice(0, 2).map(name => `.${name}`).join(''))
      node = node.parentElement
    }
    return {
      ref: refFor(el),
      url: location.href,
      title: document.title,
      tag: el.localName,
      id: el.id || '',
      classes: [...el.classList].slice(0, 8),
      role,
      name: nameOf(el, role),
      description: describe(el),
      selector: selectorOf(el),
      path: ancestors.join(' > '),
      text: textOf(el, 1000),
      html: trimmedHtml(el, options.maxHtml || 6000),
      attributes: attributesOf(el),
      box: boxOf(el),
      styles: stylesOf(el, ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'border', 'border-radius', 'gap', 'flex-direction', 'justify-content', 'align-items', 'grid-template-columns', 'z-index', 'opacity']),
      component: componentOf(el),
      viewport: viewportOf(window),
      media: ['img', 'svg', 'canvas', 'video', 'picture'].includes(el.localName),
    }
  }

  /** Lightweight info for the picker hover box. */
  function hit(options) {
    let el = options.ref ? byRef(options.ref) : deepElementFromPoint(Number(options.x), Number(options.y))
    if (el && options.step === 'parent') el = el.parentElement && el.parentElement !== document.documentElement ? el.parentElement : el
    else if (el && options.step === 'child') el = [...el.children].find(child => isVisible(child)) || el
    if (!el) return null
    const component = componentOf(el)
    const box = boxOf(el)
    return {
      ref: refFor(el),
      label: `${el.localName}${el.id ? `#${el.id}` : ''}${[...el.classList].filter(name => !GENERATED_CLASS.test(name)).slice(0, 2).map(name => `.${name}`).join('')}`,
      description: describe(el),
      component: component ? component.name : undefined,
      box,
      viewport: viewportOf(window),
    }
  }

  /** Elements and text inside a viewport rectangle, for region selections. */
  function region(options) {
    const rect = { x: Number(options.x), y: Number(options.y), width: Number(options.width), height: Number(options.height) }
    const inside = box => box.width > 0 && box.height > 0 && box.x >= rect.x - 2 && box.y >= rect.y - 2 && box.x + box.width <= rect.x + rect.width + 2 && box.y + box.height <= rect.y + rect.height + 2
    const elements = []
    const texts = []
    const seen = new Set()
    let scanned = 0
    for (const el of walkElements(document.body || document.documentElement, 30000)) {
      if (++scanned > 30000 || elements.length >= 15) break
      if (SKIP_TAGS.has(el.localName)) continue
      const role = roleOf(el)
      if (role === 'generic' && !isClickableGeneric(el)) continue
      const box = boxOf(el)
      if (!inside(box) || !isVisible(el)) continue
      const name = nameOf(el, role)
      const key = `${role}|${name}`
      if (seen.has(key)) continue
      seen.add(key)
      if (INTERACTIVE.has(role) || role === 'heading' || role === 'img') elements.push({ ref: refFor(el), role, name: clip(name, 100), selector: selectorOf(el) })
    }
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT)
    let length = 0
    for (let node = walker.nextNode(); node && length < 3000; node = walker.nextNode()) {
      const value = squash(node.textContent)
      if (!value || !node.parentElement || SKIP_TAGS.has(node.parentElement.localName)) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const r = range.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      if (r.left + r.width / 2 < rect.x || r.left + r.width / 2 > rect.x + rect.width || r.top + r.height / 2 < rect.y || r.top + r.height / 2 > rect.y + rect.height) continue
      texts.push(value)
      length += value.length + 1
    }
    return { url: location.href, title: document.title, elements, text: clip(texts.join(' '), 3000), viewport: viewportOf(window) }
  }

  function selection() {
    const sel = window.getSelection()
    const text = sel ? sel.toString() : ''
    let context = ''
    if (sel && sel.rangeCount) {
      const node = sel.getRangeAt(0).commonAncestorContainer
      const el = isElement(node) ? node : node.parentElement
      if (el) {
        let heading = null
        let cursor = el
        while (cursor && !heading) {
          let sibling = cursor.previousElementSibling
          while (sibling && !heading) {
            if (/^h[1-6]$/.test(sibling.localName)) heading = sibling
            sibling = sibling.previousElementSibling
          }
          cursor = cursor.parentElement
        }
        context = heading ? textOf(heading, 120) : ''
      }
    }
    return { url: location.href, title: document.title, text: text.slice(0, 20000), context }
  }

  /* ---------------- content ---------------- */

  function markdownOf(root, maxChars) {
    const out = []
    let size = 0
    let truncated = false
    const emit = (text) => {
      if (truncated) return
      if (size + text.length > maxChars) { truncated = true; out.push(text.slice(0, Math.max(0, maxChars - size))); size = maxChars; return }
      out.push(text)
      size += text.length
    }
    const inline = (node) => {
      if (node.nodeType === 3) return node.textContent.replace(/\s+/g, ' ')
      if (!isElement(node)) return ''
      const tag = node.localName
      if (SKIP_TAGS.has(tag) || node.getAttribute('aria-hidden') === 'true' || isHiddenByStyle(node)) return ''
      const inner = () => [...childNodesOf(node)].map(inline).join('')
      switch (tag) {
        case 'a': {
          const text = squash(inner())
          const href = node.getAttribute('href')
          return href && text && !href.startsWith('javascript:') ? `[${text}](${node.href})` : text
        }
        case 'strong': case 'b': { const t = squash(inner()); return t ? `**${t}**` : '' }
        case 'em': case 'i': { const t = squash(inner()); return t ? `_${t}_` : '' }
        case 'code': { const t = node.textContent; return t ? `\`${t.replace(/`/g, '\\`')}\`` : '' }
        case 'img': { const alt = node.getAttribute('alt'); return alt ? `![${squash(alt)}](${node.currentSrc || node.src})` : '' }
        case 'br': return '\n'
        case 'input': return node.type === 'checkbox' ? (node.checked ? '[x] ' : '[ ] ') : ''
        default: return inner()
      }
    }
    const block = (node, prefix) => {
      if (truncated) return
      if (node.nodeType === 3) {
        const text = squash(node.textContent)
        if (text) emit(`${text} `)
        return
      }
      if (!isElement(node)) return
      const tag = node.localName
      if (SKIP_TAGS.has(tag) || node.getAttribute('aria-hidden') === 'true' || node.hidden) return
      if (isHiddenByStyle(node)) return
      switch (tag) {
        case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
          const text = squash(inline(node))
          if (text) emit(`\n\n${'#'.repeat(Number(tag[1]))} ${text}\n\n`)
          return
        }
        case 'p': case 'figcaption': case 'caption': {
          const text = squash(inline(node))
          if (text) emit(`\n\n${prefix}${text}\n\n`)
          return
        }
        case 'pre': {
          const text = node.textContent.replace(/\n+$/, '')
          if (text) emit(`\n\n\`\`\`\n${text}\n\`\`\`\n\n`)
          return
        }
        case 'blockquote': {
          const text = squash(inline(node))
          if (text) emit(`\n\n> ${text}\n\n`)
          return
        }
        case 'ul': case 'ol': {
          emit('\n')
          let index = 1
          for (const item of node.children) {
            if (item.localName !== 'li' || isHiddenByStyle(item)) continue
            const text = squash(inline(item))
            if (text) emit(`${prefix}${tag === 'ol' ? `${index}.` : '-'} ${text}\n`)
            index += 1
          }
          emit('\n')
          return
        }
        case 'table': {
          const rows = [...node.querySelectorAll('tr')].slice(0, 200)
          if (rows.length === 0) return
          emit('\n\n')
          rows.forEach((row, rowIndex) => {
            const cells = [...row.children].filter(cell => cell.localName === 'td' || cell.localName === 'th').map(cell => squash(inline(cell)).replace(/\|/g, '\\|'))
            emit(`| ${cells.join(' | ')} |\n`)
            if (rowIndex === 0) emit(`|${cells.map(() => ' --- ').join('|')}|\n`)
          })
          emit('\n')
          return
        }
        case 'hr': emit('\n\n---\n\n'); return
        case 'img': {
          const alt = node.getAttribute('alt')
          if (alt) emit(`![${squash(alt)}](${node.currentSrc || node.src}) `)
          return
        }
        case 'a': case 'strong': case 'b': case 'em': case 'i': case 'code': case 'span': case 'label': case 'small': case 'time': {
          const text = inline(node)
          if (squash(text)) emit(`${text} `)
          return
        }
        case 'iframe': {
          try {
            if (node.contentDocument && node.contentDocument.body) block(node.contentDocument.body, prefix)
          } catch (_) { /* cross-origin */ }
          return
        }
        default:
          for (const child of childNodesOf(node)) block(child, prefix)
          if (['div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside', 'li', 'dd', 'dt', 'form', 'fieldset'].includes(tag)) emit('\n')
      }
    }
    block(root, '')
    const text = out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    return { text, truncated }
  }

  function content(options) {
    const maxChars = Math.max(100, Number(options.maxChars) || 30000)
    const root = options.ref || options.selector ? resolve(options) : document.body || document.documentElement
    let text = ''
    let truncated = false
    if (options.format === 'html') {
      const clone = root.cloneNode(true)
      clone.querySelectorAll('script, style, noscript, template, link[rel=stylesheet], [data-dsh-better-browser]').forEach(node => node.remove())
      clone.querySelectorAll('*').forEach((node) => {
        for (const attr of [...node.attributes]) {
          if (attr.name.startsWith('on')) node.removeAttribute(attr.name)
          else if (attr.value.length > 300) node.setAttribute(attr.name, `${attr.value.slice(0, 300)}…`)
        }
      })
      text = clone.outerHTML
      truncated = text.length > maxChars
      text = text.slice(0, maxChars)
    } else if (options.format === 'text') {
      text = (root.innerText || root.textContent || '').replace(/\n{3,}/g, '\n\n').trim()
      truncated = text.length > maxChars
      text = text.slice(0, maxChars)
    } else {
      const md = markdownOf(root, maxChars)
      text = (root === document.body && document.title ? `# ${document.title}\n\n` : '') + md.text
      truncated = md.truncated
    }
    return { ...pageInfo(), format: options.format || 'markdown', content: text, length: text.length, truncated, maxChars }
  }

  /* ---------------- input fallbacks ---------------- */

  function nativeSetter(el, value) {
    const proto = el.localName === 'textarea' ? HTMLTextAreaElement.prototype : el.localName === 'select' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
    if (descriptor && descriptor.set) descriptor.set.call(el, value)
    else el.value = value
  }

  function fireInput(el, data, inputType) {
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: data == null ? null : String(data), inputType: inputType || 'insertText' }))
    } catch (_) {
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }

  function focusElement(el) {
    try { el.focus({ preventScroll: true }) } catch (_) { el.focus() }
    return el.ownerDocument.activeElement === el || el.contains(el.ownerDocument.activeElement)
  }

  function currentValue(el) {
    return el.isContentEditable ? el.innerText : String(el.value ?? '')
  }

  function setText(options) {
    const el = resolve(options)
    if (!isEditable(el)) throw coded('NOT_EDITABLE', `${describe(el)} is not an editable field`)
    focusElement(el)
    const text = String(options.text ?? '')
    const before = currentValue(el)
    const expected = options.append ? before + text : text
    const doc = el.ownerDocument
    if (!options.append) {
      if (el.isContentEditable) {
        const range = doc.createRange()
        range.selectNodeContents(el)
        const sel = doc.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
      } else if (typeof el.select === 'function') {
        el.select()
      }
    } else if (!el.isContentEditable && typeof el.setSelectionRange === 'function') {
      try { el.setSelectionRange(before.length, before.length) } catch (_) { /* email/number inputs */ }
    }
    let method = 'execCommand'
    let ok = false
    try {
      ok = text === '' ? doc.execCommand('delete', false) : doc.execCommand('insertText', false, text)
    } catch (_) {
      ok = false
    }
    if (!ok || squash(currentValue(el)) !== squash(expected)) {
      method = 'setter'
      if (el.isContentEditable) {
        el.textContent = expected
        fireInput(el, text, 'insertText')
      } else {
        nativeSetter(el, expected)
        fireInput(el, text, 'insertText')
      }
    }
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ...pageInfo(), description: describe(el), length: text.length, method, verified: squash(currentValue(el)) === squash(expected) }
  }

  function selectOptions(options) {
    const el = resolve(options)
    if (el.localName !== 'select') throw coded('NOT_A_SELECT', `${describe(el)} is not a <select>; open it with browser_click and click the option instead`)
    if (isDisabled(el)) throw coded('DISABLED', `${describe(el)} is disabled`)
    const wanted = (options.values || []).map(String)
    const all = [...el.options]
    const chosen = []
    for (const value of wanted) {
      const exact = all.find(option => option.value === value || squash(option.label) === squash(value) || squash(option.text) === squash(value))
      const loose = exact || all.find(option => squash(option.label || option.text).toLowerCase() === squash(value).toLowerCase())
      if (!loose) throw coded('OPTION_NOT_FOUND', `no option "${clip(value, 80)}" in ${describe(el)}; available: ${all.slice(0, 20).map(option => `"${clip(squash(option.label || option.text), 40)}"`).join(', ')}`)
      chosen.push(loose)
    }
    if (!el.multiple && chosen.length > 1) throw coded('INVALID_ARGS', `${describe(el)} accepts a single option`)
    for (const option of all) option.selected = chosen.includes(option)
    if (!el.multiple && chosen[0]) nativeSetter(el, chosen[0].value)
    fireInput(el, null, 'insertReplacementText')
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ...pageInfo(), description: describe(el), selected: chosen.map(option => squash(option.label || option.text)) }
  }

  function setChecked(options) {
    const el = resolve(options)
    const want = String(options.value).toLowerCase() === 'true' || options.value === true
    const role = roleOf(el)
    const checked = () => el.checked === true || el.getAttribute('aria-checked') === 'true'
    if (checked() !== want) {
      if (role === 'radio' && !want) throw coded('INVALID_ARGS', `a radio button cannot be unchecked directly; select another option instead (${describe(el)})`)
      el.click()
    }
    return { description: describe(el), ok: checked() === want }
  }

  function setRange(options) {
    const el = resolve(options)
    nativeSetter(el, String(options.value))
    fireInput(el, String(options.value), 'insertReplacementText')
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { description: describe(el), ok: String(el.value) === String(options.value) }
  }

  function fieldKind(el) {
    const role = roleOf(el)
    if (role === 'checkbox' || role === 'switch') return 'checkbox'
    if (role === 'radio') return 'radio'
    if (el.localName === 'select') return 'combobox'
    if (el.localName === 'input' && el.type === 'range') return 'slider'
    return 'textbox'
  }

  function fillField(options) {
    const el = resolve(options)
    const kind = options.type || fieldKind(el)
    if (kind === 'checkbox' || kind === 'radio') return setChecked(options)
    if (kind === 'combobox') return { ...selectOptions({ ...options, values: [options.value] }), ok: true }
    if (kind === 'slider') return setRange(options)
    const result = setText({ ...options, text: options.value, append: false })
    return { description: result.description, ok: result.verified !== false }
  }

  function syntheticPointer(el, x, y, options) {
    const offset = frameOffset(el)
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x - offset.x, clientY: y - offset.y, button: options.button === 'right' ? 2 : options.button === 'middle' ? 1 : 0, detail: options.clickCount || 1, ctrlKey: (options.modifiers || []).includes('Control'), shiftKey: (options.modifiers || []).includes('Shift'), altKey: (options.modifiers || []).includes('Alt'), metaKey: (options.modifiers || []).includes('Meta') }
    const target = hitElement(el, x, y) || el
    const fire = (Type, type, extra) => { try { target.dispatchEvent(new Type(type, { ...init, ...extra })) } catch (_) { target.dispatchEvent(new MouseEvent(type, init)) } }
    fire(PointerEvent, 'pointerover', { pointerType: 'mouse' })
    fire(MouseEvent, 'mouseover')
    fire(PointerEvent, 'pointermove', { pointerType: 'mouse' })
    fire(MouseEvent, 'mousemove')
    if (options.hoverOnly) return
    fire(PointerEvent, 'pointerdown', { pointerType: 'mouse', buttons: 1 })
    fire(MouseEvent, 'mousedown', { buttons: 1 })
    focusElement(el.closest('a, button, input, select, textarea, [tabindex]') || el)
    fire(PointerEvent, 'pointerup', { pointerType: 'mouse' })
    fire(MouseEvent, 'mouseup')
    if (init.button === 2) { fire(MouseEvent, 'contextmenu'); return }
    if (typeof target.click === 'function' && init.button === 0) target.click()
    else fire(MouseEvent, 'click')
    if ((options.clickCount || 1) > 1) fire(MouseEvent, 'dblclick', { detail: 2 })
  }

  function syntheticClick(options) {
    const el = state.lastElement && state.lastElement.isConnected && !options.ref && !options.selector ? state.lastElement : resolve(options)
    const point = options.x !== undefined ? { x: Number(options.x), y: Number(options.y) } : clickPoint(el)
    syntheticPointer(el, point.x, point.y, options)
    return { description: describe(el) }
  }

  const KEY_CODES = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32 }

  function focusables(doc) {
    return [...doc.querySelectorAll('a[href], button, input, select, textarea, [tabindex], [contenteditable=true]')]
      .filter(el => !el.disabled && el.getAttribute('tabindex') !== '-1' && isVisible(el))
  }

  function syntheticKey(options) {
    if (options.ref || options.selector) focusElement(resolve(options))
    const active = deepActiveElement() || document.body
    const doc = active.ownerDocument || document
    const key = options.key
    const init = { key, code: options.code || key, keyCode: KEY_CODES[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0), bubbles: true, cancelable: true, composed: true, ctrlKey: options.modifiers.includes('control'), shiftKey: options.modifiers.includes('shift'), altKey: options.modifiers.includes('alt'), metaKey: options.modifiers.includes('meta') }
    const proceed = active.dispatchEvent(new KeyboardEvent('keydown', init))
    if (proceed && key.length === 1 && !init.ctrlKey && !init.metaKey) {
      active.dispatchEvent(new KeyboardEvent('keypress', init))
      if (isEditable(active)) doc.execCommand('insertText', false, key)
    }
    if (proceed && !init.ctrlKey && !init.metaKey && !init.altKey) {
      if (key === 'Enter' && active.form && active.localName === 'input') {
        if (typeof active.form.requestSubmit === 'function') active.form.requestSubmit()
        else active.form.submit()
      } else if (key === 'Enter' && (active.localName === 'a' || active.localName === 'button')) {
        active.click()
      } else if (key === 'Tab') {
        const list = focusables(doc)
        const index = list.indexOf(active)
        const next = list[(index + (init.shiftKey ? -1 : 1) + list.length) % list.length]
        if (next) focusElement(next)
      } else if (key === 'Backspace' && isEditable(active)) {
        doc.execCommand('delete', false)
      } else if (key === 'Delete' && isEditable(active)) {
        doc.execCommand('forwardDelete', false)
      } else if (key === ' ' && (active.localName === 'button' || (active.localName === 'input' && (active.type === 'checkbox' || active.type === 'radio')))) {
        active.click()
      }
    }
    active.dispatchEvent(new KeyboardEvent('keyup', init))
    return { description: active === doc.body ? '' : describe(active) }
  }

  function focusTarget(options) {
    const el = resolve(options)
    const located = options.locate ? locate(el) : {}
    const ok = focusElement(el)
    if (isEditable(el) && !el.isContentEditable && typeof el.setSelectionRange === 'function' && options.caretEnd) {
      try { el.setSelectionRange(el.value.length, el.value.length) } catch (_) { /* unsupported type */ }
    }
    return { description: describe(el), focused: ok, meta: metaOf(el), ...visibleBox(el), ...foreignFrameOf(el), ...located }
  }

  /** Whether the focus is on the target or inside it, a frame of another site included. */
  function focusIn(options) {
    const el = resolve(options)
    const focused = deepActiveElement()
    return { focused: Boolean(focused && (focused === el || el.contains(focused))) }
  }

  /** The focused element through shadow roots and same-origin frames; a cross-origin frame ends the walk. */
  function deepActiveElement() {
    let el = document.activeElement
    for (let guard = 0; el && guard < 16; guard += 1) {
      for (let shadow = shadowOf(el); shadow && shadow.activeElement; shadow = shadowOf(el)) el = shadow.activeElement
      if (el.localName !== 'iframe' && el.localName !== 'frame') break
      let inner = null
      try { inner = el.contentDocument && el.contentDocument.activeElement } catch (_) { inner = null }
      if (!inner) break
      el = inner
    }
    return el
  }

  function active() {
    const el = deepActiveElement()
    if (!el || el === document.body || el === document.documentElement) return { meta: null, description: '' }
    return { meta: metaOf(el), description: describe(el), ...visibleBox(el), ...foreignFrameOf(el) }
  }

  function clearField(options) {
    const el = resolve(options)
    focusElement(el)
    if (el.isContentEditable) {
      const range = el.ownerDocument.createRange()
      range.selectNodeContents(el)
      const sel = el.ownerDocument.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      el.ownerDocument.execCommand('delete', false)
    } else {
      if (typeof el.select === 'function') el.select()
      if (!el.ownerDocument.execCommand('delete', false) || el.value !== '') {
        nativeSetter(el, '')
        fireInput(el, null, 'deleteContentBackward')
      }
    }
    return { cleared: currentValue(el) === '' }
  }

  function readValue(options) {
    const el = resolve(options)
    return { value: currentValue(el), description: describe(el) }
  }

  /* ---------------- scroll, drag, upload ---------------- */

  function scrollableAncestor(el) {
    let node = el
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node)
      if (/(auto|scroll|overlay)/.test(style.overflowY + style.overflowX) && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)) return node
      node = node.parentElement
    }
    return null
  }

  function scroll(options) {
    const target = options.ref || options.selector ? resolve(options) : null
    if (target && !options.direction && !options.to) {
      try { target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }) } catch (_) { target.scrollIntoView() }
    } else {
      const container = target ? (scrollableAncestor(target) || target) : null
      const scroller = container && container !== document.body ? container : (document.scrollingElement || document.documentElement)
      const vertical = options.direction !== 'left' && options.direction !== 'right'
      const span = vertical ? (container ? container.clientHeight : window.innerHeight) : (container ? container.clientWidth : window.innerWidth)
      const amount = Number(options.amount) || Math.round(span * 0.8)
      const hasDelta = options.deltaX !== undefined || options.deltaY !== undefined
      if (options.to === 'top') scroller.scrollTo({ top: 0, left: scroller.scrollLeft, behavior: 'instant' })
      else if (options.to === 'bottom') scroller.scrollTo({ top: scroller.scrollHeight, left: scroller.scrollLeft, behavior: 'instant' })
      else if (hasDelta) scroller.scrollBy({ left: Number(options.deltaX) || 0, top: Number(options.deltaY) || 0, behavior: 'instant' })
      else {
        const dx = options.direction === 'left' ? -amount : options.direction === 'right' ? amount : 0
        const dy = options.direction === 'up' ? -amount : options.direction === 'down' || !options.direction ? amount : 0
        scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' })
      }
    }
    const scroller = document.scrollingElement || document.documentElement
    return {
      ...pageInfo(),
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      scrollWidth: scroller.scrollWidth,
      scrollHeight: scroller.scrollHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      atEnd: window.scrollY + window.innerHeight >= scroller.scrollHeight - 2,
    }
  }

  function dragInfo(options) {
    const source = resolve({ ref: options.startRef, selector: options.startSelector })
    const fromLocator = options.locate ? locate(source).locator : undefined
    scrollIntoViewIfNeeded(source)
    const from = clickPoint(source)
    const draggable = Boolean(source.closest('[draggable="true"]'))
    if (options.endRef || options.endSelector) {
      const target = resolve({ ref: options.endRef, selector: options.endSelector })
      const targetBox = boxOf(target)
      const to = { x: targetBox.x + targetBox.width / 2, y: targetBox.y + targetBox.height / 2 }
      const toLocator = options.locate ? locate(target).locator : undefined
      return { from, to, draggable, fromDescription: describe(source), toDescription: describe(target), sourceMeta: metaOf(source), targetMeta: metaOf(target), toVisible: inViewport(targetBox), viewport: viewportOf(window), fromLocator, toLocator }
    }
    const to = { x: Number(options.endX), y: Number(options.endY) }
    const toVisible = to.x >= 0 && to.y >= 0 && to.x <= window.innerWidth && to.y <= window.innerHeight
    return { from, to, draggable, fromDescription: describe(source), toDescription: `(${Math.round(to.x)}, ${Math.round(to.y)})`, sourceMeta: metaOf(source), targetMeta: null, toVisible, viewport: viewportOf(window), fromLocator }
  }

  function scrollToPoint(options) {
    window.scrollTo({ left: Number(options.x) || 0, top: Number(options.y) || 0, behavior: 'instant' })
    return { x: window.scrollX, y: window.scrollY }
  }

  /** Hide fixed and sticky elements while a full page is stitched, so they appear once. */
  function hideFixed(options) {
    const marker = 'data-dsh-better-browser-fixed'
    if (!options.hide) {
      for (const el of document.querySelectorAll(`[${marker}]`)) {
        el.style.removeProperty('visibility')
        const previous = el.getAttribute(marker)
        if (previous) el.style.setProperty('visibility', previous)
        el.removeAttribute(marker)
      }
      return { restored: true }
    }
    let count = 0
    let scanned = 0
    for (const el of walkElements(document.body || document.documentElement, 8000)) {
      if (++scanned > 8000) break
      if (el.hasAttribute(marker) || el.hasAttribute('data-dsh-better-browser')) continue
      const position = getComputedStyle(el).position
      if (position !== 'fixed' && position !== 'sticky') continue
      el.setAttribute(marker, el.style.getPropertyValue('visibility') || '')
      el.style.setProperty('visibility', 'hidden', 'important')
      count += 1
    }
    return { hidden: count }
  }

  /* ---------------- input delivery probe ---------------- */

  const PROBE_EVENTS = [['pointerdown', 'down'], ['mousedown', 'down'], ['pointerup', 'up'], ['mouseup', 'up'], ['click', 'click'], ['keydown', 'key'], ['keyup', 'key']]
  const probedDocuments = new WeakSet()

  /**
   * Watch one document for trusted input. Input aimed into a frame is dispatched in that frame's
   * document only, so every reachable frame needs its own listeners. Input that lands on the element
   * of a cross-origin frame stayed in the embedding page: the frame itself never received it.
   */
  function probeWindow(win) {
    let doc = null
    try { doc = win.document } catch (_) { return }
    if (!doc || probedDocuments.has(doc)) return
    probedDocuments.add(doc)
    const mark = name => (event) => {
      if (!state.probe || !event.isTrusted) return
      const path = typeof event.composedPath === 'function' ? event.composedPath() : []
      if (isForeignFrame(path[0] || event.target)) state.probe.foreignFrame = true
      else state.probe[name] = true
    }
    for (const [type, name] of PROBE_EVENTS) {
      try { win.addEventListener(type, mark(name), true) } catch (_) { /* best effort */ }
    }
  }

  function probeFrames(win, depth) {
    probeWindow(win)
    if (depth >= 8) return
    let count = 0
    try { count = win.frames.length } catch (_) { count = 0 }
    for (let index = 0; index < count; index += 1) {
      let child = null
      try { child = win.frames[index] } catch (_) { child = null }
      if (child) probeFrames(child, depth + 1)
    }
  }

  function installProbe() {
    probeWindow(window)
  }

  /**
   * While a touch device is emulated, make the page detect touch support so it wires up its touch
   * handlers (swipe carousels, drawers). The agent's taps and swipes are real isTrusted touch events
   * (over the frame input patch); this only fixes the feature-detection a plain viewport resize misses.
   */
  function installTouch() {
    try {
      if (!('maxTouchPoints' in navigator) || navigator.maxTouchPoints < 1) {
        Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true })
      }
      if (!('ontouchstart' in window)) {
        Object.defineProperty(window, 'ontouchstart', { value: null, writable: true, configurable: true })
      }
    } catch (_) { /* some engines lock these down; the trusted touch events still fire */ }
  }

  /* ---------------- geolocation ---------------- */

  /** Own properties on objects with the real prototypes: instanceof works, the engine's getters are never hit. */
  function geoPosition() {
    const geo = state.geo
    const values = { latitude: geo.latitude, longitude: geo.longitude, accuracy: geo.accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null }
    const coords = Object.create(typeof GeolocationCoordinates === 'function' ? GeolocationCoordinates.prototype : Object.prototype)
    for (const [key, value] of Object.entries(values)) Object.defineProperty(coords, key, { value, enumerable: true })
    Object.defineProperty(coords, 'toJSON', { value: () => ({ ...values }) })
    const timestamp = Date.now()
    const position = Object.create(typeof GeolocationPosition === 'function' ? GeolocationPosition.prototype : Object.prototype)
    Object.defineProperty(position, 'coords', { value: coords, enumerable: true })
    Object.defineProperty(position, 'timestamp', { value: timestamp, enumerable: true })
    Object.defineProperty(position, 'toJSON', { value: () => ({ coords: { ...values }, timestamp }) })
    return position
  }

  /**
   * DSH refuses every permission of the browser's pages, so a DevTools position override would still
   * end in "permission denied"; while the agent sets a position, the page's own API answers instead.
   */
  function installGeo() {
    if (state.geoWatches) return
    state.geoWatches = new Map()
    const deliver = (success) => { if (typeof success === 'function') setTimeout(() => { if (state.geo) success(geoPosition()) }, 0) }
    const geolocation = navigator.geolocation
    const proto = geolocation ? Object.getPrototypeOf(geolocation) : null
    if (proto) {
      const real = { current: proto.getCurrentPosition, watch: proto.watchPosition, clear: proto.clearWatch }
      let seq = 0
      try {
        proto.getCurrentPosition = function getCurrentPosition(success, error, options) {
          if (!state.geo) return real.current.call(this, success, error, options)
          deliver(success)
          return undefined
        }
        proto.watchPosition = function watchPosition(success, error, options) {
          if (!state.geo) return real.watch.call(this, success, error, options)
          seq += 1
          const id = 1_000_000 + seq
          state.geoWatches.set(id, success)
          deliver(success)
          return id
        }
        proto.clearWatch = function clearWatch(id) {
          if (state.geoWatches.delete(id)) return undefined
          return real.clear.call(this, id)
        }
      } catch (_) { /* a frozen prototype keeps the real geolocation */ }
    }
    installPermissionQuery()
  }

  /* ---------------- permissions ---------------- */

  const PERMISSION_KEYS = ['notifications', 'camera', 'microphone', 'clipboard']
  const PERMISSION_STATES = ['granted', 'denied', 'prompt']

  /** The emulated answer to a permission the page asks about, or undefined for the browser's own. */
  function permissionAnswer(name) {
    if (name === 'geolocation') return state.geo ? 'granted' : undefined
    const states = state.perms ? state.perms.states : null
    if (!states) return undefined
    const key = name === 'clipboard-read' || name === 'clipboard-write' ? 'clipboard' : name === 'push' ? 'notifications' : name
    return Object.prototype.hasOwnProperty.call(states, key) ? states[key] : undefined
  }

  function permissionStatus(name, value) {
    const status = new EventTarget()
    if (typeof PermissionStatus === 'function') Object.setPrototypeOf(status, PermissionStatus.prototype)
    Object.defineProperty(status, 'state', { value, enumerable: true })
    Object.defineProperty(status, 'name', { value: name, enumerable: true })
    Object.defineProperty(status, 'onchange', { value: null, writable: true, enumerable: true })
    return status
  }

  function installPermissionQuery() {
    if (state.permissionQuery) return
    state.permissionQuery = true
    const permissions = navigator.permissions
    const proto = permissions ? Object.getPrototypeOf(permissions) : null
    if (!proto || typeof proto.query !== 'function') return
    const realQuery = proto.query
    try {
      proto.query = function query(descriptor) {
        const name = descriptor && typeof descriptor.name === 'string' ? descriptor.name : ''
        const answer = permissionAnswer(name)
        if (answer === undefined) return realQuery.call(this, descriptor)
        return Promise.resolve(permissionStatus(name, answer))
      }
    } catch (_) { /* the page keeps the real answers */ }
  }

  const refusal = (answer, what) => {
    report('permission', { kind: 'denied', what, state: answer })
    return new DOMException(answer === 'prompt' ? 'Permission dismissed' : 'Permission denied', 'NotAllowedError')
  }

  /** Notification for the page while notifications are emulated: it shows nothing; the agent sees it in the console. */
  function emulatedNotificationClass() {
    const fire = (target, type) => {
      const event = new Event(type)
      const handler = target[`on${type}`]
      if (typeof handler === 'function') {
        try { handler.call(target, event) } catch (error) { setTimeout(() => { throw error }, 0) }
      }
      target.dispatchEvent(event)
    }
    class Notification extends EventTarget {
      constructor(title, options) {
        super()
        if (arguments.length === 0) throw new TypeError("Failed to construct 'Notification': 1 argument required, but only 0 present.")
        const opts = options && typeof options === 'object' ? options : {}
        const fields = { title: String(title), body: String(opts.body ?? ''), tag: String(opts.tag ?? ''), icon: String(opts.icon ?? ''), badge: String(opts.badge ?? ''), image: String(opts.image ?? ''), lang: String(opts.lang ?? ''), dir: String(opts.dir || 'auto'), data: opts.data ?? null, requireInteraction: Boolean(opts.requireInteraction), silent: opts.silent ?? null, renotify: Boolean(opts.renotify), timestamp: Number(opts.timestamp) || Date.now(), actions: [] }
        for (const [key, value] of Object.entries(fields)) Object.defineProperty(this, key, { value, enumerable: true })
        for (const name of ['onclick', 'onshow', 'onerror', 'onclose']) this[name] = null
        const shown = permissionAnswer('notifications') === 'granted'
        setTimeout(() => {
          if (shown) report('permission', { kind: 'notification', title: fields.title, body: fields.body })
          else report('permission', { kind: 'denied', what: 'a notification', state: permissionAnswer('notifications') })
          fire(this, shown ? 'show' : 'error')
        }, 0)
      }

      close() { setTimeout(() => fire(this, 'close'), 0) }

      static get permission() {
        const answer = permissionAnswer('notifications')
        return answer === 'granted' || answer === 'denied' ? answer : 'default'
      }

      static get maxActions() { return 2 }

      static requestPermission(callback) {
        const answer = permissionAnswer('notifications')
        const value = answer === 'granted' || answer === 'denied' ? answer : 'default'
        if (value !== 'granted') report('permission', { kind: 'denied', what: 'notifications', state: answer })
        if (typeof callback === 'function') setTimeout(() => callback(value), 0)
        return Promise.resolve(value)
      }
    }
    return Notification
  }

  /** A camera picture (a moving bar and the time on a canvas) and a quiet tone, for a granted getUserMedia. */
  function syntheticStream(video, audio, constraints) {
    const tracks = []
    const relabel = (track, label, kind, stop) => {
      const trackSettings = track.getSettings.bind(track)
      const realStop = track.stop.bind(track)
      Object.defineProperty(track, 'label', { value: label, enumerable: true })
      Object.defineProperty(track, 'getSettings', { value: () => ({ ...trackSettings(), deviceId: `dsh-synthetic-${kind}`, groupId: 'dsh-synthetic' }) })
      Object.defineProperty(track, 'stop', { value: () => { stop(); realStop() } })
      tracks.push(track)
    }
    if (video) {
      const want = constraints.video && typeof constraints.video === 'object' ? constraints.video : {}
      const size = (value, fallback) => {
        const n = typeof value === 'number' ? value : value && (value.exact || value.ideal || value.max || value.min)
        return Number.isFinite(n) && n >= 16 && n <= 1920 ? Math.round(n) : fallback
      }
      const canvas = document.createElement('canvas')
      canvas.width = size(want.width, 640)
      canvas.height = size(want.height, 480)
      const context = canvas.getContext('2d')
      let frame = 0
      const draw = () => {
        frame += 1
        const { width, height } = canvas
        context.fillStyle = '#1e293b'
        context.fillRect(0, 0, width, height)
        context.fillStyle = '#38bdf8'
        context.fillRect((frame * 8) % width, 0, Math.max(8, width / 16), height)
        context.fillStyle = '#ffffff'
        context.font = `${Math.max(12, Math.round(height / 16))}px sans-serif`
        context.fillText('DSH synthetic camera', 16, Math.max(24, height / 8))
        context.fillText(new Date().toISOString().slice(11, 19), 16, Math.max(48, height / 4))
      }
      draw()
      const timer = setInterval(draw, 100)
      const stream = canvas.captureStream(10)
      relabel(stream.getVideoTracks()[0], 'DSH synthetic camera', 'camera', () => clearInterval(timer))
    }
    if (audio) {
      const Context = window.AudioContext || window.webkitAudioContext
      const context = new Context()
      const oscillator = context.createOscillator()
      oscillator.frequency.value = 440
      const gain = context.createGain()
      gain.gain.value = 0.05
      const destination = context.createMediaStreamDestination()
      oscillator.connect(gain).connect(destination)
      oscillator.start()
      relabel(destination.stream.getAudioTracks()[0], 'DSH synthetic microphone', 'microphone', () => {
        try { oscillator.stop() } catch (_) { /* stopped */ }
        context.close().catch(() => {})
      })
    }
    return new MediaStream(tracks)
  }

  function installPermissions() {
    if (state.permissionsInstalled) return
    state.permissionsInstalled = true
    installPermissionQuery()
    state.notification = { real: typeof window.Notification === 'function' ? window.Notification : undefined, emulated: emulatedNotificationClass() }
    try {
      const proto = typeof ServiceWorkerRegistration === 'function' ? ServiceWorkerRegistration.prototype : null
      if (proto && typeof proto.showNotification === 'function') {
        const realShow = proto.showNotification
        proto.showNotification = function showNotification(title, options) {
          const answer = permissionAnswer('notifications')
          if (answer === undefined) return realShow.apply(this, arguments)
          if (answer !== 'granted') {
            report('permission', { kind: 'denied', what: 'a notification', state: answer })
            return Promise.reject(new TypeError('No notification permission has been granted for this origin.'))
          }
          report('permission', { kind: 'notification', title: String(title), body: String((options && options.body) || '') })
          return Promise.resolve()
        }
      }
    } catch (_) { /* service worker notifications stay as they are */ }
    try {
      const media = navigator.mediaDevices
      const proto = media ? Object.getPrototypeOf(media) : null
      if (proto && typeof proto.getUserMedia === 'function') {
        const realGet = proto.getUserMedia
        const realDevices = proto.enumerateDevices
        proto.getUserMedia = function getUserMedia(constraints) {
          const wanted = constraints && typeof constraints === 'object' ? constraints : {}
          const video = Boolean(wanted.video)
          const audio = Boolean(wanted.audio)
          const camera = permissionAnswer('camera')
          const microphone = permissionAnswer('microphone')
          if (camera === undefined && microphone === undefined) return realGet.call(this, constraints)
          if (!video && !audio) return Promise.reject(new TypeError("Failed to execute 'getUserMedia' on 'MediaDevices': At least one of audio and video must be requested"))
          // with the camera or the microphone emulated, the other one answers as blocked unless it is set too
          const answers = [video ? camera || 'denied' : 'granted', audio ? microphone || 'denied' : 'granted']
          if (answers.some(answer => answer !== 'granted')) {
            const what = [answers[0] !== 'granted' ? 'the camera' : '', answers[1] !== 'granted' ? 'the microphone' : ''].filter(Boolean).join(' and ')
            return Promise.reject(refusal(answers.includes('prompt') ? 'prompt' : 'denied', what))
          }
          try {
            const stream = syntheticStream(video, audio, wanted)
            report('permission', { kind: 'media', video, audio })
            return Promise.resolve(stream)
          } catch (error) {
            return Promise.reject(new DOMException(`the synthetic stream could not start (${String((error && error.message) || error)})`, 'NotReadableError'))
          }
        }
        if (typeof realDevices === 'function') {
          proto.enumerateDevices = function enumerateDevices() {
            const camera = permissionAnswer('camera')
            const microphone = permissionAnswer('microphone')
            if (camera === undefined && microphone === undefined) return realDevices.call(this)
            const device = (kind, label, answer) => ({ deviceId: answer === 'granted' ? `dsh-synthetic-${kind}` : '', kind, label: answer === 'granted' ? label : '', groupId: answer === 'granted' ? 'dsh-synthetic' : '', toJSON() { return { deviceId: this.deviceId, kind: this.kind, label: this.label, groupId: this.groupId } } })
            return realDevices.call(this).catch(() => []).then(devices => [
              ...(camera !== undefined ? [device('videoinput', 'DSH synthetic camera', camera)] : []),
              ...(microphone !== undefined ? [device('audioinput', 'DSH synthetic microphone', microphone)] : []),
              ...devices.filter(item => !(camera !== undefined && item.kind === 'videoinput') && !(microphone !== undefined && item.kind === 'audioinput')),
            ])
          }
        }
      }
    } catch (_) { /* the page keeps the browser's media devices */ }
    installClipboard()
  }

  /** navigator.clipboard and copy, cut and paste read and write the emulated clipboard instead of the user's. */
  function installClipboard() {
    const store = (text, how) => {
      if (!state.perms) return
      state.perms.clipboard = String(text)
      report('permission', { kind: 'clipboard', text: clip(String(text), 10_000), how })
    }
    try {
      const clipboard = navigator.clipboard
      const proto = clipboard ? Object.getPrototypeOf(clipboard) : null
      if (proto) {
        const real = { readText: proto.readText, writeText: proto.writeText, read: proto.read, write: proto.write }
        const emulated = (method, self, args) => {
          const answer = permissionAnswer('clipboard')
          if (answer === undefined) return real[method] ? real[method].apply(self, args) : Promise.reject(new TypeError('not supported'))
          if (answer !== 'granted') return Promise.reject(refusal(answer, 'the clipboard'))
          return undefined
        }
        proto.readText = function readText() {
          return emulated('readText', this, arguments) || Promise.resolve(state.perms.clipboard || '')
        }
        proto.writeText = function writeText(text) {
          const refused = emulated('writeText', this, arguments)
          if (refused) return refused
          store(text, 'write')
          return Promise.resolve()
        }
        proto.read = function read() {
          const refused = emulated('read', this, arguments)
          if (refused) return refused
          const text = state.perms.clipboard || ''
          return Promise.resolve(typeof ClipboardItem === 'function' ? [new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }) })] : [])
        }
        proto.write = function write(items) {
          const refused = emulated('write', this, arguments)
          if (refused) return refused
          const item = Array.isArray(items) ? items.find(entry => entry && Array.isArray(entry.types) && entry.types.includes('text/plain')) : undefined
          if (!item) {
            store('', 'write')
            return Promise.resolve()
          }
          return Promise.resolve(item.getType('text/plain')).then(blob => (typeof blob === 'string' ? blob : blob.text())).then((text) => { store(text, 'write') })
        }
      }
    } catch (_) { /* the page keeps the browser's clipboard */ }
    const copied = (event) => {
      if (!event.isTrusted || permissionAnswer('clipboard') !== 'granted') return
      let text = ''
      try {
        text = event.defaultPrevented && event.clipboardData ? event.clipboardData.getData('text/plain') : String(getSelection() || '')
      } catch (_) { text = '' }
      if (text) store(text, 'copy')
    }
    window.addEventListener('copy', copied)
    window.addEventListener('cut', copied)
    window.addEventListener('paste', (event) => {
      // a real paste would bring the user's own clipboard into the page: the page gets the emulated one
      if (!event.isTrusted || permissionAnswer('clipboard') === undefined) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (permissionAnswer('clipboard') !== 'granted') return
      const text = state.perms.clipboard || ''
      const target = event.target && event.target.nodeType === 1 ? event.target : document.activeElement
      let data
      try {
        data = new DataTransfer()
        data.setData('text/plain', text)
      } catch (_) { data = null }
      let paste
      try { paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data }) } catch (_) { paste = null }
      if (paste && target && !target.dispatchEvent(paste)) return
      try { document.execCommand('insertText', false, text) } catch (_) { /* not editable */ }
    }, true)
  }

  /** How the page's permission requests are answered (granted, denied, prompt) and what the emulated clipboard holds. */
  function permSet(options) {
    const input = options && options.states && typeof options.states === 'object' ? options.states : {}
    const states = {}
    for (const key of PERMISSION_KEYS) if (PERMISSION_STATES.includes(input[key])) states[key] = input[key]
    const clipboard = options && typeof options.clipboard === 'string' ? options.clipboard : undefined
    if (clipboard !== undefined && states.clipboard === undefined) states.clipboard = 'granted'
    state.perms = Object.keys(states).length > 0 ? { states, clipboard: clipboard ?? '' } : null
    installPermissions()
    const notification = state.notification
    try {
      const want = permissionAnswer('notifications') !== undefined
      if (want && window.Notification !== notification.emulated) window.Notification = notification.emulated
      else if (!want && notification.real && window.Notification === notification.emulated) window.Notification = notification.real
    } catch (_) { /* the page keeps its Notification */ }
    return { states, clipboard: state.perms ? [...state.perms.clipboard].length : 0 }
  }

  function geoSet(options) {
    const geo = options.geo
    state.geo = geo && Number.isFinite(geo.latitude) && Number.isFinite(geo.longitude)
      ? { latitude: geo.latitude, longitude: geo.longitude, accuracy: Number.isFinite(geo.accuracy) ? geo.accuracy : 50 }
      : undefined
    installGeo()
    if (state.geo) {
      for (const success of state.geoWatches.values()) setTimeout(() => { if (state.geo) success(geoPosition()) }, 0)
    }
    return { geo: state.geo || null }
  }

  /** Browser shortcuts typed while focus is inside the page; the embedder never sees those keys. */
  function installShortcuts() {
    try {
      window.addEventListener('keydown', (event) => {
        if (!event.isTrusted || event.repeat) return
        const primary = event.ctrlKey || event.metaKey
        if (!primary || event.altKey) return
        let action = ''
        if (event.shiftKey && event.code === 'KeyC') action = 'pick'
        else if (event.shiftKey && event.code === 'KeyS') action = 'region'
        else if (!event.shiftKey && event.code === 'KeyF') action = 'find'
        else if (!event.shiftKey && event.code === 'KeyL') action = 'address'
        if (!action) return
        event.preventDefault()
        event.stopImmediatePropagation()
        report('key', { action })
      }, true)
    } catch (_) { /* best effort */ }
  }

  function probeArm() {
    state.probe = { down: false, up: false, click: false, key: false, foreignFrame: false }
    probeFrames(window, 0)
    return true
  }

  function probeRead() {
    const probe = state.probe
    state.probe = null
    if (!probe) return null
    return { down: probe.down, up: probe.up, click: probe.click, key: probe.key, foreignFrame: probe.foreignFrame, blindFocus: isForeignFrame(deepActiveElement()) }
  }

  function html5Drag(options) {
    const source = resolve({ ref: options.startRef, selector: options.startSelector })
    const target = resolve({ ref: options.endRef, selector: options.endSelector })
    const transfer = new DataTransfer()
    const box = boxOf(target)
    const point = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
    const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, ...point }))
    fire(source, 'dragstart')
    fire(source, 'drag')
    fire(target, 'dragenter')
    fire(target, 'dragover')
    fire(target, 'drop')
    fire(source, 'dragend')
    return { from: describe(source), to: describe(target) }
  }

  function blobSeed(options) {
    state.blobs.set(String(options.id), [])
    return true
  }

  function bytesOf(base64) {
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64)
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  }

  function base64Of(bytes) {
    if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
    let binary = ''
    for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000))
    return btoa(binary)
  }

  /** Each piece becomes a Blob, so the browser keeps the bytes, not the page's script memory. */
  async function blobChunk(options) {
    const parts = state.blobs.get(String(options.id))
    if (!parts) throw coded('UPLOAD_FAILED', 'upload buffer missing')
    const part = new Blob([bytesOf(String(options.chunk))])
    parts.push(part)
    // A Blob the browser has no room for is created anyway and only fails when read.
    try {
      if (part.size > 0) await part.slice(part.size - 1).arrayBuffer()
    } catch (_) {
      state.blobs.delete(String(options.id))
      throw coded('UPLOAD_FAILED', 'the browser tab has no memory left for the files (a tab of DSH keeps them in memory, about 2 GB in all); attach fewer or smaller files at a time')
    }
    return parts.length
  }

  function blobDrop(options) {
    state.blobs.delete(String(options.id))
    return true
  }

  function attachFiles(options) {
    const files = (options.files || []).map((file) => {
      const parts = state.blobs.get(String(file.id))
      if (!parts) throw coded('UPLOAD_FAILED', `upload buffer for ${file.name} is missing`)
      state.blobs.delete(String(file.id))
      const made = new File(parts, file.name, { type: file.mime || 'application/octet-stream', lastModified: Date.now() })
      if (Number.isFinite(file.size) && made.size !== file.size) throw coded('UPLOAD_FAILED', `${file.name} arrived incomplete (${made.size} of ${file.size} bytes)`)
      return made
    })
    let target = options.ref || options.selector ? resolve(options) : null
    let input = target && target.localName === 'input' && target.type === 'file' ? target : null
    if (!input) {
      const scope = target || document
      const inputs = [...scope.querySelectorAll('input[type=file]')]
      if (inputs.length === 1 || (target && inputs.length)) input = inputs[0]
      else if (!target && inputs.length > 1) throw coded('AMBIGUOUS', `the page has ${inputs.length} file inputs; pass the ref of the one to use`)
    }
    const transfer = new DataTransfer()
    for (const file of files) transfer.items.add(file)
    if (input) {
      if (!input.multiple && files.length > 1) throw coded('INVALID_ARGS', `${describe(input)} accepts a single file`)
      const located = options.locate ? locate(input) : {}
      input.files = transfer.files
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      return { via: 'input', description: describe(input), files: files.map(file => ({ name: file.name, size: file.size })), ...located }
    }
    if (!target) throw coded('NO_FILE_INPUT', 'the page has no file input; pass the ref of the drop zone')
    const located = options.locate ? locate(target) : {}
    const box = boxOf(target)
    const point = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
    for (const type of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, ...point }))
    return { via: 'drop', description: describe(target), files: files.map(file => ({ name: file.name, size: file.size })), ...located }
  }

  /* ---------------- dialogs ---------------- */

  function answerDialog(type, message, defaultValue) {
    const policy = state.dialogPolicy
    let accept = false
    let value
    if (policy.mode === 'next' || policy.mode === 'always') {
      accept = policy.accept
      value = policy.promptText
      if (policy.mode === 'next') state.dialogPolicy = { mode: 'default', accept: false, promptText: undefined }
    }
    if (type === 'alert') accept = true
    const entry = { type, message: clip(message, 2000), accepted: accept, at: Date.now() }
    state.dialogs.push(entry)
    state.dialogsSinceSnapshot += 1
    if (state.dialogs.length > 50) state.dialogs.shift()
    report('dialog', entry)
    if (type === 'confirm') return accept
    if (type === 'prompt') return accept ? String(value ?? defaultValue ?? '') : null
    return undefined
  }

  function installDialogs(win) {
    try {
      win.alert = function alert(message) { answerDialog('alert', message) }
      win.confirm = function confirm(message) { return answerDialog('confirm', message) }
      win.prompt = function prompt(message, defaultValue) { return answerDialog('prompt', message, defaultValue) }
    } catch (_) { /* frozen globals */ }
  }

  function dialog(options) {
    if (options.mode === 'reset') state.dialogPolicy = { mode: 'default', accept: false, promptText: undefined }
    else if (options.mode) state.dialogPolicy = { mode: options.mode, accept: options.accept === true, promptText: options.promptText }
    return { policy: { ...state.dialogPolicy }, recent: state.dialogs.slice(-10), url: location.href }
  }

  /* ---------------- network ---------------- */

  function absolute(url) {
    try { return new URL(url, location.href).href } catch (_) { return String(url) }
  }

  const MAX_BODY = 4000
  const TEXT_BODY = /\b(?:text\/|application\/(?:json|xml|javascript|x-www-form-urlencoded)|\+json|\+xml)/i

  /** A small, lowercased header map from fetch Headers pairs. */
  function headerObject(pairs) {
    const out = {}
    let count = 0
    for (const [key, value] of pairs) {
      if (++count > 40) break
      out[String(key).toLowerCase()] = clip(String(value), 300)
    }
    return out
  }

  /** Parse XMLHttpRequest.getAllResponseHeaders() into the same shape. */
  function parseHeaderString(raw) {
    const out = {}
    for (const line of String(raw || '').split(/\r?\n/)) {
      const at = line.indexOf(':')
      if (at > 0) out[line.slice(0, at).trim().toLowerCase()] = clip(line.slice(at + 1).trim(), 300)
    }
    return out
  }

  const secrets = SECRETS()
  const { secretField, MASK } = secrets

  /** What the user typed into the password, one-time code and card fields of the page, to take out of captured text. */
  function typedSecrets() {
    const out = []
    try {
      for (const el of document.querySelectorAll('input')) {
        const value = el.value
        if (typeof value !== 'string' || value.length < 3) continue
        const auto = (el.getAttribute('autocomplete') || '').toLowerCase()
        const named = `${el.name || ''} ${el.id || ''}`.toLowerCase()
        if (el.type === 'password' || /current-password|new-password|one-time-code|cc-/.test(auto) || /card.?number|cardnum|cvc|cvv|security.?code/.test(named)) out.push(value)
      }
    } catch (_) { /* best effort */ }
    return out
  }

  const withoutTyped = text => secrets.withoutTyped(text, typedSecrets())

  /** Captured text with secret fields (JSON or form fields) and typed passwords taken out. */
  const maskText = text => secrets.maskText(text, typedSecrets())

  /** A request body as the network log shows it, secrets taken out; undefined when there is none. */
  function requestBody(body) {
    if (body === undefined || body === null) return undefined
    try {
      if (typeof body === 'string') return clip(maskText(body), MAX_BODY)
      if (body instanceof URLSearchParams) return clip(maskText(body.toString()), MAX_BODY)
      if (typeof FormData === 'function' && body instanceof FormData) {
        const parts = []
        for (const [key, value] of body) parts.push(`${key}=${typeof value === 'string' ? (secretField(key) && value ? MASK : value) : `‹file ${value.name || 'blob'}, ${value.size} bytes›`}`)
        return clip(withoutTyped(parts.join('&')), MAX_BODY)
      }
      if (typeof Blob === 'function' && body instanceof Blob) return `‹${body.type || 'binary'}, ${body.size} bytes›`
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `‹binary, ${body.byteLength} bytes›`
      if (typeof ReadableStream === 'function' && body instanceof ReadableStream) return '‹stream›'
      if (typeof Document === 'function' && body instanceof Document) return '‹document›'
      return clip(maskText(String(body)), MAX_BODY)
    } catch (_) {
      return undefined
    }
  }

  /** Turn network response capture on or off for later requests (headers only, or headers and bodies). */
  function netConfig(options) {
    if (options && typeof options.mode === 'string') {
      state.netHeaders = options.mode === 'headers' || options.mode === 'bodies'
      state.netBodies = options.mode === 'bodies'
    } else if (options) {
      if (options.headers !== undefined) state.netHeaders = options.headers === true
      if (options.bodies !== undefined) state.netBodies = options.bodies === true
    }
    return { headers: state.netHeaders, bodies: state.netBodies }
  }

  function track(entry) {
    state.network.push(entry)
    if (state.network.length > 1000) state.network.shift()
    state.lastActivity = Date.now()
    return entry
  }

  /** A finished fetch/XHR for the agent's trace, while one is recording. */
  function traceNet(entry) {
    if (!state.tracing) return
    report('net', {
      method: entry.method,
      url: clip(entry.url, 2000),
      type: entry.type,
      status: entry.status,
      error: entry.error,
      durationMs: Math.round(entry.durationMs || 0),
      mocked: entry.mocked,
    })
  }

  function traceSet(options) {
    state.tracing = options.on === true
    return { tracing: state.tracing }
  }

  /* ---------------- request mocks ---------------- */

  /** A mock rule from the client; `url` matches anywhere in the URL, or with * over the whole URL. */
  function mockRule(rule) {
    const pattern = String(rule.url || '')
    const regex = pattern.includes('*')
      ? new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
      : undefined
    return { ...rule, test: url => (regex ? regex.test(url) : url.includes(pattern)), left: Number.isInteger(rule.left) ? rule.left : Infinity }
  }

  /** The rule that answers this request (its hit is counted), or undefined when the request goes out. */
  function takeMock(method, url) {
    for (const rule of state.mocks) {
      if (rule.left <= 0 || (rule.method && rule.method !== method) || !rule.test(url)) continue
      rule.left -= 1
      report('mock', { id: rule.id })
      return rule
    }
    return undefined
  }

  function mockHeaders(rule) {
    const headers = new Headers()
    for (const item of rule.headers || []) {
      try { headers.append(item.name, item.value) } catch (_) { /* invalid header */ }
    }
    if (rule.contentType && !headers.has('content-type')) headers.set('content-type', rule.contentType)
    return headers
  }

  const NULL_BODY = new Set([204, 205, 304])

  function mockFetch(rule, url, signal, entry, done) {
    return new Promise((resolve, reject) => {
      let timer
      const abort = () => {
        clearTimeout(timer)
        entry.error = 'aborted'
        done()
        reject(signal.reason !== undefined ? signal.reason : new DOMException('signal is aborted without reason', 'AbortError'))
      }
      if (signal && signal.aborted) {
        abort()
        return
      }
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', abort)
        if (rule.block) {
          entry.error = 'blocked by browser_mock'
          done()
          reject(new TypeError('Failed to fetch'))
          return
        }
        const status = rule.status || 200
        const response = new Response(NULL_BODY.has(status) ? null : String(rule.body ?? ''), { status, headers: mockHeaders(rule) })
        try { Object.defineProperty(response, 'url', { value: url }) } catch (_) { /* read-only */ }
        entry.status = status
        done()
        resolve(response)
      }, Math.max(0, Number(rule.delayMs) || 0))
      if (signal) signal.addEventListener('abort', abort, { once: true })
    })
  }

  /** What a mocked answer puts on an XMLHttpRequest; open() removes it so the object can be reused. */
  const XHR_MOCKED = ['readyState', 'status', 'statusText', 'responseURL', 'response', 'responseText', 'getResponseHeader', 'getAllResponseHeaders', 'abort']

  function unmockXhr(xhr) {
    for (const name of XHR_MOCKED) {
      if (Object.prototype.hasOwnProperty.call(xhr, name)) delete xhr[name]
    }
  }

  /** Answer an XMLHttpRequest from a rule without sending it. */
  function mockXhr(xhr, rule, meta, sent) {
    const started = performance.now()
    const entry = track({ method: meta.method, url: meta.url, type: 'xhr', start: started, mocked: rule.id, ...(sent === undefined ? {} : { reqBody: sent }) })
    state.pending += 1
    const define = (name, value) => {
      try { Object.defineProperty(xhr, name, { value, configurable: true }) } catch (_) { /* sealed */ }
    }
    const fire = (type) => {
      try { xhr.dispatchEvent(new ProgressEvent(type)) } catch (_) { /* best effort */ }
    }
    let settled = false
    let timer
    const finish = () => {
      settled = true
      clearTimeout(timer)
      state.pending = Math.max(0, state.pending - 1)
      entry.durationMs = performance.now() - started
      state.lastActivity = Date.now()
      define('abort', () => {})
    }
    define('abort', () => {
      if (settled) return
      finish()
      entry.error = 'aborted'
      traceNet(entry)
      define('readyState', 4)
      define('status', 0)
      fire('readystatechange')
      fire('abort')
      fire('loadend')
      define('readyState', 0)
    })
    fire('loadstart')
    if (settled) return
    timer = setTimeout(() => {
      if (settled) return
      finish()
      define('readyState', 4)
      if (rule.block) {
        entry.error = 'blocked by browser_mock'
        traceNet(entry)
        define('status', 0)
        fire('readystatechange')
        fire('error')
        fire('loadend')
        return
      }
      const body = String(rule.body ?? '')
      const headers = mockHeaders(rule)
      const kind = xhr.responseType
      let response = body
      if (kind === 'json') {
        try { response = JSON.parse(body) } catch (_) { response = null }
      } else if (kind === 'blob') {
        response = new Blob([body], { type: headers.get('content-type') || '' })
      } else if (kind === 'arraybuffer') {
        response = new TextEncoder().encode(body).buffer
      } else if (kind === 'document') {
        response = null
      }
      entry.status = rule.status || 200
      traceNet(entry)
      define('status', entry.status)
      define('statusText', '')
      define('responseURL', meta.url)
      define('response', response)
      if (kind === '' || kind === 'text') define('responseText', body)
      define('getResponseHeader', name => headers.get(String(name)))
      define('getAllResponseHeaders', () => [...headers].map(([name, value]) => `${name}: ${value}\r\n`).join(''))
      fire('readystatechange')
      fire('load')
      fire('loadend')
    }, Math.max(0, Number(rule.delayMs) || 0))
  }

  function mockSet(options) {
    const rules = Array.isArray(options.rules) ? options.rules.map(mockRule) : []
    state.mocks = rules.filter(rule => !rule.socket)
    state.socketMocks = rules.filter(rule => rule.socket)
    return { count: rules.length }
  }

  /* ---------------- WebSocket ---------------- */

  const SOCKET_LIMIT = 50
  const SOCKET_MESSAGES = 300
  const SOCKET_TEXT = 4000
  const SOCKET_STATES = ['connecting', 'open', 'closing', 'closed']
  /** What the agent can do to each logged socket, by id. */
  const socketControls = new Map()
  const watchedSockets = new WeakMap()
  const mockedSockets = new WeakSet()
  /** The socket a message from the agent is being delivered on, so its log entry is marked. */
  let pushingOn = null

  function utf8Length(text) {
    let length = 0
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (code < 0x80) length += 1
      else if (code < 0x800) length += 2
      else if (code >= 0xd800 && code <= 0xdbff) {
        length += 4
        i += 1
      } else length += 3
    }
    return length
  }

  /** The URL a WebSocket connects to, resolved the way the browser does (http → ws). */
  function socketUrl(url) {
    try {
      const parsed = new URL(String(url), location.href)
      if (parsed.protocol === 'http:') parsed.protocol = 'ws:'
      else if (parsed.protocol === 'https:') parsed.protocol = 'wss:'
      return parsed.href
    } catch (_) {
      return String(url)
    }
  }

  function socketOrigin(url) {
    try { return new URL(url).origin } catch (_) { return '' }
  }

  function socketRecord(url, protocols, extra) {
    state.socketSeq += 1
    const wanted = protocols === undefined ? [] : (Array.isArray(protocols) ? protocols : [protocols]).map(String)
    const record = { id: `w${state.socketSeq}`, url: clip(url, 2000), start: performance.now(), state: 'connecting', sent: 0, received: 0, dropped: 0, messages: [], ...(wanted.length ? { protocols: wanted.slice(0, 10).map(item => clip(item, 100)) } : {}), ...extra }
    state.sockets.push(record)
    if (state.sockets.length > SOCKET_LIMIT) {
      const at = state.sockets.findIndex(item => item.state === 'closed')
      const gone = state.sockets.splice(at >= 0 ? at : 0, 1)[0]
      socketControls.delete(gone.id)
    }
    state.lastActivity = Date.now()
    return record
  }

  /** One message in a socket's log: its size, and its text while bodies are captured (secrets taken out). */
  function socketLog(record, dir, data, agent) {
    if (dir === 'sent') record.sent += 1
    else record.received += 1
    const message = { dir, at: performance.now() }
    if (typeof data === 'string') {
      message.size = utf8Length(data)
      if (state.netBodies) message.text = clip(maskText(data), SOCKET_TEXT)
    } else {
      message.binary = true
      message.size = typeof Blob === 'function' && data instanceof Blob ? data.size : data && typeof data.byteLength === 'number' ? data.byteLength : 0
    }
    if (agent) message.agent = true
    record.messages.push(message)
    if (record.messages.length > SOCKET_MESSAGES) {
      record.messages.shift()
      record.dropped += 1
    }
    state.lastActivity = Date.now()
  }

  function socketClosed(record, code, reason, wasClean) {
    record.state = 'closed'
    record.closed = { code, reason: clip(String(reason || ''), 200), wasClean: wasClean === true }
    record.durationMs = performance.now() - record.start
    state.lastActivity = Date.now()
  }

  const notOpen = record => coded('INVALID_ARGS', `socket ${record.id} is ${record.state}, so it takes no messages; list the sockets with action "list"`)

  /** Log a real socket of the page from now on; `late` for one that was open before the runtime came. */
  function watchSocket(socket, url, protocols, late) {
    if (watchedSockets.has(socket)) return watchedSockets.get(socket)
    const record = socketRecord(url, protocols, late ? { late: true } : {})
    watchedSockets.set(socket, record)
    if (late) record.state = SOCKET_STATES[socket.readyState] || 'open'
    socket.addEventListener('open', () => {
      record.state = 'open'
      record.openMs = performance.now() - record.start
      if (socket.protocol) record.protocol = clip(socket.protocol, 100)
    })
    socket.addEventListener('message', event => socketLog(record, 'received', event.data, pushingOn === socket))
    socket.addEventListener('error', () => { record.error = record.state === 'connecting' ? 'the connection failed' : 'the connection broke' })
    socket.addEventListener('close', event => socketClosed(record, event.code, event.reason, event.wasClean))
    socketControls.set(record.id, {
      push(data) {
        if (socket.readyState !== 1) throw notOpen(record)
        pushingOn = socket
        try { socket.dispatchEvent(new MessageEvent('message', { data, origin: socketOrigin(url) })) } finally { pushingOn = null }
      },
      close(code, reason) {
        if (socket.readyState >= 2) throw notOpen(record)
        if (code !== 1000 && (code < 3000 || code > 4999)) throw coded('INVALID_ARGS', 'a real socket closes only with code 1000 or 3000–4999; a mocked one takes any code')
        record.state = 'closing'
        socket.close(code, reason)
      },
    })
    return record
  }

  /** The rule that answers this connection (its hit is counted), or undefined when it goes to the server. */
  function takeSocketMock(url) {
    for (const rule of state.socketMocks) {
      if (rule.left <= 0 || !rule.test(url)) continue
      rule.left -= 1
      report('mock', { id: rule.id })
      return rule
    }
    return undefined
  }

  /**
   * A socket a browser_mock rule answers as the server would: it opens, greets, replies to what the
   * page sends and closes on its own; nothing leaves the page. It is a WebSocket to the page's code.
   */
  function mockSocket(proto, url, protocols, rule) {
    const spec = rule.socket || {}
    const face = new EventTarget()
    Object.setPrototypeOf(face, proto)
    mockedSockets.add(face)
    const record = socketRecord(url, protocols, { mocked: rule.id })
    const wanted = record.protocols || []
    const protocol = typeof spec.protocol === 'string' && wanted.includes(spec.protocol) ? spec.protocol : (wanted[0] || '')
    const origin = socketOrigin(url)
    const handlers = {}
    const timers = new Set()
    let readyState = 0
    let binaryType = 'blob'
    const later = (fn, ms) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        fn()
      }, Math.max(0, Number(ms) || 0))
      timers.add(timer)
    }
    const define = (name, descriptor) => Object.defineProperty(face, name, { configurable: true, enumerable: true, ...descriptor })
    define('url', { get: () => url })
    define('readyState', { get: () => readyState })
    define('protocol', { get: () => (readyState === 0 ? '' : protocol) })
    define('extensions', { get: () => '' })
    define('bufferedAmount', { get: () => 0 })
    define('binaryType', { get: () => binaryType, set: (value) => { if (value === 'blob' || value === 'arraybuffer') binaryType = value } })
    for (const type of ['open', 'message', 'error', 'close']) {
      let listening = false
      define(`on${type}`, {
        get: () => handlers[type] || null,
        set: (value) => {
          handlers[type] = typeof value === 'function' ? value : null
          if (listening || !handlers[type]) return
          listening = true
          face.addEventListener(type, (event) => {
            const handler = handlers[type]
            if (handler) handler.call(face, event)
          })
        },
      })
    }
    const finish = (code, reason, wasClean) => {
      if (readyState === 3) return
      readyState = 3
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      socketClosed(record, code, reason, wasClean)
      face.dispatchEvent(new CloseEvent('close', { code, reason, wasClean }))
    }
    const broken = () => {
      readyState = 2
      record.state = 'closing'
      face.dispatchEvent(new Event('error'))
      finish(1006, '', false)
    }
    const deliver = (data, agent) => {
      if (readyState !== 1) return false
      socketLog(record, 'received', data, agent)
      face.dispatchEvent(new MessageEvent('message', { data, origin }))
      return true
    }
    const answer = (data) => {
      if (spec.echo) later(() => deliver(data), 0)
      const text = typeof data === 'string' ? data : undefined
      for (const reply of Array.isArray(spec.replies) ? spec.replies : []) {
        const match = String(reply.match || '')
        if (text === undefined ? match !== '' : !text.includes(match)) continue
        const sends = (Array.isArray(reply.send) ? reply.send : [reply.send]).map(item => String(item ?? ''))
        later(() => { for (const item of sends) deliver(item) }, reply.delayMs)
      }
    }
    define('send', {
      writable: true,
      value: function send(data) {
        if (arguments.length === 0) throw new TypeError('Failed to execute \'send\' on \'WebSocket\': 1 argument required, but only 0 present.')
        if (readyState === 0) throw new DOMException('Failed to execute \'send\' on \'WebSocket\': Still in CONNECTING state.', 'InvalidStateError')
        if (readyState !== 1) return
        const binary = (typeof Blob === 'function' && data instanceof Blob) || data instanceof ArrayBuffer || ArrayBuffer.isView(data)
        const payload = binary ? data : String(data)
        socketLog(record, 'sent', payload)
        answer(payload)
      },
    })
    define('close', {
      writable: true,
      value: function close(code, reason) {
        const number = code === undefined ? undefined : Number(code) & 0xffff
        if (number !== undefined && number !== 1000 && !(number >= 3000 && number <= 4999)) throw new DOMException(`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${number} is neither.`, 'InvalidAccessError')
        const why = reason === undefined ? '' : String(reason)
        if (utf8Length(why) > 123) throw new DOMException('Failed to execute \'close\' on \'WebSocket\': The close reason must not be greater than 123 UTF-8 bytes.', 'SyntaxError')
        if (readyState >= 2) return
        if (readyState === 0) {
          readyState = 2
          later(broken, 0)
          return
        }
        readyState = 2
        record.state = 'closing'
        later(() => finish(number === undefined ? 1005 : number, why, true), 0)
      },
    })
    later(() => {
      if (readyState !== 0) return
      if (spec.refuse) {
        record.error = 'refused by browser_mock'
        broken()
        return
      }
      readyState = 1
      record.state = 'open'
      record.openMs = performance.now() - record.start
      if (protocol) record.protocol = protocol
      face.dispatchEvent(new Event('open'))
      for (const text of Array.isArray(spec.greeting) ? spec.greeting : []) deliver(String(text))
      if (Number.isInteger(spec.closeAfterMs)) {
        const code = spec.closeCode || 1000
        later(() => finish(code, '', code !== 1006), spec.closeAfterMs)
      }
    }, rule.delayMs)
    socketControls.set(record.id, {
      mocked: true,
      push(data) {
        if (!deliver(data, true)) throw notOpen(record)
      },
      close(code, reason) {
        if (readyState >= 2) throw notOpen(record)
        if (readyState === 0) {
          broken()
          return
        }
        readyState = 2
        record.state = 'closing'
        later(() => finish(code, reason, code !== 1006), 0)
      },
    })
    return face
  }

  /**
   * Wrap WebSocket: every socket the page opens from now on is logged, and the ones a browser_mock
   * rule matches are answered in the page instead. Sockets opened before are logged from their next
   * send; with the patch's early script none are: it held them, and they connect through this wrapper.
   */
  function installSockets() {
    let early
    try {
      early = window.__dshEarlySockets ? window.__dshEarlySockets.take() : undefined
    } catch (_) {
      early = undefined
    }
    const NativeWebSocket = early && typeof early.Native === 'function' ? early.Native : window.WebSocket
    if (typeof NativeWebSocket !== 'function' || !NativeWebSocket.prototype) {
      if (early) early.handOver()
      return
    }
    const proto = NativeWebSocket.prototype
    const nativeSend = proto.send
    proto.send = function send(data) {
      try {
        if (!mockedSockets.has(this) && this instanceof NativeWebSocket) {
          const record = watchedSockets.get(this) || watchSocket(this, this.url, undefined, true)
          if (this.readyState === 1) socketLog(record, 'sent', data)
        }
      } catch (_) { /* not a socket: the browser's send throws */ }
      return nativeSend.apply(this, arguments)
    }
    function WebSocket(url, protocols) {
      if (!new.target) throw new TypeError('Failed to construct \'WebSocket\': Please use the \'new\' operator, this DOM object constructor cannot be called as a function.')
      const href = socketUrl(url)
      const rule = state.socketMocks.length && /^wss?:/.test(href) ? takeSocketMock(href) : undefined
      const target = new.target === WebSocket ? proto : new.target.prototype
      if (rule) return mockSocket(target, href, protocols, rule)
      const socket = Reflect.construct(NativeWebSocket, arguments.length > 1 ? [url, protocols] : [url], new.target === WebSocket ? NativeWebSocket : new.target)
      watchSocket(socket, socket.url, protocols, false)
      return socket
    }
    WebSocket.prototype = proto
    for (const name of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Object.defineProperty(WebSocket, name, { value: NativeWebSocket[name], enumerable: true })
    Object.setPrototypeOf(WebSocket, Object.getPrototypeOf(NativeWebSocket))
    try {
      Object.defineProperty(window, 'WebSocket', { value: WebSocket, writable: true, configurable: true, enumerable: false })
    } catch (_) {
      window.WebSocket = WebSocket
    }
    if (early) early.handOver(WebSocket)
  }

  function socketView(record, limit, search) {
    let messages = record.messages
    if (search) messages = messages.filter(message => typeof message.text === 'string' && message.text.includes(search))
    const view = { ...record, start: undefined, durationMs: record.state === 'closed' ? record.durationMs : performance.now() - record.start, matched: messages.length }
    view.messages = messages.slice(-limit).map(message => ({ ...message, at: Math.round(message.at - record.start) }))
    return view
  }

  /** The logged socket with this id, or the only open one when no id is given. */
  function pickSocket(id, open) {
    if (id) {
      const record = state.sockets.find(item => item.id === id)
      if (!record) throw coded('NOT_FOUND', `the page has no socket ${id}${state.sockets.length ? ` (it has ${state.sockets.map(item => item.id).join(', ')})` : ''}`)
      return record
    }
    const candidates = open ? state.sockets.filter(item => item.state === 'open') : state.sockets
    if (candidates.length === 1) return candidates[0]
    if (candidates.length === 0) throw coded('NOT_FOUND', open ? 'the page has no open socket' : 'the page has opened no socket since the runtime came')
    throw coded('INVALID_ARGS', `say which socket: ${candidates.map(item => `${item.id} ${clip(item.url, 80)}`).join(', ')}`)
  }

  function sockets(options) {
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), SOCKET_MESSAGES)
    const search = typeof options.search === 'string' ? options.search : ''
    const list = options.id ? [pickSocket(options.id)] : state.sockets
    const result = { url: location.href, title: document.title, sockets: list.map(record => socketView(record, limit, search)), capture: state.netBodies ? 'bodies' : 'off' }
    if (options.clear) {
      for (const record of list) {
        record.messages = []
        record.dropped = 0
      }
      state.sockets = state.sockets.filter(record => record.state !== 'closed' || !list.includes(record))
    }
    return result
  }

  function socketPush(options) {
    const record = pickSocket(options.id, true)
    const control = socketControls.get(record.id)
    if (!control) throw notOpen(record)
    control.push(String(options.data ?? ''))
    return { id: record.id, mocked: control.mocked === true }
  }

  function socketClose(options) {
    const record = pickSocket(options.id, true)
    const control = socketControls.get(record.id)
    if (!control) throw notOpen(record)
    const code = Number.isInteger(options.code) ? options.code : 1000
    control.close(code, clip(String(options.reason || ''), 120))
    return { id: record.id, mocked: control.mocked === true }
  }

  /* ---------------- popups ---------------- */

  const POPUP_MESSAGE = 262144
  const popupRecords = new Map()
  let popupSeq = 0
  let fakeOpener
  let openerUrl = ''
  let openerClosed = false

  const originOfUrl = (url) => {
    try { return new URL(url).origin } catch (_) { return '' }
  }
  const crossOrigin = () => new DOMException(`Blocked a frame with origin "${location.origin}" from accessing a cross-origin frame.`, 'SecurityError')

  /** A message as the relay carries it, its JSON text: what JSON cannot hold is refused like what a browser cannot clone. */
  function relayed(message) {
    let text
    try { text = JSON.stringify(message === undefined ? null : message) } catch (_) { text = undefined }
    if (typeof text !== 'string') throw new DOMException('Failed to execute \'postMessage\': the message could not be cloned; between a page and its popup tab the browser plugin carries what JSON holds.', 'DataCloneError')
    if (text.length > POPUP_MESSAGE) throw new DOMException(`Failed to execute 'postMessage': the message is over ${POPUP_MESSAGE / 1024} KB, more than the browser plugin carries between a page and its popup tab.`, 'DataCloneError')
    return text
  }

  /** The targetOrigin of postMessage: "*", "/" (the sender's own origin) or an origin. */
  function targetOriginOf(value) {
    const raw = value !== null && typeof value === 'object' ? value.targetOrigin : value
    if (raw === undefined) return '/'
    const text = String(raw)
    if (text === '*' || text === '/') return text
    const origin = originOfUrl(text)
    if (!origin || origin === 'null') throw new DOMException(`Failed to execute 'postMessage' on 'Window': Invalid target origin '${clip(text, 200)}' in a call to 'postMessage'.`, 'SyntaxError')
    return origin
  }

  /** Fire a relayed message at this page, from the window it came from. */
  function deliverMessage(data, origin, source) {
    let value = null
    try { value = JSON.parse(String(data)) } catch (_) { value = null }
    const event = new MessageEvent('message', { data: value, origin: String(origin || '') })
    // MessageEvent takes only a real window as its source
    if (source) Object.defineProperty(event, 'source', { value: source })
    window.dispatchEvent(event)
  }

  /** A location of another window: readable only on the page's own origin, and setting it navigates that window. */
  function remoteLocation(current, go, reload) {
    const read = (part) => {
      const url = current()
      if (url !== 'about:blank' && originOfUrl(url) !== location.origin) throw crossOrigin()
      return part === 'href' ? url : new URL(url)[part]
    }
    const place = {}
    for (const part of ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
      Object.defineProperty(place, part, { enumerable: true, get: () => read(part), ...(part === 'href' ? { set: go } : {}) })
    }
    Object.defineProperties(place, {
      assign: { value: go },
      replace: { value: go },
      reload: { value: () => { read('href'); if (reload) reload() } },
      toString: { value: () => read('href') },
    })
    return Object.freeze(place)
  }

  /** The address another window is sent to, resolved the way a browser does: against this page. */
  function remoteHref(value) {
    try {
      return new URL(String(value), document.baseURI || location.href).href
    } catch (_) {
      throw new DOMException(`Failed to set the 'href' property on 'Location': '${clip(String(value), 200)}' is not a valid URL.`, 'SyntaxError')
    }
  }

  /** What window.open gives the page for a popup tab: the parts of a window a page may use across origins. */
  function popupHandle(record) {
    const go = (value) => {
      const href = remoteHref(value)
      if (!record.closed) report('popupGo', { id: record.id, url: href })
    }
    const place = remoteLocation(() => record.url, go)
    const handle = {}
    const self = { get: () => handle }
    Object.defineProperties(handle, {
      closed: { enumerable: true, get: () => record.closed },
      name: { enumerable: true, get: () => record.name },
      location: { enumerable: true, get: () => place, set: go },
      opener: { enumerable: true, get: () => window },
      window: self,
      self,
      frames: self,
      top: self,
      parent: self,
      length: { get: () => 0 },
      close: { value: () => { if (!record.closed) report('popupClose', { id: record.id }) } },
      focus: { value: () => {} },
      blur: { value: () => {} },
      postMessage: {
        value: (message, targetOrigin) => {
          const target = targetOriginOf(targetOrigin)
          const data = relayed(message)
          if (!record.closed) report('popupPost', { id: record.id, data, target })
        },
      },
    })
    return Object.freeze(handle)
  }

  /**
   * In DSH window.open gives the page null and opens the address in a new tab. Give the page a handle
   * to that tab instead, the way a browser gives one to the window it opened: the plugin links them.
   */
  function installPopups() {
    const nativeOpen = window.open
    if (typeof nativeOpen !== 'function') return
    function open(url, target, features) {
      const activation = navigator.userActivation
      const active = !activation || activation.isActive
      const result = nativeOpen.apply(this, arguments)
      if (result || !active || popupRecords.size >= 20) return result
      const name = target === undefined || target === null ? '' : String(target)
      if (/^_(?:self|parent|top)$/i.test(name)) return result
      if (/(?:^|[\s,])no(?:opener|referrer)(?:\s*=\s*(?:1|yes|true))?\s*(?:,|$)/i.test(String(features || ''))) return result
      let href = 'about:blank'
      if (url !== undefined && url !== null && String(url) !== '') {
        try { href = new URL(String(url), document.baseURI || location.href).href } catch (_) { return result }
      }
      if (href !== 'about:blank' && !/^https?:/i.test(href)) return result
      popupSeq += 1
      const record = { id: `p${popupSeq}`, url: href, name: name === '_blank' ? '' : clip(name, 200), closed: false }
      record.handle = popupHandle(record)
      popupRecords.set(record.id, record)
      report('popup', { id: record.id, url: href })
      return record.handle
    }
    try {
      Object.defineProperty(window, 'open', { value: open, writable: true, configurable: true, enumerable: true })
    } catch (_) {
      window.open = open
    }
  }

  /** In a tab a page opened with window.open: window.opener stands for that page, and window.close() closes the tab. */
  function installOpener(options) {
    if (fakeOpener) return
    if (typeof options.url === 'string') openerUrl = options.url
    // the patch's early stand-in, which held what the page posted before the runtime came
    let early
    try { early = window.__dshEarlyOpener } catch (_) { early = undefined }
    let present = null
    try { present = window.opener } catch (_) { present = null }
    if (present && !early) return
    const go = (value) => {
      const href = remoteHref(value)
      if (!openerClosed) report('openerGo', { url: href })
    }
    const place = remoteLocation(() => openerUrl || 'about:blank', go, () => { if (!openerClosed) report('openerGo', { reload: true }) })
    const opener = {}
    const self = { get: () => opener }
    Object.defineProperties(opener, {
      closed: { enumerable: true, get: () => openerClosed },
      location: { enumerable: true, get: () => place, set: go },
      opener: { get: () => null },
      window: self,
      self,
      frames: self,
      top: self,
      parent: self,
      length: { get: () => 0 },
      close: { value: () => {} },
      focus: { value: () => {} },
      blur: { value: () => {} },
      postMessage: {
        value: (message, targetOrigin) => {
          const target = targetOriginOf(targetOrigin)
          const data = relayed(message)
          if (!openerClosed) report('openerPost', { data, target })
        },
      },
    })
    fakeOpener = Object.freeze(opener)
    try {
      Object.defineProperty(window, 'opener', { configurable: true, enumerable: true, get: () => fakeOpener, set: () => {} })
      Object.defineProperty(window, 'close', { configurable: true, writable: true, enumerable: true, value: function close() { report('closeSelf', {}) } })
    } catch (_) { /* the page made them its own */ }
    let taken
    try { taken = early ? early.take(fakeOpener) : undefined } catch (_) { taken = undefined }
    for (const item of (taken && Array.isArray(taken.messages) && taken.messages) || []) {
      try { fakeOpener.postMessage(item.message, item.options) } catch (_) { /* a target origin the page got wrong */ }
    }
    if (taken && taken.close === true) report('closeSelf', {})
  }

  /** The address of a popup tab, or that it closed, as the plugin saw it. */
  function popupState(options) {
    const record = popupRecords.get(String(options.id))
    if (!record) return { known: false }
    if (typeof options.url === 'string' && options.url !== '') record.url = clip(options.url, 4000)
    if (options.closed === true) record.closed = true
    return { known: true }
  }

  function popupMessage(options) {
    const record = popupRecords.get(String(options.id))
    deliverMessage(options.data, options.origin, record ? record.handle : null)
    return { delivered: true }
  }

  /** The page that opened this tab: its address, or that it closed; `install` when the link came after the runtime. */
  function openerState(options) {
    if (options.install === true) installOpener({ url: options.url })
    if (typeof options.url === 'string') openerUrl = clip(options.url, 4000)
    if (options.closed === true) openerClosed = true
    return { opener: Boolean(fakeOpener) }
  }

  function openerMessage(options) {
    deliverMessage(options.data, options.origin, fakeOpener || null)
    return { delivered: true }
  }

  /* ---------------- visual checks ---------------- */

  /** Hold the page still for a shot: finished transitions, stopped infinite animations, no caret. */
  function visualStart(options) {
    visualEnd()
    const style = document.createElement('style')
    style.textContent = '*, *::before, *::after { caret-color: transparent !important; }'
    ;(document.head || document.documentElement).appendChild(style)
    const stopped = []
    let finished = 0
    if (options.stabilize && typeof document.getAnimations === 'function') {
      for (const animation of document.getAnimations()) {
        try {
          if (animation.playState !== 'running') continue
          const timing = animation.effect ? animation.effect.getComputedTiming() : undefined
          if (timing && Number.isFinite(timing.endTime)) {
            animation.finish()
            finished += 1
          } else {
            animation.cancel()
            stopped.push(animation)
          }
        } catch (_) { /* an animation that cannot be finished */ }
      }
    }
    state.visual = { style, stopped }
    return { finished, stopped: stopped.length }
  }

  function visualEnd() {
    const visual = state.visual
    if (!visual) return {}
    state.visual = undefined
    visual.style.remove()
    for (const animation of visual.stopped) {
      try { animation.play() } catch (_) { /* removed meanwhile */ }
    }
    return {}
  }

  function insideFixed(el) {
    for (let node = el; node && node.nodeType === 1;) {
      if (node.ownerDocument.defaultView.getComputedStyle(node).position === 'fixed') return true
      const root = node.getRootNode()
      node = node.parentElement || (root && root.host) || null
    }
    return false
  }

  /** Boxes of the elements to mask, in viewport pixels, or document pixels for a full-page shot. */
  function visualMasks(options) {
    const rects = []
    const missing = []
    for (const selector of (Array.isArray(options.selectors) ? options.selectors : []).slice(0, 20)) {
      const found = selectAll(selector, 50)
      if (found.length === 0) missing.push(selector)
      for (const el of found) {
        const box = boxOf(el)
        if (box.width < 1 || box.height < 1) continue
        if (options.fullPage && !insideFixed(el)) {
          box.x += window.scrollX
          box.y += window.scrollY
        }
        rects.push(box)
      }
    }
    return { rects: rects.slice(0, 300), missing, viewport: { width: window.innerWidth, height: window.innerHeight } }
  }

  /* ---------------- audit ---------------- */

  const AUDIT_ITEMS = 5
  const AUDIT_ELEMENTS = 6000
  const AUDIT_CONTRAST = 1500
  const HTML_NS = 'http://www.w3.org/1999/xhtml'
  const TARGET_SELECTOR = 'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"], [role="slider"], [role="combobox"]'
  const FOCUSABLE_SELECTOR = 'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, iframe, [tabindex], [contenteditable]:not([contenteditable="false"])'
  const MEDIA_TAGS = new Set(['img', 'video', 'canvas', 'picture', 'svg', 'iframe', 'object', 'embed'])
  const auditColors = new Map()
  let auditPaint

  /** A computed CSS color as sRGB channels and alpha; undefined when it cannot be read. */
  function colorOf(value) {
    const key = String(value || '')
    if (auditColors.has(key)) return auditColors.get(key)
    let color
    const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)\s*(?:[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(key.trim())
    if (match) {
      color = { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] === undefined ? 1 : match[5] ? Number(match[4]) / 100 : Number(match[4]) }
    } else if (key) {
      // other color spaces (oklch(), color()): let a canvas convert one pixel to sRGB
      try {
        auditPaint = auditPaint || document.createElement('canvas').getContext('2d', { willReadFrequently: true })
        auditPaint.clearRect(0, 0, 1, 1)
        auditPaint.fillStyle = 'rgba(0, 0, 0, 0)'
        auditPaint.fillStyle = key
        auditPaint.fillRect(0, 0, 1, 1)
        const data = auditPaint.getImageData(0, 0, 1, 1).data
        color = { r: data[0], g: data[1], b: data[2], a: data[3] / 255 }
      } catch (_) {
        color = undefined
      }
    }
    auditColors.set(key, color)
    return color
  }

  const blendOver = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 })
  const hexOf = color => `#${[color.r, color.g, color.b].map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`

  function luminanceOf(color) {
    const channel = (value) => {
      const v = value / 255
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b)
  }

  function contrastOf(first, second) {
    const a = luminanceOf(first)
    const b = luminanceOf(second)
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  }

  const composedParent = (node) => {
    if (node.parentElement) return node.parentElement
    const root = node.getRootNode()
    return root && root.host ? root.host : null
  }

  /** Whether `outer` holds `inner`, across shadow roots. */
  function holds(outer, inner) {
    for (let node = inner; node; node = composedParent(node)) if (node === outer) return true
    return false
  }

  /** The union of the boxes of an element's own text, or undefined when it has none. */
  function ownTextBox(el) {
    let box
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.nodeValue.trim()) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const r = range.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue
      box = box
        ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) }
        : { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    }
    return box && { ...box, width: box.right - box.left, height: box.bottom - box.top }
  }

  const ownText = (el, max) => clip(squash([...el.childNodes].filter(node => node.nodeType === 3).map(node => node.nodeValue).join(' ')), max)

  /** An ancestor (below the page root) that clips or scrolls the element sideways. */
  function clippedSideways(el) {
    for (let node = composedParent(el); node && node !== document.body && node !== document.documentElement; node = composedParent(node)) {
      if (getComputedStyle(node).overflowX !== 'visible') return true
    }
    return false
  }

  /** Whether a point of the element lies outside a clipping or scrolling ancestor, so it is out of sight there. */
  function scrolledAway(el, x, y) {
    for (let node = composedParent(el); node && node !== document.body && node !== document.documentElement; node = composedParent(node)) {
      const style = getComputedStyle(node)
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
      const r = node.getBoundingClientRect()
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) return true
    }
    return false
  }

  function opacityChain(el) {
    let opacity = 1
    for (let node = el, depth = 0; node && depth < 40; node = composedParent(node), depth += 1) opacity *= Number(getComputedStyle(node).opacity)
    return opacity
  }

  /**
   * The opaque color behind an element's text: what is painted under its centre when it is in view,
   * else its ancestors' backgrounds. Undefined behind images, gradients and video.
   */
  function backdropOf(el, rect, media) {
    const layers = []
    const take = (node) => {
      if (MEDIA_TAGS.has(node.localName)) return 'unknown'
      const style = getComputedStyle(node)
      if (style.backgroundImage && style.backgroundImage !== 'none') return 'unknown'
      const color = colorOf(style.backgroundColor)
      if (color && color.a > 0) {
        layers.push(color)
        if (color.a >= 0.999) return 'opaque'
      }
      return ''
    }
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    let stack
    if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) {
      try {
        const root = el.getRootNode()
        stack = (root && typeof root.elementsFromPoint === 'function' ? root : document).elementsFromPoint(x, y)
      } catch (_) {
        stack = undefined
      }
    }
    const at = stack ? stack.indexOf(el) : -1
    if (at >= 0) {
      for (const node of stack.slice(at)) {
        const verdict = take(node)
        if (verdict === 'unknown') return undefined
        if (verdict === 'opaque') break
      }
    } else {
      for (let node = el; node; node = composedParent(node)) {
        const verdict = take(node)
        if (verdict === 'unknown') return undefined
        if (verdict === 'opaque') break
      }
      // out of view, a picture positioned under the text cannot be ruled out otherwise
      if (media.some(box => box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top && !holds(box.el, el))) return undefined
    }
    let color = { r: 255, g: 255, b: 255, a: 1 }
    for (let index = layers.length - 1; index >= 0; index -= 1) color = blendOver(layers[index], color)
    return color
  }

  const distanceToBox = (x, y, r) => Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom))

  /**
   * Layout and accessibility problems of the page as it is now, the way an audit tool reports them:
   * an id, a severity, a sentence and the first few elements with their selectors.
   */
  function audit(options) {
    const groups = new Set(Array.isArray(options.checks) ? options.checks : ['layout', 'a11y', 'errors'])
    const touch = options.touch === true
    const doc = document.documentElement
    const viewport = { width: doc.clientWidth || innerWidth, height: doc.clientHeight || innerHeight }
    const rtl = getComputedStyle(doc).direction === 'rtl'
    const results = []
    const add = (id, severity, message, items) => {
      results.push({ id, severity, message, count: items.length, items: items.slice(0, AUDIT_ITEMS) })
    }
    const itemOf = (el, extra) => ({ selector: clip(selectorOf(el), 300), what: clip(describe(el), 120), ...extra })

    const elements = []
    let truncated = false
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (elements.length >= AUDIT_ELEMENTS) {
          truncated = true
          return
        }
        if (SKIP_TAGS.has(el.localName)) continue
        elements.push(el)
        const shadow = shadowOf(el)
        if (shadow) walk(shadow)
      }
    }
    if (document.body) walk(document.body)
    const boxes = new Map()
    const texts = []
    const media = []
    for (const el of elements) {
      let hidden
      try { hidden = isHiddenByStyle(el) } catch (_) { hidden = true }
      if (hidden) continue
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      boxes.set(el, rect)
      if (el.namespaceURI !== HTML_NS) continue
      if (MEDIA_TAGS.has(el.localName) || getComputedStyle(el).backgroundImage !== 'none') media.push({ el, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom })
      if ([...el.childNodes].some(node => node.nodeType === 3 && node.nodeValue.trim())) texts.push(el)
    }
    const targets = [...boxes.keys()].filter(el => el.matches && el.matches(TARGET_SELECTOR))
    const meta = document.querySelector('meta[name="viewport" i]')
    const metaContent = meta ? String(meta.getAttribute('content') || '').toLowerCase() : ''
    const pageWidth = Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0)

    if (groups.has('layout')) {
      // the page scrolls sideways, or cuts off what sticks out
      const clipsRoot = ['hidden', 'clip'].includes(getComputedStyle(doc).overflowX) || (document.body && ['hidden', 'clip'].includes(getComputedStyle(document.body).overflowX))
      const culprits = []
      const reported = new Set()
      for (const [el, rect] of boxes) {
        const reach = rtl ? -(rect.left + scrollX) : rect.right + scrollX - viewport.width
        if (reach <= 1) continue
        if (insideFixed(el) || clippedSideways(el)) continue
        let parent = composedParent(el)
        while (parent && !reported.has(parent)) parent = composedParent(parent)
        if (parent) continue
        reported.add(el)
        culprits.push({ el, reach })
      }
      culprits.sort((a, b) => b.reach - a.reach)
      const scrolls = pageWidth > viewport.width + 1 && !clipsRoot
      if (scrolls || culprits.length > 0) {
        const widest = Math.round(Math.max(pageWidth, viewport.width + (culprits[0] ? culprits[0].reach : 0)))
        add('overflow-x', scrolls ? 'error' : 'warning', scrolls
          ? `the page scrolls sideways: its content is ${widest} px wide in a ${viewport.width} px viewport`
          : `content reaches ${widest} px, past the ${viewport.width} px viewport, and the page cuts it off there`,
        culprits.map(item => itemOf(item.el, { detail: `sticks out ${Math.round(item.reach)} px` })))
      }

      // text that is cut off by its box or spills out of it
      const cut = []
      const spill = []
      for (const el of texts) {
        const rect = boxes.get(el)
        if (rect.width <= 2 || rect.height <= 2) continue
        const style = getComputedStyle(el)
        if (style.display === 'inline' || style.display === 'contents') continue
        const text = ownTextBox(el)
        if (!text) continue
        const fontSize = parseFloat(style.fontSize) || 16
        const overX = rtl ? rect.left - text.left : text.right - rect.right
        const overY = text.bottom - rect.bottom
        const wide = overX > 2
        const tall = overY > Math.max(3, fontSize * 0.3)
        if (!wide && !tall) continue
        const item = itemOf(el, { text: ownText(el, 60), detail: `${Math.round(text.width)}x${Math.round(text.height)} px of text in a ${Math.round(rect.width)}x${Math.round(rect.height)} px box` })
        const clipsX = style.overflowX === 'hidden' || style.overflowX === 'clip'
        const clipsY = style.overflowY === 'hidden' || style.overflowY === 'clip'
        if (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowY === 'auto' || style.overflowY === 'scroll') continue
        if ((wide && clipsX) || (tall && clipsY)) {
          if (wide && !tall && style.textOverflow === 'ellipsis') continue
          if (tall && style.webkitLineClamp && style.webkitLineClamp !== 'none') continue
          cut.push(item)
        } else {
          spill.push(item)
        }
      }
      if (cut.length) add('text-cut-off', 'warning', `${cut.length} element(s) cut off part of their text`, cut)
      if (spill.length) add('text-spills', 'warning', `${spill.length} element(s) are too small for their text, which spills over what is around them`, spill)

      // controls in view that something else covers
      const covered = []
      for (const el of targets) {
        const rect = boxes.get(el)
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || rect.width < 4 || rect.height < 4) continue
        const style = getComputedStyle(el)
        if (style.pointerEvents === 'none' || opacityChain(el) < 0.05 || scrolledAway(el, x, y)) continue
        let hit
        try {
          const root = el.getRootNode()
          hit = (root && typeof root.elementFromPoint === 'function' ? root : document).elementFromPoint(x, y)
        } catch (_) {
          continue
        }
        if (!hit || holds(el, hit) || holds(hit, el)) continue
        const label = hit.closest && hit.closest('label')
        if (label && (label.control === el || label.contains(el))) continue
        covered.push(itemOf(el, { detail: `under ${clip(describe(hit), 80)} (${clip(selectorOf(hit), 200)})` }))
      }
      if (covered.length) add('covered', 'error', `${covered.length} control(s) in view are covered by another element, which takes the click or tap`, covered)

      // tap targets under 24x24 px without the spacing WCAG 2.5.8 allows instead
      const small = []
      const sized = targets.map((el) => {
        const r = boxes.get(el)
        return { el, rect: r, x: r.left + r.width / 2, y: r.top + r.height / 2, small: r.width < 24 || r.height < 24 }
      })
      for (const target of sized) {
        if (!target.small || isDisabled(target.el)) continue
        const el = target.el
        const parent = el.parentNode
        if (getComputedStyle(el).display === 'inline' && parent && [...parent.childNodes].some(node => node !== el && node.nodeType === 3 && node.nodeValue.trim())) continue
        if ((el.type === 'checkbox' || el.type === 'radio') && el.labels && el.labels.length > 0) continue
        const spaced = sized.every(other => other === target || holds(other.el, el) || holds(el, other.el)
          || (distanceToBox(target.x, target.y, other.rect) >= 12 && (!other.small || Math.hypot(target.x - other.x, target.y - other.y) >= 24)))
        if (spaced) continue
        small.push(itemOf(el, { detail: `${Math.round(target.rect.width)}x${Math.round(target.rect.height)} px` }))
      }
      if (small.length) add('tap-targets', touch ? 'error' : 'warning', `${small.length} tap target(s) are smaller than 24x24 px and close to other targets (WCAG 2.5.8)`, small)

      // images that did not load
      const broken = []
      for (const img of document.images) {
        const src = img.currentSrc || img.getAttribute('src') || ''
        if (!src || !img.complete || img.naturalWidth > 0 || /\.svg(\?|#|$)|^data:image\/svg/i.test(src)) continue
        broken.push(itemOf(img, { detail: clip(src, 200) }))
      }
      if (broken.length) add('broken-images', 'error', `${broken.length} image(s) did not load`, broken)

      if (touch && !meta) add('viewport-meta', 'error', 'the page has no <meta name="viewport">, so phones lay it out 980 px wide and shrink it', [])
      else if (touch && !/width\s*=\s*device-width/.test(metaContent)) add('viewport-meta', 'warning', 'the meta viewport does not set width=device-width, so the layout ignores the device width', [])

      if (touch) {
        const tiny = []
        for (const el of texts) {
          const size = parseFloat(getComputedStyle(el).fontSize)
          if (size < 12) tiny.push(itemOf(el, { text: ownText(el, 60), detail: `${Math.round(size * 10) / 10} px` }))
        }
        if (tiny.length) add('small-text', 'warning', `${tiny.length} of ${texts.length} text element(s) are smaller than 12 px, hard to read on a phone`, tiny)
      }
    }

    if (groups.has('a11y')) {
      const unnamed = []
      for (const el of targets) {
        const role = roleOf(el)
        if (role === 'none' || role === 'presentation' || nameOf(el, role)) continue
        unnamed.push(itemOf(el, { detail: `${role} without a name` }))
      }
      if (unnamed.length) add('names', 'error', `${unnamed.length} control(s) have no accessible name, so screen readers announce only their role`, unnamed)

      const noAlt = []
      for (const el of boxes.keys()) {
        const tag = el.localName
        const role = (el.getAttribute('role') || '').trim()
        if (role === 'presentation' || role === 'none' || el.closest('[aria-hidden="true"]')) continue
        const image = tag === 'img' || tag === 'area' || (tag === 'input' && el.type === 'image') || role === 'img'
        if (!image) continue
        let named
        if (role === 'img') named = Boolean(nameOf(el, 'img'))
        else if (tag === 'img') named = el.hasAttribute('alt') || Boolean(squash(el.getAttribute('aria-label')) || el.getAttribute('aria-labelledby') || squash(el.getAttribute('title')))
        else named = Boolean(squash(el.getAttribute('alt')) || squash(el.getAttribute('aria-label')) || el.getAttribute('aria-labelledby'))
        if (named) continue
        noAlt.push(itemOf(el, { detail: clip(el.currentSrc || el.getAttribute('src') || el.getAttribute('href') || role, 200) }))
      }
      if (noAlt.length) add('image-alt', 'error', `${noAlt.length} image(s) have no alt text (use alt="" for decoration)`, noAlt)

      const low = []
      let checked = 0
      for (const el of texts) {
        if (checked >= AUDIT_CONTRAST) break
        if (isDisabled(el) || (el.closest && el.closest('button[disabled], fieldset[disabled]'))) continue
        const style = getComputedStyle(el)
        const fg = colorOf(style.color)
        if (!fg || fg.a === 0 || opacityChain(el) < 0.999) continue
        const rect = boxes.get(el)
        const bg = backdropOf(el, rect, media)
        checked += 1
        if (!bg) continue
        const color = fg.a < 1 ? blendOver(fg, bg) : fg
        const ratio = contrastOf(color, bg)
        const size = parseFloat(style.fontSize) || 16
        const weight = Number(style.fontWeight) || (style.fontWeight === 'bold' ? 700 : 400)
        const needed = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5
        if (ratio + 0.005 >= needed) continue
        low.push({ ratio, item: itemOf(el, { text: ownText(el, 60), detail: `${(Math.floor(ratio * 100) / 100).toFixed(2)}:1, needs ${needed}:1 (${hexOf(color)} on ${hexOf(bg)})` }) })
      }
      low.sort((a, b) => a.ratio - b.ratio)
      if (low.length) add('contrast', 'error', `${low.length} text element(s) have less contrast than WCAG AA asks`, low.map(entry => entry.item))

      const counts = new Map()
      for (const el of document.querySelectorAll('[id]')) if (el.id) counts.set(el.id, (counts.get(el.id) || 0) + 1)
      const quoted = id => `"${id.replace(/["\\]/g, '\\$&')}"`
      const referenced = (id) => {
        try {
          return Boolean(document.querySelector(`label[for=${quoted(id)}], [aria-labelledby~=${quoted(id)}], [aria-describedby~=${quoted(id)}], [aria-controls~=${quoted(id)}]`))
        } catch (_) {
          return false
        }
      }
      const twins = [...counts].filter(([, count]) => count > 1).map(([id, count]) => ({ id, count, referenced: referenced(id) }))
      if (twins.length) {
        add('duplicate-ids', twins.some(twin => twin.referenced) ? 'error' : 'warning', `${twins.length} id(s) are used by more than one element`, twins.map(twin => ({
          selector: `[id=${quoted(clip(twin.id, 100))}]`, what: `id ${quote(clip(twin.id, 60))}`, detail: `${twin.count} elements${twin.referenced ? '; a label or an ARIA attribute points to it' : ''}`,
        })))
      }

      const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')].filter(el => boxes.has(el))
      const levelOf = el => Number(el.getAttribute('aria-level')) || Number((/^h([1-6])$/.exec(el.localName) || [])[1]) || 2
      if (headings.length === 0) add('headings', 'warning', 'the page has no headings, so screen reader users cannot skim it', [])
      else {
        if (!headings.some(el => levelOf(el) === 1)) add('headings', 'warning', 'the page has no level 1 heading', [])
        const skipped = []
        let previous = 0
        for (const el of headings) {
          const level = levelOf(el)
          if (previous && level > previous + 1) skipped.push(itemOf(el, { detail: `h${previous} then h${level}` }))
          previous = level
        }
        if (skipped.length) add('heading-order', 'warning', `${skipped.length} heading(s) skip a level`, skipped)
      }

      if (!(doc.getAttribute('lang') || '').trim()) add('lang', 'error', 'the <html> element has no lang, so screen readers guess the language', [])
      if (!document.title.trim()) add('title', 'error', 'the page has no title', [])
      if (!document.querySelector('main, [role="main"]')) add('main', 'warning', 'the page has no <main> landmark', [])

      const hiddenFocus = []
      for (const host of document.querySelectorAll('[aria-hidden="true"]')) {
        for (const el of [host, ...host.querySelectorAll(FOCUSABLE_SELECTOR)]) {
          if (!el.matches(FOCUSABLE_SELECTOR) || el.tabIndex < 0 || isDisabled(el) || !boxes.has(el) || el.closest('[inert]')) continue
          hiddenFocus.push(itemOf(el))
        }
      }
      if (hiddenFocus.length) add('aria-hidden-focus', 'error', `${hiddenFocus.length} focusable element(s) are inside aria-hidden="true": the keyboard reaches them, screen readers stay silent`, hiddenFocus)

      const positive = [...document.querySelectorAll('[tabindex]')].filter(el => el.tabIndex > 0)
      if (positive.length) add('tabindex', 'warning', `${positive.length} element(s) have a positive tabindex, which reorders the keyboard path`, positive.map(el => itemOf(el, { detail: `tabindex ${el.tabIndex}` })))

      const maximum = /maximum-scale\s*=\s*([\d.]+)/.exec(metaContent)
      if (meta && (/user-scalable\s*=\s*(no|0)\b/.test(metaContent) || (maximum && Number(maximum[1]) < 2))) add('zoom-disabled', 'error', 'the meta viewport stops pinch zoom (user-scalable=no or maximum-scale under 2)', [])
    }

    let failed
    if (groups.has('errors')) {
      const list = network({ failedOnly: true, limit: 50 })
      failed = { total: list.total, entries: list.entries.slice(-AUDIT_ITEMS).map(entry => ({ method: entry.method, status: entry.status, type: entry.type, url: clip(entry.url, 300), error: entry.error ? clip(entry.error, 200) : undefined })) }
    }

    return {
      url: location.href,
      title: document.title,
      viewport,
      page: { width: pageWidth, height: doc.scrollHeight },
      touch: matchMedia('(pointer: coarse)').matches,
      scanned: elements.length,
      truncated,
      results,
      ...(failed ? { failed } : {}),
    }
  }

  /** The elements axe-core reported, described like the audit's own items; a selector that finds nothing stays as it was. */
  function auditTargets(options) {
    const targets = Array.isArray(options.targets) ? options.targets.slice(0, 500) : []
    return {
      items: targets.map((target) => {
        let el
        try { el = bySelector(String(target)) } catch (_) { el = undefined }
        if (!el) return { selector: clip(String(target), 300) }
        const named = Boolean(nameOf(el, roleOf(el)))
        const text = named ? '' : ownText(el, 60)
        return { selector: clip(selectorOf(el), 300), what: clip(describe(el), 120), ...(text ? { text } : {}) }
      }),
    }
  }

  /**
   * Wrap fetch, XMLHttpRequest and sendBeacon for the network log and request mocks. With `early`
   * (the patch's early script) the wrappers go around the browser's own functions and the early
   * script hands them the requests it held and every later call it still receives.
   */
  function installNetwork(early) {
    try { performance.setResourceTimingBufferSize(3000) } catch (_) { /* unsupported */ }
    try {
      new PerformanceObserver(() => { state.lastActivity = Date.now() }).observe({ type: 'resource', buffered: false })
    } catch (_) { /* unsupported */ }
    const originalFetch = early ? early.fetch : window.fetch
    let fetchHook
    if (typeof originalFetch === 'function') {
      fetchHook = function fetch(input, init) {
        const started = performance.now()
        let method = 'GET'
        let url = ''
        try {
          method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
          url = absolute(input && input.url ? input.url : input)
        } catch (_) { /* odd input */ }
        const entry = track({ method, url, type: 'fetch', start: started })
        if (state.netBodies) {
          try {
            if (init && init.body !== undefined && init.body !== null) entry.reqBody = requestBody(init.body)
            else if (typeof Request === 'function' && input instanceof Request && input.body && !input.bodyUsed) input.clone().text().then((text) => { entry.reqBody = requestBody(text) }, () => {})
          } catch (_) { /* an unreadable body */ }
        }
        state.pending += 1
        const done = () => { state.pending = Math.max(0, state.pending - 1); entry.durationMs = performance.now() - started; state.lastActivity = Date.now(); traceNet(entry) }
        const rule = state.mocks.length ? takeMock(method, url) : undefined
        if (rule) {
          entry.mocked = rule.id
          return mockFetch(rule, url, (init && init.signal) || (input && input.signal) || undefined, entry, done)
        }
        return originalFetch.apply(this, arguments).then((response) => {
          entry.status = response.status
          try {
            if (state.netHeaders) entry.resHeaders = headerObject(response.headers)
            if (state.netBodies) {
              const type = response.headers.get('content-type') || ''
              const length = Number(response.headers.get('content-length') || 0)
              if (TEXT_BODY.test(type) && (!length || length <= 262144)) response.clone().text().then((body) => { entry.body = clip(maskText(body), MAX_BODY) }, () => {})
            }
          } catch (_) { /* opaque or already-read response */ }
          done()
          return response
        }, (error) => { entry.error = String(error && error.message ? error.message : error); done(); throw error })
      }
      if (!early) window.fetch = fetchHook
    }
    const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype
    let openHook
    let sendHook
    if (proto) {
      const open = early && early.open ? early.open : proto.open
      const send = early && early.send ? early.send : proto.send
      openHook = function (method, url) {
        unmockXhr(this)
        try { this.__dshbb = { method: String(method || 'GET').toUpperCase(), url: absolute(url) } } catch (_) { /* odd input */ }
        return open.apply(this, arguments)
      }
      sendHook = function (body) {
        let meta = this.__dshbb
        const opened = !meta && early ? early.opened(this) : undefined
        if (opened) {
          // opened before the runtime arrived, through the early script
          try { meta = this.__dshbb = { method: String(opened.method || 'GET').toUpperCase(), url: absolute(opened.url) } } catch (_) { /* odd input */ }
        }
        const sent = meta && state.netBodies ? requestBody(body) : undefined
        const rule = meta && state.mocks.length ? takeMock(meta.method, meta.url) : undefined
        if (rule) {
          mockXhr(this, rule, meta, sent)
          return undefined
        }
        if (meta) {
          const started = performance.now()
          const entry = track({ method: meta.method, url: meta.url, type: 'xhr', start: started, ...(sent === undefined ? {} : { reqBody: sent }) })
          state.pending += 1
          this.addEventListener('loadend', () => {
            state.pending = Math.max(0, state.pending - 1)
            entry.durationMs = performance.now() - started
            entry.status = this.status || undefined
            if (this.status === 0) entry.error = 'network error or aborted'
            try {
              if (state.netHeaders) entry.resHeaders = parseHeaderString(this.getAllResponseHeaders())
              if (state.netBodies && (this.responseType === '' || this.responseType === 'text') && typeof this.responseText === 'string') entry.body = clip(maskText(this.responseText), MAX_BODY)
            } catch (_) { /* blocked by responseType */ }
            state.lastActivity = Date.now()
            traceNet(entry)
          }, { once: true })
        }
        return send.apply(this, arguments)
      }
      if (!early) {
        proto.open = openHook
        proto.send = sendHook
      }
    }
    if (navigator.sendBeacon) {
      const beacon = navigator.sendBeacon
      navigator.sendBeacon = function sendBeacon(url, data) {
        const href = absolute(url)
        const rule = state.mocks.length ? takeMock('POST', href) : undefined
        if (!rule) return beacon.apply(this, arguments)
        const sent = state.netBodies ? requestBody(data) : undefined
        track({ method: 'POST', url: href, type: 'beacon', start: performance.now(), durationMs: 0, mocked: rule.id, ...(sent === undefined ? {} : { reqBody: sent }), ...(rule.block ? { error: 'blocked by browser_mock' } : { status: rule.status || 200 }) })
        return true
      }
    }
    if (early) early.handOver({ fetch: fetchHook, open: openHook, send: sendHook })
  }

  /**
   * The page's view of its requests. `pageOnly` (the network log of the DSH patch has the rest):
   * just the requests browser_mock answered and the WebSocket connections, each with `at`, its
   * start in epoch milliseconds.
   */
  function network(options) {
    const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 1000)
    const since = state.networkClearedAt
    const pageOnly = options.pageOnly === true
    const hooked = state.network.filter(entry => entry.start >= since && (!pageOnly || entry.mocked))
    const entries = hooked.map(entry => ({ ...entry }))
    const timings = pageOnly ? [] : performance.getEntriesByType('resource').filter(entry => entry.startTime >= since)
    for (const timing of timings) {
      const twin = entries.find(entry => entry.url === timing.name && Math.abs(entry.start - timing.startTime) < 100 && entry.size === undefined)
      if (twin) {
        twin.size = timing.transferSize || timing.encodedBodySize || undefined
        continue
      }
      entries.push({
        method: 'GET',
        url: timing.name,
        type: timing.initiatorType === 'xmlhttprequest' ? 'xhr' : timing.initiatorType === 'link' || timing.initiatorType === 'css' ? (/\.css(\?|$)/.test(timing.name) ? 'stylesheet' : timing.initiatorType) : timing.initiatorType === 'img' ? 'image' : timing.initiatorType,
        status: timing.responseStatus || undefined,
        durationMs: timing.duration,
        size: timing.transferSize || timing.encodedBodySize || undefined,
        start: timing.startTime,
      })
    }
    const nav = pageOnly ? undefined : performance.getEntriesByType('navigation')[0]
    if (nav && since === 0) entries.push({ method: 'GET', url: nav.name, type: 'document', status: nav.responseStatus || undefined, durationMs: nav.duration, size: nav.transferSize || undefined, start: 0 })
    for (const record of state.sockets) {
      if (record.start < since && record.state === 'closed') continue
      const view = socketView(record, 10, '')
      entries.push({
        method: 'GET',
        url: record.url,
        type: 'websocket',
        status: record.openMs === undefined ? undefined : 101,
        durationMs: view.durationMs,
        start: record.start,
        ...(record.mocked ? { mocked: record.mocked } : {}),
        ...(record.error ? { error: record.error } : {}),
        socket: { id: record.id, state: record.state, sent: record.sent, received: record.received, ...(record.closed ? { closed: record.closed } : {}), ...(record.late ? { late: true } : {}) },
        ...(view.messages.length ? { messages: view.messages } : {}),
      })
    }
    let list = entries.sort((a, b) => a.start - b.start)
    if (options.filter) list = list.filter(entry => entry.url.includes(options.filter))
    if (options.failedOnly) list = list.filter(entry => entry.error || (entry.status && entry.status >= 400))
    if (options.type && options.type !== 'all') {
      list = list.filter((entry) => {
        if (options.type === 'other') return !['fetch', 'xhr', 'document', 'script', 'stylesheet', 'image', 'font', 'websocket'].includes(entry.type)
        if (options.type === 'stylesheet') return entry.type === 'stylesheet' || /\.css(\?|$)/.test(entry.url)
        if (options.type === 'font') return /\.(woff2?|ttf|otf|eot)(\?|$)/.test(entry.url)
        return entry.type === options.type
      })
    }
    const total = list.length
    const result = list.slice(-limit).map((entry) => {
      const out = { ...entry, start: undefined, url: clip(entry.url, 1000), ...(pageOnly ? { at: Math.round(performance.timeOrigin + entry.start) } : {}) }
      if (!options.includeHeaders) delete out.resHeaders
      if (!options.includeBodies) {
        delete out.body
        delete out.reqBody
        delete out.messages
      }
      return out
    })
    if (options.clear) {
      state.networkClearedAt = performance.now()
      state.network = []
      state.sockets = state.sockets.filter(record => record.state !== 'closed')
      for (const record of state.sockets) record.messages = []
    }
    const captured = state.netBodies ? 'headers and bodies' : state.netHeaders ? 'headers' : 'off'
    return { url: location.href, title: document.title, entries: result, total, capture: captured, note: `Resource Timing lists every resource; method, status and failures come from fetch/XHR hooks, WebSocket connections from a WebSocket hook. Capture is "${captured}" (setting networkCapture): headers and bodies exist only for fetch/XHR, not documents, images or styles, and cross-origin ones can be missing; request bodies and WebSocket message texts need "bodies". Secret fields (passwords, tokens, card numbers) and what was typed into password fields show as ••••.` }
  }

  /* ---------------- performance ---------------- */

  function freshPerf() {
    return { lcp: 0, cls: 0, clsEntries: 0, inp: 0, longTasks: 0, longTaskMs: 0, longTaskMax: 0, blockingMs: 0 }
  }

  /** Collect Core Web Vitals and long tasks from the moment the tab loads, with light observers. */
  function installPerf() {
    const p = state.perf
    const observe = (init, handle) => {
      try {
        const o = new PerformanceObserver(list => { for (const entry of list.getEntries()) handle(entry) })
        o.observe(init)
        return o
      } catch (_) { return null }
    }
    observe({ type: 'largest-contentful-paint', buffered: true }, (e) => { const v = e.renderTime || e.loadTime || e.startTime || 0; if (v > p.lcp) p.lcp = v })
    observe({ type: 'layout-shift', buffered: true }, (e) => { if (!e.hadRecentInput) { p.cls += e.value || 0; p.clsEntries += 1 } })
    observe({ type: 'longtask', buffered: true }, (e) => { const d = e.duration || 0; p.longTasks += 1; p.longTaskMs += d; p.blockingMs += Math.max(0, d - 50); if (d > p.longTaskMax) p.longTaskMax = d })
    observe({ type: 'event', buffered: true, durationThreshold: 40 }, (e) => { if (e.interactionId && e.duration > p.inp) p.inp = e.duration })
  }

  function performanceReport(options) {
    if (options && options.reset) { state.perf = freshPerf(); return { url: location.href, title: document.title, reset: true } }
    const p = state.perf || (state.perf = freshPerf())
    const round = value => (typeof value === 'number' && isFinite(value) && value >= 0 ? Math.round(value) : undefined)
    const nav = performance.getEntriesByType('navigation')[0] || null
    const paints = performance.getEntriesByType('paint')
    const fp = paints.find(e => e.name === 'first-paint')
    const fcp = paints.find(e => e.name === 'first-contentful-paint')
    const timing = nav ? {
      type: nav.type,
      redirectMs: round(nav.redirectEnd - nav.redirectStart),
      dnsMs: round(nav.domainLookupEnd - nav.domainLookupStart),
      tcpMs: round(nav.connectEnd - nav.connectStart),
      tlsMs: nav.secureConnectionStart ? round(nav.connectEnd - nav.secureConnectionStart) : 0,
      ttfbMs: round(nav.responseStart - nav.requestStart),
      downloadMs: round(nav.responseEnd - nav.responseStart),
      domInteractiveMs: round(nav.domInteractive),
      domContentLoadedMs: round(nav.domContentLoadedEventEnd),
      loadMs: round(nav.loadEventEnd),
      totalMs: round(nav.duration),
      transferSize: nav.transferSize || undefined,
      encodedBodySize: nav.encodedBodySize || undefined,
      decodedBodySize: nav.decodedBodySize || undefined,
    } : null
    const resources = performance.getEntriesByType('resource')
    const byType = {}
    let totalBytes = 0
    for (const r of resources) {
      const key = r.initiatorType || 'other'
      const bytes = r.transferSize || r.encodedBodySize || 0
      const slot = byType[key] || (byType[key] = { count: 0, bytes: 0 })
      slot.count += 1
      slot.bytes += bytes
      totalBytes += bytes
    }
    const vitals = {
      fpMs: round(fp ? fp.startTime : undefined),
      fcpMs: round(fcp ? fcp.startTime : undefined),
      lcpMs: round(p.lcp || undefined),
      cls: Math.round((p.cls || 0) * 1000) / 1000,
      inpMs: round(p.inp || undefined),
      tbtMs: round(p.blockingMs),
    }
    const memory = performance.memory ? {
      usedMB: Math.round(performance.memory.usedJSHeapSize / 1048576),
      totalMB: Math.round(performance.memory.totalJSHeapSize / 1048576),
      limitMB: Math.round(performance.memory.jsHeapSizeLimit / 1048576),
    } : null
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      timing,
      vitals,
      longTasks: { count: p.longTasks, totalMs: round(p.longTaskMs), maxMs: round(p.longTaskMax) },
      resources: { count: resources.length, totalBytes, byType },
      memory,
      note: 'Metrics come from the page Performance APIs. LCP, CLS, long tasks and INP are collected since the tab loaded or the last reset; CLS ignores shifts right after input; INP is the worst interaction so far; TBT sums long-task time above 50 ms; memory is Chromium-only and approximate.',
    }
  }

  /* ---------------- waits ---------------- */

  function visibleText(text) {
    const needle = squash(text).toLowerCase()
    if (!needle) return false
    const body = document.body
    if (!body) return false
    if (!squash(body.innerText).toLowerCase().includes(needle)) return false
    return true
  }

  function check(options) {
    const results = {}
    if (options.text !== undefined) results.text = visibleText(options.text)
    if (options.textGone !== undefined) results.textGone = !visibleText(options.textGone)
    if (options.selector !== undefined) {
      let el = null
      try { el = bySelector(options.selector) } catch (error) { if (error.code === 'INVALID_SELECTOR') throw error }
      const want = options.state || 'visible'
      results.selector = want === 'attached' ? Boolean(el) : want === 'detached' ? !el : want === 'hidden' ? !el || !isVisible(el) : Boolean(el && isVisible(el))
    }
    if (options.url !== undefined) results.url = location.href.includes(options.url)
    if (options.load !== undefined) results.load = options.load === 'load' ? document.readyState === 'complete' : document.readyState !== 'loading'
    if (options.networkIdle) results.networkIdle = state.pending === 0 && Date.now() - state.lastActivity >= 500
    let request
    if (options.request !== undefined || options.requestFailed === true) {
      const failed = options.requestFailed === true
      request = requestsSince(Number(options.since) || 0, options.request || '').find(entry => entry.done && (!failed || entry.failed))
      results[failed ? 'requestFailed' : 'request'] = Boolean(request)
    }
    return { satisfied: Object.values(results).every(Boolean), results, ...(request ? { request: { method: request.method, url: clip(request.url, 500), status: request.status, error: request.error } } : {}), url: location.href, title: document.title }
  }

  /** Requests that started at or after `since` (epoch ms): fetch/XHR hooks plus Resource Timing. */
  function requestsSince(since, filter) {
    const origin = performance.timeOrigin || (Date.now() - performance.now())
    const out = []
    const hooked = new Set()
    for (const entry of state.network) {
      if (origin + entry.start < since - 5) continue
      hooked.add(entry.url)
      if (filter && !entry.url.includes(filter)) continue
      out.push({
        method: entry.method, url: entry.url, status: entry.status, error: entry.error,
        done: entry.durationMs !== undefined, failed: Boolean(entry.error) || (entry.status || 0) >= 400,
      })
    }
    for (const timing of performance.getEntriesByType('resource')) {
      if (origin + timing.startTime < since - 5 || hooked.has(timing.name)) continue
      if (filter && !timing.name.includes(filter)) continue
      const status = timing.responseStatus || undefined
      out.push({ method: 'GET', url: timing.name, status, done: true, failed: (status || 0) >= 400 })
    }
    return out
  }

  /* ---------------- assertions ---------------- */

  const ELEMENT_CHECKS = new Set(['visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked', 'focused', 'editable', 'inViewport', 'value', 'attribute', 'css'])

  /** Compare an actual value with equals / contains / matches / min / max. */
  function compareValue(actual, check, numeric) {
    const ignoreCase = check.ignoreCase === true
    const fold = value => (ignoreCase ? value.toLowerCase() : value)
    const text = actual === null || actual === undefined ? '' : squash(actual)
    if (check.equals !== undefined) {
      if (numeric) return { passed: Number(actual) === Number(check.equals), expected: `= ${check.equals}` }
      return { passed: actual !== null && actual !== undefined && fold(text) === fold(squash(check.equals)), expected: `equals ${quote(check.equals)}` }
    }
    if (check.contains !== undefined) return { passed: actual !== null && actual !== undefined && fold(text).includes(fold(squash(check.contains))), expected: `contains ${quote(check.contains)}` }
    if (check.matches !== undefined) {
      let pattern
      try { pattern = new RegExp(String(check.matches), ignoreCase ? 'iu' : 'u') } catch (_) { throw coded('INVALID_ARGS', `invalid regular expression: ${clip(check.matches, 100)}`) }
      return { passed: actual !== null && actual !== undefined && pattern.test(text), expected: `matches /${clip(check.matches, 100)}/` }
    }
    if (check.min !== undefined || check.max !== undefined) {
      const number = typeof actual === 'number' ? actual : Number.parseFloat(text)
      const low = check.min === undefined ? -Infinity : Number(check.min)
      const high = check.max === undefined ? Infinity : Number(check.max)
      const range = check.min !== undefined && check.max !== undefined ? `between ${check.min} and ${check.max}` : check.min !== undefined ? `≥ ${check.min}` : `≤ ${check.max}`
      return { passed: Number.isFinite(number) && number >= low && number <= high, expected: range }
    }
    return { passed: actual !== null && actual !== undefined && (numeric ? Number(actual) > 0 : text !== ''), expected: numeric ? '> 0' : 'is present' }
  }

  function checkedState(el) {
    if ('checked' in el && (el.type === 'checkbox' || el.type === 'radio')) return el.checked
    const aria = el.getAttribute('aria-checked') || el.getAttribute('aria-pressed') || el.getAttribute('aria-selected')
    return aria === 'true'
  }

  /** Evaluate one assertion against the page right now. */
  function expectOne(check) {
    const what = String(check.what || '')
    const hasTarget = Boolean(check.ref || check.selector)
    const subject = hasTarget ? (check.ref ? `[ref=${check.ref}]` : clip(check.selector, 120)) : ''
    let result
    if (what === 'url') {
      result = { actual: location.href, ...compareValue(location.href, check, false) }
    } else if (what === 'title') {
      result = { actual: document.title, ...compareValue(document.title, check, false) }
    } else if (what === 'count') {
      if (!hasTarget) throw coded('INVALID_ARGS', 'count needs a ref or selector')
      let count = 0
      if (check.ref) {
        try { count = byRef(check.ref) ? 1 : 0 } catch (error) { if (error.code !== 'STALE_REF') throw error }
      } else {
        count = selectAll(check.selector, 10000).length
      }
      result = { actual: count, ...compareValue(count, check, true) }
    } else if (what === 'failedRequests') {
      const cleared = state.networkClearedAt ? (performance.timeOrigin || 0) + state.networkClearedAt : 0
      const failed = requestsSince(cleared, check.contains || '').filter(entry => entry.failed)
      const count = failed.length
      const none = check.equals === undefined && check.min === undefined && check.max === undefined
      result = { actual: count, ...compareValue(count, { ...check, contains: undefined, ...(none ? { max: 0 } : {}) }, true), ...(count ? { sample: failed.slice(-3).map(entry => `${entry.status || entry.error || 'failed'} ${clip(entry.url, 200)}`) } : {}) }
      if (none) result.expected = 'none'
    } else if (what === 'text' && !hasTarget) {
      const body = document.body ? document.body.innerText : ''
      if (check.equals !== undefined) throw coded('INVALID_ARGS', 'page text supports contains or matches; give a ref or selector to compare one element\'s text exactly')
      const outcome = compareValue(body, check, false)
      result = { actual: clip(squash(body), 200), ...outcome }
    } else if (what === 'text' || ELEMENT_CHECKS.has(what)) {
      if (!hasTarget) throw coded('INVALID_ARGS', `${what} needs a ref or selector`)
      let el = null
      try { el = resolve(check) } catch (error) { if (error.code !== 'NOT_FOUND' && error.code !== 'STALE_REF') throw error }
      if (!el) {
        result = what === 'hidden'
          ? { passed: true, actual: 'not on the page', expected: 'hidden' }
          : { passed: false, actual: 'not on the page', expected: what }
      } else {
        const visible = isVisible(el)
        switch (what) {
          case 'visible': result = { passed: visible, actual: visible ? 'visible' : 'hidden', expected: 'visible' }; break
          case 'hidden': result = { passed: !visible, actual: visible ? 'visible' : 'hidden', expected: 'hidden' }; break
          case 'enabled': result = { passed: !isDisabled(el), actual: isDisabled(el) ? 'disabled' : 'enabled', expected: 'enabled' }; break
          case 'disabled': result = { passed: isDisabled(el), actual: isDisabled(el) ? 'disabled' : 'enabled', expected: 'disabled' }; break
          case 'checked': result = { passed: checkedState(el), actual: checkedState(el) ? 'checked' : 'unchecked', expected: 'checked' }; break
          case 'unchecked': result = { passed: !checkedState(el), actual: checkedState(el) ? 'checked' : 'unchecked', expected: 'unchecked' }; break
          case 'focused': {
            const active = deepActiveElement()
            const focused = active === el || (active && el.contains(active))
            result = { passed: Boolean(focused), actual: active ? describe(active) : 'nothing focused', expected: 'focused' }
            break
          }
          case 'editable': result = { passed: isEditable(el), actual: isEditable(el) ? 'editable' : 'not editable', expected: 'editable' }; break
          case 'inViewport': {
            const inside = visible && inViewport(boxOf(el))
            result = { passed: inside, actual: inside ? 'in the viewport' : 'outside the viewport', expected: 'in the viewport' }
            break
          }
          case 'value': {
            const value = 'value' in el && typeof el.value === 'string' ? el.value : el.getAttribute('value')
            const masked = el.localName === 'input' && el.type === 'password'
            result = { ...compareValue(value, check, false), actual: masked ? (value ? '••••' : '') : clip(value == null ? '' : value, 200) }
            break
          }
          case 'attribute': {
            if (!check.name) throw coded('INVALID_ARGS', 'attribute needs name (the attribute name)')
            const value = el.getAttribute(String(check.name))
            result = { ...compareValue(value, check, false), actual: value === null ? 'absent' : clip(value, 200) }
            break
          }
          case 'css': {
            if (!check.name) throw coded('INVALID_ARGS', 'css needs name (the CSS property)')
            const value = getComputedStyle(el).getPropertyValue(String(check.name)).trim()
            result = { ...compareValue(value, check, false), actual: clip(value, 200) }
            break
          }
          default: {
            const value = textOf(el, 5000)
            result = { ...compareValue(value, check, false), actual: clip(value, 200) }
          }
        }
        result.element = describe(el)
      }
    } else {
      throw coded('INVALID_ARGS', `unknown check "${clip(what, 40)}"`)
    }
    const passed = check.not === true ? !result.passed : Boolean(result.passed)
    return { ...result, what, ...(subject ? { target: subject } : {}), ...(check.name ? { name: String(check.name) } : {}), passed, ...(check.not === true ? { expected: `not ${result.expected}` } : {}) }
  }

  function expect(options) {
    const checks = Array.isArray(options.checks) ? options.checks.slice(0, 20) : []
    return { ...pageInfo(), results: checks.map(check => expectOne(check)) }
  }

  /* ---------------- design mode (direct edit + annotations) ---------------- */

  function freshDesign() {
    return { active: false, tool: 'edit', edits: [], annotations: [], history: [], selected: null, editing: null, host: null, shadow: null, outline: null, canvas: null, pins: null, handlers: [], drawing: null }
  }

  function designInfo(el) {
    const role = roleOf(el)
    let component
    try { component = componentOf(el) } catch (_) { component = undefined }
    const cs = getComputedStyle(el)
    return {
      selector: selectorOf(el),
      tag: el.localName,
      role,
      name: clip(nameOf(el, role) || '', 120),
      text: clip(textOf(el, 200), 200),
      ...(component ? { component } : {}),
      styles: { color: cs.color, backgroundColor: cs.backgroundColor, fontSize: cs.fontSize, fontWeight: cs.fontWeight, display: cs.display },
      box: boxOf(el),
    }
  }

  function requireDesign() {
    const d = state.design || (state.design = freshDesign())
    if (!d.active) throw coded('NOT_ACTIVE', 'design mode is off; call designStart first')
    return d
  }

  function designTargetFor(options) {
    const d = state.design
    if (options && (options.ref || options.selector)) return resolve(options)
    if (options && options.x !== undefined && options.y !== undefined) {
      const el = deepElementFromPoint(Number(options.x), Number(options.y))
      if (!el) throw coded('NOT_FOUND', 'no element at that point')
      return el
    }
    if (d && d.selected && d.selected.isConnected) return d.selected
    throw coded('NO_SELECTION', 'select an element first')
  }

  /** The nearest ancestor (incl. el) that directly holds visible text — the natural text-edit target. */
  function textLeaf(el) {
    let node = el
    for (let guard = 0; node && guard < 4; guard += 1) {
      const direct = [...node.childNodes].some(child => child.nodeType === 3 && child.nodeValue && child.nodeValue.trim())
      if (direct) return node
      node = node.parentElement
    }
    return el
  }

  function recordTextEdit(d, el, before, after) {
    const next = String(after == null ? '' : after)
    if (before === next) return false
    const record = { kind: 'text', selector: selectorOf(el), tag: el.localName, before: clip(before, 2000), after: clip(next, 2000) }
    try { const c = componentOf(el); if (c) record.component = c } catch (_) { /* no framework */ }
    d.edits.push(record)
    d.history.push(() => { try { el.textContent = before } catch (_) { /* detached */ } ; d.edits.pop() })
    return true
  }

  function designEnsureHost(d) {
    if (d.host && d.host.isConnected) return d
    const host = document.createElement('div')
    host.setAttribute('data-dsh-better-browser', 'design')
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645'
    const shadow = ownShadow(host)
    shadow.innerHTML = '<style>'
      + '.outline{position:fixed;border:2px solid #22c55e;border-radius:3px;box-shadow:0 0 0 3px #22c55e33;pointer-events:none;transition:left .06s,top .06s,width .06s,height .06s}'
      + 'canvas{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;touch-action:none;cursor:crosshair}'
      + '.pins{position:fixed;inset:0;pointer-events:none}'
      + '.pin{position:fixed;transform:translate(-50%,-50%);background:#ef4444;color:#fff;font:600 11px/18px system-ui,sans-serif;min-width:18px;height:18px;border-radius:9px;text-align:center;padding:0 4px;box-shadow:0 1px 3px rgba(0,0,0,.4)}'
      + '</style><canvas></canvas><div class="outline" hidden></div><div class="pins"></div>'
    document.documentElement.appendChild(host)
    const canvas = shadow.querySelector('canvas')
    d.host = host
    d.shadow = shadow
    d.canvas = canvas
    d.outline = shadow.querySelector('.outline')
    d.pins = shadow.querySelector('.pins')
    sizeDesignCanvas(d)
    const onResize = () => { sizeDesignCanvas(d); drawAnnotations(d); placeOutline(d) }
    window.addEventListener('resize', onResize, true)
    window.addEventListener('scroll', onResize, true)
    d.handlers.push(['window', 'resize', onResize, true], ['window', 'scroll', onResize, true])
    installDesignGestures(d)
    return d
  }

  function sizeDesignCanvas(d) {
    if (!d.canvas) return
    const dpr = window.devicePixelRatio || 1
    d.canvas.width = Math.max(1, Math.round(window.innerWidth * dpr))
    d.canvas.height = Math.max(1, Math.round(window.innerHeight * dpr))
  }

  function placeOutline(d) {
    if (!d.outline) return
    const el = d.selected
    if (state.lock.on || d.tool !== 'edit' || !el || !el.isConnected) { d.outline.hidden = true; return }
    const b = boxOf(el)
    d.outline.hidden = false
    d.outline.style.left = `${b.x - 2}px`
    d.outline.style.top = `${b.y - 2}px`
    d.outline.style.width = `${Math.max(0, b.width)}px`
    d.outline.style.height = `${Math.max(0, b.height)}px`
  }

  function drawAnnotations(d) {
    if (d.frame != null) { cancelAnimationFrame(d.frame); d.frame = null }
    if (!d.canvas) return
    const ctx = d.canvas.getContext('2d')
    const dpr = window.devicePixelRatio || 1
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight)
    ctx.lineWidth = 2
    ctx.strokeStyle = '#ef4444'
    ctx.fillStyle = 'rgba(239,68,68,0.12)'
    ctx.font = '600 12px system-ui, sans-serif'
    for (const a of d.annotations) {
      if (a.kind === 'box' && a.rect) {
        ctx.fillRect(a.rect.x, a.rect.y, a.rect.width, a.rect.height)
        ctx.strokeRect(a.rect.x, a.rect.y, a.rect.width, a.rect.height)
        if (a.text) { ctx.fillStyle = '#ef4444'; ctx.fillText(clip(a.text, 60), a.rect.x + 2, Math.max(12, a.rect.y - 4)); ctx.fillStyle = 'rgba(239,68,68,0.12)' }
      } else if (a.kind === 'arrow' && a.from && a.to) {
        drawArrow(ctx, a.from.x, a.from.y, a.to.x, a.to.y)
      } else if (a.kind === 'freehand') drawStroke(ctx, a.path)
    }
    // preview of the in-progress gesture
    const g = d.drawing
    if (g) {
      if (g.tool === 'box') { ctx.fillRect(g.x0, g.y0, g.x1 - g.x0, g.y1 - g.y0); ctx.strokeRect(g.x0, g.y0, g.x1 - g.x0, g.y1 - g.y0) }
      else if (g.tool === 'arrow') drawArrow(ctx, g.x0, g.y0, g.x1, g.y1)
      else if (g.tool === 'freehand') drawStroke(ctx, g.path)
    }
    if (!g) renderPins(d)
  }

  function drawStroke(ctx, path) {
    ctx.save()
    ctx.lineJoin = ctx.lineCap = 'round'
    ctx.lineWidth = 5
    ctx.strokeStyle = 'rgba(255,255,255,.85)'
    ctx.stroke(path)
    ctx.lineWidth = 3
    ctx.strokeStyle = '#e63245'
    ctx.stroke(path)
    ctx.restore()
  }

  function extendStroke(g, event) {
    const x = Math.round(event.clientX)
    const y = Math.round(event.clientY)
    if (x === g.x1 && y === g.y1) return
    g.path.lineTo(x, y)
    g.x1 = x
    g.y1 = y
    g.left = Math.min(g.left, x)
    g.top = Math.min(g.top, y)
    g.right = Math.max(g.right, x)
    g.bottom = Math.max(g.bottom, y)
  }

  function drawArrow(ctx, x0, y0, x1, y1) {
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke()
    const angle = Math.atan2(y1 - y0, x1 - x0)
    const head = 10
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x1 - head * Math.cos(angle - Math.PI / 6), y1 - head * Math.sin(angle - Math.PI / 6))
    ctx.lineTo(x1 - head * Math.cos(angle + Math.PI / 6), y1 - head * Math.sin(angle + Math.PI / 6))
    ctx.closePath(); ctx.fillStyle = '#ef4444'; ctx.fill(); ctx.fillStyle = 'rgba(239,68,68,0.12)'
  }

  function renderPins(d) {
    if (!d.pins) return
    const notes = d.annotations.filter(a => a.kind === 'note')
    d.pins.textContent = ''
    notes.forEach((a, index) => {
      const pin = document.createElement('div')
      pin.className = 'pin'
      pin.style.left = `${a.point.x}px`
      pin.style.top = `${a.point.y}px`
      pin.textContent = String(index + 1)
      d.pins.appendChild(pin)
    })
  }

  function cancelDrawing(d) {
    const g = d.drawing
    if (!g) return
    d.drawing = null
    if (d.canvas.hasPointerCapture(g.id)) d.canvas.releasePointerCapture(g.id)
    drawAnnotations(d)
  }

  function installDesignGestures(d) {
    const canvas = d.canvas
    const down = (event) => {
      if (d.tool === 'edit' || d.drawing || event.button !== 0 || !event.isPrimary) return
      event.preventDefault()
      if (d.tool === 'note') {
        designAnnotate({ kind: 'note', x: event.clientX, y: event.clientY })
        return
      }
      const x = Math.round(event.clientX)
      const y = Math.round(event.clientY)
      const g = d.drawing = { tool: d.tool, id: event.pointerId, x0: x, y0: y, x1: x, y1: y }
      if (g.tool === 'freehand') {
        g.path = new Path2D()
        g.path.moveTo(x, y)
        g.left = g.right = x
        g.top = g.bottom = y
      }
      try { canvas.setPointerCapture(event.pointerId) } catch (_) { /* best effort */ }
    }
    const move = (event) => {
      const g = d.drawing
      if (!g || g.id !== event.pointerId) return
      if (g.tool === 'freehand') {
        for (const sample of event.getCoalescedEvents?.() || []) extendStroke(g, sample)
        extendStroke(g, event)
      } else {
        g.x1 = event.clientX
        g.y1 = event.clientY
      }
      if (d.frame == null) d.frame = requestAnimationFrame(() => drawAnnotations(d))
    }
    const up = (event) => {
      const g = d.drawing
      if (!g || g.id !== event.pointerId) return
      d.drawing = null
      if (g.tool === 'freehand') {
        extendStroke(g, event)
        const rect = { x: g.left, y: g.top, width: g.right - g.left, height: g.bottom - g.top }
        if (rect.width || rect.height) return saveAnnotation(d, { kind: 'freehand', rect, path: g.path })
      } else if (g.tool === 'box') {
        const rect = { x: Math.min(g.x0, event.clientX), y: Math.min(g.y0, event.clientY), width: Math.abs(event.clientX - g.x0), height: Math.abs(event.clientY - g.y0) }
        if (rect.width >= 4 && rect.height >= 4) return designAnnotate({ kind: 'box', rect })
      } else if (g.tool === 'arrow') {
        if (Math.abs(event.clientX - g.x0) + Math.abs(event.clientY - g.y0) >= 8) return designAnnotate({ kind: 'arrow', from: { x: g.x0, y: g.y0 }, to: { x: event.clientX, y: event.clientY } })
      }
      drawAnnotations(d)
    }
    const cancel = event => { if (d.drawing?.id === event.pointerId) cancelDrawing(d) }
    for (const [type, handler] of Object.entries({ pointerdown: down, pointermove: move, pointerup: up, pointercancel: cancel, lostpointercapture: cancel })) {
      canvas.addEventListener(type, handler)
      d.handlers.push(['node', canvas, type, handler])
    }
  }

  function applyDesignTool(d) {
    if (!d.canvas) return
    cancelDrawing(d)
    d.canvas.style.pointerEvents = state.lock.on || d.tool === 'edit' ? 'none' : 'auto'
    placeOutline(d)
  }

  function designClickToEdit(event) {
    const d = state.design
    if (state.lock.on || !d || !d.active || d.tool !== 'edit') return
    const path = event.composedPath ? event.composedPath() : [event.target]
    const raw = path.find(node => node && node.nodeType === 1 && node.getRootNode && node.getRootNode().host !== d.host)
      || (event.target && event.target.nodeType === 1 ? event.target : null)
    if (!raw || (raw.closest && raw.closest('[data-dsh-better-browser]'))) return
    const el = textLeaf(raw)
    if (!el || !el.isConnected) return
    event.preventDefault()
    event.stopPropagation()
    startInlineEdit(d, el)
  }

  function startInlineEdit(d, el) {
    finishInlineEdit(d)
    d.selected = el
    placeOutline(d)
    const before = el.textContent
    el.setAttribute('data-dbb-editing', '')
    el.setAttribute('contenteditable', 'true')
    try { el.focus() } catch (_) { /* best effort */ }
    try {
      const range = document.createRange()
      range.selectNodeContents(el)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
    } catch (_) { /* no selection */ }
    d.editing = { el, before }
  }

  function finishInlineEdit(d) {
    const edit = d.editing
    d.editing = null
    if (!edit || !edit.el) return
    const el = edit.el
    el.removeAttribute('contenteditable')
    el.removeAttribute('data-dbb-editing')
    recordTextEdit(d, el, edit.before, el.textContent)
  }

  function designStart(options) {
    const d = state.design || (state.design = freshDesign())
    d.active = true
    designEnsureHost(d)
    designSetTool({ tool: options?.tool || d.tool })
    if (!d._docHandlers) {
      const onClick = (event) => { if (event.isTrusted) designClickToEdit(event) }
      const onBlur = () => finishInlineEdit(d)
      document.addEventListener('dblclick', onClick, true)
      document.addEventListener('focusout', onBlur, true)
      d._docHandlers = [['dblclick', onClick], ['focusout', onBlur]]
      for (const [type, fn] of d._docHandlers) d.handlers.push(['doc', type, fn, true])
    }
    drawAnnotations(d)
    placeOutline(d)
    return designGet()
  }

  function designSetTool(options) {
    const d = requireDesign()
    const tool = String(options && options.tool || 'edit')
    d.tool = ['edit', 'freehand', 'box', 'arrow', 'note'].includes(tool) ? tool : 'edit'
    if (d.tool !== 'edit') finishInlineEdit(d)
    applyDesignTool(d)
    return { tool: d.tool }
  }

  function designSelect(options) {
    const d = requireDesign()
    const el = designTargetFor(options)
    d.selected = el
    placeOutline(d)
    return designInfo(el)
  }

  function designText(options) {
    const d = requireDesign()
    const el = textLeaf(designTargetFor(options))
    const before = el.textContent
    el.textContent = String(options && options.text != null ? options.text : '')
    d.selected = el
    placeOutline(d)
    recordTextEdit(d, el, before, el.textContent)
    return { ok: true, selector: selectorOf(el) }
  }

  function designStyle(options) {
    const d = requireDesign()
    const el = designTargetFor(options)
    const property = String(options && options.property || '').trim()
    if (!property) throw coded('INVALID_ARGS', 'property is required')
    const beforeInline = el.style.getPropertyValue(property)
    const beforePriority = el.style.getPropertyPriority(property)
    const before = getComputedStyle(el).getPropertyValue(property)
    el.style.setProperty(property, String(options.value == null ? '' : options.value), options.important ? 'important' : '')
    const after = getComputedStyle(el).getPropertyValue(property)
    const record = { kind: 'style', selector: selectorOf(el), tag: el.localName, property, before: clip(before, 200), after: clip(after, 200) }
    try { const c = componentOf(el); if (c) record.component = c } catch (_) { /* none */ }
    d.edits.push(record)
    d.history.push(() => { try { el.style.setProperty(property, beforeInline, beforePriority) } catch (_) { /* detached */ } ; d.edits.pop() })
    d.selected = el
    placeOutline(d)
    return { ok: true, property, before, after }
  }

  function designHide(options) {
    const d = requireDesign()
    const el = designTargetFor(options)
    const beforeInline = el.style.getPropertyValue('display')
    const beforePriority = el.style.getPropertyPriority('display')
    el.style.setProperty('display', 'none', 'important')
    const record = { kind: 'hide', selector: selectorOf(el), tag: el.localName, before: beforeInline || '(default)', after: 'none' }
    d.edits.push(record)
    d.history.push(() => { try { el.style.setProperty('display', beforeInline, beforePriority) } catch (_) { /* detached */ } ; d.edits.pop() })
    return { ok: true }
  }

  function designSelectorAt(d, x, y) {
    const previous = d.canvas.style.pointerEvents
    d.canvas.style.pointerEvents = 'none'
    try {
      const el = deepElementFromPoint(x, y)
      return el ? selectorOf(el) : ''
    } finally { d.canvas.style.pointerEvents = previous }
  }

  function designAnnotate(options) {
    const d = requireDesign()
    const kind = String(options && options.kind || 'box')
    let ann
    if (kind === 'note') {
      const x = Math.round(Number(options.x) || 0)
      const y = Math.round(Number(options.y) || 0)
      ann = { kind: 'note', point: { x, y }, selector: designSelectorAt(d, x, y), text: clip(String(options.text || ''), 500) }
    } else if (kind === 'arrow') {
      ann = { kind: 'arrow', from: { x: Math.round(options.from.x), y: Math.round(options.from.y) }, to: { x: Math.round(options.to.x), y: Math.round(options.to.y) }, text: clip(String(options.text || ''), 300) }
    } else {
      const r = options.rect || {}
      const rect = { x: Math.round(r.x || 0), y: Math.round(r.y || 0), width: Math.round(r.width || 0), height: Math.round(r.height || 0) }
      ann = { kind: 'box', rect, text: clip(String(options.text || ''), 300) }
    }
    return saveAnnotation(d, ann)
  }

  function saveAnnotation(d, ann) {
    const r = ann.rect
    if (r) ann.selector = designSelectorAt(d, r.x + r.width / 2, r.y + r.height / 2)
    d.annotations.push(ann)
    d.history.push(() => { const i = d.annotations.indexOf(ann); if (i >= 0) d.annotations.splice(i, 1) })
    drawAnnotations(d)
    return { ok: true, index: d.annotations.length - 1, count: d.annotations.length }
  }

  function designNoteText(options) {
    const d = requireDesign()
    const index = Number(options && options.index)
    const note = d.annotations[index]
    if (!note || note.kind !== 'note') throw coded('NOT_FOUND', 'no note at that index')
    note.text = clip(String(options.text || ''), 500)
    return { ok: true }
  }

  function designUndo() {
    const d = requireDesign()
    if (d.drawing) { cancelDrawing(d); return { ok: true, edits: d.edits.length, annotations: d.annotations.length } }
    const revert = d.history.pop()
    if (!revert) return { ok: false }
    try { revert() } catch (_) { /* best effort */ }
    drawAnnotations(d)
    placeOutline(d)
    return { ok: true, edits: d.edits.length, annotations: d.annotations.length }
  }

  function designClear() {
    const d = requireDesign()
    cancelDrawing(d)
    finishInlineEdit(d)
    while (d.history.length) { try { d.history.pop()() } catch (_) { /* best effort */ } }
    d.edits = []
    d.annotations = []
    d.selected = null
    if (d.outline) d.outline.hidden = true
    drawAnnotations(d)
    return { ok: true }
  }

  function designGet() {
    const d = state.design || (state.design = freshDesign())
    return {
      active: d.active,
      tool: d.tool,
      selected: d.selected && d.selected.isConnected ? designInfo(d.selected) : null,
      edits: d.edits.map(edit => ({ ...edit })),
      // Keep Path2D in the guest. The screenshot carries the stroke; chat gets its bounds.
      annotations: d.annotations.map(({ path, ...annotation }) => annotation),
      counts: { edits: d.edits.length, annotations: d.annotations.length },
      url: location.href,
      title: document.title,
    }
  }

  /** Keep committed shapes and numbered pins on the screenshot, not the selection outline. */
  function designPrepareCapture() {
    const d = state.design
    if (!d) return { ok: true }
    cancelDrawing(d)
    finishInlineEdit(d)
    if (d.outline) d.outline.hidden = true
    return { ok: true }
  }

  function designStop(options) {
    const d = state.design
    if (!d || !d.active) return { active: false }
    cancelDrawing(d)
    finishInlineEdit(d)
    if (options && options.revert) { while (d.history.length) { try { d.history.pop()() } catch (_) { /* best effort */ } } ; d.edits = []; d.annotations = [] }
    for (const handler of d.handlers) {
      try {
        if (handler[0] === 'window') window.removeEventListener(handler[1], handler[2], handler[3])
        else if (handler[0] === 'doc') document.removeEventListener(handler[1], handler[2], handler[3])
        else if (handler[0] === 'node') handler[1].removeEventListener(handler[2], handler[3])
      } catch (_) { /* best effort */ }
    }
    d.handlers = []
    d._docHandlers = null
    if (d.host) { try { d.host.remove() } catch (_) { /* detached */ } }
    const result = { active: false, edits: d.edits.length, annotations: d.annotations.length }
    state.design = freshDesign()
    return result
  }

  /* ---------------- hover / modal state freeze ---------------- */

  /** Copy every `:hover` style rule onto a `[data-dbb-hover]` twin, so the state can be forced. */
  function cloneHoverRules() {
    const chunks = []
    const walk = (rules) => {
      for (const rule of rules) {
        try {
          if (rule.selectorText && rule.selectorText.indexOf(':hover') >= 0) {
            const twin = rule.selectorText.replace(/:hover/g, '[data-dbb-hover]')
            if (twin !== rule.selectorText) chunks.push(`${twin}{${rule.style.cssText}}`)
          } else if (rule.cssRules) {
            walk(rule.cssRules)
          }
        } catch (_) { /* skip a rule we cannot read */ }
      }
    }
    for (const sheet of document.styleSheets) {
      let rules = null
      try { rules = sheet.cssRules } catch (_) { rules = null }
      if (rules) walk(rules)
    }
    if (!chunks.length) return null
    const style = document.createElement('style')
    style.setAttribute('data-dsh-better-browser', 'freeze')
    style.textContent = chunks.join('\n')
    document.documentElement.appendChild(style)
    return style
  }

  function markHoverChain(x, y, f) {
    let nodes = []
    try { nodes = document.elementsFromPoint(x, y) } catch (_) { nodes = [] }
    for (const el of nodes) {
      if (el && el.setAttribute && !el.hasAttribute('data-dsh-better-browser')) {
        el.setAttribute('data-dbb-hover', '')
        f.hovered.push(el)
      }
    }
  }

  function freezeStart(options) {
    if (state.freeze && state.freeze.active) return freezeGet()
    const f = state.freeze = { active: true, styleEl: null, hovered: [], handlers: [], at: Date.now() }
    try { f.styleEl = cloneHoverRules() } catch (_) { /* no rules */ }
    const point = options && options.x !== undefined ? { x: Number(options.x), y: Number(options.y) } : state.lastPointer
    if (point) markHoverChain(point.x, point.y, f)
    const stop = (event) => { event.stopImmediatePropagation() }
    for (const type of ['mouseout', 'mouseleave', 'pointerout', 'pointerleave', 'focusout']) {
      document.addEventListener(type, stop, true)
      f.handlers.push([type, stop])
    }
    const keyStop = (event) => { if (event.key === 'Escape') event.stopImmediatePropagation() }
    document.addEventListener('keydown', keyStop, true)
    f.handlers.push(['keydown', keyStop])
    return freezeGet()
  }

  function freezeGet() {
    const f = state.freeze
    return { active: Boolean(f && f.active), forced: f ? f.hovered.length : 0, hasHoverStyles: Boolean(f && f.styleEl) }
  }

  function freezeStop() {
    const f = state.freeze
    if (!f || !f.active) return { active: false }
    for (const [type, fn] of f.handlers) { try { document.removeEventListener(type, fn, true) } catch (_) { /* best effort */ } }
    for (const el of f.hovered) { try { el.removeAttribute('data-dbb-hover') } catch (_) { /* detached */ } }
    if (f.styleEl) { try { f.styleEl.remove() } catch (_) { /* detached */ } }
    state.freeze = null
    return { active: false }
  }

  /* ---------------- user flow recording ---------------- */

  function flowTarget(event) {
    const path = event.composedPath ? event.composedPath() : null
    const el = path && path.length ? path[0] : event.target
    return el && el.nodeType === 1 ? el : (el && el.parentElement) || null
  }

  function flowMask(el) {
    try {
      const type = (el.getAttribute && (el.getAttribute('type') || '') || '').toLowerCase()
      const auto = (el.getAttribute && (el.getAttribute('autocomplete') || '') || '').toLowerCase()
      if (type === 'password' || auto === 'current-password' || auto === 'new-password' || /cc-number|cc-csc/.test(auto) || metaOf(el).card) {
        const len = (el.value || '').length
        return len ? `••••(${len})` : ''
      }
      if (type === 'checkbox' || type === 'radio') return el.checked ? 'checked' : 'unchecked'
      if (el.isContentEditable && el.localName !== 'input' && el.localName !== 'textarea') return clip(String(el.innerText || ''), 2000)
      return clip(String(el.value == null ? '' : el.value), 2000)
    } catch (_) { return '' }
  }

  /** A field the user types text into: its input is kept as one step with the final text. */
  function flowTextual(el) {
    if (!el || el.nodeType !== 1) return false
    if (el.localName === 'textarea') return true
    if (el.localName !== 'input') return Boolean(el.isContentEditable)
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color', 'hidden'].includes((el.getAttribute('type') || 'text').toLowerCase())
  }

  /**
   * Record the user's clicks, typing, choices and keys in this document. Each step carries the
   * locator of its element at that moment (as for the agent's trace) and goes out at once, so a
   * click that leaves the page is not lost; recordGet returns them too, with the same doc and seq.
   */
  function recordStart() {
    if (state.flow && state.flow.active) return recordGet()
    const f = state.flow = { active: true, doc: Math.random().toString(36).slice(2, 12), steps: [], handlers: [], startAt: Date.now(), startUrl: location.href, lastUrl: location.href, pending: null, values: new WeakMap() }
    const push = (step) => {
      if (f.steps.length >= 500) return
      const at = Date.now()
      const entry = { seq: f.steps.length, at, t: at - f.startAt, ...step }
      f.steps.push(entry)
      report('flow', { doc: f.doc, step: entry })
    }
    const describeEl = (el) => {
      if (!el) return {}
      const role = roleOf(el)
      const out = { selector: selectorOf(el), tag: el.localName, role, name: clip(nameOf(el, role) || clip(textOf(el, 60), 60), 100) }
      const expanded = el.getAttribute && el.getAttribute('aria-expanded')
      if (expanded != null) out.expanded = expanded
      try { const c = componentOf(el); if (c) out.component = c.name } catch (_) { /* none */ }
      const located = locate(el).locator
      if (located) out.locator = located
      return out
    }
    const inputStep = (el) => {
      const value = flowMask(el)
      f.values.set(el, value)
      const step = { type: 'input', ...describeEl(el), value }
      if (el.localName === 'input' && /^(checkbox|radio)$/i.test(el.getAttribute('type') || '')) step.checked = Boolean(el.checked)
      if (el.localName === 'select' && el.multiple) step.values = [...el.selectedOptions].map(option => clip(option.value, 200)).slice(0, 50)
      return step
    }
    const flushInput = () => {
      const el = f.pending
      f.pending = null
      if (el && f.values.get(el) !== flowMask(el)) push(inputStep(el))
    }
    const add = (step) => {
      flushInput()
      if (location.href !== f.lastUrl) { push({ type: 'navigate', url: location.href }); f.lastUrl = location.href }
      push(step)
    }
    f.flush = flushInput
    const onClick = (event) => {
      if (!event.isTrusted) return
      // the click Enter makes on a form's default button (or on a focused button): the key step repeats it
      if (event.detail === 0 && Date.now() - (f.enterAt || 0) < 500) return
      const el = flowTarget(event)
      add({ type: 'click', ...describeEl(el), x: Math.round(event.clientX), y: Math.round(event.clientY) })
    }
    const onInput = (event) => {
      if (!event.isTrusted) return
      const el = flowTarget(event)
      if (!flowTextual(el)) return
      if (f.pending && f.pending !== el) flushInput()
      f.pending = el
    }
    const onChange = (event) => {
      if (!event.isTrusted) return
      const el = flowTarget(event)
      if (!el) return
      if (f.pending === el) { flushInput(); return }
      if (flowTextual(el) && f.values.get(el) === flowMask(el)) return
      add(inputStep(el))
    }
    const onSubmit = (event) => { if (!event.isTrusted) return; const el = flowTarget(event); add({ type: 'submit', ...describeEl(el) }) }
    const onKey = (event) => {
      if (!event.isTrusted) return
      if (!['Enter', 'Escape', 'Tab'].includes(event.key) && !event.ctrlKey && !event.metaKey) return
      if (event.key === 'Enter') f.enterAt = Date.now()
      const el = deepActiveElement()
      add({ type: 'key', key: `${event.ctrlKey ? 'Ctrl+' : ''}${event.metaKey ? 'Meta+' : ''}${event.altKey ? 'Alt+' : ''}${event.shiftKey ? 'Shift+' : ''}${event.key}`, ...(el ? describeEl(el) : {}) })
    }
    const onLeave = () => { flushInput() }
    document.addEventListener('click', onClick, true)
    document.addEventListener('input', onInput, true)
    document.addEventListener('change', onChange, true)
    document.addEventListener('submit', onSubmit, true)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('pagehide', onLeave, true)
    f.handlers.push(['click', onClick], ['input', onInput], ['change', onChange], ['submit', onSubmit], ['keydown', onKey])
    f.windowHandlers = [['pagehide', onLeave]]
    return recordGet()
  }

  /** The steps so far; flush also ends the text the user is typing (when the recording stops). */
  function recordGet(options) {
    const f = state.flow
    if (!f) return { active: false, steps: [], count: 0 }
    if (f.active && f.flush && options && options.flush === true) f.flush()
    return { active: f.active, doc: f.doc, startUrl: f.startUrl, url: location.href, durationMs: Date.now() - f.startAt, steps: f.steps.map(step => ({ ...step })), count: f.steps.length }
  }

  function recordStop() {
    const f = state.flow
    if (!f) return { active: false, steps: [], count: 0 }
    const result = recordGet({ flush: true })
    for (const [type, fn] of f.handlers) { try { document.removeEventListener(type, fn, true) } catch (_) { /* best effort */ } }
    for (const [type, fn] of f.windowHandlers || []) { try { window.removeEventListener(type, fn, true) } catch (_) { /* best effort */ } }
    result.active = false
    state.flow = null
    return result
  }

  /* ---------------- keyboard lock ----------------
   * While the agent holds the tab, the panel's overlay blocks the mouse, but keyboard goes straight
   * to the webview once it has the DSH window's focus (the agent's click or the page's autofocus put
   * it there). So the block lives here, in the page: capture-phase listeners swallow key and input
   * events unless the agent has "armed" a short window right before sending its own keystrokes. A
   * swallowed key was meant for DSH: the panel is asked to give the focus back; the key itself is not
   * passed on, as the page could forge it. */

  const LOCK_EVENTS = ['keydown', 'keypress', 'keyup', 'beforeinput', 'paste', 'cut', 'drop', 'contextmenu']
  const MODIFIER_KEY = /^(Shift|Control|Alt|AltGraph|Meta|CapsLock|NumLock|ScrollLock|Fn|FnLock|Hyper|Super|OS)$/

  function lockKeys(options) {
    const l = state.lock
    const on = Boolean(options && options.on)
    if (on === l.on) return { on: l.on }
    l.on = on
    if (state.design.active) {
      if (on) finishInlineEdit(state.design)
      applyDesignTool(state.design)
    }
    if (on) {
      const block = (event) => {
        if (!l.on || l.armed) return
        try { event.preventDefault() } catch (_) { /* some events are not cancelable */ }
        try { event.stopImmediatePropagation() } catch (_) { /* best effort */ }
        if (event.type === 'keydown' && event.isTrusted && !MODIFIER_KEY.test(event.key) && Date.now() - l.reportedAt > 300) {
          l.reportedAt = Date.now()
          report('key', { action: 'blocked' })
        }
      }
      for (const type of LOCK_EVENTS) {
        window.addEventListener(type, block, true)
        l.handlers.push([type, block])
      }
    } else {
      for (const [type, fn] of l.handlers) { try { window.removeEventListener(type, fn, true) } catch (_) { /* best effort */ } }
      l.handlers = []
      l.armed = false
      clearTimeout(l.armTimer)
    }
    return { on: l.on }
  }

  /** Open (or close) the window in which the agent's own keystrokes pass the lock. */
  function armKeys(options) {
    const l = state.lock
    l.armed = Boolean(options && options.on)
    clearTimeout(l.armTimer)
    if (l.armed) l.armTimer = setTimeout(() => { l.armed = false }, 15_000)
    return { armed: l.armed, on: l.on }
  }

  /* ---------------- highlight ---------------- */

  function clearHighlight() {
    if (state.highlight) {
      cancelAnimationFrame(state.highlight.frame)
      clearTimeout(state.highlight.timer)
      state.highlight.host.remove()
      state.highlight = null
    }
  }

  function highlight(options) {
    clearHighlight()
    if (!options.ref && !options.selector) return { cleared: true }
    const el = resolve(options)
    scrollIntoViewIfNeeded(el)
    const host = document.createElement('div')
    host.setAttribute('data-dsh-better-browser', 'highlight')
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647'
    const shadow = ownShadow(host)
    const color = /^#[0-9a-f]{3,8}$|^[a-z]+$/i.test(String(options.color || '')) ? options.color : '#3b82f6'
    shadow.innerHTML = `<style>.box{position:fixed;border:2px solid ${color};background:${color}22;border-radius:4px;box-shadow:0 0 0 4px ${color}33;transition:all .08s}.label{position:fixed;background:${color};color:#fff;font:600 12px/1.4 system-ui,sans-serif;padding:2px 6px;border-radius:4px;white-space:nowrap;max-width:60vw;overflow:hidden;text-overflow:ellipsis}</style><div class="box"></div><div class="label"></div>`
    const box = shadow.querySelector('.box')
    const label = shadow.querySelector('.label')
    label.textContent = options.label || describe(el)
    document.documentElement.appendChild(host)
    const follow = () => {
      if (!el.isConnected) { clearHighlight(); return }
      const b = boxOf(el)
      box.style.left = `${b.x - 3}px`
      box.style.top = `${b.y - 3}px`
      box.style.width = `${b.width + 2}px`
      box.style.height = `${b.height + 2}px`
      label.style.left = `${Math.max(2, b.x - 3)}px`
      label.style.top = `${b.y > 26 ? b.y - 26 : b.y + b.height + 6}px`
      if (state.highlight) state.highlight.frame = requestAnimationFrame(follow)
    }
    state.highlight = { host, frame: 0, timer: 0 }
    follow()
    const duration = Number(options.durationMs)
    if (duration > 0) state.highlight.timer = setTimeout(clearHighlight, duration)
    return { description: describe(el) }
  }

  /* ---------------- storage ---------------- */

  async function clearStorage() {
    const cleared = []
    try { localStorage.clear(); cleared.push('localStorage') } catch (_) { /* blocked */ }
    try { sessionStorage.clear(); cleared.push('sessionStorage') } catch (_) { /* blocked */ }
    try {
      const names = document.cookie.split(';').map(part => part.split('=')[0].trim()).filter(Boolean)
      const host = location.hostname
      const domains = ['', host, `.${host}`, `.${host.split('.').slice(-2).join('.')}`]
      for (const name of names) {
        for (const domain of domains) {
          document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domain ? `; domain=${domain}` : ''}`
        }
      }
      if (names.length) cleared.push(`${names.length} cookie(s)`)
    } catch (_) { /* blocked */ }
    try {
      if (indexedDB && typeof indexedDB.databases === 'function') {
        const dbs = await indexedDB.databases()
        await Promise.all(dbs.map(db => new Promise((resolveDb) => { const request = indexedDB.deleteDatabase(db.name); request.onsuccess = request.onerror = request.onblocked = () => resolveDb() })))
        if (dbs.length) cleared.push('IndexedDB')
      }
    } catch (_) { /* blocked */ }
    try {
      if (window.caches) {
        const keys = await caches.keys()
        await Promise.all(keys.map(key => caches.delete(key)))
        if (keys.length) cleared.push('Cache Storage')
      }
    } catch (_) { /* blocked */ }
    try {
      if (navigator.serviceWorker) {
        const registrations = await navigator.serviceWorker.getRegistrations()
        await Promise.all(registrations.map(registration => registration.unregister()))
        if (registrations.length) cleared.push('service workers')
      }
    } catch (_) { /* blocked */ }
    return { origin: location.origin, cleared, note: 'HttpOnly cookies cannot be removed from the page; use action "reset" for a fresh session' }
  }

  const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,200}$/
  const STORAGE_AREAS = ['cookies', 'localStorage', 'sessionStorage']

  function readCookies() {
    let raw
    try { raw = document.cookie } catch (_) { throw coded('STORAGE_BLOCKED', 'this page has no cookies (its origin is opaque)') }
    const out = []
    for (const part of String(raw || '').split(';')) {
      const at = part.indexOf('=')
      const name = (at < 0 ? part : part.slice(0, at)).trim()
      if (name) out.push({ name, value: at < 0 ? '' : part.slice(at + 1).trim() })
    }
    return out
  }

  function storageArea(area) {
    try {
      const store = area === 'localStorage' ? window.localStorage : window.sessionStorage
      if (!store) throw new Error('missing')
      return store
    } catch (_) {
      throw coded('STORAGE_BLOCKED', `${area} is not available on this page`)
    }
  }

  function readArea(area) {
    if (area === 'cookies') return readCookies()
    const store = storageArea(area)
    const out = []
    for (let index = 0; index < store.length && out.length < 2000; index += 1) {
      const name = store.key(index)
      if (name !== null) out.push({ name, value: store.getItem(name) ?? '' })
    }
    return out
  }

  /** List, read, write or delete cookies readable by JavaScript, localStorage and sessionStorage. */
  function storage(options) {
    if (options.origin && location.origin !== options.origin) throw coded('PAGE_CHANGED', `the page moved to ${location.origin} before the storage call ran; check the tab and try again`)
    const action = options.action
    const area = options.area
    if (area !== undefined && !STORAGE_AREAS.includes(area)) throw coded('INVALID_ARGS', `unknown storage area ${area}`)
    if (action === 'list') {
      const areas = {}
      for (const name of area ? [area] : STORAGE_AREAS) {
        try {
          const items = readArea(name)
          areas[name] = { count: items.length, items: items.slice(0, 200).map(item => ({ name: clip(item.name, 200), size: item.value.length })) }
        } catch (error) {
          areas[name] = { error: String(error && error.message ? error.message : error) }
        }
      }
      return { origin: location.origin, areas }
    }
    if (!area) throw coded('INVALID_ARGS', `${action} needs area (cookies, localStorage or sessionStorage)`)
    const name = options.name === undefined ? undefined : String(options.name)
    if (action === 'get') {
      const items = readArea(area).filter(item => name === undefined || item.name === name)
      let budget = 60_000
      return {
        origin: location.origin,
        area,
        total: items.length,
        items: items.slice(0, 200).map((item) => {
          const value = clip(item.value, Math.max(200, Math.min(20_000, budget)))
          budget -= value.length
          return { name: clip(item.name, 200), value, size: item.value.length }
        }),
      }
    }
    if (!name) throw coded('INVALID_ARGS', `${action} needs name`)
    const wanted = String(options.value ?? '')
    if (area === 'cookies') {
      if (!COOKIE_NAME.test(name)) throw coded('INVALID_ARGS', 'a cookie name may contain only letters, digits and !#$%&\'*+-.^_`|~')
      const cookie = options.cookie && typeof options.cookie === 'object' ? options.cookie : {}
      const parts = [`path=${typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path.replace(/[;\s]/g, '') : '/'}`]
      if (typeof cookie.domain === 'string' && cookie.domain) parts.push(`domain=${cookie.domain.replace(/[;\s]/g, '')}`)
      if (action === 'delete') {
        document.cookie = `${name}=; max-age=0; ${parts.join('; ')}`
      } else {
        if (/[;\s",\\\u0000-\u001f\u007f]/.test(wanted)) throw coded('INVALID_ARGS', 'a cookie value cannot contain spaces, quotes, commas, semicolons or backslashes; encode it first (for example with encodeURIComponent)')
        if (Number.isFinite(cookie.maxAgeSeconds)) parts.push(`max-age=${Math.round(cookie.maxAgeSeconds)}`)
        if (cookie.sameSite) parts.push(`samesite=${cookie.sameSite}`)
        if (cookie.secure === true || cookie.sameSite === 'none') parts.push('secure')
        document.cookie = `${name}=${wanted}; ${parts.join('; ')}`
      }
      const now = readCookies().find(item => item.name === name)
      const ok = action === 'delete' ? !now : Boolean(now && now.value === wanted)
      const note = ok ? undefined : action === 'delete'
        ? 'the cookie is still there: it may belong to another path or domain (pass cookie.path or cookie.domain), or a cookie with this name is HttpOnly'
        : 'the browser did not keep the cookie: Secure and SameSite=None cookies need https, the domain must match the page, and an HttpOnly cookie with this name cannot be replaced from the page'
      return { origin: location.origin, area, name, action, ok, ...(note ? { note } : {}) }
    }
    const store = storageArea(area)
    try {
      if (action === 'delete') store.removeItem(name)
      else store.setItem(name, wanted)
    } catch (error) {
      throw coded('STORAGE_BLOCKED', `could not change ${area}: ${error && error.message ? error.message : error}`)
    }
    const now = store.getItem(name)
    return { origin: location.origin, area, name, action, ok: action === 'delete' ? now === null : now === wanted }
  }

  /** The page's part of a sign-in to save: cookies readable by JavaScript and localStorage. */
  function stateCollect() {
    let cookies = []
    let values = []
    try { cookies = readCookies() } catch (_) { cookies = [] }
    try { values = readArea('localStorage') } catch (_) { values = [] }
    return { origin: location.origin, host: location.hostname, secure: location.protocol === 'https:', cookies, localStorage: values }
  }

  /** Put a saved sign-in into this page: its localStorage values and the cookies its host may set. */
  function stateApply(options) {
    if (options.origin && location.origin !== options.origin) throw coded('PAGE_CHANGED', `the page moved to ${location.origin} before the sign-in was put in; load it again`)
    const failed = []
    let stored = 0
    const values = Array.isArray(options.localStorage) ? options.localStorage : []
    if (values.length) {
      const store = storageArea('localStorage')
      for (const item of values) {
        try {
          store.setItem(String(item.name), String(item.value))
          stored += 1
        } catch (_) {
          failed.push(clip(String(item.name), 200))
        }
      }
    }
    let cookies = 0
    for (const cookie of Array.isArray(options.cookies) ? options.cookies : []) {
      const name = String(cookie.name)
      const value = String(cookie.value)
      const path = typeof cookie.path === 'string' && cookie.path ? cookie.path : '/'
      if (!COOKIE_NAME.test(name) || /[;\s",\\\u0000-\u001f\u007f]/.test(value) || !path.startsWith('/') || /[;\s]/.test(path)) {
        failed.push(clip(name, 200))
        continue
      }
      const parts = [`path=${path}`]
      const domain = String(cookie.domain || '')
      if (domain.startsWith('.')) parts.push(`domain=${domain.slice(1)}`)
      if (Number(cookie.expires) > 0) parts.push(`expires=${new Date(Number(cookie.expires) * 1000).toUTCString()}`)
      const sameSite = String(cookie.sameSite || 'Lax').toLowerCase()
      if (sameSite === 'strict' || sameSite === 'lax' || sameSite === 'none') parts.push(`samesite=${sameSite}`)
      if (cookie.secure === true || sameSite === 'none') parts.push('secure')
      document.cookie = `${name}=${value}; ${parts.join('; ')}`
      // a cookie of another path is set but not visible here
      const visible = location.pathname === path || location.pathname.startsWith(path.endsWith('/') ? path : `${path}/`)
      if (!visible || readCookies().some(item => item.name === name && item.value === value)) cookies += 1
      else failed.push(clip(name, 200))
    }
    return { origin: location.origin, stored, cookies, failed: failed.slice(0, 50) }
  }

  /* ---------------- downloads ---------------- */

  /** The most one downloadChunk call returns. */
  const DOWNLOAD_CHUNK = 3 * 1024 * 1024
  /** A slow server still gives a piece this often, so the transfer shows it is alive. */
  const DOWNLOAD_PIECE_MS = 2000

  /** Remember blob: URLs and download links the page uses; DSH cancels the browser's own downloads. */
  function installDownloads() {
    try {
      const create = URL.createObjectURL
      URL.createObjectURL = function createObjectURL(object) {
        const url = create.apply(this, arguments)
        try {
          if (object instanceof Blob) {
            state.objectUrls.set(url, object)
            if (state.objectUrls.size > 20) state.objectUrls.delete(state.objectUrls.keys().next().value)
          }
        } catch (_) { /* best effort */ }
        return url
      }
    } catch (_) { /* frozen */ }
    const remember = (anchor, kind) => {
      try {
        state.downloadIntents.push({ url: anchor.href, name: anchor.getAttribute('download') || '', kind, at: Date.now() })
        if (state.downloadIntents.length > 10) state.downloadIntents.shift()
      } catch (_) { /* best effort */ }
    }
    const offersFile = anchor => anchor.hasAttribute('download') || /^(blob|data):/i.test(anchor.href)
    try {
      window.addEventListener('click', (event) => {
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
        const anchor = path.find(node => node && node.localName === 'a' && node.href)
        if (!anchor) return
        if (offersFile(anchor)) { remember(anchor, 'download link'); return }
        let target
        try { target = new URL(anchor.href) } catch (_) { return }
        if (target.origin !== location.origin || (target.pathname === location.pathname && target.search === location.search)) return
        // A plain link that leaves the page alive was most likely a file the server sent as an attachment.
        setTimeout(() => { if (!event.defaultPrevented) remember(anchor, 'link') }, 0)
      }, true)
    } catch (_) { /* best effort */ }
    try {
      const click = HTMLAnchorElement.prototype.click
      HTMLAnchorElement.prototype.click = function () {
        try { if (!this.isConnected && this.href && offersFile(this)) remember(this, 'download link') } catch (_) { /* best effort */ }
        return click.apply(this, arguments)
      }
    } catch (_) { /* frozen */ }
  }

  function dispositionName(header) {
    const value = String(header || '')
    const star = /filename\*\s*=\s*(?:utf-8)?''([^;]+)/i.exec(value)
    if (star) {
      try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')) } catch (_) { /* malformed */ }
    }
    const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(value)
    return plain ? (plain[1] ?? plain[2] ?? '').trim() : ''
  }

  function fileNameOf(url) {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
      return decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '')
    } catch (_) {
      return ''
    }
  }

  async function fetchFile(url, maxBytes) {
    const href = absolute(url)
    let parsed
    try { parsed = new URL(href) } catch (_) { throw coded('INVALID_ARGS', `not a URL: ${clip(url, 200)}`) }
    if (parsed.protocol === 'blob:' && state.objectUrls.has(href)) {
      const blob = state.objectUrls.get(href)
      return { blob, url: href, name: '', mime: blob.type }
    }
    if (!['http:', 'https:', 'blob:', 'data:'].includes(parsed.protocol)) throw coded('INVALID_ARGS', `cannot download ${parsed.protocol} addresses`)
    if (!nativeFetch) throw coded('DOWNLOAD_FAILED', 'this page has no fetch')
    let response
    try {
      response = await nativeFetch(href, { credentials: 'same-origin', redirect: 'follow' })
    } catch (error) {
      const foreign = (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== location.origin
      throw coded('DOWNLOAD_FAILED', foreign
        ? `${parsed.host} does not let this page read its files (CORS); open that address in the tab first, then download it from there`
        : parsed.protocol === 'blob:'
          ? 'the page already released this file (its blob: address was revoked); click the download again, then retry'
          : `could not fetch the file: ${error && error.message ? error.message : error}`)
    }
    if (!response.ok) throw coded('DOWNLOAD_FAILED', `the server answered ${response.status} for ${clip(href, 200)}`)
    const declared = Number(response.headers.get('content-length') || 0)
    if (declared > maxBytes) throw coded('TOO_LARGE', `the file has ${declared} bytes, over the limit of ${maxBytes} (setting maxDownloadBytes)`)
    return { response, url: response.url || href, name: dispositionName(response.headers.get('content-disposition')), mime: response.headers.get('content-type') || '' }
  }

  async function downloadSource(options, maxBytes) {
    if (options.url) return { ...(await fetchFile(options.url, maxBytes)), source: 'url' }
    if (options.ref || options.selector) {
      const el = resolve(options)
      if (el.localName === 'canvas') {
        const blob = await new Promise((resolveBlob, reject) => {
          try {
            el.toBlob(made => (made ? resolveBlob(made) : reject(coded('DOWNLOAD_FAILED', 'the canvas is empty'))), 'image/png')
          } catch (error) {
            reject(coded('DOWNLOAD_FAILED', `the canvas cannot be exported (it shows images from other sites): ${error && error.message ? error.message : error}`))
          }
        })
        return { blob, url: location.href, name: 'canvas.png', mime: 'image/png', source: 'canvas' }
      }
      const link = el.closest('a[href]')
      const media = el.localName === 'video' || el.localName === 'audio' ? el.currentSrc || (el.querySelector('source[src]') || {}).src : ''
      const href = link ? link.href : el.currentSrc || media || el.src || el.getAttribute('href') || ''
      if (!href) throw coded('INVALID_ARGS', `${describe(el)} has no file address (it is not a link, image or media element); click it and call browser_download without ref`)
      const got = await fetchFile(href, maxBytes)
      return { ...got, name: got.name || (link && link.getAttribute('download')) || '', source: link ? 'link' : el.localName }
    }
    const intent = state.downloadIntents[state.downloadIntents.length - 1]
    if (!intent) throw coded('NOTHING_TO_DOWNLOAD', 'nothing on this page has tried to download a file yet; click the download link or button first, or pass ref, selector or url')
    const got = await fetchFile(intent.url, maxBytes)
    return { ...got, name: got.name || intent.name, source: intent.kind }
  }

  /**
   * Find the file and keep it ready: a Blob as it is, a server's answer as its unread stream. The
   * size is exact for a Blob; for a stream it is what Content-Length says, or null.
   */
  async function downloadPrepare(options) {
    const maxBytes = Math.max(1, Number(options.maxBytes) || 32 * 1024 * 1024)
    const got = await downloadSource(options, maxBytes)
    let entry
    if (got.blob) {
      if (got.blob.size > maxBytes) throw coded('TOO_LARGE', `the file has ${got.blob.size} bytes, over the limit of ${maxBytes} (setting maxDownloadBytes)`)
      entry = { blob: got.blob, size: got.blob.size, offset: 0, maxBytes }
    } else {
      const header = String(got.response.headers.get('content-length') || '').trim()
      const declared = /^\d+$/.test(header) ? Number(header) : null
      entry = { reader: got.response.body ? got.response.body.getReader() : null, pending: null, done: false, size: Number.isSafeInteger(declared) ? declared : null, offset: 0, maxBytes }
    }
    const id = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    state.downloads.set(id, entry)
    while (state.downloads.size > 2) downloadDrop({ id: state.downloads.keys().next().value })
    const mime = String(got.mime || (got.blob && got.blob.type) || 'application/octet-stream').split(';')[0].trim().toLowerCase()
    return { id, size: entry.size, exact: Boolean(got.blob), mime, name: clip(got.name || fileNameOf(got.url), 200), url: clip(got.url, 2000), source: got.source }
  }

  /** Up to DOWNLOAD_CHUNK bytes of a stream, fewer when the server is slow; the bytes are read once, in order. */
  async function streamPiece(entry) {
    const out = new Uint8Array(DOWNLOAD_CHUNK)
    const started = Date.now()
    let filled = 0
    while (filled < out.length && !entry.done) {
      let piece = entry.pending
      entry.pending = null
      if (!piece) {
        if (filled > 0 && Date.now() - started > DOWNLOAD_PIECE_MS) break
        let next
        try {
          next = entry.reader ? await entry.reader.read() : { done: true }
        } catch (error) {
          throw coded('DOWNLOAD_FAILED', `the connection broke during the download: ${error && error.message ? error.message : error}`)
        }
        if (next.done) {
          entry.done = true
          break
        }
        piece = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value)
      }
      const take = Math.min(piece.length, out.length - filled)
      out.set(piece.subarray(0, take), filled)
      filled += take
      if (take < piece.length) entry.pending = piece.subarray(take)
    }
    return out.subarray(0, filled)
  }

  async function downloadChunk(options) {
    const id = String(options.id)
    const entry = state.downloads.get(id)
    if (!entry) throw coded('DOWNLOAD_FAILED', 'the prepared file is gone (the page reloaded); download it again')
    if (Number(options.offset) !== entry.offset) throw coded('DOWNLOAD_FAILED', `the download was read out of order (at ${options.offset}, but ${entry.offset} bytes were given); download it again`)
    const bytes = entry.blob
      ? new Uint8Array(await entry.blob.slice(entry.offset, entry.offset + DOWNLOAD_CHUNK).arrayBuffer())
      : await streamPiece(entry)
    entry.offset += bytes.length
    if (entry.offset > entry.maxBytes) {
      downloadDrop({ id })
      throw coded('TOO_LARGE', `the file is larger than the limit of ${entry.maxBytes} bytes (setting maxDownloadBytes)`)
    }
    const done = entry.blob ? entry.offset >= entry.size || bytes.length === 0 : entry.done && !entry.pending
    return { base64: base64Of(bytes), bytes: bytes.length, done }
  }

  function downloadDrop(options) {
    const id = String(options.id)
    const entry = state.downloads.get(id)
    state.downloads.delete(id)
    if (entry && entry.reader) {
      try { entry.reader.cancel().catch(() => {}) } catch (_) { /* already released */ }
    }
    return true
  }

  /* ---------------- evaluate support ---------------- */

  function takeElement(options) {
    const el = resolve(options)
    state.lastElement = el
    return true
  }

  function serialize(value, maxChars) {
    const seen = new WeakSet()
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : value instanceof Element ? 'element' : typeof value
    let json
    try {
      json = JSON.stringify(value, (key, item) => {
        if (item === undefined) return null
        if (typeof item === 'bigint') return `${item}n`
        if (typeof item === 'function') return `ƒ ${item.name || 'anonymous'}`
        if (typeof item === 'symbol') return item.toString()
        if (item instanceof Element) return `<${describe(item)}>`
        if (item instanceof Node) return `#${item.nodeName}`
        if (item instanceof Window) return '[Window]'
        if (item instanceof Error) return { name: item.name, message: item.message }
        if (item instanceof Map) return Object.fromEntries([...item.entries()].slice(0, 200))
        if (item instanceof Set) return [...item].slice(0, 200)
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[Circular]'
          seen.add(item)
        }
        return item
      }, 2)
    } catch (error) {
      json = JSON.stringify(String(error && error.message ? error.message : error))
    }
    if (json === undefined) json = 'undefined'
    const limit = Math.max(1000, Number(maxChars) || 30000)
    return { type, json: json.length > limit ? `${json.slice(0, limit)}… (${json.length - limit} more characters)` : json, truncated: json.length > limit, url: location.href, title: document.title }
  }

  /* ---------------- install ---------------- */

  const methods = {
    info: pageInfo,
    snapshot,
    find,
    bbox,
    prepare,
    pointInfo,
    frameBox,
    inspect,
    pick,
    hit,
    region,
    selection,
    content,
    setText,
    selectOptions,
    fillField,
    syntheticClick,
    syntheticKey,
    focusTarget,
    focusIn,
    active,
    clearField,
    readValue,
    scroll,
    dragInfo,
    html5Drag,
    scrollTo: scrollToPoint,
    hideFixed,
    probeArm,
    probeRead,
    blobSeed,
    blobChunk,
    blobDrop,
    attachFiles,
    dialog,
    network,
    typedSecrets,
    netConfig,
    mockSet,
    sockets,
    socketPush,
    socketClose,
    popupState,
    popupMessage,
    openerState,
    openerMessage,
    traceSet,
    geoSet,
    permSet,
    visualStart,
    visualMasks,
    visualEnd,
    audit,
    auditTargets,
    locateAll,
    performance: performanceReport,
    designStart,
    designStop,
    designSetTool,
    designSelect,
    designText,
    designStyle,
    designHide,
    designAnnotate,
    designNoteText,
    designUndo,
    designClear,
    designGet,
    designPrepareCapture,
    freezeStart,
    freezeStop,
    freezeGet,
    recordStart,
    recordStop,
    recordGet,
    lockKeys,
    armKeys,
    check,
    expect,
    highlight,
    clearStorage,
    storage,
    stateCollect,
    stateApply,
    downloadPrepare,
    downloadChunk,
    downloadDrop,
    takeElement,
    serialize,
  }

  const toError = error => ({ code: error && typeof error.code === 'string' ? error.code : 'PAGE_ERROR', message: String(error && error.message ? error.message : error) })

  const api = {
    version: VERSION,
    call(method, args) {
      const fn = methods[method]
      if (typeof fn !== 'function') return { __error: { code: 'UNSUPPORTED', message: `unknown page method ${method}` } }
      try {
        const value = fn(args || {})
        if (value && typeof value.then === 'function') return value.then(result => ({ value: result }), error => ({ __error: toError(error) }))
        return { value }
      } catch (error) {
        return { __error: toError(error) }
      }
    },
    takeLastElement() {
      const el = state.lastElement
      state.lastElement = null
      return el
    },
    serialize,
  }

  installDialogs(window)
  if (OPTIONS && Array.isArray(OPTIONS.mocks)) mockSet({ rules: OPTIONS.mocks })
  installNetwork(earlyNetwork)
  installSockets()
  installShadowMemory()
  if (!(OPTIONS && OPTIONS.popups === false)) installPopups()
  if (OPTIONS && OPTIONS.opener) installOpener(OPTIONS.opener)
  installDownloads()
  installPerf()
  installProbe()
  installShortcuts()
  if (OPTIONS && OPTIONS.touch) installTouch()
  if (OPTIONS && OPTIONS.geo) geoSet({ geo: OPTIONS.geo })
  if (OPTIONS && OPTIONS.permissions) permSet(OPTIONS.permissions)
  // Position calls the patch's early script held go out now, through the emulated position if set.
  try {
    if (window.__dshEarlyGeo) window.__dshEarlyGeo.release()
  } catch (_) { /* the page keeps waiting until the early script lets go by itself */ }
  try { window.addEventListener('pointermove', (event) => { state.lastPointer = { x: event.clientX, y: event.clientY } }, true) } catch (_) { /* best effort */ }
  try {
    Object.defineProperty(window, KEY, { value: api, configurable: true, enumerable: false, writable: false })
  } catch (_) {
    window[KEY] = api
  }
  report('ready', { url: location.href })
  return { installed: true }
}
