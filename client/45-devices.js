/* ---------------- devices ---------------- */

/** The engine's Chrome version, which Android user agents carry so they agree with the Client Hints. */
function engineChrome() {
  const match = /Chrome\/(\d+)\.([\d.]+)/.exec(String((globalThis.navigator && globalThis.navigator.userAgent) || ''))
  return match ? { major: match[1], full: `${match[1]}.${match[2]}` } : { major: '126', full: '126.0.0.0' }
}

const UA_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
const UA_IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
const UA_ANDROID = `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${engineChrome().major}.0.0.0 Mobile Safari/537.36`
const UA_ANDROID_TABLET = `Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${engineChrome().major}.0.0.0 Safari/537.36`

/** What a device tells through Client Hints and navigator.platform; Safari sends no brands. */
const HINTS_ANDROID = { platform: 'Android', platformVersion: '14.0.0', navigatorPlatform: 'Linux armv81' }
const HINTS_IOS = { platform: 'iOS', platformVersion: '17.5', safari: true }

const DEVICES = {
  desktop: { label: 'Desktop', width: 1440, height: 900 },
  laptop: { label: 'Laptop', width: 1280, height: 800 },
  tablet: { label: 'Android tablet', width: 800, height: 1280, userAgent: UA_ANDROID_TABLET, touch: true, hints: { ...HINTS_ANDROID, model: 'SM-X710', mobile: false } },
  ipad: { label: 'iPad Air', width: 820, height: 1180, userAgent: UA_IPAD, touch: true, hints: { ...HINTS_IOS, model: 'iPad', mobile: false, navigatorPlatform: 'iPad' } },
  'iphone-se': { label: 'iPhone SE', width: 375, height: 667, userAgent: UA_IPHONE, touch: true, hints: { ...HINTS_IOS, model: 'iPhone', mobile: true, navigatorPlatform: 'iPhone' } },
  'iphone-15': { label: 'iPhone 15', width: 393, height: 852, userAgent: UA_IPHONE, touch: true, hints: { ...HINTS_IOS, model: 'iPhone', mobile: true, navigatorPlatform: 'iPhone' } },
  'pixel-8': { label: 'Pixel 8', width: 412, height: 915, userAgent: UA_ANDROID, touch: true, hints: { ...HINTS_ANDROID, model: 'Pixel 8', mobile: true } },
}

/**
 * The user agent override of an emulated device preset with its Client Hints (patch level 2): the
 * engine's own brands and versions with the device's platform, model and mobile flag, so the hints
 * agree with its user agent string. Safari devices send no brands, as Safari has none.
 */
function deviceAgent(emulation) {
  const preset = emulation && Object.hasOwn(DEVICES, emulation.device) ? DEVICES[emulation.device] : undefined
  const hints = preset && preset.hints
  if (!hints || !emulation.userAgent || emulation.userAgent !== preset.userAgent) return undefined
  const chrome = engineChrome()
  const own = globalThis.navigator && globalThis.navigator.userAgentData && Array.isArray(globalThis.navigator.userAgentData.brands)
    ? globalThis.navigator.userAgentData.brands.filter(item => item && typeof item.brand === 'string' && typeof item.version === 'string').slice(0, 5)
    : []
  const brands = hints.safari ? [] : (own.length ? own.map(item => ({ brand: item.brand, version: item.version })) : [{ brand: 'Chromium', version: chrome.major }])
  const fullVersionList = brands.map(item => ({ brand: item.brand, version: item.version === chrome.major ? chrome.full : `${item.version}.0.0.0` }))
  return {
    userAgent: emulation.userAgent,
    platform: hints.navigatorPlatform,
    metadata: { brands, fullVersionList, fullVersion: hints.safari ? '' : chrome.full, platform: hints.platform, platformVersion: hints.platformVersion, architecture: '', model: hints.model, mobile: hints.mobile, bitness: '', wow64: false },
  }
}

/* ---------------- page environment ---------------- */

/** DevTools network conditions: latency in ms, throughput in bytes per second (-1 is unlimited). */
const NETWORK_PRESETS = {
  offline: { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  'slow-3g': { offline: false, latency: 2000, downloadThroughput: 50_000, uploadThroughput: 50_000 },
  'fast-3g': { offline: false, latency: 562.5, downloadThroughput: 180_000, uploadThroughput: 84_375 },
  'fast-4g': { offline: false, latency: 165, downloadThroughput: 1_012_500, uploadThroughput: 168_750 },
}
const NO_THROTTLING = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }

/** The DevTools command group of each emulated setting; geolocation and permissions are answered inside the page. */
const ENVIRONMENT_GROUPS = {
  colorScheme: 'media',
  reducedMotion: 'media',
  forcedColors: 'media',
  contrast: 'media',
  media: 'media',
  timezone: 'timezone',
  locale: 'locale',
  deviceScaleFactor: 'scale',
  cpuThrottling: 'cpu',
  network: 'network',
  geolocation: 'geo',
  permissions: 'perm',
  clipboard: 'perm',
}

/** Groups the page runtime answers itself: they need no DevTools and no patch. */
const PAGE_GROUPS = new Set(['geo', 'perm'])

function networkConditions(network) {
  if (!network) return NO_THROTTLING
  if (NETWORK_PRESETS[network.preset]) return NETWORK_PRESETS[network.preset]
  const throughput = kbps => (Number.isFinite(kbps) && kbps > 0 ? Math.round(kbps * 125) : -1)
  return { offline: false, latency: Number.isFinite(network.latencyMs) ? network.latencyMs : 0, downloadThroughput: throughput(network.downloadKbps), uploadThroughput: throughput(network.uploadKbps) }
}

/** "de-DE" becomes "de-DE,de" for navigator.languages; Chromium adds the q-values of the header itself. */
function acceptLanguageOf(locale) {
  const base = locale.split('-')[0]
  return base && base !== locale ? `${locale},${base}` : locale
}

/**
 * DevTools commands that bring the given groups of the page's environment to the state `env`. With
 * `device` (a touch device: its width and height, and the scale that fits it into the panel) the
 * metrics are a phone's or a tablet's: its size and screen, the mobile viewport (meta viewport,
 * overlay scrollbars) and touch support (coarse pointer, no hover, touch events). `untouch` turns
 * touch support off again; only a guest that had it gets the command, which older patches refuse.
 * `hints` comes from a patch that takes Client Hints: `hints.agent` is the device's user agent with
 * them (deviceAgent), or none for the guest's own, and it goes out with the device as well.
 */
function environmentCommands(env, groups, device, untouch = false, hints = undefined) {
  const commands = []
  if (groups.has('media')) {
    const features = [
      ['prefers-color-scheme', env.colorScheme],
      ['prefers-reduced-motion', env.reducedMotion],
      ['forced-colors', env.forcedColors],
      ['prefers-contrast', env.contrast],
    ].filter(([, value]) => value).map(([name, value]) => ({ name, value }))
    commands.push({ method: 'Emulation.setEmulatedMedia', params: { media: env.media || '', features } })
  }
  if (groups.has('timezone')) commands.push({ method: 'Emulation.setTimezoneOverride', params: { timezoneId: env.timezone || '' } })
  if (groups.has('locale')) commands.push({ method: 'Emulation.setLocaleOverride', params: env.locale ? { locale: env.locale } : {} })
  if (groups.has('locale') || (hints && groups.has('scale'))) {
    const agent = hints && hints.agent
    const own = agent ? { userAgent: agent.userAgent, platform: agent.platform, userAgentMetadata: agent.metadata } : { userAgent: '' }
    commands.push({ method: 'Emulation.setUserAgentOverride', params: env.locale ? { ...own, acceptLanguage: acceptLanguageOf(env.locale) } : own })
  }
  if (groups.has('scale')) {
    if (device) {
      commands.push({ method: 'Emulation.setDeviceMetricsOverride', params: { width: device.width, height: device.height, deviceScaleFactor: env.deviceScaleFactor || 0, mobile: true, scale: device.scale, screenWidth: device.width, screenHeight: device.height } })
    } else {
      commands.push(env.deviceScaleFactor
        ? { method: 'Emulation.setDeviceMetricsOverride', params: { width: 0, height: 0, deviceScaleFactor: env.deviceScaleFactor, mobile: false } }
        : { method: 'Emulation.clearDeviceMetricsOverride', params: {} })
    }
    if (device) commands.push({ method: 'Emulation.setTouchEmulationEnabled', params: { enabled: true, maxTouchPoints: 5 } })
    else if (untouch) commands.push({ method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false } })
  }
  if (groups.has('cpu')) commands.push({ method: 'Emulation.setCPUThrottlingRate', params: { rate: env.cpuThrottling || 1 } })
  if (groups.has('network')) commands.push({ method: 'Network.emulateNetworkConditions', params: networkConditions(env.network) })
  return commands
}

/** Groups whose settings differ between two environments. */
function environmentChanges(before, after) {
  const groups = new Set()
  for (const [key, group] of Object.entries(ENVIRONMENT_GROUPS)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) groups.add(group)
  }
  return groups
}

/** Groups that hold a setting, to restore on a new guest. */
function environmentGroups(env) {
  return new Set(Object.keys(ENVIRONMENT_GROUPS).filter(key => env[key] !== undefined).map(key => ENVIRONMENT_GROUPS[key]))
}

/** The banner's list of what the agent emulates, in the user's language. */
function environmentText(env) {
  const items = []
  for (const key of ['colorScheme', 'reducedMotion', 'forcedColors', 'contrast', 'media']) {
    if (env[key]) items.push(t(`env.${key}.${env[key]}`))
  }
  if (env.timezone) items.push(t('env.timezone', { value: env.timezone }))
  if (env.locale) items.push(t('env.locale', { value: env.locale }))
  if (env.geolocation) items.push(t('env.geolocation', { value: `${env.geolocation.latitude}, ${env.geolocation.longitude}` }))
  if (env.deviceScaleFactor) items.push(t('env.deviceScaleFactor', { value: env.deviceScaleFactor }))
  if (env.cpuThrottling) items.push(t('env.cpuThrottling', { value: env.cpuThrottling }))
  if (env.network) {
    const network = env.network
    items.push(NETWORK_PRESETS[network.preset]
      ? t(`env.network.${network.preset}`)
      : t('env.network.custom', { value: [network.latencyMs ? `${network.latencyMs} ms` : '', network.downloadKbps ? `↓${network.downloadKbps} kbit/s` : '', network.uploadKbps ? `↑${network.uploadKbps} kbit/s` : ''].filter(Boolean).join(', ') }))
  }
  for (const [name, value] of Object.entries(env.permissions || {})) items.push(t(`env.permission.${name}`, { value: t(`env.permission.${value}`) }))
  if (typeof env.clipboard === 'string') items.push(t('env.clipboard', { value: [...env.clipboard].length }))
  return items.join(', ')
}

/* ---------------- user agent ---------------- */

/**
 * The auto setting uses a reduced desktop UA based on the engine's major
 * version. This changes the UA string only; Client Hints stay native.
 */
function cleanRealUserAgent(native) {
  const text = String(native || '')
  const version = /(?:Headless)?Chrome\/(\d+)(?:\.\d+){0,3}/.exec(text)
  if (!version) return undefined
  const platform = /\(([^)]*)\)/.exec(text)
  const inside = platform && platform[1] ? platform[1] : 'Windows NT 10.0; Win64; x64'
  const frozen = /Windows/.test(inside) ? 'Windows NT 10.0; Win64; x64'
    : /Macintosh|Mac OS X/.test(inside) ? 'Macintosh; Intel Mac OS X 10_15_7'
      : /Linux|X11/.test(inside) && !/Android/.test(inside) ? 'X11; Linux x86_64'
        : inside
  return `Mozilla/5.0 (${frozen}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version[1]}.0.0.0 Safari/537.36`
}

/** What to present: a custom string, the cleaned engine one ('auto'), or none ('off' → native). */
function resolveUserAgent(native) {
  const setting = settings().userAgent
  if (setting === 'off' || setting === '') return undefined
  if (typeof setting === 'string' && setting !== 'auto') return setting
  return cleanRealUserAgent(native) || undefined
}
