/** browser_trace: record what the agent does in the browser into a folder the user can open. */
import { Buffer } from 'node:buffer'
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { traceFolder } from '../captures.js'
import { fail } from '../errors.js'
import { playwrightResults, playwrightTest } from '../playwright.js'
import { truncate } from '../policy.js'
import { untrusted } from '../render.js'
import { bool, obj, oneOf, str } from '../schema.js'
import { TRACE_MAX_MS, TRACE_MAX_STEPS, traceHtml } from '../trace.js'
import { sessionCandidates } from './kit.js'

const VIDEO_MAX_BYTES = 128 * 1024 * 1024

function stamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
}

const list = value => (Array.isArray(value) ? value : [])
const seconds = ms => `${Math.round((Number(ms) || 0) / 1000)} s`

/** A new folder in the project's traces: `<prefix>-<date>_<time>`, numbered when that exists. */
export async function newTraceFolder(root, prefix) {
  await mkdir(root, { recursive: true })
  const base = join(root, `${prefix}-${stamp(new Date())}`)
  for (let n = 1; ; n += 1) {
    const candidate = n === 1 ? base : `${base}-${n}`
    try {
      await mkdir(candidate)
      return candidate
    } catch (error) {
      if (error?.code !== 'EEXIST' || n >= 100) throw error
    }
  }
}

export function playwrightLines(info, traceTool) {
  if (info === undefined) return []
  if (info.error) return [`The Playwright test could not be written: ${info.error}.`]
  return [
    `Playwright test: ${info.spec} (${info.exported} step(s) as code${info.comments ? `, ${info.comments} as comments without a Playwright counterpart` : ''}).`,
    `For an authorized, non-sensitive test, use npx playwright test --config "${info.config}" with @playwright/test and its browsers installed.`,
    `After a run, ${traceTool} with action "results" reads results.json from the trace folder.`,
    info.env.length ? `Environment variable names for the user: ${info.env.map(item => `${item.name} (${item.what})`).join(', ')}. Never request or read their values.` : '',
    'Review locators and recorded text before sharing the test.',
  ]
}

/** The trace folder for results: the one named (by name or path, inside the project's traces), else the last trace of the chat. */
function resultsFolder(root, folder, last) {
  if (typeof folder !== 'string' || folder.trim() === '') {
    if (last === undefined) throw fail('NOT_FOUND', `no trace was written in this chat yet; pass folder with a trace folder in ${root}`)
    return last.folder
  }
  const path = resolve(root, folder.trim())
  const inside = relative(root, path)
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw fail('INVALID_ARGS', `folder must be a trace folder in ${root}`)
  return path
}

function resultsText(value) {
  const failures = value.failures ?? []
  const head = `Playwright results from ${value.file}${value.startedAt ? ` (run at ${value.startedAt})` : ''}: ${value.passed} passed, ${value.failed} failed, ${value.flaky} flaky (passed on a retry), ${value.skipped} skipped${Number.isFinite(value.durationMs) ? `, ${Math.round(value.durationMs / 1000)} s` : ''}.`
  const projects = value.projects.length
    ? `By project: ${value.projects.map(slot => `${slot.name} ${[slot.passed && `${slot.passed} passed`, slot.failed && `${slot.failed} failed`, slot.flaky && `${slot.flaky} flaky`, slot.skipped && `${slot.skipped} skipped`].filter(Boolean).join(', ') || 'no tests'}`).join('; ')}.`
    : 'The report has no tests.'
  const list = failures.map((item, index) => {
    const where = item.file ? ` — ${item.file}${item.line ? `:${item.line}` : ''}` : ''
    const files = item.files.map(file => `${file.name || 'file'} ${file.path}`)
    const trace = item.files.find(file => file.name === 'trace')
    return [
      `${index + 1}. [${item.project}] ${item.title}${where}: ${item.status}${item.retry ? ` (retry ${item.retry})` : ''}`,
      files.length ? `   Files: ${files.join('; ')}${trace ? ` (open the trace with npx playwright show-trace "${trace.path}")` : ''}` : '',
    ].filter(Boolean).join('\n')
  })
  const errors = failures.map((item, index) => (item.error ? `${index + 1}. [${item.project}] ${item.error}` : '')).filter(Boolean)
  return [
    head,
    projects,
    ...(list.length ? ['Failed or flaky:', ...list] : []),
    value.moreFailures ? `${value.moreFailures} more failed test(s) are only in the file.` : '',
    errors.length || value.errors.length ? untrusted('', [...errors, ...value.errors.map(error => `run error: ${error}`)].join('\n\n')) : '',
  ].filter(Boolean).join('\n')
}

export function traceTools(kit) {
  const { traces } = kit

  /** Copy the finished video out of the browser in parts, then let the browser drop it. */
  async function pullVideo(exec, trace, info, options) {
    const path = join(trace.folder, 'video.webm')
    let handle
    try {
      if (!(info.size > 0) || info.size > VIDEO_MAX_BYTES) throw fail('TOO_LARGE', `the video has ${info.size} bytes`)
      handle = await open(path, 'w')
      let offset = 0
      while (offset < info.size) {
        const part = await kit.run(exec, 'trace', { action: 'video', id: info.id, offset }, { ...options, timeoutMs: 60_000 })
        const bytes = Buffer.from(typeof part?.base64 === 'string' ? part.base64 : '', 'base64')
        if (bytes.byteLength === 0) throw fail('TRACE_FAILED', 'the browser returned an empty part of the video')
        await handle.write(bytes)
        offset += bytes.byteLength
      }
      await handle.close()
      handle = undefined
      return { file: 'video.webm', path, bytes: offset, frames: info.frames, ...(info.truncated ? { truncated: true } : {}) }
    } catch (error) {
      await handle?.close().catch(() => {})
      handle = undefined
      await rm(path, { force: true }).catch(() => {})
      return { error: `the video could not be saved (${truncate(String(error?.message ?? error), 300)})` }
    } finally {
      await kit.run(exec, 'trace', { action: 'drop' }, { ...options, timeoutMs: 10_000 }).catch(() => {})
    }
  }

  /** Stop recording, collect what the browser kept and write trace.json and index.html. */
  async function finish(exec, trace, reason) {
    traces.end(trace, reason)
    const options = { checkUrl: false, sessionIds: trace.sessionIds }
    let browser
    let browserError
    try {
      browser = await kit.run(exec, 'trace', { action: 'stop' }, { ...options, timeoutMs: 30_000 })
      if (browser?.active === false) browserError = 'the browser no longer had this trace (the DSH window was reloaded or restarted), so console, requests and video are missing'
    } catch (error) {
      browserError = `the browser part could not be collected (${truncate(String(error?.message ?? error), 300)})`
    }
    let video
    if (typeof browser?.video?.id === 'string') video = await pullVideo(exec, trace, browser.video, options)
    else if (typeof browser?.video?.error === 'string') video = { error: truncate(browser.video.error, 300) }
    const data = {
      version: 1,
      startedAt: new Date(trace.startedAt).toISOString(),
      durationMs: Date.now() - trace.startedAt,
      stoppedBy: reason,
      steps: [...trace.steps].sort((a, b) => a.at - b.at),
      ...(trace.dropped > 0 ? { droppedSteps: trace.dropped } : {}),
      console: list(browser?.console),
      navigations: list(browser?.navigations),
      requests: list(browser?.requests),
      dialogs: list(browser?.dialogs),
      ...(Number(browser?.dropped) > 0 ? { droppedEvents: Number(browser.dropped) } : {}),
      ...(browserError ? { browserError } : {}),
      ...(video ? { video } : {}),
    }
    const json = join(trace.folder, 'trace.json')
    const html = join(trace.folder, 'index.html')
    await writeFile(json, `${JSON.stringify(data, null, 2)}\n`)
    await writeFile(html, traceHtml(data))
    return { data, json, html }
  }

  /** Write the steps as a Playwright test next to the trace. */
  async function exportPlaywright(exec, trace, data) {
    try {
      const exported = playwrightTest(data.steps, trace.replay, { title: basename(trace.folder), startedAt: trace.startedAt, workspace: await kit.workspace(exec, false) })
      const spec = join(trace.folder, 'test.spec.ts')
      const config = join(trace.folder, 'playwright.config.ts')
      await writeFile(spec, exported.spec)
      await writeFile(config, exported.config)
      return { spec, config, env: exported.env.map(([name, what]) => ({ name, what })), baseURL: exported.baseURL, exported: exported.exported, comments: exported.comments.length }
    } catch (error) {
      return { error: truncate(String(error?.message ?? error), 300) }
    }
  }

  traces.onExpire = (trace) => {
    finish({ signal: AbortSignal.timeout(180_000) }, trace, `time limit of ${TRACE_MAX_MS / 60_000} minutes`).catch((error) => {
      kit.ctx.logger?.warn?.(`dsh-better-browser: the trace in ${trace.folder} could not be written: ${String(error?.message ?? error)}`)
    }).finally(() => trace.replay.clear())
  }

  return [{
    suffix: 'trace',
    description: `Record this chat's browser steps and events for review, optionally exporting a Playwright test. Stop before sensitive steps. Keeps up to ${TRACE_MAX_STEPS} steps and stops after ${TRACE_MAX_MS / 60_000} minutes. Does not run tests.`,
    parameters: obj({
      action: oneOf(['start', 'stop', 'status', 'results'], 'start records; status checks progress; stop writes HTML, JSON and media; results reads a separate Playwright run.'),
      screenshots: bool('start: keep a picture of the page after each step that changes it (default true).'),
      video: bool('start: record the active tab while DSH is on screen (default false).'),
      playwright: bool('stop: also write the steps as a Playwright test (test.spec.ts and playwright.config.ts) into the trace folder.'),
      folder: str('results: name or path under the traces directory containing results.json. Defaults to the latest test export, then the latest finished trace in this chat.'),
    }, ['action']),
    timeoutMs: 300_000,
    async execute(args, exec) {
      const sessionIds = sessionCandidates(exec)
      const sessionId = sessionIds[0] ?? 'anonymous'
      const active = traces.active.get(sessionId)
      if (args.action === 'results') {
        const folder = resultsFolder(traceFolder(await kit.workspace(exec, false)), args.folder, traces.tests.get(sessionId) ?? traces.finished.get(sessionId))
        const file = join(folder, 'results.json')
        let text
        try {
          text = await readFile(file, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
          throw fail('NOT_FOUND', `${file} does not exist yet: run the test first with npx playwright test --config "${join(folder, 'playwright.config.ts')}" (stop the trace with playwright: true to write it)`)
        }
        let summary
        try {
          summary = playwrightResults(JSON.parse(text))
        } catch (error) {
          throw fail('INVALID_ARGS', `${file} could not be read (${truncate(String(error?.message ?? error), 200)})`)
        }
        return { action: 'results', folder, file, ...summary }
      }
      if (args.action === 'status') {
        if (active === undefined) {
          const last = traces.finished.get(sessionId)
          return { action: 'status', active: false, ...(last ? { lastFolder: last.folder, lastReason: last.reason } : {}) }
        }
        return { action: 'status', active: true, folder: active.folder, steps: active.steps.length, elapsedMs: Date.now() - active.startedAt, screenshots: active.screenshots, video: active.video }
      }
      if (args.action === 'start') {
        if (active !== undefined) throw fail('TRACE_ACTIVE', `a trace is already recording into ${active.folder}; stop it first`)
        const screenshots = args.screenshots !== false
        const video = args.video === true
        const folder = await newTraceFolder(traceFolder(await kit.workspace(exec, false)), 'trace')
        let value
        try {
          value = await kit.run(exec, 'trace', { action: 'start', screenshots, video }, { checkUrl: false, sessionIds })
        } catch (error) {
          await rm(folder, { recursive: true, force: true }).catch(() => {})
          throw error
        }
        traces.start(sessionId, { folder, sessionIds, screenshots, video })
        return { action: 'start', folder, screenshots, video: value?.video ?? (video ? { recording: true } : undefined) }
      }
      if (active === undefined) {
        const last = traces.finished.get(sessionId)
        throw fail('NOT_FOUND', last
          ? `no trace is recording; the last one stopped (${last.reason}) and its files are in ${last.folder}`
          : 'no trace is recording in this chat; start one with action "start"')
      }
      let finished
      let playwright
      try {
        finished = await finish(exec, active, 'browser_trace stop')
        if (args.playwright === true) playwright = await exportPlaywright(exec, active, finished.data)
        if (playwright?.spec) traces.tests.set(sessionId, { folder: active.folder })
      } finally {
        active.replay.clear()
      }
      const { data, json, html } = finished
      return {
        action: 'stop',
        folder: active.folder,
        html,
        json,
        ...(playwright ? { playwright } : {}),
        durationMs: data.durationMs,
        steps: data.steps.length,
        failedSteps: data.steps.filter(step => !step.ok).length,
        pictures: data.steps.filter(step => step.image).length,
        droppedSteps: data.droppedSteps,
        consoleErrors: data.console.filter(item => item.level === 'error').length,
        requests: data.requests.length,
        failedRequests: data.requests.filter(item => item.error || item.status >= 400).length,
        navigations: data.navigations.length,
        dialogs: data.dialogs.length,
        video: data.video,
        browserError: data.browserError,
      }
    },
    render: (args, value) => {
      if (value.action === 'results') return resultsText(value)
      if (value.action === 'status') {
        if (!value.active) return value.lastFolder ? `No trace is recording. The last one stopped (${value.lastReason}); its files are in ${value.lastFolder}.` : 'No trace is recording in this chat.'
        return `A trace is recording into ${value.folder}: ${value.steps} step(s) in ${seconds(value.elapsedMs)}${value.video ? ', with video' : ''}${value.screenshots ? '' : ', without pictures'}.`
      }
      if (value.action === 'start') {
        const video = value.video?.error ? ` Video is off: ${value.video.error}.` : value.video ? ' Video is recording while the DSH window is on screen.' : ''
        return `Trace started; it will be written to ${value.folder} on stop.${value.screenshots ? ' Each step that changes the page keeps a picture.' : ''}${video}`
      }
      const lines = [
        `Trace written to ${value.folder} (${seconds(value.durationMs)}): open ${value.html}`,
        `Steps: ${value.steps}${value.failedSteps ? ` (${value.failedSteps} failed)` : ''}, pictures: ${value.pictures}${value.droppedSteps ? `, ${value.droppedSteps} later step(s) not kept` : ''}.`,
        `Browser: ${value.navigations} page load(s), ${value.requests} request(s)${value.failedRequests ? ` (${value.failedRequests} failed)` : ''}, ${value.consoleErrors} console error(s), ${value.dialogs} dialog(s).`,
        value.video?.path ? `Video: ${value.video.path}${value.video.truncated ? ' (cut at the size limit)' : ''}` : value.video?.error ? `No video: ${value.video.error}.` : '',
        value.browserError ? `Note: ${value.browserError}.` : '',
        `Data for tools: ${value.json}`,
        ...playwrightLines(value.playwright, kit.name('trace')),
      ]
      return lines.filter(Boolean).join('\n')
    },
  }]
}
