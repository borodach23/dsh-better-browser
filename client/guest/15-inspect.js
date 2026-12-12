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
