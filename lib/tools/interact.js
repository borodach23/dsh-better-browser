/** Interaction tools: click, type, forms, keys, scrolling, drag and drop, uploads, dialogs, JavaScript. */
import { open, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { fail } from '../errors.js'
import { insideRoots, isSensitivePath, truncate } from '../policy.js'
import { arr, bool, int, num, obj, oneOf, str } from '../schema.js'
import { boundedJson, pageLine, sizeText, socketMessages, socketState, untrusted } from '../render.js'
import { transferTimeoutMs } from '../transfers.js'
import { P, requireTarget, sessionCandidates, targetOf } from './kit.js'

const KEY_PATTERN = /^(?:(?:Control|Ctrl|Shift|Alt|Option|Meta|Cmd|Command|CommandOrControl)\+)*(?:[^+\s]{1,24}|\+)$/i

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

/** Kinds of requests a browser_mock rule with types answers in the browser (the DSH patch's fetch channel). */
const MOCK_TYPES = ['document', 'script', 'stylesheet', 'image', 'font', 'media', 'manifest', 'other']
const MOCK_TEXT_TYPES = { document: 'text/html;charset=UTF-8', script: 'text/javascript;charset=UTF-8', stylesheet: 'text/css;charset=UTF-8', manifest: 'application/manifest+json' }

/** The Content-Type of a mocked answer that names none; a binary one is left to the browser to sniff. */
export function defaultMockType(body, types, binary) {
  if (binary) return undefined
  const text = types === undefined ? undefined : types.map(type => MOCK_TEXT_TYPES[type]).find(Boolean)
  if (text) return text
  if (types !== undefined && /^\s*<svg[\s>]/i.test(body)) return 'image/svg+xml'
  try {
    JSON.parse(body)
    return 'application/json'
  } catch {
    return 'text/plain;charset=UTF-8'
  }
}

const METHOD_NOTES = {
  'synthetic': 'dispatched as DOM events because the tab is not on screen or DSH is in the background; some sites ignore such events',
  'synthetic-retry': 'real input did not reach the page, so it was repeated as DOM events; some sites ignore such events',
  'native-unverified': 'sent as real input into a frame from another site, where delivery cannot be confirmed; check the result before repeating, and if nothing changed, ask the user to do it',
}

/** Describe what an action did, including navigation and new tabs. */
function actionNote(value) {
  const notes = []
  if (value?.navigated) notes.push(`the page navigated to ${truncate(value.url ?? '', 300)}`)
  if (value?.openedTab) notes.push(`a new tab ${value.openedTab} opened`)
  if (value?.dialog) notes.push(`a page dialog was auto-${value.dialog.accepted ? 'accepted' : 'dismissed'}: "${truncate(value.dialog.message ?? '', 120)}"`)
  if (Object.hasOwn(METHOD_NOTES, value?.method ?? '')) notes.push(METHOD_NOTES[value.method])
  else if (value?.method === 'devtools' && typeof value.foreignFrame === 'string') notes.push(`sent into the frame from ${truncate(value.foreignFrame, 100)}, which cannot confirm delivery; check the effect before repeating`)
  return notes.length === 0 ? '' : ` (${notes.join('; ')})`
}

/** @param {ReturnType<typeof import('./kit.js').createKit>} kit */
export function interactTools(kit) {
  const { config, core, gate } = kit
  const inputPolicy = config.confirmActions === 'risky' ? 'Risky activations may require approval.'
    : config.confirmActions === 'always' ? 'Guarded input requires approval.' : 'No action prompt.'
  const fieldPolicy = `confirmActions: ${config.confirmActions}; passwordFields: ${config.passwordFields}. Leave sign-in and sensitive input to the user.`
  const scriptPrompt = config.allowEvaluate === 'ask'
  const socketPolicy = config.mode === 'read' ? 'Read mode blocks send and close.'
    : config.allowEvaluate === 'never' ? 'Sending is off (allowEvaluate: never).'
      : scriptPrompt ? 'Sending on a real socket asks for approval outside evaluateHosts; mocked sockets do not.'
        : 'Sending does not ask (allowEvaluate: always).'

  /** Validate local files for upload; returns what they are, not their bytes. */
  async function checkUploads(exec, paths) {
    const workspace = await kit.workspace(exec)
    const anyFolder = config.uploadRoots.includes('*')
    const roots = []
    for (const root of [workspace, ...config.uploadRoots.filter(root => root !== '*')]) {
      try {
        roots.push(await realpath(resolve(workspace, root)))
      } catch {
        // A missing extra root grants nothing.
      }
    }
    const files = []
    let total = 0
    for (const raw of paths) {
      if (typeof raw !== 'string' || raw.trim() === '') throw fail('INVALID_ARGS', 'every path must be a non-empty string')
      const absolute = isAbsolute(raw) ? raw : resolve(workspace, raw)
      let real
      try {
        real = await realpath(absolute)
      } catch {
        throw fail('FILE_NOT_FOUND', `${raw} does not exist`)
      }
      if (isSensitivePath(absolute) || isSensitivePath(real)) {
        throw fail('POLICY_DENIED', `${raw} looks like a credential or secret file and is never uploaded`)
      }
      if (!anyFolder && !insideRoots(real, roots)) {
        throw fail('POLICY_DENIED', `${raw} is outside the chat workspace and uploadRoots; copy it into the workspace or add its folder to uploadRoots`)
      }
      const info = await stat(real)
      if (!info.isFile()) throw fail('INVALID_ARGS', `${raw} is not a regular file`)
      total += info.size
      if (total > config.maxUploadBytes) throw fail('TOO_LARGE', `the files exceed maxUploadBytes (${config.maxUploadBytes} bytes)`)
      files.push({ path: real, name: basename(real), size: info.size, mime: MIME[extname(real).toLowerCase()] ?? 'application/octet-stream', dev: info.dev, ino: info.ino })
    }
    return { files, total }
  }

  /** Open the checked files; one replaced or changed since the check is refused. */
  async function openUploads(files) {
    const handles = []
    try {
      for (const file of files) {
        const handle = await open(file.path, 'r')
        handles.push(handle)
        const info = await handle.stat()
        if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino || info.size !== file.size) {
          throw fail('UPLOAD_FAILED', `${file.name} changed while it was being checked; try again`)
        }
      }
      return handles
    } catch (error) {
      await Promise.all(handles.map(handle => handle.close().catch(() => {})))
      throw error
    }
  }

  return [
    {
      suffix: 'click',
      description: `Click or tap a ref or selector. Scrolls to the target and checks for obstructions by default. Supports frame refs. ${inputPolicy} Hand CAPTCHA and sign-in to the user.`,
      parameters: obj({
        tabId: P.tabId,
        ref: P.ref,
        selector: P.selector,
        element: P.element,
        button: oneOf(['left', 'right', 'middle'], 'Mouse button; default left.'),
        doubleClick: bool('Double click.'),
        modifiers: arr(oneOf(['Alt', 'Control', 'Meta', 'Shift'], 'Modifier key'), 'Keys held during the click.', { maxItems: 4 }),
        offsetX: num('Click this many CSS pixels right of the element center (negative for left); for canvases and oversized targets.'),
        offsetY: num('Click this many CSS pixels below the element center (negative for above).'),
        holdDurationMs: int('Hold the button down this long before releasing (a long-press), in ms.', { minimum: 0, maximum: 10_000 }),
        touch: bool('Send one tap instead of a mouse click; ignores button, doubleClick and holdDurationMs. Requires the DSH frame input patch.'),
        force: bool('Skips obstruction and disabled checks. Leave off; never use to override a restriction.'),
        screenshotAfter: P.screenshotAfter,
      }),
      async execute(args, exec) {
        requireTarget(args)
        return await kit.afterShot(exec, args, await kit.run(exec, 'click', {
          ...targetOf(args),
          button: args.button ?? 'left',
          clickCount: args.doubleClick ? 2 : 1,
          modifiers: args.modifiers ?? [],
          force: args.force === true,
          touch: args.touch === true,
          ...(args.offsetX === undefined ? {} : { offsetX: args.offsetX }),
          ...(args.offsetY === undefined ? {} : { offsetY: args.offsetY }),
          ...(args.holdDurationMs === undefined ? {} : { holdDurationMs: args.holdDurationMs }),
        }, { guard: true }))
      },
      render: (_args, value) => kit.withShot(`Clicked ${value.description ?? 'the element'}${actionNote(value)}. Now: ${pageLine(value)}`, value),
    },
    {
      suffix: 'mouse_click_xy',
      description: `Click a viewport point in CSS pixels for targets such as canvas controls. Account for screenshot scale and crop. ${inputPolicy} Never use coordinates for CAPTCHA or sign-in.`,
      parameters: obj({
        tabId: P.tabId,
        x: num('X in viewport CSS pixels.', { minimum: 0 }),
        y: num('Y in viewport CSS pixels.', { minimum: 0 }),
        element: P.element,
        button: oneOf(['left', 'right', 'middle'], 'Mouse button; default left.'),
        doubleClick: bool('Double click.'),
        screenshotAfter: P.screenshotAfter,
      }, ['x', 'y']),
      async execute(args, exec) {
        return await kit.afterShot(exec, args, await kit.run(exec, 'clickXY', {
          tabId: args.tabId,
          x: args.x,
          y: args.y,
          element: args.element,
          button: args.button ?? 'left',
          clickCount: args.doubleClick ? 2 : 1,
        }, { guard: true }))
      },
      render: (args, value) => kit.withShot(`Clicked at (${Math.round(args.x)}, ${Math.round(args.y)}) on ${value.description ?? 'the page'}${actionNote(value)}. Now: ${pageLine(value)}`, value),
    },
    {
      suffix: 'hover',
      description: 'Hover over a ref or selector to reveal menus or tooltips. Supports frame refs.',
      parameters: obj({ tabId: P.tabId, ref: P.ref, selector: P.selector, element: P.element, screenshotAfter: P.screenshotAfter }),
      async execute(args, exec) {
        requireTarget(args)
        return await kit.afterShot(exec, args, await kit.run(exec, 'hover', targetOf(args)))
      },
      render: (_args, value) => kit.withShot(`Hovering ${value.description ?? 'the element'}.`, value),
    },
    {
      suffix: 'type',
      description: `Replace text in an editable ref or selector, including a frame field ref. A frame container targets its focused field. ${fieldPolicy}`,
      parameters: obj({
        tabId: P.tabId,
        ref: P.ref,
        selector: P.selector,
        element: P.element,
        text: str('Non-sensitive text to enter.', { maxLength: 100_000 }),
        append: bool('Keep the existing value and append to it.'),
        submit: bool('Press Enter after typing.'),
        slowly: bool('Type character by character, e.g. for autocomplete.'),
        screenshotAfter: P.screenshotAfter,
      }, ['text']),
      timeoutMs: 120_000,
      async execute(args, exec) {
        requireTarget(args, 'the field')
        const timeoutMs = args.slowly ? Math.min(110_000, 10_000 + args.text.length * 80) : undefined
        return await kit.afterShot(exec, args, await kit.run(exec, 'type', {
          ...targetOf(args),
          text: args.text,
          append: args.append === true,
          submit: args.submit === true,
          slowly: args.slowly === true,
        }, { guard: true, ...(timeoutMs === undefined ? {} : { timeoutMs }) }))
      },
      render: (_args, value) => kit.withShot(`Entered ${value.length ?? 0} character(s) into ${value.description ?? 'the field'}${value.submitted ? ' and pressed Enter' : ''}${actionNote(value)}.${value.verified === false ? ' The field did not change as expected; verify the page state.' : ''}`, value),
    },
    {
      suffix: 'fill_form',
      description: `Fill fields in order and check each result for partial failures. Each field needs ref or selector and a string value. ${fieldPolicy}`,
      parameters: obj({
        tabId: P.tabId,
        fields: arr(obj({
          ref: P.ref,
          selector: P.selector,
          name: str('Human-readable field name.'),
          type: oneOf(['textbox', 'checkbox', 'radio', 'combobox', 'slider'], 'Field type; detected when omitted.'),
          value: str('Non-sensitive text, "true"/"false" for a checkbox, option label or value for a select, or a number as text for a slider.', { maxLength: 100_000 }),
        }, ['value']), 'Fields to fill, in order.', { minItems: 1, maxItems: 50 }),
        screenshotAfter: P.screenshotAfter,
      }, ['fields']),
      async execute(args, exec) {
        args.fields.forEach((field, index) => requireTarget(field, `fields[${index}]`))
        return await kit.afterShot(exec, args, await kit.run(exec, 'fillForm', { tabId: args.tabId, fields: args.fields }, { guard: true }))
      },
      render: (_args, value) => {
        const results = Array.isArray(value.fields) ? value.fields : []
        return kit.withShot(`Filled ${results.filter(field => field.ok).length} of ${results.length} field(s)${actionNote(value)}.\n${results.map(field => `- ${field.description ?? field.ref ?? field.selector}: ${field.ok ? 'ok' : `failed — ${field.error}`}`).join('\n')}`, value)
      },
    },
    {
      suffix: 'select_option',
      description: `Choose options by label or value in a native <select> by ref or selector. Supply multiple values only for a multi-select. ${config.confirmActions === 'always' ? 'Requires approval.' : 'No action prompt.'}`,
      parameters: obj({
        tabId: P.tabId,
        ref: P.ref,
        selector: P.selector,
        element: P.element,
        values: arr(str('Option label or value.'), 'Options to select.', { minItems: 1, maxItems: 100 }),
        screenshotAfter: P.screenshotAfter,
      }, ['values']),
      async execute(args, exec) {
        requireTarget(args, 'the select')
        return await kit.afterShot(exec, args, await kit.run(exec, 'select', { ...targetOf(args), values: args.values }, { guard: true }))
      },
      render: (_args, value) => kit.withShot(`Selected ${(value.selected ?? []).map(item => `"${truncate(item, 80)}"`).join(', ') || 'nothing'} in ${value.description ?? 'the select'}${actionNote(value)}.`, value),
    },
    {
      suffix: 'press_key',
      description: `Send a key or shortcut to the focused element, or focus a ref or selector first. ${inputPolicy}`,
      parameters: obj({
        tabId: P.tabId,
        key: str('Key name or shortcut joined with "+", e.g. "Enter", "Shift+Tab" or "Control+A".'),
        ref: P.ref,
        selector: P.selector,
        element: P.element,
        screenshotAfter: P.screenshotAfter,
      }, ['key']),
      async execute(args, exec) {
        if (!KEY_PATTERN.test(args.key)) throw fail('INVALID_ARGS', `"${truncate(args.key, 40)}" is not a key such as "Enter" or "Control+A"`)
        return await kit.afterShot(exec, args, await kit.run(exec, 'press', { ...targetOf(args), key: args.key }, { guard: true }))
      },
      render: (args, value) => kit.withShot(`Pressed ${args.key}${value.description ? ` on ${value.description}` : ''}${actionNote(value)}.`, value),
    },
    {
      suffix: 'scroll',
      description: 'Scroll the page or a container. A target alone scrolls into view; include direction for container deltas. Use wheel for wheel handlers, not for jumps to an end.',
      parameters: obj({
        tabId: P.tabId,
        direction: oneOf(['down', 'up', 'left', 'right'], 'Scroll direction.'),
        amount: int('Pixels to scroll (default: 80% of the visible span).', { minimum: 1, maximum: 100_000 }),
        to: oneOf(['top', 'bottom'], 'Jump to an end; takes precedence over wheel, direction and deltas.'),
        deltaX: num('Scroll exactly this many pixels horizontally (right positive, left negative); overrides direction/amount.', { minimum: -100_000, maximum: 100_000 }),
        deltaY: num('Scroll exactly this many pixels vertically (down positive, up negative); overrides direction/amount.', { minimum: -100_000, maximum: 100_000 }),
        wheel: bool('Send a real mouse wheel event (wheel/onWheel fire) instead of a programmatic scroll; needed for map/canvas zoom and custom wheel handlers.'),
        modifiers: arr(oneOf(['Alt', 'Control', 'Meta', 'Shift'], 'Modifier key'), 'Keys held during a wheel scroll, e.g. ["Control"] for zoom.', { maxItems: 4 }),
        ref: P.ref,
        selector: P.selector,
        screenshotAfter: P.screenshotAfter,
      }),
      async execute(args, exec) {
        return await kit.afterShot(exec, args, await kit.run(exec, 'scroll', { ...targetOf(args), direction: args.direction, amount: args.amount, to: args.to, deltaX: args.deltaX, deltaY: args.deltaY, wheel: args.wheel === true, modifiers: args.modifiers }))
      },
      render: (_args, value) => kit.withShot(`Scroll position ${Math.round(value.scrollX ?? 0)},${Math.round(value.scrollY ?? 0)} of ${Math.round(value.scrollWidth ?? 0)}x${Math.round(value.scrollHeight ?? 0)} (viewport ${value.viewportWidth}x${value.viewportHeight})${value.atEnd ? ', reached the end' : ''}.`, value),
    },
    {
      suffix: 'swipe',
      description: 'Swipe on a touch UI by direction and distance or by viewport coordinates. Starts at a visible target or the viewport center. Use touch emulation; requires the DSH frame input patch.',
      parameters: obj({
        tabId: P.tabId,
        direction: oneOf(['up', 'down', 'left', 'right'], 'Finger travel (default up); ignored with endX or endY.'),
        distance: int('Swipe this many CSS pixels (default: 60% of the viewport along the axis).', { minimum: 1, maximum: 100_000 }),
        startX: num('Start X in viewport CSS pixels (default: element center, or viewport center).', { minimum: 0 }),
        startY: num('Start Y in viewport CSS pixels.', { minimum: 0 }),
        endX: num('End X in viewport CSS pixels; overrides direction/distance.', { minimum: 0 }),
        endY: num('End Y in viewport CSS pixels; overrides direction/distance.', { minimum: 0 }),
        steps: int('Number of intermediate touch moves (smoothness).', { minimum: 2, maximum: 60 }),
        duration: int('Total gesture duration in ms (controls fling velocity).', { minimum: 0, maximum: 10_000 }),
        modifiers: arr(oneOf(['Alt', 'Control', 'Meta', 'Shift'], 'Modifier key'), 'Keys held during the swipe.', { maxItems: 4 }),
        ref: P.ref,
        selector: P.selector,
        screenshotAfter: P.screenshotAfter,
      }),
      async execute(args, exec) {
        return await kit.afterShot(exec, args, await kit.run(exec, 'swipe', {
          ...targetOf(args),
          direction: args.direction,
          distance: args.distance,
          steps: args.steps,
          duration: args.duration,
          modifiers: args.modifiers,
          ...(args.startX === undefined ? {} : { startX: args.startX }),
          ...(args.startY === undefined ? {} : { startY: args.startY }),
          ...(args.endX === undefined ? {} : { endX: args.endX }),
          ...(args.endY === undefined ? {} : { endY: args.endY }),
        }))
      },
      render: (_args, value) => kit.withShot(`Swiped from ${Math.round(value.from?.x ?? 0)},${Math.round(value.from?.y ?? 0)} to ${Math.round(value.to?.x ?? 0)},${Math.round(value.to?.y ?? 0)}. Now: ${pageLine(value)}`, value),
    },
    {
      suffix: 'drag',
      description: `Drag from startRef/startSelector to endRef/endSelector or both endX and endY. Omit action for one call; staged mouse drags let you inspect between moves. ${config.confirmActions === 'always' ? 'Starting a drag requires approval.' : 'No action prompt.'}`,
      parameters: obj({
        tabId: P.tabId,
        action: oneOf(['press', 'move', 'release', 'cancel'], 'press needs a start; move needs an end; release optionally moves before dropping; cancel ends the hold.'),
        startRef: str('Ref of the element to drag (one-shot drag or action "press").'),
        startSelector: str('Selector of the element to drag.'),
        startElement: str('Description of the element to drag.'),
        endRef: str('Ref of the drop target (or the move/release target).'),
        endSelector: str('Selector of the drop target.'),
        endElement: str('Description of the drop target.'),
        endX: num('Drop or move to this viewport X in CSS pixels (instead of a target element).', { minimum: 0 }),
        endY: num('Drop or move to this viewport Y in CSS pixels.', { minimum: 0 }),
        offsetX: num('For action "press": press this many CSS pixels right of the element centre (negative for left); aim at a slider handle.'),
        offsetY: num('For action "press": press this many CSS pixels below the element centre (negative for above).'),
        button: oneOf(['left', 'right', 'middle'], 'Mouse button to hold; default left.'),
        method: oneOf(['auto', 'mouse', 'html5'], 'One-shot drag: auto chooses by source. Coordinates and staged drags use mouse input.'),
        screenshotAfter: P.screenshotAfter,
      }),
      async execute(args, exec) {
        const action = args.action
        if (action === 'press') {
          if (!args.startRef && !args.startSelector) throw fail('INVALID_ARGS', 'provide startRef or startSelector to press on')
        } else if (action === 'move') {
          if (!args.endRef && !args.endSelector && !(args.endX !== undefined && args.endY !== undefined)) throw fail('INVALID_ARGS', 'provide endRef, endSelector, or both endX and endY to move to')
        } else if (action !== 'release' && action !== 'cancel') {
          if (!args.startRef && !args.startSelector) throw fail('INVALID_ARGS', 'provide startRef or startSelector')
          if (!args.endRef && !args.endSelector && !(args.endX !== undefined && args.endY !== undefined)) throw fail('INVALID_ARGS', 'provide endRef, endSelector, or both endX and endY')
        }
        return await kit.afterShot(exec, args, await kit.run(exec, 'drag', { ...args, method: args.method ?? 'auto' }, { guard: true }))
      },
      render: (_args, value) => {
        const text = value.action === 'press' ? `Pressed on ${value.from ?? 'the element'} and holding the button${value.to ? `, dragged to ${value.to}` : ''} via ${value.method}${actionNote(value)}.`
          : value.action === 'move' ? `Dragged to ${value.to ?? 'the point'} with the button held via ${value.method}${actionNote(value)}.`
          : value.action === 'release' ? `Released the held drag${value.to ? ` at ${value.to}` : ''}${actionNote(value)}.`
          : value.action === 'cancel' ? (value.cancelled ? `Cancelled the held drag and let go${actionNote(value)}.` : 'No held drag to cancel.')
          : `Dragged ${value.from ?? 'the element'} onto ${value.to ?? 'the target'} via ${value.method}${actionNote(value)}.`
        return kit.withShot(text, value)
      },
    },
    ...(config.uploads === 'never' ? [] : [{
      suffix: 'file_upload',
      description: `Attach files to a file input or drop zone without opening a picker. ${config.uploadRoots.includes('*') ? 'Files may come from any folder' : 'Files must be inside the chat workspace or uploadRoots'}; credential files are refused. ${config.uploads === 'ask' ? 'Asks the user first.' : 'Attaches without asking (uploads: allow).'} Limit ${sizeText(config.maxUploadBytes)} for all files of one call; about 2 GB per tab in memory.`,
      parameters: obj({
        tabId: P.tabId,
        ref: str('Ref of the <input type=file> or drop zone. Omit to use the only file input on the page.'),
        selector: P.selector,
        element: P.element,
        paths: arr(str('Absolute path or a path relative to the workspace.'), 'Files to attach.', { minItems: 1, maxItems: 20 }),
      }, ['paths']),
      timeoutMs: transferTimeoutMs(config.maxUploadBytes),
      async execute(args, exec) {
        const { files, total } = await checkUploads(exec, args.paths)
        if (config.uploads === 'ask') {
          await gate.confirm(exec, `upload ${files.map(file => file.name).join(', ')} (${sizeText(total)}) to the page in the browser`, 'uploads')
        }
        const sessionIds = sessionCandidates(exec)
        const target = core.pick(sessionIds)
        if (target === undefined) throw fail('NO_CLIENT', 'DSH Desktop is not connected to the browser plugin')
        const handles = await openUploads(files)
        // The window reads the opened files in pieces; nothing reads the paths again.
        const token = kit.transfers.offer(target.client.clientId, files.map((file, index) => ({ handle: handles[index], size: file.size })))
        try {
          return await kit.runTransfer(exec, token, 'upload', { ...targetOf(args), token, files: files.map(file => ({ name: file.name, mime: file.mime, size: file.size })) }, {
            clientId: target.client.clientId,
            sessionIds: target.sessionId === undefined ? sessionIds : [target.sessionId],
            timeoutMs: transferTimeoutMs(total),
          })
        } finally {
          kit.transfers.close(token)
          await Promise.all(handles.map(handle => handle.close().catch(() => {})))
        }
      },
      render: (_args, value) => `Attached ${(value.files ?? []).map(file => file.name).join(', ')} to ${value.description ?? 'the file input'} via ${value.via ?? 'input'}.`,
    }]),
    {
      suffix: 'handle_dialog',
      description: 'Set an answer before triggering alert, confirm or prompt. DSH dismisses dialogs by default. Returns the policy and recent dialogs; this does not answer DSH approvals.',
      parameters: obj({
        tabId: P.tabId,
        accept: bool('Accept (OK) instead of dismissing (Cancel).'),
        promptText: str('Text to return from prompt() when accepting.', { maxLength: 10_000 }),
        mode: oneOf(['next', 'always', 'reset'], 'next answers once (default); always repeats; reset restores dismissal.'),
      }),
      async execute(args, exec) {
        return await kit.run(exec, 'dialog', { tabId: args.tabId, accept: args.accept === true, promptText: args.promptText, mode: args.mode ?? 'next' }, { checkUrl: false })
      },
      render: (_args, value) => {
        const recent = Array.isArray(value.recent) ? value.recent : []
        const head = `Dialog policy: ${value.policy?.mode === 'default' ? 'dismiss (default)' : `${value.policy?.accept ? 'accept' : 'dismiss'} ${value.policy?.mode}`}.`
        return recent.length === 0 ? `${head} No dialogs so far.` : `${head}\nRecent dialogs:\n${untrusted(value.url, recent.map(item => `- ${item.type} "${truncate(item.message, 300)}" → ${item.accepted ? 'accepted' : 'dismissed'}`).join('\n'))}`
      },
    },
    ...(config.allowEvaluate === 'never' ? [] : [{
      suffix: 'evaluate',
      description: `Run a page expression or function and return its JSON result. Prefer targeted read tools. Never access secrets or bypass restrictions. ${scriptPrompt ? 'Asks the user first outside evaluateHosts.' : 'Runs without asking (allowEvaluate: always).'}`,
      parameters: obj({
        tabId: P.tabId,
        function: str('JavaScript expression or function; async results are awaited. A ref or selector supplies the element argument.', { maxLength: 20_000 }),
        ref: P.ref,
        selector: P.selector,
      }, ['function']),
      async execute(args, exec) {
        const source = args.function.trim()
        if (source === '') throw fail('INVALID_ARGS', 'function is empty')
        return await kit.run(exec, 'evaluate', { ...targetOf(args), source, maxChars: config.maxContentChars, scripts: kit.scriptPolicy() })
      },
      render: (_args, value) => `Result (${value.type ?? typeof value.result}) on ${pageLine(value)}:\n${untrusted(value.url, value.json ?? boundedJson(value.result, config.maxContentChars))}`,
      traceSummary: (_args, value) => `Script returned a ${value.type ?? typeof value.result} on ${pageLine(value)}; the value is not kept in the trace.`,
    }]),
    ...(config.allowEvaluate === 'never' ? [] : [{
      suffix: 'mock',
      description: `Mock or block fetch, XHR and sendBeacon in one tab, or use websocket for new sockets or types for browser resources. Rules persist across loads; early requests may escape page mocks without the DSH patch. ${scriptPrompt ? 'Adding a rule asks the user first outside evaluateHosts.' : 'Adding a rule does not ask (allowEvaluate: always).'}`,
      parameters: obj({
        tabId: P.tabId,
        action: oneOf(['add', 'list', 'remove', 'clear'], 'add requires url; list shows rules and hits; remove requires id; clear removes all rules in this tab.'),
        url: str('Requests to match: a part of the URL such as "/api/users", or a pattern with * over the whole URL such as "https://api.example.com/v1/*".', { maxLength: 2000 }),
        method: oneOf(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'], 'Only requests with this method (default: any).'),
        status: int('Response status (default 200).', { minimum: 200, maximum: 599 }),
        body: str('Response body; for JSON pass the serialized JSON text; with base64 the bytes of an image, font or other file in base64.', { maxLength: 1_000_000 }),
        base64: bool('The body is base64-encoded binary data such as an image or a font (only with types).'),
        types: arr(oneOf(MOCK_TYPES, 'Resource type.'), 'Intercept browser resources instead of page requests. Requires fullMocks and the DSH patch (1.7+).', { minItems: 1, maxItems: MOCK_TYPES.length }),
        contentType: str('Content-Type of the response (default application/json when the body is JSON, otherwise text/plain; with types text/html for documents, text/javascript for scripts and text/css for stylesheets).', { maxLength: 200 }),
        headers: arr(obj({ name: str('Header name.', { maxLength: 200 }), value: str('Header value.', { maxLength: 2000 }) }, ['name', 'value']), 'Extra response headers.', { maxItems: 20 }),
        delayMs: int('Answer after this delay, to see loading states (max 60000).', { minimum: 0, maximum: 60_000 }),
        block: bool('Simulate a network error. Omit status, body and base64.'),
        times: int('Apply only to the next N matching requests (or connections).', { minimum: 1, maximum: 1000 }),
        websocket: obj({
          greeting: arr(str('A message.', { maxLength: 100_000 }), 'Messages the fake server sends right after the socket opens.', { maxItems: 20 }),
          replies: arr(obj({
            match: str('Answer messages of the page that contain this text; "" answers every message.', { maxLength: 2000 }),
            send: arr(str('A message.', { maxLength: 100_000 }), 'What the fake server sends back, in order.', { minItems: 1, maxItems: 20 }),
            delayMs: int('Send them after this delay (max 60000).', { minimum: 0, maximum: 60_000 }),
          }, ['match', 'send']), 'Answers to what the page sends: every rule whose text matches answers.', { maxItems: 50 }),
          echo: bool('Send each message of the page back to it.'),
          refuse: bool('Refuse the connection: the page gets an error and a close with code 1006.'),
          protocol: str('The subprotocol to accept when the page offers several (default: its first).', { maxLength: 100 }),
          closeAfterMs: int('Close the socket from the server side this long after it opened (max 3600000).', { minimum: 0, maximum: 3_600_000 }),
          closeCode: int('Requires closeAfterMs; default 1000, or 1006 for a dropped connection.', { minimum: 1000, maximum: 4999 }),
        }, [], 'Mock new ws/wss connections. Only url, delayMs (opening delay) and times apply; omit HTTP fields, types and base64.'),
        id: str('Rule id for remove (from add or list).', { maxLength: 20 }),
      }, ['action']),
      async execute(args, exec) {
        if (args.action === 'remove' && !args.id) throw fail('INVALID_ARGS', 'remove needs id')
        if (args.action !== 'add') return await kit.run(exec, 'mock', { tabId: args.tabId, action: args.action, id: args.id }, { checkUrl: false })
        if (!args.url) throw fail('INVALID_ARGS', 'add needs url')
        if (args.websocket) {
          const unused = ['method', 'status', 'body', 'contentType', 'headers', 'block', 'types', 'base64'].filter(name => args[name] !== undefined)
          if (unused.length > 0) throw fail('INVALID_ARGS', `a WebSocket rule takes no ${unused.join(', ')}`)
          if (args.websocket.closeCode !== undefined && args.websocket.closeAfterMs === undefined) throw fail('INVALID_ARGS', 'closeCode needs closeAfterMs')
          const rule = {
            url: args.url,
            socket: args.websocket,
            ...(args.delayMs === undefined ? {} : { delayMs: args.delayMs }),
            ...(args.times === undefined ? {} : { times: args.times }),
          }
          return await kit.run(exec, 'mock', { tabId: args.tabId, action: 'add', rule, scripts: kit.scriptPolicy() })
        }
        if (args.block && (args.body !== undefined || args.status !== undefined || args.base64 !== undefined)) throw fail('INVALID_ARGS', 'a blocking rule has no status or body')
        const types = args.types === undefined ? undefined : [...new Set(args.types)]
        if (types !== undefined && types.length === 0) throw fail('INVALID_ARGS', 'types is empty')
        if (args.base64 && types === undefined) throw fail('INVALID_ARGS', 'base64 needs types: inside the page a rule answers with text')
        if (args.base64 && !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.body ?? '')) throw fail('INVALID_ARGS', 'body is not base64')
        let contentType = args.contentType
        if (!args.block && contentType === undefined) contentType = defaultMockType(args.body ?? '', types, args.base64 === true)
        const rule = {
          url: args.url,
          ...(types === undefined ? {} : { types }),
          ...(args.method === undefined ? {} : { method: args.method }),
          ...(args.block ? { block: true } : { status: args.status ?? 200, body: args.body ?? '', ...(contentType === undefined ? {} : { contentType }), headers: args.headers ?? [], ...(args.base64 ? { base64: true } : {}) }),
          ...(args.delayMs === undefined ? {} : { delayMs: args.delayMs }),
          ...(args.times === undefined ? {} : { times: args.times }),
        }
        return await kit.run(exec, 'mock', { tabId: args.tabId, action: 'add', rule, scripts: kit.scriptPolicy() })
      },
      render: (args, value) => {
        const mocks = Array.isArray(value.mocks) ? value.mocks : []
        const line = mock => `${mock.id}: ${truncate(mock.summary ?? '', 300)} — answered ${mock.hits ?? 0}${mock.left === undefined ? '' : `, ${mock.left} left`}`
        const list = mocks.length === 0 ? 'No mocks in this tab.' : `Mocks in tab ${value.tabId}:\n${mocks.map(line).join('\n')}`
        if (args.action === 'add' && value.inBrowser) {
          return `Added mock ${value.mock?.id} on ${pageLine(value)}: ${truncate(value.mock?.summary ?? '', 300)}. The browser itself answers these requests of the tab from the next one on, also while a page loads; reload to apply it to what this page already loaded.\n${list}`
        }
        if (args.action === 'add') {
          const what = args.websocket ? 'sockets' : 'requests'
          const start = value.fromFirstRequest
            ? `From the next page load on it also answers the ${what} a page ${args.websocket ? 'opens' : 'makes'} while it loads; reload to test those.`
            : `It answers ${what} made after the page has parsed its document; ${what} made while a page loads still go out (the DSH patch changes that).`
          const open = args.websocket ? ' A socket that is already open stays with its server until the page connects again.' : ''
          return `Added mock ${value.mock?.id} on ${pageLine(value)}: ${truncate(value.mock?.summary ?? '', 300)}. ${start}${open}\n${list}`
        }
        if (args.action === 'remove' || args.action === 'clear') return `Removed ${value.removed ?? 0} mock(s). ${list}`
        return list
      },
    }]),
    {
      suffix: 'websocket',
      description: `Inspect WebSocket state and message counts. Message text requires networkCapture: bodies (current: ${config.networkCapture}). Never inspect secrets. ${socketPolicy}`,
      parameters: obj({
        tabId: P.tabId,
        action: oneOf(['list', 'messages', 'send', 'close'], 'list shows sockets; messages reads one log; send requires data and simulates an incoming message to the page, not the server; close ends a connection.'),
        socket: str('Socket id from list (w1, w2 …). Default: the only socket, or for send and close the only open one.', { maxLength: 20 }),
        data: str('The message text for send.', { maxLength: 1_000_000 }),
        code: int('Close code for close (default 1000). A real socket takes 1000 or 3000–4999; a mocked one any, 1006 for a dropped connection.', { minimum: 1000, maximum: 4999 }),
        reason: str('Close reason for close.', { maxLength: 120 }),
        search: str('Only messages containing this text.', { maxLength: 500 }),
        limit: int('Messages per socket (default 3 for list, 100 for messages; max 300).', { minimum: 1, maximum: 300 }),
        clear: bool('With messages: forget the messages shown and the socket if it is closed.'),
      }, ['action']),
      async execute(args, exec) {
        if (args.action === 'send' || args.action === 'close') {
          if (config.mode === 'read') throw fail('POLICY_DENIED', 'the browser plugin is in read mode (setting mode), so it does not send on or close sockets')
          if (args.action === 'send' && args.data === undefined) throw fail('INVALID_ARGS', 'send needs data')
          if (args.action === 'send' && config.allowEvaluate === 'never') throw fail('POLICY_DENIED', 'sending the page messages in place of its server is off (allowEvaluate: never)')
        }
        if (args.action !== 'close' && (args.code !== undefined || args.reason !== undefined)) throw fail('INVALID_ARGS', 'code and reason are for close')
        return await kit.run(exec, 'websocket', { ...args, ...(args.action === 'send' ? { scripts: kit.scriptPolicy() } : {}) })
      },
      render: (args, value) => {
        const sockets = Array.isArray(value.sockets) ? value.sockets : []
        const capture = value.capture === 'bodies' ? '' : '\nMessage text was not captured (requires networkCapture: bodies).'
        if (sockets.length === 0) return `No WebSocket connections in ${pageLine(value)} since the plugin's runtime came; sockets opened earlier show up with their next message.`
        const head = args.action === 'send' ? `Gave the page the message on socket ${value.socketId}.`
          : args.action === 'close' ? `Closed socket ${value.socketId}.`
            : `WebSocket connections in ${pageLine(value)}:`
        const lines = sockets.flatMap(socket => [
          `${socket.id} ${truncate(socket.url, 300)}${socket.mocked ? ` [mock ${truncate(socket.mocked, 20)}]` : ''} — ${socketState(socket)}, ${socket.sent} sent, ${socket.received} received, ${Math.round((Number(socket.durationMs) || 0) / 100) / 10} s${socket.protocol ? `, protocol ${truncate(socket.protocol, 60)}` : ''}${socket.error ? `, ${truncate(socket.error, 100)}` : ''}${socket.late ? ', logged from its first message after the plugin came' : ''}`,
          ...socketMessages(socket),
        ])
        return `${head}\n${untrusted(value.url, lines.join('\n'))}${capture}`
      },
      traceSummary: (args, value) => `${args.action === 'send' ? `Sent the page a message on socket ${value.socketId}` : args.action === 'close' ? `Closed socket ${value.socketId}` : 'Read the WebSocket log'} on ${pageLine(value)}; message texts are not kept in the trace.`,
    },
  ]
}
