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
