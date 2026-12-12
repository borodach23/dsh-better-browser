/** Session and utility tools: highlight, emulation, PDF, lock, user hand-off, storage, user selections. */
import { Buffer } from 'node:buffer'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fail } from '../errors.js'
import { flowTrace, playwrightTest } from '../playwright.js'
import { truncate } from '../policy.js'
import { arr, bool, int, num, obj, oneOf, str } from '../schema.js'
import { boundedJson, pageLine, sizeText, untrusted } from '../render.js'
import { captureRoot, downloadFolder, downloadName, openDownload, safeStem, traceFolder, writeCapture } from '../captures.js'
import { askStep, questionLocale } from '../questions.js'
import { listStates, readState, stateFolder, stateLine, stateName, stateSummary, validState, writeState } from '../state.js'
import { transferTimeoutMs } from '../transfers.js'
import { P, sessionCandidates, targetOf } from './kit.js'
import { newTraceFolder, playwrightLines } from './trace.js'

const STORAGE_AREAS = ['cookies', 'localStorage', 'sessionStorage']

/** Time a page gets to find a file and answer with its name and size. */
const DOWNLOAD_PREPARE_MS = 120_000

/** How long a hand-off waits for the window to refuse it before it also asks in the chat. */
const QUESTION_DELAY_MS = 300

/** One line per DSH patch channel, for browser_session info. */
function capabilityLines(caps, prefix) {
  if (caps === undefined) return []
  const line = (on, what) => `${on ? 'yes' : 'no '} — ${what}`
  const lines = [
    line(caps.frameInput, 'real clicks and keys in frames of other sites, touch taps and swipes'),
    line(caps.profiler, 'CPU profiles and engine metrics (browser_profile)'),
    line(caps.focus, 'the page stays focused while the user types in DSH'),
    line(caps.emulation, 'color scheme, media, timezone, locale, pixel ratio, CPU and network emulation (browser_emulate)'),
    line(caps.touchDevice, 'phones and tablets as touch devices: mobile viewport, coarse pointer, no hover (browser_emulate)'),
    line(caps.early, 'request mocks and the emulated position from the first request of a page (browser_mock, browser_emulate geolocation)'),
    line(caps.drag, 'real drag-and-drop, HTML5 drags included, in the background (browser_drag)'),
    line(caps.coverage, 'which JavaScript of a page runs and how much never does (browser_profile coverage)'),
    line(caps.clientHints, 'emulated phones and tablets report their platform and model in Client Hints and navigator.userAgentData'),
    line(caps.earlySockets && caps.closedShadow, 'WebSockets logged and mocked from the first connection, closed shadow roots in snapshots and refs, and a popup\'s opener from its first message'),
    line(caps.cookies, `the tab's cookie jar itself, HttpOnly cookies included, for browser_storage and saved sign-ins (setting httpOnlyCookies: ${caps.jarCookies ? 'on' : 'off'})`),
    line(caps.network, `every request of the tab and of its frames of other sites, with failures, headers and bodies of any type (browser_network_requests; setting fullNetwork: ${caps.fullNetwork ? 'on' : 'off'})`),
    line(caps.fetch, `page loads, frames, scripts, styles, images, fonts and media answered or blocked in the browser (browser_mock with types; setting fullMocks: ${caps.fullMocks ? 'on' : 'off'})`),
    line(caps.frames, `what frames of other sites hold, in snapshots and refs, with passwords and card numbers masked inside the frame (browser_snapshot; setting crossSiteFrames: ${caps.crossSiteFrames ? 'on' : 'off'})`),
    line(caps.memory, `memory leaks: the JS heap, DOM nodes and listeners after garbage collection and the functions that allocated what stays, never what the memory holds (browser_profile memory; setting memoryProfiling: ${caps.memoryProfiling ? 'on' : 'off'})`),
    line(caps.proxy, 'a proxy of the tabs other than the system one, or none (settings proxyMode and proxyServer, and browser_proxy)'),
  ]
  const patched = caps.frameInput || caps.profiler || caps.focus || caps.emulation || caps.early
  const state = !patched ? 'not installed (scripts/dsh-patch.mjs adds these)'
    : caps.current ? 'installed'
    : 'installed, older than the plugin (the user updates it with npm run dsh:patch while DSH is closed)'
  return [`DSH patch: ${state}`, ...lines.map(text => `  ${text.replace(/\bbrowser_/g, prefix)}`)]
}

/** "HttpOnly, Secure, SameSite=Lax, .example.com/, session" for a cookie of the tab's cookie jar. */
function cookieFlags(item) {
  return [
    item.httpOnly ? 'HttpOnly' : '',
    item.secure ? 'Secure' : '',
    item.sameSite && item.sameSite !== 'unset' ? `SameSite=${item.sameSite}` : '',
    `${item.domain}${item.path ?? '/'}`,
    item.expires === 'session' ? 'session' : item.expires ? `until ${item.expires}` : '',
  ].filter(Boolean).join(', ')
}

export const DEVICES = ['desktop', 'laptop', 'tablet', 'iphone-se', 'iphone-15', 'pixel-8', 'ipad']
const ENVIRONMENT_KEYS = ['colorScheme', 'reducedMotion', 'forcedColors', 'contrast', 'media', 'timezone', 'locale', 'geolocation', 'deviceScaleFactor', 'cpuThrottling', 'network', 'permissions', 'clipboard']
const PERMISSION_ANSWERS = ['granted', 'denied', 'prompt', 'none']
const NETWORK_PRESETS = ['offline', 'slow-3g', 'fast-3g', 'fast-4g', 'custom', 'none']

/** The environment part of browser_emulate's arguments, as the client takes it. */
function environmentOf(args) {
  const env = {}
  for (const key of ENVIRONMENT_KEYS) {
    if (key !== 'network' && args[key] !== undefined) env[key] = args[key]
  }
  const limits = Object.fromEntries(['latencyMs', 'downloadKbps', 'uploadKbps'].filter(key => args[key] !== undefined).map(key => [key, args[key]]))
  const custom = Object.keys(limits).length > 0
  if (args.network !== undefined || custom) {
    const preset = args.network ?? 'custom'
    if (custom && preset !== 'custom') throw fail('INVALID_ARGS', 'latencyMs, downloadKbps and uploadKbps go with network "custom"')
    if (preset === 'custom' && !custom) throw fail('INVALID_ARGS', 'network "custom" needs latencyMs, downloadKbps or uploadKbps')
    env.network = { preset, ...limits }
  }
  return env
}

function networkLine(network) {
  if (network.preset !== 'custom') return `network ${network.preset}`
  const parts = [
    network.latencyMs ? `${network.latencyMs} ms latency` : '',
    network.downloadKbps ? `${network.downloadKbps} kbit/s down` : '',
    network.uploadKbps ? `${network.uploadKbps} kbit/s up` : '',
  ]
  return `network ${parts.filter(Boolean).join(', ') || 'without limits'}`
}

/** "dark color scheme, time zone Asia/Tokyo, …" */
function environmentLine(env) {
  const parts = []
  if (env.colorScheme) parts.push(`${env.colorScheme} color scheme`)
  if (env.reducedMotion) parts.push(`prefers-reduced-motion: ${env.reducedMotion}`)
  if (env.forcedColors) parts.push(`forced-colors: ${env.forcedColors}`)
  if (env.contrast) parts.push(`prefers-contrast: ${env.contrast}`)
  if (env.media) parts.push(`${env.media} media`)
  if (env.timezone) parts.push(`time zone ${env.timezone}`)
  if (env.locale) parts.push(`locale ${env.locale}`)
  if (env.geolocation) parts.push(`location ${env.geolocation.latitude}, ${env.geolocation.longitude} (±${env.geolocation.accuracy} m)`)
  if (env.deviceScaleFactor) parts.push(`pixel ratio ${env.deviceScaleFactor}`)
  if (env.cpuThrottling) parts.push(`CPU ${env.cpuThrottling}× slower`)
  if (env.network) parts.push(networkLine(env.network))
  const answers = { granted: 'allowed', denied: 'blocked', prompt: 'dismissed' }
  for (const [name, value] of Object.entries(env.permissions ?? {})) parts.push(`${name} ${answers[value] ?? value}`)
  if (typeof env.clipboard === 'string') parts.push(`the emulated clipboard holds ${/^‹\d+ characters›$/.test(env.clipboard) ? env.clipboard.slice(1, -1) : `${[...env.clipboard].length} characters`}`)
  return parts.join(', ')
}

/** "3 min ago", "2 h ago", "4 d ago" */
function ago(at) {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000))
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`
  return `${Math.round(minutes / 1440)} d ago`
}

/** @param {ReturnType<typeof import('./kit.js').createKit>} kit */
export function sessionTools(kit) {
  const { config, captures, core } = kit
  const states = config.storageState !== 'never'
  const readMode = config.mode === 'read'
  const valueAccess = config.allowEvaluate === 'never' ? 'Only "list" is allowed (allowEvaluate: never).'
    : `${readMode ? 'Read mode blocks set and delete. ' : ''}Value operations ${config.allowEvaluate === 'ask' ? 'require approval outside evaluateHosts' : 'run without asking'}.`
  const stateAccess = readMode
    ? `Read mode blocks load_state. save_state ${config.storageState === 'ask' ? 'asks for approval' : 'runs without asking'}.`
    : config.storageState === 'ask' ? 'Both ask the user first.' : 'Both run without asking (storageState: allow).'

  /** First chat id that holds user selections, falling back to the calling chat. */
  function selectionSession(exec) {
    const ids = sessionCandidates(exec)
    return ids.find(id => captures.list(id).length > 0) ?? ids[0] ?? 'anonymous'
  }

  /** The project's folder of saved sign-ins; there is none without a project. */
  async function statesOf(exec) {
    const workspace = await kit.workspace(exec, false)
    if (!workspace) throw fail('UNAVAILABLE', 'saved sign-ins live in the project folder (.dsh/browser/state), and this chat has no project')
    return stateFolder(workspace)
  }

  async function saveState(args, exec) {
    const name = stateName(args.name)
    const folder = await statesOf(exec)
    const value = await kit.run(exec, 'stateCollect', { tabId: args.tabId, ...(args.sites?.length ? { sites: args.sites } : {}) }, { timeoutMs: 60_000 })
    const state = validState(value.state, 'what the browser gave')
    const summary = stateSummary(state)
    if (summary.cookies === 0 && summary.origins.length === 0) {
      throw fail('NOT_FOUND', value.jar
        ? `the cookie jar has no cookies of the tab's site and its pages no localStorage${args.sites?.length ? ' on the sites given' : ''}`
        : `the tab's site has no cookies readable by JavaScript and no localStorage${args.sites?.length ? ' on the sites given' : ''}; a sign-in kept only in HttpOnly cookies needs the setting httpOnlyCookies and the cookie channel of the DSH patch`)
    }
    const replaces = (await listStates(folder)).some(item => item.name === name)
    if (config.storageState === 'ask') {
      await kit.gate.confirm(exec, `save the sign-in of ${stateLine(summary)} into the project file .dsh/browser/state/${name}.json${replaces ? ', replacing the one saved under that name' : ''}. The file holds login tokens: whoever has it can use these sites as you`, 'storageState')
    }
    const path = await writeState(folder, name, state)
    return { action: 'save_state', name, path, tabId: value.tabId, url: value.url, title: value.title, tabs: value.tabs, skipped: value.skipped ?? [], jar: value.jar === true, summary }
  }

  async function loadState(args, exec) {
    if (config.mode === 'read') throw fail('POLICY_DENIED', 'the browser plugin is in read mode (setting mode), so a saved sign-in cannot be loaded')
    const name = stateName(args.name)
    const { path, state } = await readState(await statesOf(exec), name)
    const summary = stateSummary(state)
    if (config.storageState === 'ask') {
      await kit.gate.confirm(exec, `load the saved sign-in "${name}" (${stateLine(summary)}) into the browser of this chat; it replaces cookies and stored values of the same names there`, 'storageState')
    }
    const sessionIds = sessionCandidates(exec)
    const target = core.pick(sessionIds)
    if (target === undefined) throw fail('NO_CLIENT', 'DSH Desktop is not connected to the browser plugin')
    const token = core.putBlob({ clientId: target.client.clientId, name: `${name}.json`, mime: 'application/json', bytes: new TextEncoder().encode(JSON.stringify(state)) })
    const value = await kit.run(exec, 'stateApply', { tabId: args.tabId, token }, {
      clientId: target.client.clientId,
      sessionIds: target.sessionId === undefined ? sessionIds : [target.sessionId],
      timeoutMs: 60_000,
    })
    return { action: 'load_state', name, path, summary, ...value }
  }

  return [
    {
      suffix: 'highlight',
      description: 'Scroll a ref or selector into view and outline it for the user, optionally with a label. Omit both to clear the highlight.',
      parameters: obj({
        tabId: P.tabId,
        ref: P.ref,
        selector: P.selector,
        label: str('Text shown next to the outline.', { maxLength: 200 }),
        durationMs: int('How long to keep it (default 4000, max 60000; 0 keeps it until the next highlight).', { minimum: 0, maximum: 60_000 }),
      }),
      concurrent: true,
      async execute(args, exec) {
        return await kit.run(exec, 'highlight', { ...targetOf(args), label: args.label, durationMs: args.durationMs ?? 4000 })
      },
      render: (_args, value) => (value.cleared ? 'Highlight removed.' : `Highlighted ${value.description ?? 'the element'}.`),
    },
    {
      suffix: 'emulate',
      description: 'Inspect or emulate the device and environment in one tab. Changes persist until cleared or reset. Full touch emulation, media features, timezone, locale, pixel ratio and CPU/network throttling require the DSH patch.',
      parameters: obj({
        tabId: P.tabId,
        device: oneOf(DEVICES, 'Device preset.'),
        width: int('Viewport width in CSS pixels.', { minimum: 200, maximum: 3840 }),
        height: int('Viewport height in CSS pixels.', { minimum: 200, maximum: 2160 }),
        userAgent: str('User agent string; applied on the next load (the tab reloads).', { maxLength: 1000 }),
        touch: bool('Touch device (default: true for the phone and tablet presets, false otherwise); combine with width/height for a custom phone or tablet.'),
        zoom: num('Page zoom factor, 0.25–5.', { minimum: 0.25, maximum: 5 }),
        colorScheme: oneOf(['light', 'dark'], 'prefers-color-scheme.'),
        reducedMotion: oneOf(['reduce', 'no-preference'], 'prefers-reduced-motion.'),
        forcedColors: oneOf(['active', 'none'], 'forced-colors (Windows high contrast).'),
        contrast: oneOf(['more', 'less', 'no-preference'], 'prefers-contrast.'),
        media: oneOf(['screen', 'print'], 'CSS media type; print shows the print styles.'),
        timezone: str('IANA time zone, e.g. "Asia/Tokyo"; Date and Intl use it.', { pattern: '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$', maxLength: 64 }),
        locale: str('Language tag, e.g. "de-DE": Intl formatting, navigator.language and the Accept-Language header.', { pattern: '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$', maxLength: 35 }),
        geolocation: obj({
          latitude: num('Latitude in degrees.', { minimum: -90, maximum: 90 }),
          longitude: num('Longitude in degrees.', { minimum: -180, maximum: 180 }),
          accuracy: num('Accuracy in meters (default 50).', { minimum: 0, maximum: 100_000 }),
        }, ['latitude', 'longitude'], 'Position that navigator.geolocation reports; the page sees the permission as granted.'),
        deviceScaleFactor: num('Device pixel ratio, 0.5–4 (window.devicePixelRatio, srcset and resolution media queries).', { minimum: 0.5, maximum: 4 }),
        cpuThrottling: num('CPU slowdown factor, 1–20 (1 turns it off).', { minimum: 1, maximum: 20 }),
        network: oneOf(NETWORK_PRESETS, 'Use none to stop throttling. custom requires latencyMs, downloadKbps or uploadKbps; any such limit implies custom.'),
        latencyMs: int('Extra round-trip latency for network "custom".', { minimum: 0, maximum: 60_000 }),
        downloadKbps: int('Download limit in kbit/s for network "custom".', { minimum: 1, maximum: 1_000_000 }),
        uploadKbps: int('Upload limit in kbit/s for network "custom".', { minimum: 1, maximum: 1_000_000 }),
        permissions: obj({
          notifications: oneOf(PERMISSION_ANSWERS, 'Notification.requestPermission, Notification.permission and notifications the page shows.'),
          camera: oneOf(PERMISSION_ANSWERS, 'getUserMedia video: granted gives a synthetic camera picture.'),
          microphone: oneOf(PERMISSION_ANSWERS, 'getUserMedia audio: granted gives a quiet synthetic tone.'),
          clipboard: oneOf(PERMISSION_ANSWERS, 'navigator.clipboard reads and writes, copy, cut and paste.'),
        }, [], 'Simulated answers only. prompt simulates dismissal; none removes an override. Omitted permissions stay unchanged.'),
        clipboard: str('Text on the emulated clipboard (implies clipboard access granted); the page reads it with navigator.clipboard or a paste and replaces it when it copies.', { maxLength: 10_000 }),
        clear: arr(oneOf(ENVIRONMENT_KEYS, 'Setting name.'), 'Environment settings to remove.', { maxItems: ENVIRONMENT_KEYS.length }),
        reset: bool('Remove all emulation: device, zoom and environment.'),
      }),
      async execute(args, exec) {
        const { tabId, device, width, height, userAgent, touch, zoom, clear, reset } = args
        const value = await kit.run(exec, 'emulate', { tabId, device, width, height, userAgent, touch, zoom, clear, reset, environment: environmentOf(args) })
        // what the page copied is page data: browser_console_messages shows it as such
        const clipboard = value?.environment?.clipboard
        return typeof clipboard === 'string' ? { ...value, environment: { ...value.environment, clipboard: `‹${[...clipboard].length} characters›` } } : value
      },
      render: (_args, value) => {
        const touch = !value.emulation?.touch ? '' : value.touchDevice
          ? ' as a touch device (mobile viewport, coarse pointer, no hover, touch events)'
          : ` with touch events only (${!value.patched ? 'without the DSH patch' : value.touchPatched === false ? 'the DSH patch is older than the plugin, and the user updates it with npm run dsh:patch while DSH is closed' : 'the browser refused the touch device'}: the page still sees a mouse with hover and a desktop viewport)`
        const view = value.emulation?.active
          ? `Emulating ${value.emulation.device ?? 'custom'} ${value.emulation.width}x${value.emulation.height}${value.emulation.userAgent ? ' with a custom user agent' : ''}${touch}; zoom ${value.zoom ?? 1}.${value.fitted ? ' The view is scaled down to fit the panel.' : ''}`
          : `No device emulation; zoom ${value.zoom ?? 1}.`
        const line = environmentLine(value.environment ?? {})
        return line ? `${view}\nPage environment: ${line}. The user sees a notice about it in the tab.` : view
      },
    },
    {
      suffix: 'pdf_save',
      description: 'Print the current page to a PDF in the capture directory. Returns the saved path and byte count.',
      parameters: obj({
        tabId: P.tabId,
        landscape: bool('Landscape orientation.'),
        printBackground: bool('Include background graphics (default true).'),
        pageSize: oneOf(['A4', 'Letter', 'Legal', 'A3', 'Tabloid'], 'Paper size; default A4.'),
        fileName: str('File name stem (without extension).', { maxLength: 60 }),
      }),
      timeoutMs: 90_000,
      async execute(args, exec) {
        const value = await kit.run(exec, 'pdf', {
          tabId: args.tabId,
          landscape: args.landscape === true,
          printBackground: args.printBackground !== false,
          pageSize: args.pageSize ?? 'A4',
        }, { timeoutMs: 75_000 })
        const bytes = Buffer.from(typeof value.pdfBase64 === 'string' ? value.pdfBase64 : '', 'base64')
        if (bytes.byteLength === 0) throw fail('PDF_FAILED', 'the browser returned an empty PDF')
        const root = captureRoot(config.captureDir, await kit.workspace(exec))
        const path = await writeCapture(root, sessionCandidates(exec)[0], `${safeStem(args.fileName ?? value.title, 'page')}-${Date.now().toString(36)}.pdf`, new Uint8Array(bytes))
        return { tabId: value.tabId, url: value.url, title: value.title, path, bytes: bytes.byteLength }
      },
      render: (_args, value) => `Saved ${pageLine(value)} as PDF (${Math.ceil((value.bytes ?? 0) / 1024)} KB): ${value.path}`,
    },
    ...(config.downloads === 'never' ? [] : [{
      suffix: 'download',
      description: `Save the last page download, a link, media, canvas PNG or url without overwriting files. Returns the path. Cross-site resources require CORS; form submissions are not caught. ${config.downloads === 'ask' ? 'Asks the user before saving.' : 'Saves without asking.'} Limit ${sizeText(config.maxDownloadBytes)} (setting maxDownloadBytes).`,
      parameters: obj({
        tabId: P.tabId,
        ref: P.ref,
        selector: P.selector,
        url: str('Address of the file: a path or URL on the same site, blob: or data:.', { maxLength: 100_000 }),
        fileName: str('Save under this name; the file\'s extension is added when the name has none.', { maxLength: 120 }),
      }),
      timeoutMs: DOWNLOAD_PREPARE_MS + transferTimeoutMs(config.maxDownloadBytes),
      async execute(args, exec) {
        const sessionIds = sessionCandidates(exec)
        const target = core.pick(sessionIds)
        if (target === undefined) throw fail('NO_CLIENT', 'DSH Desktop is not connected to the browser plugin')
        // Every step goes to the window whose page holds the prepared file.
        const pin = { clientId: target.client.clientId, sessionIds: target.sessionId === undefined ? sessionIds : [target.sessionId] }
        const value = await kit.run(exec, 'download', { ...targetOf(args), ...(args.url === undefined ? {} : { url: args.url }), maxBytes: config.maxDownloadBytes }, { ...pin, timeoutMs: DOWNLOAD_PREPARE_MS })
        const file = value.file ?? {}
        if (typeof file.id !== 'string') throw fail('CLIENT_OUTDATED', 'the DSH window runs an older version of the browser plugin; restart DSH so that both halves match')
        const prepared = { tabId: value.tabId, id: file.id }
        const size = Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : undefined
        let sink
        let committed = false
        try {
          if (size !== undefined && size > config.maxDownloadBytes) throw fail('TOO_LARGE', `the file has ${size} bytes, over the limit of ${config.maxDownloadBytes} (setting maxDownloadBytes)`)
          const name = downloadName(args.fileName, file.name, file.mime)
          const workspace = await kit.workspace(exec, false)
          const folder = downloadFolder(workspace)
          if (config.downloads === 'ask') {
            let from = ''
            try { from = new URL(file.url).host } catch { from = '' }
            const amount = size === undefined ? `size unknown, at most ${sizeText(config.maxDownloadBytes)}` : sizeText(size)
            await kit.gate.confirm(exec, `save the file "${name}" (${amount}, ${file.mime || 'unknown type'}) from ${from || 'the page'} into ${workspace ? 'the project folder .dsh/browser/downloads' : folder}`, 'downloads')
          }
          sink = await openDownload(folder, name)
          const token = kit.transfers.accept(pin.clientId, sink, config.maxDownloadBytes)
          let pulled
          let written
          try {
            pulled = await kit.runTransfer(exec, token, 'download', { ...prepared, phase: 'pull', token, ...(size === undefined ? {} : { size }) }, { ...pin, charge: false, timeoutMs: transferTimeoutMs(size ?? config.maxDownloadBytes) })
          } finally {
            written = kit.transfers.written(token)
            kit.transfers.close(token)
          }
          if (pulled?.bytes !== written || (file.exact === true && written !== size)) {
            throw fail('DOWNLOAD_FAILED', `the file arrived incomplete (${written} of ${size ?? pulled?.bytes ?? 'unknown'} bytes)`)
          }
          const path = await sink.commit()
          committed = true
          return { tabId: value.tabId, url: value.url, title: value.title, path, bytes: written, mime: file.mime, source: file.source, fileUrl: file.url }
        } catch (error) {
          if (!committed) await sink?.abort()
          // The page holds the prepared file until it is pulled or dropped; the tool call may be cancelled already.
          kit.run(exec, 'download', { ...prepared, phase: 'drop' }, { ...pin, charge: false, checkUrl: false, timeoutMs: 10_000, signal: AbortSignal.timeout(10_000) }).catch(() => {})
          throw error
        }
      },
      render: (_args, value) => `Saved ${sizeText(value.bytes ?? 0)} (${value.mime || 'unknown type'}, from the ${value.source ?? 'page'}) to ${value.path}\n${untrusted(value.url, `file address: ${truncate(value.fileUrl ?? '', 500)}`)}`,
    }]),
    {
      suffix: 'storage',
      description: `List site storage metadata without values or work with a named, non-sensitive test entry. Never read secrets or manipulate sign-in data. ${valueAccess}`,
      parameters: obj({
        tabId: P.tabId,
        action: oneOf(['list', 'get', 'set', 'delete'], 'list shows metadata without approval; get reads a value; set writes and delete removes a named entry.'),
        area: oneOf(STORAGE_AREAS, 'Which storage; list shows all three when omitted, the other actions need it.'),
        name: str('Required for set and delete. Always narrow get to a known non-sensitive key; omitting it can expose unrelated data.', { maxLength: 500 }),
        value: str('Value for set; cookie values must be encoded (no spaces, quotes, commas, semicolons).', { maxLength: 100_000 }),
        cookie: obj({
          path: str('Cookie path (default /).', { maxLength: 500 }),
          domain: str('Cookie domain (default: the page host only).', { maxLength: 253 }),
          maxAgeSeconds: int('Lifetime in seconds; omit for a session cookie.', { minimum: 0, maximum: 400 * 24 * 3600 }),
          sameSite: oneOf(['lax', 'strict', 'none'], 'SameSite attribute (none implies secure).'),
          secure: bool('Send only over https.'),
          httpOnly: bool('Hide the cookie from page scripts; requires httpOnlyCookies and the DSH cookie channel.'),
        }, [], 'Cookie attributes for set and delete.'),
      }, ['action']),
      async execute(args, exec) {
        if (args.action !== 'list' && config.allowEvaluate === 'never') throw fail('POLICY_DENIED', 'reading and changing stored values is turned off (setting allowEvaluate is never); only "list" works')
        if ((args.action === 'set' || args.action === 'delete') && config.mode === 'read') throw fail('POLICY_DENIED', 'the browser plugin is in read mode (setting mode), so stored values cannot be changed')
        if (args.action !== 'list' && args.area === undefined) throw fail('INVALID_ARGS', `${args.action} needs area (cookies, localStorage or sessionStorage)`)
        if ((args.action === 'set' || args.action === 'delete') && !args.name) throw fail('INVALID_ARGS', `${args.action} needs name`)
        return await kit.run(exec, 'storage', {
          tabId: args.tabId,
          action: args.action,
          area: args.area,
          name: args.name,
          value: args.value,
          cookie: args.cookie,
          scripts: kit.scriptPolicy(),
        })
      },
      render: (args, value) => {
        if (args.action === 'list') {
          const lines = Object.entries(value.areas ?? {}).map(([area, info]) => {
            if (info.error) return `${area}: ${info.error}`
            if (!info.count) return `${area}: empty`
            const items = (info.items ?? []).map(item => `${item.name} (${item.size} chars${item.domain === undefined ? '' : `; ${cookieFlags(item)}`})`).join(', ')
            return `${area} (${info.count}): ${items}${info.count > (info.items ?? []).length ? ', …' : ''}`
          })
          return `Storage of ${value.origin} in ${pageLine(value)}${value.jar ? ' (cookies from the cookie jar, HttpOnly ones included)' : ''}:\n${untrusted(value.url, lines.join('\n'))}`
        }
        if (args.action === 'get') {
          const items = value.items ?? []
          const body = items.length === 0
            ? `nothing named ${JSON.stringify(args.name ?? '')}`
            : items.map(item => `${item.name} = ${item.value}${item.value.length < item.size ? ` (${item.size} chars in total)` : ''}${item.domain === undefined ? '' : ` [${cookieFlags(item)}]`}`).join('\n')
          return `${value.area} of ${value.origin}${value.jar ? ' from the cookie jar' : ''}${items.length < (value.total ?? 0) ? ` (first ${items.length} of ${value.total})` : ''}:\n${untrusted(value.url, body)}`
        }
        const verb = args.action === 'set' ? 'Set' : 'Deleted'
        return value.ok
          ? `${verb} ${value.area} "${truncate(value.name ?? '', 200)}" on ${value.origin}.`
          : `${verb === 'Set' ? 'Setting' : 'Deleting'} ${value.area} "${truncate(value.name ?? '', 200)}" on ${value.origin} did not take effect${value.note ? `: ${value.note}` : ''}.`
      },
      traceSummary: (args, value) => (args.action === 'get'
        ? `Read ${(value.items ?? []).length} ${value.area} value(s) of ${value.origin}; the values are not kept in the trace.`
        : undefined),
    },
    ...(config.mode === 'read' ? [] : [{
      suffix: 'lock',
      description: `Guard the page, menus and tab strip against accidental input this turn (autoLock: ${config.autoLock}). The user can always take control. Unlock allows shared input; use ${kit.name('request_user_action')} to wait for the user.`,
      parameters: obj({
        tabId: P.tabId,
        action: oneOf(['lock', 'unlock'], 'lock protects the tab and shows the control overlay; unlock enables shared input until turn end.'),
        message: str('Short status shown on the overlay.', { maxLength: 200 }),
      }, ['action']),
      async execute(args, exec) {
        return await kit.run(exec, 'lock', { tabId: args.tabId, action: args.action, message: args.message }, { checkUrl: false })
      },
      render: (_args, value) => (value.locked ? `Tab ${value.tabId} is locked for the agent.` : `Tab ${value.tabId} is unlocked.`),
    }]),
    {
      suffix: 'request_user_action',
      description: 'Hand the tab to the user and wait. Always use for CAPTCHA, sign-in, 2FA, payments and other sensitive steps. Never request secrets or automate these steps. Only done confirms completion; a reply is not confirmation.',
      parameters: obj({
        tabId: P.tabId,
        message: str('Brief instruction to act in the tab and select Done. Never ask for credentials or codes in chat.', { maxLength: 500 }),
        timeoutMs: int(`Wait time in milliseconds (default ${config.takeoverTimeoutMs}).`, { minimum: 10_000, maximum: 60 * 60_000 }),
      }, ['message']),
      timeoutMs: 60 * 60_000 + 60_000,
      async execute(args, exec) {
        const timeoutMs = Math.min(args.timeoutMs ?? config.takeoverTimeoutMs, 60 * 60_000)
        const locale = questionLocale(core.pick(sessionCandidates(exec))?.client.locale)
        const withCall = signal => (exec.signal === undefined ? signal : AbortSignal.any([exec.signal, signal]))
        // The banner above the tab and the question in the chat wait together; the first answer withdraws the other.
        const tab = new AbortController()
        const chat = new AbortController()
        const banner = kit.run(exec, 'takeover', { tabId: args.tabId, message: args.message, timeoutMs }, { timeoutMs: timeoutMs + 10_000, checkUrl: false, signal: withCall(tab.signal) })
          .then(value => ({ value }), error => ({ error }))
        // A missing tab or a window that cannot take the step fails at once: no question flashes in the chat then.
        const early = await Promise.race([banner, new Promise((resolve) => { setTimeout(resolve, QUESTION_DELAY_MS) })])
        const first = early ?? await Promise.race([
          banner,
          askStep(kit.service('userQuestions'), exec, args.message, locale, withCall(chat.signal)).then(answer => (answer === undefined ? banner : { answer })),
        ])
        if (first.answer === undefined) {
          chat.abort()
          if (first.error !== undefined) throw first.error
          return first.value
        }
        tab.abort(fail('CANCELLED', 'the user answered in the DSH chat'))
        await banner
        return { ...(args.tabId === undefined ? {} : { tabId: args.tabId }), ...first.answer, answeredIn: 'chat' }
      },
      render: (_args, value) => {
        const where = value.answeredIn === 'chat' ? ' in the DSH chat' : ''
        const said = value.note ? ` and said: "${truncate(value.note, 300)}"` : ''
        if (value.outcome === 'done') return `The user finished the step${where}${said}. ${value.url ? `Now: ${pageLine(value)}. ` : ''}Take a snapshot of non-sensitive content or verify the outcome before continuing.`
        if (value.outcome === 'replied') return `The user answered${where} instead of saying the step is done: "${truncate(value.note, 300)}". Do not assume completion or use secrets from a reply.`
        return `The user did not complete the step (${value.outcome}${where})${said}. Stop and ask how to proceed.`
      },
    },
    {
      suffix: 'session',
      description: `Inspect tabs, cookie scope, mode, settings and DSH patch support with info. clear_storage and reset reload affected tabs ${config.confirmActions === 'never' ? 'without asking' : 'after approval'}.${states ? ` Use save_state and load_state only on explicit request; project files are sensitive. ${stateAccess}` : ''}`,
      parameters: obj({
        action: oneOf(['info', 'clear_storage', 'reset', ...(states ? ['save_state', 'load_state'] : [])], `info reports status; clear_storage clears script-accessible site data; reset starts a fresh chat session and signs out.${states ? ' save_state writes Playwright storage state; load_state restores it.' : ''}`),
        tabId: P.tabId,
        ...(states ? {
          name: str('save_state and load_state: name of the saved sign-in, e.g. "admin" (default "default"); letters, digits, - and _.', { maxLength: 40 }),
          sites: arr(str('Site pattern: example.com (with subdomains), =host (that host only), *.example.com (subdomains only).', { maxLength: 253 }), 'save_state: the sites whose sign-in to save; default the tab\'s host with its subdomains.', { maxItems: 20 }),
        } : {}),
      }, ['action']),
      async execute(args, exec) {
        if (args.action === 'save_state' || args.action === 'load_state') {
          if (!states) throw fail('POLICY_DENIED', 'saving and loading sign-ins is turned off (setting storageState is never)')
          return args.action === 'save_state' ? await saveState(args, exec) : await loadState(args, exec)
        }
        if ((args.action === 'reset' || args.action === 'clear_storage') && config.confirmActions !== 'never') {
          await kit.gate.confirm(exec, args.action === 'reset'
            ? 'reset the browser session of this chat (all sites are logged out)'
            : 'clear the stored data of the current site in the browser')
        }
        const value = await kit.run(exec, 'session', { action: args.action, tabId: args.tabId }, { checkUrl: false })
        let saved
        if (args.action === 'info' && states) {
          const workspace = await kit.workspace(exec, false)
          saved = workspace ? await listStates(stateFolder(workspace)) : undefined
        }
        return {
          ...value,
          ...(saved === undefined ? {} : { states: saved }),
          host: {
            approval: kit.gate.available(),
            toolPrefix: config.toolPrefix,
            securityPreset: config.securityPreset,
            mode: config.mode,
            allowEvaluate: config.allowEvaluate,
            evaluateHosts: config.evaluateHosts.length,
            downloads: config.downloads,
            uploads: config.uploads,
            passwordFields: config.passwordFields,
            storageState: config.storageState,
            networkCapture: config.networkCapture,
            popupLink: config.popupLink,
            confirmActions: config.confirmActions,
            ...(kit.proxy === undefined ? {} : { proxy: kit.proxy.describe(), proxyProblem: kit.proxy.problem, agentProxy: config.agentProxy }),
          },
        }
      },
      render: (args, value) => {
        if (args.action === 'info') {
          const tabs = Array.isArray(value.tabs) ? value.tabs : []
          const host = value.host ?? {}
          return [
            `Cookie scope: ${value.cookieScope} (${value.scopeNote ?? ''})`,
            `Session generation: ${value.generation ?? 1}`,
            `Tabs: ${tabs.length === 0 ? 'none' : tabs.map(tab => `${tab.tabId}${tab.profile ? ` [profile ${tab.profile}]` : ''}${tab.proxy ? ` [proxy ${truncate(String(tab.proxy), 160)}]` : ''} ${truncate(tab.url || 'about:blank', 120)}`).join('; ')}`,
            `Chat on screen: ${value.mounted ? 'yes' : 'no'}; window visible: ${value.visible ? 'yes' : `no (screenshots and input may fail; ask the user to open DSH with ${kit.name('request_user_action')})`}`,
            `Security template: ${host.securityPreset === 'full' ? 'full access (no plugin approval prompts; site and task limits still apply)' : 'default'}; only the user may change settings`,
            `Mode: ${host.mode}; approval channel: ${host.approval ? 'available' : 'unavailable'}`,
            `Settings: guarded actions ${host.confirmActions}; navigation ${config.confirmNavigation}; JavaScript ${host.allowEvaluate}${host.allowEvaluate === 'ask' && host.evaluateHosts ? ` (${host.evaluateHosts} trusted site pattern(s) in evaluateHosts)` : ''}; downloads ${host.downloads}; uploads ${host.uploads}; password fields ${host.passwordFields}; saved sign-ins ${host.storageState}; network capture ${host.networkCapture}; popups linked to their page ${host.popupLink}`,
            ...(host.proxy === undefined ? [] : [`Default proxy: ${host.proxy}${host.proxyProblem ? `; problem: ${host.proxyProblem}` : ''}; the user sets it in DSH. ${host.agentProxy === 'never'
              ? 'The browser tools cannot change it (setting agentProxy: never)'
              : `${kit.name('proxy')} changes routing only at the user's request (${host.agentProxy === 'allow' ? 'without asking, agentProxy: allow' : 'set, direct and system need approval, agentProxy: ask'}); [proxy …] marks an override`}`]),
            ...(Array.isArray(value.states) ? [`Saved sign-ins (.dsh/browser/state): ${value.states.length === 0 ? 'none' : value.states.map(item => `${item.name} (${ago(item.savedAt)})`).join(', ')}`] : []),
            ...capabilityLines(value.capabilities, config.toolPrefix),
          ].join('\n')
        }
        if (args.action === 'save_state') {
          const skipped = (value.skipped ?? []).map(item => `${item.tabId} (${truncate(item.reason, 120)})`)
          return [
            `Saved the sign-in "${value.name}" from ${value.tabs ?? 1} tab(s): ${stateLine(value.summary)}.`,
            `File: ${value.path} (Playwright storageState; the folder has a .gitignore, so it stays out of git).`,
            skipped.length ? `Skipped tabs: ${skipped.join(', ')}.` : '',
            value.jar
              ? 'The cookies come from the cookie jar with their domain, path, expiry and flags, HttpOnly ones included.'
              : 'HttpOnly cookies are not in it: the page cannot read them. If the site keeps its session in one, loading this file will not sign in (the setting httpOnlyCookies with the DSH patch of plugin 1.7 saves them).',
          ].filter(Boolean).join('\n')
        }
        if (args.action === 'load_state') {
          const applied = (value.applied ?? []).map(item => (item.error
            ? `${item.tabId} ${item.origin}: failed (${truncate(item.error, 120)})`
            : `${item.tabId} ${item.origin}: ${item.cookies} cookie(s), ${item.values} stored value(s)${item.refused ? `, ${item.refused} refused by the browser` : ''}`))
          const waiting = [...(value.waiting?.hosts ?? []), ...(value.waiting?.origins ?? [])]
          return [
            `Loaded the sign-in "${value.name}" (${stateLine(value.summary)}).`,
            value.jar ? `Put ${value.jar.set} cookie(s) straight into the cookie jar, HttpOnly ones included${value.jar.refused ? `; ${value.jar.refused} refused by the browser` : ''}${value.jar.outside ? `; ${value.jar.outside} of sites the agent may not open left out` : ''}.` : '',
            applied.length ? `Put into ${applied.length} tab(s), which reload:\n${applied.map(line => `- ${line}`).join('\n')}` : 'No open tab is on its sites yet.',
            waiting.length ? `Waiting for a tab of this chat to open: ${[...new Set(waiting)].join(', ')}; that tab gets its part and reloads once.` : '',
            value.httpOnly ? `${value.httpOnly} HttpOnly cookie(s) were left out: the page cannot set them.` : '',
            value.expired ? `${value.expired} cookie(s) had expired and were left out.` : '',
          ].filter(Boolean).join('\n')
        }
        return args.action === 'reset'
          ? `Started a fresh browser session (generation ${value.generation}); ${value.reloaded ?? 0} tab(s) reloaded.`
          : `Cleared stored data of ${value.origin ?? 'the current site'}${value.note ? ` (${value.note})` : ''}.`
      },
    },
    {
      suffix: 'user_selections',
      description: 'Retrieve browser panel selections sent to this chat, including elements, regions, text, console errors, design edits and recorded flows. Use the ID in [browser selection s3].',
      parameters: obj({
        action: oneOf(['list', 'get', 'clear', 'playwright'], 'list summarizes selections (default); get returns details and any image; clear removes all selections; playwright exports a recorded flow without running it.'),
        id: str('Selection ID such as "s3". Defaults to the latest selection for get or the latest recorded flow for playwright.'),
      }),
      concurrent: true,
      async execute(args, exec) {
        const sessionId = selectionSession(exec)
        const action = args.action ?? 'list'
        if (action === 'clear') return { action, cleared: captures.clear(sessionId) }
        if (action === 'playwright') {
          const id = args.id ?? captures.list(sessionId).filter(item => item.kind === 'flow-recording').at(-1)?.id
          const item = id === undefined ? undefined : captures.get(sessionId, id)
          if (item === undefined || item.kind !== 'flow-recording') {
            throw fail('NOT_FOUND', id === undefined ? 'the user has not recorded a flow in this chat (Record in the browser panel)' : `browser selection ${id} is not a recorded flow; use action "list"`)
          }
          const { steps, replay } = flowTrace(item.data)
          if (steps.length === 0) throw fail('NOT_FOUND', `the flow ${item.id} has no steps a test can repeat`)
          const workspace = await kit.workspace(exec, false)
          const folder = await newTraceFolder(traceFolder(workspace), `flow-${item.id}`)
          const exported = playwrightTest(steps, replay, { title: `${item.id} ${item.title}`.trim(), startedAt: item.at, workspace })
          const spec = join(folder, 'test.spec.ts')
          const config = join(folder, 'playwright.config.ts')
          await writeFile(spec, exported.spec)
          await writeFile(config, exported.config)
          kit.traces?.tests.set(sessionCandidates(exec)[0] ?? 'anonymous', { folder })
          return {
            action,
            id: item.id,
            folder,
            playwright: { spec, config, env: exported.env.map(([name, what]) => ({ name, what })), baseURL: exported.baseURL, exported: exported.exported, comments: exported.comments.length },
          }
        }
        if (action === 'list') {
          return {
            action,
            items: captures.list(sessionId).map(item => ({ id: item.id, kind: item.kind, title: item.title, url: item.url, at: item.at, hasImage: item.imagePath !== undefined })),
          }
        }
        const id = args.id ?? captures.list(sessionId).at(-1)?.id
        const item = id === undefined ? undefined : captures.get(sessionId, id)
        if (item === undefined) throw fail('NOT_FOUND', `no browser selection ${id ?? ''} in this chat; use action "list"`)
        let stored
        if (item.imagePath !== undefined) {
          try {
            const bytes = await readFile(item.imagePath)
            const attachments = kit.service('attachments')
            if (typeof attachments?.saveImage === 'function') {
              const ref = await attachments.saveImage({ data: new Uint8Array(bytes), mediaType: 'image/png', name: `${item.id}.png` })
              stored = { attachmentId: ref.attachmentId, mediaType: ref.mediaType ?? 'image/png', bytes: ref.bytes ?? bytes.byteLength, ...(Number.isFinite(ref.width) ? { width: ref.width } : {}), ...(Number.isFinite(ref.height) ? { height: ref.height } : {}) }
            }
          } catch {
            stored = undefined
          }
        }
        return { action, item, ...(stored === undefined ? {} : { image: stored }) }
      },
      render: (args, value) => {
        if (value.action === 'clear') return `Removed ${value.cleared} selection(s).`
        if (value.action === 'playwright') return [`The flow ${value.id} recorded by the user is now a Playwright test in ${value.folder}.`, ...playwrightLines(value.playwright, kit.name('trace'))].filter(Boolean).join('\n')
        if (value.action === 'list') {
          const items = value.items ?? []
          return items.length === 0
            ? 'The user has not sent browser selections in this chat.'
            : items.map(item => `- ${item.id} ${item.kind}: ${truncate(item.title, 120)} — ${truncate(item.url, 200)}${item.hasImage ? ' [image]' : ''}`).join('\n')
        }
        const item = value.item
        const caption = `${item.id} ${item.kind} from ${truncate(item.pageTitle || item.url, 200)} (${item.url})${item.imagePath ? `\nimage: ${item.imagePath}` : ''}\n${untrusted(item.url, boundedJson(item.data, config.maxContentChars))}`
        return value.image === undefined ? caption : kit.imageBlocks(caption, { image: value.image })
      },
    },
  ]
}
