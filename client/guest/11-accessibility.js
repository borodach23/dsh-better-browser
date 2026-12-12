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
