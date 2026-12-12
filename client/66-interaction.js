const INTERACTION_COMMANDS = {
  async click(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const prepared = isFrameRef(target.ref)
        ? await prepareFrameRef(tab, c, target.ref, c.args.force === true)
        : await tab.call('prepare', { ...target, force: c.args.force === true, locate: locating(c) })
      const meta = prepared.meta || {}
      if (meta.tag === 'input' && meta.type === 'file') throw fail('USE_FILE_UPLOAD', `${prepared.description} is a file input; use browser_file_upload instead of clicking it`)
      if (prepared.obscuredBy && !c.args.force) throw fail('OBSCURED', `${prepared.description} is covered by ${prepared.obscuredBy}; close that overlay, scroll, or pass force:true`)
      if (meta.disabled && !c.args.force) throw fail('DISABLED', `${prepared.description} is disabled`)
      const approval = approvalFor(c, tab, 'click', [meta])
      if (approval) return approval
      const startedAt = Date.now()
      const before = handlesOf(c.session)
      const beforeUrl = tab.state.url
      const method = await clickAt(tab, prepared, c.args, c, cursorLabel('click', prepared, c.args))
      await tab.settle(c.signal)
      return withLocator(await actionResult(tab, c, { description: prepared.description, method, beforeUrl, before, startedAt, fields: frameField(prepared) }), prepared.locator)
    })
  },

  async clickXY(c) {
    return await onTab(c, async (tab) => {
      const x = Number(c.args.x)
      const y = Number(c.args.y)
      const info = await tab.call('pointInfo', { x, y })
      if (x > info.viewport.width || y > info.viewport.height) throw fail('OUT_OF_VIEW', `(${x}, ${y}) is outside the ${info.viewport.width}x${info.viewport.height} viewport`)
      const approval = approvalFor(c, tab, 'click', [info.meta])
      if (approval) return approval
      const startedAt = Date.now()
      const before = handlesOf(c.session)
      const beforeUrl = tab.state.url
      const method = await clickAt(tab, info, c.args, c, cursorLabel('click', info, c.args))
      await tab.settle(c.signal)
      return await actionResult(tab, c, { description: info.description, method, beforeUrl, before, startedAt, fields: frameField(info) })
    })
  },

  async hover(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const prepared = isFrameRef(target.ref)
        ? await prepareFrameRef(tab, c, target.ref, true)
        : await tab.call('prepare', { ...target, force: true, locate: locating(c) })
      if (prepared.entry && !tab.canFrameInput()) throw frameUnreachable(prepared.description, prepared.foreignFrame)
      const presented = tab.isPresented()
      if (presented) await tab.pointTo(prepared, { kind: 'hover', label: cursorLabel('hover', prepared, c.args), signal: c.signal })
      let method
      if (tab.canFrameInput()) {
        await tab.frameMove(prepared.x, prepared.y)
        method = 'devtools'
      } else if (presented) {
        await tab.nativeMove(prepared.x, prepared.y, tab.inputScale(prepared.viewport.width))
        method = 'native'
      } else {
        await tab.call('syntheticClick', { x: prepared.x, y: prepared.y, hoverOnly: true })
        method = 'synthetic'
      }
      await sleep(150, c.signal)
      return withLocator({ ...pageOf(tab), description: prepared.description, method }, prepared.locator)
    })
  },

  async type(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const inFrame = isFrameRef(target.ref)
      const prepared = inFrame
        ? await prepareFrameRef(tab, c, target.ref, true)
        : await tab.call('prepare', { ...target, force: true, locate: locating(c) })
      const frame = prepared.foreignFrame
      const meta = frame ? { ...prepared.meta, foreignFrame: frame } : prepared.meta || {}
      if ((inFrame || !frame) && !meta.editable) throw fail('NOT_EDITABLE', `${prepared.description} is not an editable field; take a snapshot to find the input`)
      const approval = approvalFor(c, tab, 'type', [meta])
      if (approval) return approval
      const startedAt = Date.now()
      const beforeUrl = tab.state.url
      const text = String(c.args.text ?? '')
      await tab.pointTo(prepared, { kind: 'type', label: cursorLabel('type', prepared, c.args), signal: c.signal })
      const typed = inFrame
        ? await typeIntoFrameRef(tab, prepared, text, c.args.append === true, c.args.slowly === true, c)
        : frame
          ? await typeIntoFrame(tab, target, prepared, text, c.args.append === true, c.args.slowly === true, c)
          : await typeInto(tab, target, text, c.args.append === true, c.args.slowly === true, c)
      let submitted = false
      if (c.args.submit) {
        tab.markCursor({ key: 'Enter' })
        if (frame) {
          await tab.frameKey('Enter', [], { borrow: true })
        } else {
          await tab.call('focusTarget', target)
          await pressKeyOn(tab, 'Enter', [], c)
        }
        submitted = true
        await tab.settle(c.signal)
      }
      return withLocator(await actionResult(tab, c, {
        description: prepared.description,
        method: typed.method,
        beforeUrl,
        startedAt,
        fields: { length: text.length, submitted, ...(typed.verified === undefined ? {} : { verified: typed.verified }), ...frameField(prepared) },
      }), inFrame && prepared.locator ? { ...prepared.locator, secret: true } : prepared.locator)
    })
  },

  async fillForm(c) {
    return await onTab(c, async (tab) => {
      const fields = Array.isArray(c.args.fields) ? c.args.fields : []
      const prepared = []
      for (const field of fields) {
        try {
          prepared.push(await tab.call('prepare', { ...targetArgs(field), force: true, allowHidden: true, scroll: false, locate: locating(c) }))
        } catch (error) {
          prepared.push({ error })
        }
      }
      const approval = approvalFor(c, tab, 'fill', prepared.filter(item => !item.error).map(item => item.meta))
      if (approval) return approval
      const results = []
      for (let index = 0; index < fields.length; index += 1) {
        const field = fields[index]
        const label = field.name || field.ref || field.selector
        if (prepared[index].error) {
          results.push({ description: label, ok: false, error: errorMessage(prepared[index].error) })
          continue
        }
        try {
          if (wantsCursor(tab)) {
            const spot = await tab.call('prepare', { ...targetArgs(field), force: true, allowHidden: true }).catch(() => undefined)
            if (spot && spot.visible !== false) await tab.pointTo(spot, { kind: 'type', label: cursorLabel('fill', spot, field), signal: c.signal })
          }
          const value = await tab.call('fillField', { ...targetArgs(field), type: field.type, value: field.value })
          results.push({ description: value.description || prepared[index].description, ok: value.ok !== false, ...(value.ok === false ? { error: 'the value did not stick; check the field with browser_snapshot' } : {}) })
        } catch (error) {
          results.push({ description: prepared[index].description || label, ok: false, error: errorMessage(error) })
        }
      }
      return withLocator({ ...pageOf(tab), fields: results }, locating(c) ? prepared.map(item => item.locator || null) : undefined)
    })
  },

  async select(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const prepared = await tab.call('prepare', { ...target, force: true, locate: locating(c) })
      const approval = approvalFor(c, tab, 'select', [prepared.meta])
      if (approval) return approval
      if (await tab.pointTo(prepared, { kind: 'click', label: cursorLabel('select', prepared, c.args), signal: c.signal })) tab.pulseCursor()
      const value = await tab.call('selectOptions', { ...target, values: c.args.values })
      return withLocator({ ...value, tabId: tab.handle }, prepared.locator)
    })
  },

  async press(c) {
    return await onTab(c, async (tab) => {
      const { key, modifiers } = parseKey(c.args.key)
      const target = targetArgs(c.args)
      const focus = target.ref || target.selector ? await tab.call('focusTarget', { ...target, locate: locating(c) }) : await tab.call('active', {})
      if (focus.meta) {
        const activation = key === 'Enter' || key === ' '
        const approval = approvalFor(c, tab, 'press', [activation ? focus.meta : { ...focus.meta, name: '', text: '', submitLabel: '' }])
        if (approval) return approval
      }
      const startedAt = Date.now()
      const before = handlesOf(c.session)
      const beforeUrl = tab.state.url
      const keyName = clip(String(c.args.key || key), 40)
      if (focus.box) await tab.pointTo({ x: focus.box.x + focus.box.width / 2, y: focus.box.y + focus.box.height / 2, box: focus.box, viewport: focus.viewport }, { kind: 'key', key: keyName, signal: c.signal })
      else tab.markCursor({ key: keyName, label: '', box: undefined })
      const method = await pressKeyOn(tab, key, modifiers, c, focus)
      await tab.settle(c.signal)
      return withLocator(await actionResult(tab, c, { description: focus.description, method, beforeUrl, before, startedAt, fields: frameField(focus) }), focus.locator)
    })
  },

  async scroll(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const hasTarget = Boolean(target.ref || target.selector)
      const wheel = c.args.wheel === true && c.args.to === undefined
      let spot = { center: true }
      let viewport
      if (hasTarget) {
        const found = await tab.call('bbox', target).catch(() => undefined)
        if (found && found.visible && found.inViewport) {
          spot = { x: found.box.x + found.box.width / 2, y: found.box.y + found.box.height / 2, box: found.box, viewport: found.viewport }
          viewport = found.viewport
        }
      }
      if (wantsCursor(tab)) {
        const direction = c.args.to === 'top' ? 'up' : c.args.to === 'bottom' ? 'down' : c.args.direction || (hasTarget ? '' : 'down')
        await tab.pointTo(spot, { kind: 'scroll', label: t('cursor.scroll'), direction, signal: c.signal })
      }
      if (wheel) {
        if (!viewport) {
          const metrics = await tab.call('scroll', { deltaX: 0, deltaY: 0 })
          viewport = { width: metrics.viewportWidth, height: metrics.viewportHeight }
        }
        const x = spot.center ? Math.round((viewport.width || 0) / 2) : spot.x
        const y = spot.center ? Math.round((viewport.height || 0) / 2) : spot.y
        const hasDelta = c.args.deltaX !== undefined || c.args.deltaY !== undefined
        let dx = Number(c.args.deltaX) || 0
        let dy = Number(c.args.deltaY) || 0
        if (!hasDelta) {
          const horizontal = c.args.direction === 'left' || c.args.direction === 'right'
          const amount = Number(c.args.amount) || Math.round((horizontal ? viewport.width : viewport.height) * 0.8)
          dx = c.args.direction === 'left' ? -amount : c.args.direction === 'right' ? amount : 0
          dy = c.args.direction === 'up' ? -amount : c.args.direction === 'down' || !c.args.direction ? amount : 0
        }
        await tab.wheelAt(x, y, dx, dy, tab.safeInputScale(viewport.width), c.args.modifiers)
        await new Promise(resolve => setTimeout(resolve, 60))
        const after = await tab.call('scroll', { deltaX: 0, deltaY: 0 })
        return { ...after, wheel: true, tabId: tab.handle }
      }
      const value = await tab.call('scroll', { ...target, direction: c.args.direction, amount: c.args.amount, to: c.args.to, deltaX: c.args.deltaX, deltaY: c.args.deltaY })
      const locators = hasTarget ? await locatorsOf(tab, c, [target]) : undefined
      return withLocator({ ...value, tabId: tab.handle }, locators && locators[0])
    })
  },

  async swipe(c) {
    return await onTab(c, async (tab) => {
      const target = targetArgs(c.args)
      const hasTarget = Boolean(target.ref || target.selector)
      let viewport
      let start
      if (hasTarget) {
        const found = await tab.call('bbox', target).catch(() => undefined)
        if (found && found.visible && found.inViewport) {
          start = { x: found.box.x + found.box.width / 2, y: found.box.y + found.box.height / 2 }
          viewport = found.viewport
        }
      }
      if (!viewport) {
        const metrics = await tab.call('scroll', { deltaX: 0, deltaY: 0 })
        viewport = { width: metrics.viewportWidth, height: metrics.viewportHeight }
      }
      if (c.args.startX !== undefined || c.args.startY !== undefined) start = { x: Number(c.args.startX) || 0, y: Number(c.args.startY) || 0 }
      if (!start) start = { x: Math.round(viewport.width / 2), y: Math.round(viewport.height / 2) }
      let end
      if (c.args.endX !== undefined || c.args.endY !== undefined) {
        end = { x: Number(c.args.endX === undefined ? start.x : c.args.endX), y: Number(c.args.endY === undefined ? start.y : c.args.endY) }
      } else {
        // direction is the finger's travel: "up" moves the finger toward the top (content follows).
        const direction = c.args.direction || 'up'
        const horizontal = direction === 'left' || direction === 'right'
        const distance = Number(c.args.distance) || Math.round((horizontal ? viewport.width : viewport.height) * 0.6)
        const dx = direction === 'left' ? -distance : direction === 'right' ? distance : 0
        const dy = direction === 'up' ? -distance : direction === 'down' ? distance : 0
        end = { x: start.x + dx, y: start.y + dy }
      }
      const clampX = value => Math.max(0, Math.min((viewport.width || 1) - 1, Math.round(value)))
      const clampY = value => Math.max(0, Math.min((viewport.height || 1) - 1, Math.round(value)))
      const steps = Math.max(2, Math.min(Number(c.args.steps) || 12, 60))
      const points = []
      for (let index = 0; index <= steps; index += 1) {
        const fraction = index / steps
        points.push({ x: clampX(start.x + (end.x - start.x) * fraction), y: clampY(start.y + (end.y - start.y) * fraction) })
      }
      if (wantsCursor(tab)) await tab.pointTo({ x: points[0].x, y: points[0].y, viewport }, { kind: 'drag', label: t('cursor.swipe'), signal: c.signal })
      const stepMs = c.args.duration ? Math.round(Number(c.args.duration) / steps) : 16
      await tab.swipe(points, tab.safeInputScale(viewport.width), { modifiers: c.args.modifiers, stepMs })
      await sleep(60, c.signal)
      const after = await tab.call('scroll', { deltaX: 0, deltaY: 0 })
      return { ...safePageOf(tab, c.policy), from: points[0], to: points[points.length - 1], scrollX: after.scrollX, scrollY: after.scrollY, tabId: tab.handle }
    })
  },

  async drag(c) {
    const action = c.args.action === 'press' || c.args.action === 'move' || c.args.action === 'release' || c.args.action === 'cancel' ? c.args.action : 'drag'
    if (action !== 'drag') return await stagedDrag(c, action)
    return await onTab(c, async (tab) => {
      const args = {
        startRef: c.args.startRef, startSelector: c.args.startSelector,
        endRef: c.args.endRef, endSelector: c.args.endSelector,
        ...(c.args.endX === undefined ? {} : { endX: c.args.endX }),
        ...(c.args.endY === undefined ? {} : { endY: c.args.endY }),
      }
      const toCoords = c.args.endX !== undefined && c.args.endY !== undefined && !c.args.endRef && !c.args.endSelector
      const info = await tab.call('dragInfo', { ...args, locate: locating(c) })
      const approval = approvalFor(c, tab, 'drag', [info.sourceMeta])
      if (approval) return approval
      const patched = tab.canFrameInput()
      // the patch's own drag is real input that also carries HTML5 drags; method "html5" keeps the page-side one
      const real = tab.canPatchDrag() && c.args.method !== 'html5'
      const presented = tab.isPresented() || await tab.reveal(c.signal)
      let method = c.args.method === 'mouse' || c.args.method === 'html5' ? c.args.method : info.draggable ? 'html5' : 'mouse'
      // A bare point has no element, so HTML5 drag-and-drop cannot target it; mouse input is required.
      if (toCoords) method = 'mouse'
      else if (method === 'mouse' && !patched && !presented) method = 'html5'
      const label = cursorLabel('drag', { meta: info.sourceMeta, description: info.fromDescription }, c.args)
      const from = { ...info.from, viewport: info.viewport }
      const to = { ...info.to, viewport: info.viewport }
      const shown = presented ? await tab.pointTo(from, { kind: 'drag', label, signal: c.signal }) : false
      const glide = shown ? Math.max(0, Number(settings().cursorAnimationMs) || 0) : 0
      if (real) {
        const gliding = shown ? tab.pointTo(to, { kind: 'drag', label, pressed: true, duration: glide, signal: c.signal }) : undefined
        const done = await tab.patchDrag(info.from, info.to, 10)
        if (gliding) await gliding
        method = done.html5 ? 'html5' : 'mouse'
      } else if (method === 'mouse' && patched) {
        // DevTools drag reaches frames and runs while DSH is unfocused or minimized.
        const gliding = shown ? tab.pointTo(to, { kind: 'drag', label, pressed: true, duration: glide, signal: c.signal }) : undefined
        await tab.frameDrag(info.from, info.to, 10)
        if (gliding) await gliding
      } else if (method === 'mouse') {
        const scale = tab.inputScale(info.viewport.width)
        const px = value => Math.round(value * scale)
        const steps = 10
        const stepMs = Math.max(16, Math.round(glide / steps))
        await tab.agentSend({ type: 'mouseMove', x: px(info.from.x), y: px(info.from.y) })
        await tab.agentSend({ type: 'mouseDown', x: px(info.from.x), y: px(info.from.y), button: 'left', clickCount: 1 })
        const gliding = shown ? tab.pointTo(to, { kind: 'drag', label, pressed: true, duration: stepMs * steps, signal: c.signal }) : undefined
        for (let step = 1; step <= steps; step += 1) {
          const x = info.from.x + ((info.to.x - info.from.x) * step) / steps
          const y = info.from.y + ((info.to.y - info.from.y) * step) / steps
          await tab.agentSend({ type: 'mouseMove', x: px(x), y: px(y), modifiers: ['leftButtonDown'] })
          await sleep(stepMs, c.signal)
        }
        if (gliding) await gliding
        await tab.agentSend({ type: 'mouseUp', x: px(info.to.x), y: px(info.to.y), button: 'left', clickCount: 1 })
      } else {
        if (shown) await tab.pointTo(to, { kind: 'drag', label, pressed: true, duration: glide, signal: c.signal })
        await tab.call('html5Drag', args)
      }
      tab.markCursor({ pressed: false })
      await tab.settle(c.signal)
      return withLocator({ ...pageOf(tab), from: info.fromDescription, to: info.toDescription, method }, info.fromLocator ? { from: info.fromLocator, to: info.toLocator || null } : undefined)
    })
  },

  async upload(c) {
    return await onTab(c, async (tab) => {
      const files = Array.isArray(c.args.files) ? c.args.files : []
      const total = files.reduce((sum, file) => sum + Math.max(0, Number(file.size) || 0), 0)
      if (total > TAB_FILE_MEMORY && !keepsFilesOnDisk(tab)) {
        throw fail('TOO_LARGE', `the files have ${(total / 1024 ** 3).toFixed(1)} GB together, but a browser tab of DSH keeps attached files in its memory, about 2 GB in all; attach fewer or smaller files at a time`)
      }
      const token = String(c.args.token || '')
      const progress = transferProgress(tab, total)
      const staged = []
      let moved = 0
      try {
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index]
          const size = Math.max(0, Number(file.size) || 0)
          const id = randomId().slice(0, 16)
          await tab.call('blobSeed', { id })
          staged.push({ id, name: file.name, mime: file.mime, size })
          for (let offset = 0; offset < size;) {
            if (c.signal && c.signal.aborted) throw fail('CANCELLED', 'the upload was cancelled')
            const bytes = await fetchUploadPiece(token, index, offset, Math.min(UPLOAD_RANGE, size - offset), c.signal)
            if (bytes.length === 0) throw fail('UPLOAD_FAILED', `${file.name} became shorter while it was being uploaded`)
            for (let at = 0; at < bytes.length; at += UPLOAD_PIECE) {
              await tab.call('blobChunk', { id, chunk: base64FromBytes(bytes.subarray(at, at + UPLOAD_PIECE)) }, { timeoutMs: 30_000 })
            }
            offset += bytes.length
            moved += bytes.length
            progress(moved)
          }
        }
        const { locator, ...value } = await tab.call('attachFiles', { ...targetArgs(c.args), files: staged, locate: locating(c) }, { timeoutMs: 30_000 })
        return withLocator({ ...pageOf(tab), ...value }, locator)
      } catch (error) {
        for (const file of staged) tab.call('blobDrop', { id: file.id }, { timeoutMs: 5000 }).catch(noop)
        throw error
      }
    })
  },

  async dialog(c) {
    return await onTab(c, async (tab) => {
      const value = await tab.call('dialog', { mode: c.args.mode, accept: c.args.accept === true, promptText: c.args.promptText })
      tab.store.patch({ dialogsAlways: value.policy && value.policy.mode === 'always' && value.policy.accept === true })
      return { ...value, tabId: tab.handle }
    })
  },

  async evaluate(c) {
    return await onTab(c, async (tab) => {
      const source = String(c.args.source || '')
      const approval = scriptApproval(c, tab, 'run JavaScript in the browser page', source)
      if (approval) return approval
      const origin = scriptOrigin(tab)
      const target = targetArgs(c.args)
      const hasTarget = Boolean(target.ref || target.selector)
      await tab.ensureRuntime()
      if (hasTarget) await tab.call('takeElement', target)
      const maxChars = Math.max(1000, Number(c.args.maxChars) || 30_000)
      const code = `(async () => {
  const api = window.__dshBetterBrowser
  if (${JSON.stringify(origin)} !== '' && location.origin !== ${JSON.stringify(origin)}) return { ok: false, changed: true, message: 'the page moved to ' + location.origin + ' before the script ran; check the tab and retry' }
  const target = ${hasTarget ? 'api.takeLastElement()' : 'undefined'}
  try {
    const fn = (${evalWrapper(source)})
    const value = typeof fn === 'function' ? await fn(target) : await fn
    return { ok: true, result: api.serialize(value, ${maxChars}) }
  } catch (error) {
    return { ok: false, message: String(error && error.stack ? error.stack : error).slice(0, 4000) }
  }
})()`
      let outcome
      try {
        outcome = await tab.exec(code, commandBudget(c), 'the script')
      } catch (error) {
        if (error && error.code === 'PAGE_BUSY') throw error
        throw fail('EVAL_ERROR', `the script could not run: ${errorMessage(error)}`)
      }
      if (outcome && outcome.changed) throw fail('PAGE_CHANGED', outcome.message)
      if (!outcome || outcome.ok !== true) throw fail('EVAL_ERROR', outcome && outcome.message ? outcome.message : 'the script failed')
      return { ...pageOf(tab), ...outcome.result }
    })
  },
}
