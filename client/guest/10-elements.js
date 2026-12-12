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
