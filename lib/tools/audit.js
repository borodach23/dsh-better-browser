/** browser_audit: pages × devices checked for layout, accessibility and errors, with a contact sheet of the screens. */
import { Buffer } from 'node:buffer'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { auditBaselineName, cellBox, contactSheet, shrink } from '../audit.js'
import { axeScript } from '../axe.js'
import { baselineFolder, captureRoot, writeCapture } from '../captures.js'
import { fail, isAbort } from '../errors.js'
import { assertHostAllowed, normalizeUrl, truncate } from '../policy.js'
import { untrusted } from '../render.js'
import { arr, bool, int, num, obj, oneOf, str } from '../schema.js'
import { compareImages, decodePng, encodePng } from '../visual.js'
import { P, sessionCandidates } from './kit.js'
import { DEVICES } from './session.js'
import { navigationNote } from './navigation.js'

const CHECKS = ['layout', 'a11y', 'errors']
const DEFAULT_DEVICES = ['desktop', 'ipad', 'iphone-15']
const DETAILS_LIMIT = 30_000

const exists = async path => Boolean(await stat(path).catch(() => undefined))
const percent = ratio => `${(ratio * 100).toFixed(ratio > 0 && ratio < 0.0001 ? 4 : 2).replace(/\.?0+$/, '')}%`
const message = (error) => {
  const text = String(error?.message ?? error)
  const code = typeof error?.code === 'string' ? error.code : ''
  return truncate(code !== '' && !text.startsWith(`${code}:`) ? `${code}: ${text}` : text, 300)
}

/** The worst severity of a screen's problems. */
function verdictOf(cell) {
  if (cell.failed !== undefined) return 'none'
  if (cell.results.some(result => result.severity === 'error')) return 'error'
  return cell.results.length > 0 ? 'warning' : 'clean'
}

/** One line per problem item, its parts as the page gave them. */
function itemLine(item) {
  return [item.what, item.text ? `"${item.text}"` : '', item.selector ? `[${item.selector}]` : '', item.detail ? `— ${item.detail}` : ''].filter(Boolean).join(' ')
}

/** What checked accessibility on one screen, when it was not the plan. */
function engineLine(cell) {
  const a11y = cell.a11y
  if (a11y?.engine === 'built-in' && a11y.axeError) return `    axe-core could not run here (${a11y.axeError}); the built-in accessibility checks ran instead`
  if (a11y?.engine !== 'axe-core' || !Array.isArray(a11y.review) || a11y.review.length === 0) return ''
  return `    axe-core could not decide ${a11y.review.length} rule(s), check them by eye: ${a11y.review.map(rule => `${rule.id} (${rule.count})`).join(', ')}`
}

/** @param {ReturnType<typeof import('./kit.js').createKit>} kit */
export function auditTools(kit) {
  const { config, core, gate } = kit

  /** Absolute addresses for the pages, checked against the site policy like browser_navigate. */
  async function pagesOf(exec, urls, current) {
    const pages = []
    for (const raw of urls) {
      let href
      if (raw.startsWith('/')) {
        if (!/^https?:/i.test(current ?? '')) throw fail('INVALID_URL', `${truncate(raw, 200)} is a path, but the tab shows no web page to take the site from; pass absolute URLs`)
        href = normalizeUrl(new URL(raw, current).href)
      } else {
        href = normalizeUrl(raw)
      }
      if (!/^https?:/i.test(href)) throw fail('INVALID_URL', `only http(s) pages can be audited, not ${truncate(href, 200)}`)
      assertHostAllowed(href, config)
      if (!pages.includes(href)) pages.push(href)
    }
    for (const href of pages) await gate.confirmNavigation(exec, sessionCandidates(exec)[0], href)
    return pages
  }

  /** Keep the screen as a baseline, or compare it with the one kept before. */
  async function baselineStep(mode, folder, name, bytes, image, value, options) {
    const imagePath = join(folder, `${name}.png`)
    if (mode === 'save') {
      await mkdir(folder, { recursive: true })
      await writeFile(imagePath, bytes)
      const record = { name, url: value.url, savedAt: new Date().toISOString(), width: image.width, height: image.height, viewport: value.viewport, audit: { device: value.device?.name ?? 'none' } }
      await writeFile(join(folder, `${name}.json`), `${JSON.stringify(record, null, 2)}\n`)
      return { action: 'save', name, path: imagePath }
    }
    if (!await exists(imagePath)) return { action: 'compare', name, missing: true }
    const baseline = decodePng(await readFile(imagePath))
    const result = compareImages(baseline, image, { threshold: options.threshold })
    const passed = !result.sizeMismatch && result.ratio <= options.maxDiffRatio
    let diffPath
    if (result.changed > 0 || result.sizeMismatch) {
      diffPath = await writeCapture(options.root, options.session, `${name}-diff-${options.stamp}.png`, encodePng(result.diff)).catch(() => undefined)
    }
    return {
      action: 'compare',
      name,
      passed,
      ratio: result.ratio,
      changed: result.changed,
      ...(result.sizeMismatch ? { sizeMismatch: `${image.width}x${image.height} now, ${baseline.width}x${baseline.height} in the baseline` } : {}),
      ...(diffPath ? { diffPath } : {}),
    }
  }

  return [{
    suffix: 'audit',
    description: `Audit HTTP(S) pages across devices for layout, accessibility, console and request failures. Returns findings, screenshots, a contact sheet and JSON. Reloads pages; unsaved input can be lost. ${navigationNote(config)}`,
    parameters: obj({
      tabId: P.tabId,
      urls: arr(str('An absolute URL, a host such as "localhost:5173/admin", or a path on the site of the current page such as "/admin/users".', { maxLength: 2000 }), 'Pages to check (default: the current page).', { maxItems: 10 }),
      devices: arr(oneOf(DEVICES, 'Device preset.'), 'Devices to check every page on (default desktop, ipad and iphone-15).', { maxItems: DEVICES.length }),
      checks: arr(oneOf(CHECKS, 'Group of checks.'), 'Which groups to run (default all three).', { maxItems: CHECKS.length }),
      a11yEngine: oneOf(['axe', 'built-in'], 'Default: prefer axe-core with built-in fallback. Explicit axe requires an installed axe-core package; built-in uses fewer rules.'),
      settleMs: int('How long to wait after a page loads before checking it, for late scripts and fonts (default 800).', { minimum: 0, maximum: 10_000 }),
      baseline: oneOf(['save', 'compare'], 'Also keep every screen as a visual baseline named audit-<page>-<device> (save), or compare every screen with that baseline (compare).'),
      replace: bool('With baseline "save": replace audit baselines that already exist.'),
      threshold: num('With baseline "compare": how different one pixel may be before it counts as changed, from 0 to 1 (default 0.1).', { minimum: 0, maximum: 1 }),
      maxDiffRatio: num('With baseline "compare": the share of changed pixels that still passes, from 0 (default) to 1.', { minimum: 0, maximum: 1 }),
    }),
    timeoutMs: 900_000,
    async execute(args, exec) {
      const devices = args.devices?.length ? [...new Set(args.devices)] : DEFAULT_DEVICES
      const checks = args.checks?.length ? [...new Set(args.checks)] : CHECKS
      const settleMs = args.settleMs ?? 800
      const axe = checks.includes('a11y') && args.a11yEngine !== 'built-in' ? await axeScript() : undefined
      if (args.a11yEngine === 'axe' && checks.includes('a11y') && axe === undefined) throw fail('UNAVAILABLE', 'axe-core is not installed next to the browser plugin (run npm install in its folder); pass a11yEngine "built-in" to use the plugin\'s own checks')
      // Where the tab is now, to come back to it.
      const start = await kit.run(exec, 'emulate', { tabId: args.tabId, environment: {} }, { checkUrl: false })
      const tabId = start.tabId
      if (!args.urls?.length && !/^https?:/i.test(start.url ?? '')) throw fail('INVALID_ARGS', 'the tab shows no web page to audit; pass urls, or open a page first')
      const urls = await pagesOf(exec, args.urls?.length ? args.urls : [start.url], start.url)
      const workspace = await kit.workspace(exec, false)
      const folder = args.baseline ? baselineFolder(workspace) : undefined
      if (args.baseline === 'save' && args.replace !== true) {
        const taken = []
        for (const url of urls) {
          for (const device of devices) {
            const name = auditBaselineName(url, device)
            if (await exists(join(folder, `${name}.png`))) taken.push(name)
          }
        }
        if (taken.length > 0) throw fail('BASELINE_EXISTS', `audit baselines already exist (${taken.slice(0, 5).join(', ')}${taken.length > 5 ? `, and ${taken.length - 5} more` : ''}); compare against them, or pass replace: true`)
      }
      const root = captureRoot(config.captureDir, workspace ?? await kit.workspace(exec))
      const session = sessionCandidates(exec)[0]
      const stamp = Date.now().toString(36)
      const box = cellBox(urls.length)
      const compare = { threshold: args.threshold ?? 0.1, maxDiffRatio: args.maxDiffRatio ?? 0, root, session, stamp }
      const cells = []
      const thumbs = new Map()
      let current = start.url
      let stopped
      try {
        for (const [column, device] of devices.entries()) {
          await kit.run(exec, 'emulate', { tabId, device, environment: {} }, { checkUrl: false })
          for (const [row, url] of urls.entries()) {
            const cell = { row, column, url, device, results: [] }
            cells.push(cell)
            try {
              const since = Date.now()
              const opened = await kit.run(exec, 'open', { url, tabId, waitUntil: 'load' })
              current = opened.url
              // the window keeps the script after its first audit; the token of a later screen just expires
              const target = axe ? core.pick(sessionCandidates(exec)) : undefined
              const axeArg = target ? { version: axe.version, token: core.putBlob({ clientId: target.client.clientId, name: 'axe.min.js', mime: 'text/javascript', bytes: axe.bytes }) } : undefined
              const value = await kit.run(exec, 'audit', { tabId, checks, settleMs, since, ...(axeArg ? { axe: axeArg } : {}) }, { timeoutMs: 90_000 })
              Object.assign(cell, {
                finalUrl: value.url,
                title: value.title,
                viewport: value.viewport,
                touchDevice: value.touchDevice === true,
                touchEvents: value.device?.touch === true,
                scanned: value.scanned,
                truncated: value.truncated === true,
                results: Array.isArray(value.results) ? value.results : [],
                ...(value.a11y !== null && typeof value.a11y === 'object' ? { a11y: value.a11y } : {}),
              })
              if (typeof value.imageBase64 === 'string' && value.imageBase64 !== '') {
                const bytes = Buffer.from(value.imageBase64, 'base64')
                cell.path = await writeCapture(root, session, `audit-${stamp}-${row + 1}-${device}.png`, bytes).catch((error) => {
                  cell.shotError = message(error)
                  return undefined
                })
                const image = decodePng(bytes)
                if (args.baseline) {
                  cell.visual = await baselineStep(args.baseline, folder, auditBaselineName(url, device), bytes, image, value, compare)
                    .catch(error => ({ action: args.baseline, error: message(error) }))
                }
                thumbs.set(cell, shrink(image, box.width, box.height))
              } else if (value.shotError) {
                cell.shotError = truncate(value.shotError, 300)
              }
            } catch (error) {
              if (isAbort(error) || ['USER_PAUSED', 'TAB_CLOSED', 'NO_TAB'].includes(error?.code)) throw error
              cell.failed = message(error)
            }
          }
        }
      } catch (error) {
        stopped = error
      }
      // Give the tab its device and page back; a stopped call leaves it as it is.
      const restoreErrors = []
      if (!stopped || !isAbort(stopped)) {
        const original = start.emulation
        try {
          await kit.run(exec, 'emulate', original?.active
            ? { tabId, device: original.device, width: original.width, height: original.height, userAgent: original.userAgent, touch: original.touch, environment: {} }
            : { tabId, device: 'none', environment: {} }, { checkUrl: false })
        } catch (error) {
          restoreErrors.push(`the device could not be set back (${message(error)})`)
        }
        if (/^https?:/i.test(start.url ?? '') && current !== start.url) {
          try {
            await kit.run(exec, 'open', { url: start.url, tabId, waitUntil: 'load' })
          } catch (error) {
            restoreErrors.push(`the page could not be opened again (${message(error)})`)
          }
        }
      }
      if (stopped) throw stopped

      const rows = urls.map((_url, row) => devices.map((_device, column) => {
        const cell = cells.find(item => item.row === row && item.column === column)
        return { image: cell ? thumbs.get(cell) : undefined, verdict: cell ? verdictOf(cell) : 'none' }
      }))
      for (const cell of cells) cell.verdict = verdictOf(cell)
      const sheetBytes = encodePng(contactSheet(rows, box))
      const sheet = await kit.saveImage(exec, { base64: sheetBytes.toString('base64'), name: `audit-${stamp}-sheet` }).catch(error => ({ imageError: message(error) }))
      const a11y = !checks.includes('a11y') ? undefined
        : axe ? { engine: 'axe-core', version: axe.version }
        : { engine: 'built-in', ...(args.a11yEngine === 'built-in' ? {} : { reason: 'axe-core is not installed next to the plugin' }) }
      const report = { urls, devices, checks, ...(a11y ? { a11y } : {}), cells }
      const reportPath = await writeCapture(root, session, `audit-${stamp}.json`, Buffer.from(`${JSON.stringify(report, null, 2)}\n`)).catch(() => undefined)
      return {
        tabId,
        urls,
        devices,
        checks,
        ...(a11y ? { a11y } : {}),
        cells,
        sheetPath: sheet.path,
        image: sheet.image,
        imageError: sheet.imageError,
        reportPath,
        ...(restoreErrors.length > 0 ? { restoreErrors } : {}),
        ...(args.baseline ? { baseline: args.baseline, baselineFolder: folder } : {}),
      }
    },
    render: (_args, value) => {
      const cells = Array.isArray(value.cells) ? value.cells : []
      const failing = cells.filter(cell => cell.verdict === 'error' || cell.verdict === 'warning')
      const errors = cells.reduce((sum, cell) => sum + cell.results.filter(result => result.severity === 'error').length, 0)
      const warnings = cells.reduce((sum, cell) => sum + cell.results.filter(result => result.severity === 'warning').length, 0)
      const broken = cells.filter(cell => cell.failed !== undefined).length
      const head = [
        `Audit of ${value.urls.length} page(s) on ${value.devices.length} device(s) (${value.devices.join(', ')}):`,
        failing.length === 0 ? `no problems found on ${cells.length - broken} screen(s).` : `${errors} error(s) and ${warnings} warning(s) on ${failing.length} of ${cells.length} screens.`,
        broken > 0 ? `${broken} screen(s) could not be checked.` : '',
      ].filter(Boolean).join(' ')
      const lines = [head]
      if (value.a11y?.engine === 'axe-core') lines.push(`Accessibility by axe-core ${value.a11y.version}: WCAG 2.0, 2.1 and 2.2 at levels A and AA, and best practices; a critical or serious problem is an error, a moderate or minor one a warning.`)
      else if (value.a11y?.reason) lines.push(`Accessibility by the built-in checks: ${value.a11y.reason}.`)
      if (value.sheetPath || value.image) {
        lines.push(`Contact sheet: a row per page and a column per device, in the order above; red frame — errors, amber — warnings only, green — no problems, grey — not checked.${value.sheetPath ? ` ${value.sheetPath}` : ''}`)
      }
      const details = []
      value.urls.forEach((url, row) => {
        details.push(`Page ${row + 1}: ${url}`)
        for (const cell of cells.filter(item => item.row === row)) {
          const size = cell.viewport ? ` ${cell.viewport.width}x${cell.viewport.height}` : ''
          const kind = cell.touchDevice ? ' as a touch device' : cell.touchEvents ? ' (touch events only, the page still sees a mouse)' : ''
          if (cell.failed !== undefined) {
            details.push(`  ${cell.device}: not checked — ${cell.failed}`)
            continue
          }
          const own = cell.finalUrl && cell.finalUrl !== url ? ` (now at ${cell.finalUrl})` : ''
          details.push(`  ${cell.device}${size}${kind}${own}: ${cell.results.length === 0 ? 'no problems' : `${cell.results.length} problem(s)`}${cell.truncated ? ' (only the first 6000 elements were checked)' : ''}`)
          for (const result of cell.results) {
            details.push(`    ${String(result.severity).toUpperCase()} ${result.id}: ${result.message}`)
            for (const item of result.items ?? []) details.push(`      - ${itemLine(item)}`)
            if (result.count > (result.items ?? []).length) details.push(`      … ${result.count - result.items.length} more`)
          }
          const engine = engineLine(cell)
          if (engine) details.push(engine)
          const visual = cell.visual
          if (visual?.error) details.push(`    baseline ${visual.action} failed: ${visual.error}`)
          else if (visual?.action === 'save') details.push(`    baseline saved: ${visual.name}`)
          else if (visual?.missing) details.push(`    no baseline ${visual.name} to compare with (take it with baseline "save")`)
          else if (visual) details.push(`    baseline ${visual.name}: ${visual.passed ? 'passed' : 'FAILED'}, ${percent(visual.ratio)} of pixels differ${visual.sizeMismatch ? ` (size ${visual.sizeMismatch})` : ''}${visual.diffPath ? `; diff ${visual.diffPath}` : ''}`)
          if (cell.path) details.push(`    screenshot: ${cell.path}`)
          else if (cell.shotError) details.push(`    no screenshot (${cell.shotError})`)
        }
      })
      let body = details.join('\n')
      if (body.length > DETAILS_LIMIT) body = `${body.slice(0, DETAILS_LIMIT)}\n… the rest is in the JSON report`
      lines.push(untrusted(undefined, body))
      if (value.reportPath) lines.push(`Full report (JSON): ${value.reportPath}`)
      if (value.restoreErrors) lines.push(`After the audit ${value.restoreErrors.join('; ')}.`)
      if (value.image === undefined && value.imageError) lines.push(`The contact sheet could not be attached (${value.imageError}).`)
      return value.image === undefined ? lines.join('\n') : kit.imageBlocks(lines.join('\n'), value)
    },
  }]
}
