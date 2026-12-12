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
