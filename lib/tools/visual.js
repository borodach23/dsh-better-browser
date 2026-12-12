/** browser_visual: baselines of a page, an element or a region, and pixel comparisons against them. */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { baselineFolder, captureRoot, writeCapture } from '../captures.js'
import { fail } from '../errors.js'
import { truncate } from '../policy.js'
import { pageLine } from '../render.js'
import { arr, bool, num, obj, oneOf, str } from '../schema.js'
import { compareImages, decodePng, encodePng } from '../visual.js'
import { P, sessionCandidates } from './kit.js'

const NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'

const exists = async path => Boolean(await stat(path).catch(() => undefined))
const percent = ratio => `${(ratio * 100).toFixed(ratio > 0 && ratio < 0.0001 ? 4 : 2).replace(/\.?0+$/, '')}%`
const size = value => (value?.width && value?.height ? `${value.width}x${value.height}` : '?')
const count = value => Number(value ?? 0).toLocaleString('en-US')

async function readRecord(path) {
  try {
    const record = JSON.parse(await readFile(path, 'utf8'))
    return record !== null && typeof record === 'object' ? record : {}
  } catch {
    return {}
  }
}

/** What the page part of a check shoots: an element, a region, the full page or the viewport, with masks. */
function shotOf(args, record = {}) {
  const own = args.ref !== undefined || args.selector !== undefined || args.region !== undefined || args.fullPage !== undefined
  const mask = [...new Set([...(Array.isArray(record.mask) ? record.mask : []), ...(args.mask ?? [])])].slice(0, 20)
  const base = {
    ...(args.tabId === undefined ? {} : { tabId: args.tabId }),
    ...(mask.length > 0 ? { mask } : {}),
    ...(args.stabilize === false || (args.stabilize === undefined && record.stabilize === false) ? { stabilize: false } : {}),
  }
  if (own) {
    return {
      ...base,
      ...(args.ref === undefined ? {} : { ref: args.ref.trim() }),
      ...(args.selector === undefined ? {} : { selector: args.selector }),
      ...(args.region === undefined ? {} : { region: args.region }),
      ...(args.fullPage === true ? { fullPage: true } : {}),
    }
  }
  if (record.ref === true) throw fail('INVALID_ARGS', `baseline "${record.name}" shows an element that was addressed by ref; pass ref or selector of the same element`)
  return {
    ...base,
    ...(typeof record.selector === 'string' ? { selector: record.selector } : {}),
    ...(record.region && typeof record.region === 'object' ? { region: record.region } : {}),
    ...(record.fullPage === true ? { fullPage: true } : {}),
  }
}

function targetText(record) {
  if (record.selector) return `element ${truncate(record.selector, 120)}`
  if (record.ref) return 'an element'
  if (record.region) return `region ${Math.round(record.region.x)},${Math.round(record.region.y)} ${Math.round(record.region.width)}x${Math.round(record.region.height)}`
  return record.fullPage ? 'full page' : 'viewport'
}

export function visualTools(kit) {
  const { config } = kit

  async function shoot(exec, shot) {
    const value = await kit.run(exec, 'visual', shot, { timeoutMs: 90_000 })
    const bytes = Buffer.from(typeof value.imageBase64 === 'string' ? value.imageBase64 : '', 'base64')
    if (bytes.byteLength === 0) throw fail('IMAGE_FAILED', 'the browser returned no image bytes')
    const { imageBase64: _drop, ...rest } = value
    return { ...rest, bytes, ...(shot.mask ? { mask: shot.mask } : {}), ...(shot.region ? { region: shot.region } : {}) }
  }

  return [{
    suffix: 'visual',
    description: 'Save or compare a visual baseline of the viewport, an element, a region or the full page. Keep image dimensions consistent. Reports changed pixels, affected areas and a diff image when available.',
    parameters: obj({
      action: oneOf(['save', 'compare', 'list', 'delete'], 'list shows baselines; save, compare and delete require name. For a baseline saved by ref, supply a fresh ref or selector to compare.'),
      name: str('Start with a letter or digit; dots, dashes and underscores are also allowed after it.', { pattern: NAME_PATTERN, maxLength: 64 }),
      tabId: P.tabId,
      ref: P.ref,
      selector: str('CSS selector of the element to shoot; kept with the baseline, so compare can omit it. Prefer it to ref for baselines.'),
      region: P.region,
      fullPage: bool('Shoot the whole scrollable page (stitched; long pages are cut at 16384 px).'),
      mask: arr(str('CSS selector.', { maxLength: 500 }), 'Elements to paint over in both images. Masks of the baseline apply to every compare.', { maxItems: 20 }),
      threshold: num('How different one pixel may be before it counts as changed, from 0 (any difference) to 1 (default 0.1).', { minimum: 0, maximum: 1 }),
      maxDiffRatio: num('Share of changed pixels that still passes, from 0 (default: none may change) to 1; 0.001 is 0.1%.', { minimum: 0, maximum: 1 }),
      stabilize: bool('Finish animations and hide the caret while shooting (default true).'),
      replace: bool('save: replace an existing baseline of this name.'),
    }, ['action']),
    timeoutMs: 150_000,
    async execute(args, exec) {
      const folder = baselineFolder(await kit.workspace(exec, false))
      if (args.action === 'list') {
        const names = (await readdir(folder).catch(() => [])).filter(file => file.endsWith('.png')).map(file => file.slice(0, -4)).sort()
        const baselines = []
        for (const name of names.slice(0, 200)) {
          const record = await readRecord(join(folder, `${name}.json`))
          baselines.push({ name, target: targetText(record), size: size(record), url: typeof record.url === 'string' ? record.url : '', savedAt: typeof record.savedAt === 'string' ? record.savedAt : '' })
        }
        return { action: 'list', folder, baselines, total: names.length }
      }
      if (args.name === undefined) throw fail('INVALID_ARGS', `${args.action} needs name`)
      const imagePath = join(folder, `${args.name}.png`)
      const recordPath = join(folder, `${args.name}.json`)

      if (args.action === 'delete') {
        if (!await exists(imagePath)) throw fail('NOT_FOUND', `there is no baseline "${args.name}" in ${folder}; see action "list"`)
        await rm(imagePath, { force: true })
        await rm(recordPath, { force: true })
        return { action: 'delete', name: args.name, folder }
      }

      if (args.action === 'save') {
        const replaced = await exists(imagePath)
        if (replaced && args.replace !== true) throw fail('BASELINE_EXISTS', `baseline "${args.name}" already exists (${imagePath}); compare against it, or pass replace: true to take a new one`)
        const shot = shotOf(args)
        const value = await shoot(exec, shot)
        await mkdir(folder, { recursive: true })
        await writeFile(imagePath, value.bytes)
        const record = {
          name: args.name,
          url: value.url,
          savedAt: new Date().toISOString(),
          width: value.width,
          height: value.height,
          ...(value.viewport ? { viewport: value.viewport } : {}),
          ...(shot.selector === undefined ? {} : { selector: shot.selector }),
          ...(shot.ref === undefined ? {} : { ref: true }),
          ...(shot.region === undefined ? {} : { region: shot.region }),
          ...(shot.fullPage ? { fullPage: true } : {}),
          ...(shot.mask ? { mask: shot.mask } : {}),
          ...(shot.stabilize === false ? { stabilize: false } : {}),
        }
        await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`)
        const stored = await kit.saveImage(exec, { base64: value.bytes.toString('base64'), name: `baseline-${args.name}`, file: false }).catch(error => ({ imageError: truncate(String(error?.message ?? error), 200) }))
        const { bytes: _bytes, ...page } = value
        return { ...page, action: 'save', name: args.name, path: imagePath, replaced, target: targetText(record), image: stored.image, imageError: stored.imageError }
      }

      if (!await exists(imagePath)) throw fail('NOT_FOUND', `there is no baseline "${args.name}" in ${folder}; take one with action "save"`)
      const record = { name: args.name, ...(await readRecord(recordPath)) }
      const baseline = decodePng(await readFile(imagePath))
      const value = await shoot(exec, shotOf(args, record))
      const current = decodePng(value.bytes)
      const result = compareImages(baseline, current, { threshold: args.threshold })
      const maxDiffRatio = args.maxDiffRatio ?? 0
      const passed = !result.sizeMismatch && result.ratio <= maxDiffRatio
      const stamp = Date.now().toString(36)
      let currentPath
      let currentError
      try {
        currentPath = await writeCapture(captureRoot(config.captureDir, await kit.workspace(exec)), sessionCandidates(exec)[0], `visual-${args.name}-current-${stamp}.png`, value.bytes)
      } catch (error) {
        currentError = truncate(String(error?.message ?? error), 200)
      }
      const diff = result.changed > 0 || result.sizeMismatch
        ? await kit.saveImage(exec, { base64: encodePng(result.diff).toString('base64'), name: `visual-${args.name}-diff` }).catch(error => ({ imageError: truncate(String(error?.message ?? error), 200) }))
        : undefined
      const { bytes: _bytes, ...page } = value
      return {
        ...page,
        action: 'compare',
        name: args.name,
        passed,
        changed: result.changed,
        total: result.total,
        ratio: result.ratio,
        smoothing: result.smoothing,
        threshold: args.threshold ?? 0.1,
        maxDiffRatio,
        boxes: result.boxes,
        areas: result.areas,
        ...(result.sizeMismatch ? { sizeMismatch: { baseline: size(baseline), current: size(current), baselineViewport: record.viewport, viewport: value.viewport } } : {}),
        baselinePath: imagePath,
        baselineUrl: typeof record.url === 'string' ? record.url : '',
        target: targetText(record),
        currentPath,
        currentError,
        ...(diff ? { diffPath: diff.path, image: diff.image, imageError: diff.imageError } : {}),
      }
    },
    render: (args, value) => {
      if (value.action === 'list') {
        if (value.baselines.length === 0) return `No baselines in ${value.folder} yet. Take one with action "save".`
        const lines = value.baselines.map(item => `- ${item.name}: ${item.target}, ${item.size}${item.savedAt ? `, saved ${item.savedAt.slice(0, 16).replace('T', ' ')}` : ''}${item.url ? ` on ${truncate(item.url, 200)}` : ''}`)
        return `Baselines in ${value.folder}${value.total > value.baselines.length ? ` (first ${value.baselines.length} of ${value.total})` : ''}:\n${lines.join('\n')}`
      }
      if (value.action === 'delete') return `Deleted baseline "${value.name}" from ${value.folder}.`
      const notes = [
        value.masked ? `${value.masked} area(s) masked.` : '',
        Array.isArray(value.missing) && value.missing.length > 0 ? `No element matched mask ${value.missing.map(item => truncate(item, 100)).join(', ')}.` : '',
        value.clipped ? 'The page is longer than 16384 px; the image is cut there.' : '',
      ].filter(Boolean).join(' ')
      if (value.action === 'save') {
        return kit.imageBlocks([
          `${value.replaced ? 'Replaced' : 'Saved'} baseline "${value.name}" (${value.target}, ${size(value)} px) of ${pageLine(value)}.`,
          `Saved to ${value.path}`,
          notes,
          value.image === undefined ? `The image could not be attached (${value.imageError ?? 'no attachment service'}); open the file instead.` : '',
        ].filter(Boolean).join('\n'), value)
      }
      const head = value.passed
        ? `Visual check "${value.name}" passed: ${count(value.changed)} of ${count(value.total)} pixels differ (${percent(value.ratio)}; limit ${percent(value.maxDiffRatio)}).`
        : `Visual check "${value.name}" FAILED: ${percent(value.ratio)} of pixels differ (${count(value.changed)} of ${count(value.total)}; limit ${percent(value.maxDiffRatio)}).`
      const mismatch = value.sizeMismatch
        ? `The image is ${value.sizeMismatch.current} px now but the baseline is ${value.sizeMismatch.baseline} px${value.sizeMismatch.baselineViewport && value.sizeMismatch.viewport ? ` (viewport ${size(value.sizeMismatch.viewport)} now, ${size(value.sizeMismatch.baselineViewport)} then)` : ''}; make the browser pane the same size or set it with ${kit.name('emulate')}, then compare again.`
        : ''
      const boxes = Array.isArray(value.boxes) && value.boxes.length > 0
        ? `Changed areas (x,y width x height in image pixels, largest first${value.areas > value.boxes.length ? `, ${value.boxes.length} of ${value.areas}` : ''}): ${value.boxes.map(box => `${box.x},${box.y} ${box.width}x${box.height}`).join('; ')}.`
        : ''
      const lines = [
        head,
        mismatch,
        boxes,
        `Compared ${value.target} of ${pageLine(value)}${value.baselineUrl && value.baselineUrl !== value.url ? `; the baseline was taken on ${truncate(value.baselineUrl, 300)}` : ''}.`,
        notes,
        value.diffPath ? `Diff image (changes in red, anti-aliasing in yellow, over the faded current page): ${value.diffPath}` : '',
        value.currentPath ? `Current image: ${value.currentPath}` : value.currentError ? `The current image was not saved (${value.currentError}).` : '',
        `Baseline: ${value.baselinePath}`,
        value.passed ? '' : 'If the change is intended, take a new baseline with action "save" and replace: true.',
      ]
      return value.image === undefined ? lines.filter(Boolean).join('\n') : kit.imageBlocks(lines.filter(Boolean).join('\n'), value)
    },
  }]
}
