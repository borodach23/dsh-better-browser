  /* Notes share the canvas coordinate system. Only committed plain text belongs
   * to the annotation model; DOM nodes and an unfinished draft stay in the overlay. */
  const NOTE_LIMIT = 500
  const NOTE_STYLES = `
    .pins {
      position:fixed; inset:0; pointer-events:none; direction:ltr; color-scheme:light;
      text-transform:none; text-shadow:none; white-space:normal; word-spacing:normal;
    }
    .pins * { box-sizing:border-box; margin:0; font:13px/18px system-ui,sans-serif; letter-spacing:normal; }
    .pins button { border:0; cursor:pointer; }
    .pins button:focus-visible { outline:3px solid #7793ff; outline-offset:2px; }
    .pins:not([inert]) :is(button, textarea) { pointer-events:auto; }
    .pin {
      position:fixed; transform:translate(-50%,-50%); min-width:24px; height:24px; padding:0 5px;
      border:2px solid white !important; border-radius:14px; color:white; background:#d82c43;
      font:700 12px/20px system-ui,sans-serif; box-shadow:0 2px 6px #10182745;
    }
    .note-card {
      position:fixed; width:max-content; color:#192236; background:#fff;
      border-radius:10px; box-shadow:0 0 0 1px #11254b29,0 4px 16px #0d193730;
    }
    .note-text {
      display:block; color:inherit; background:transparent; text-align:start;
      white-space:pre-wrap; overflow-wrap:anywhere; overflow:auto; max-height:var(--room);
      padding:7px 11px; width:100%; border-radius:inherit;
    }
    .note-text[hidden] { display:none; }
    .note-card:has(.note-editor) { z-index:2; width:238px; box-shadow:0 0 0 2px #5673ed,0 6px 24px #0d19373d; }
    .note-editor { display:flex; flex-direction:column; gap:6px; padding:8px; max-height:var(--room); overflow:auto; }
    .note-editor textarea {
      resize:none; outline:none; border:0; width:100%; min-height:24px;
      padding:2px 3px; color:inherit; background:transparent; text-align:start;
    }
    .note-editor textarea::placeholder { color:#65728b; }
    .note-actions { display:flex; align-items:center; justify-content:flex-end; gap:5px; flex-wrap:wrap; }
    .note-actions button { padding:4px 9px; border-radius:6px; color:#46546b; background:#edf1f8; font-weight:600; font-size:12px; }
    .note-actions button:last-child { color:white; background:#3554c7; }
    .note-actions button:hover { filter:brightness(.94); }
    .note-card.compact .note-editor { padding:6px; }
    .note-card.compact .note-actions { justify-content:space-between; gap:2px; }
    .note-card.compact .note-actions button { padding-inline:4px; font-size:11px; }
  `

  /** Use the side with more room or stack vertically in a narrow dock. Position
   * from the nearest corner so text can wrap without measuring each label. */
  function placeNote(d, { note, pin, card }) {
    const { width, height } = d.noteBounds
    const clampTo = (value, min, max) => Math.max(min, Math.min(value, max))
    const x = clampTo(note.point.x, 14, width - 14)
    const y = clampTo(note.point.y, 14, height - 14)
    pin.style.left = `${x}px`
    pin.style.top = `${y}px`
    const edge = 8
    const gap = 18
    const top = clampTo(d.noteInset || 0, edge, height - 90)
    const right = x <= width / 2
    const sideRoom = (right ? width - x : x) - gap - edge
    const above = y - top - gap
    const below = height - edge - y - gap
    // In a short dock, a compact side card leaves both the pin and the stacked
    // toolbars accessible, even when there isn't room above or below the pin.
    const beside = sideRoom >= 178 || (Math.max(above, below) < 90 && sideRoom >= 116)
    const maxWidth = Math.min(238, beside ? sideRoom : width - 2 * edge)
    const down = below >= above
    const inset = beside
      ? down ? clampTo(y - 14, top, height - 100) : clampTo(height - y - 14, edge, height - top - 92)
      : down ? y + gap : height - y + gap
    const room = height - inset - (down ? edge : top)
    const start = beside ? x + gap : clampTo(x, edge + maxWidth / 2, width - maxWidth / 2 - edge)
    card.classList.toggle('compact', maxWidth < 160)
    card.style.transform = beside ? '' : 'translateX(-50%)'
    card.style.left = beside && !right ? 'auto' : `${start}px`
    card.style.right = beside && !right ? `${width - x + gap}px` : 'auto'
    card.style.top = down ? `${inset}px` : 'auto'
    card.style.bottom = down ? 'auto' : `${inset}px`
    card.style.maxWidth = `${Math.max(1, maxWidth)}px`
    card.style.setProperty('--room', `${clampTo(room, 1, 160)}px`)
  }

  function sizeNoteLayer(d) {
    d.noteBounds = { width: d.pins.clientWidth || innerWidth, height: d.pins.clientHeight || innerHeight }
    for (const view of d.noteViews.values()) placeNote(d, view)
  }

  function designLayout({ noteInset }) {
    const d = requireDesign()
    if (Number.isFinite(noteInset) && noteInset !== d.noteInset) {
      d.noteInset = noteInset
      for (const view of d.noteViews.values()) placeNote(d, view)
    }
    return { ok: true }
  }

  function noteButton(label, fn) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.addEventListener('click', fn)
    return button
  }

  function appendPin(d, note) {
    const edit = () => startNoteEditor(d, note, false)
    const pin = noteButton(String(d.noteViews.size + 1), edit)
    pin.className = 'pin'
    pin.setAttribute('aria-label', `${d.noteLabels?.edit || 'Edit note'} ${pin.textContent}`)
    const card = document.createElement('div')
    card.className = 'note-card'
    const label = noteButton('', edit)
    label.className = 'note-text'
    label.dir = 'auto'
    card.append(label)
    const view = { note, pin, card, label }
    d.noteViews.set(note, view)
    setNoteText(d, note, note.text)
    placeNote(d, view)
    d.pins.append(pin, card)
  }

  function removePin(d, note) {
    const view = d.noteViews.get(note)
    if (!view) return
    view.pin.remove()
    view.card.remove()
    d.noteViews.delete(note)
  }

  function setNoteText(d, note, text) {
    note.text = clip(String(text ?? ''), NOTE_LIMIT)
    const view = d.noteViews.get(note)
    if (!view) return
    view.label.textContent = note.text
    view.label.title = note.text
    view.label.hidden = !note.text
  }

  function startNoteEditor(d, note, fresh) {
    if (state.lock.on || d.tool !== 'note' || d.noteEditor?.note === note) return
    finishNote(d)
    if (fresh) appendPin(d, note)
    const { card, label } = d.noteViews.get(note)
    const labels = d.noteLabels || {}
    const editor = document.createElement('div')
    editor.className = 'note-editor'
    const input = document.createElement('textarea')
    input.rows = 2
    input.dir = 'auto'
    input.maxLength = NOTE_LIMIT
    input.placeholder = labels.prompt || 'Write a note…'
    input.setAttribute('aria-label', input.placeholder)
    input.title = labels.keys || ''
    input.value = note.text
    const actions = document.createElement('div')
    actions.className = 'note-actions'
    actions.append(noteButton(labels.cancel || 'Cancel', () => finishNote(d, false)),
      noteButton(labels.save || 'Done', () => finishNote(d)))
    // Keep focus inside the editor until the clicked action decides the outcome.
    actions.addEventListener('pointerdown', event => event.preventDefault())
    editor.addEventListener('focusout', event => {
      if (!editor.contains(event.relatedTarget) && d.noteEditor?.editor === editor) finishNote(d)
    })
    editor.addEventListener('keydown', event => {
      event.stopPropagation()
      if (event.isComposing) return
      if (event.key === 'Escape' || (event.key === 'Enter' && event.target === input && !event.shiftKey)) {
        event.preventDefault()
        finishNote(d, event.key !== 'Escape')
      }
    })
    editor.append(input, actions)
    d.noteEditor = { note, fresh, editor, input }
    label.hidden = true
    card.append(editor)
    input.focus({ preventScroll: true })
    input.setSelectionRange(input.value.length, input.value.length)
  }

  function finishNote(d, commit = true) {
    const draft = d.noteEditor
    if (!draft) return
    d.noteEditor = null
    const { note, fresh, input, editor } = draft
    const text = commit ? input.value.trim() : ''
    editor.remove()
    if (fresh) {
      if (!text) { removePin(d, note); return }
      setNoteText(d, note, text)
      saveAnnotation(d, note)
    } else {
      const before = note.text
      if (text && text !== before) d.history.push(() => setNoteText(d, note, before))
      setNoteText(d, note, text || before)
    }
  }
