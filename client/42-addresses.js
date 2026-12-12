/* ---------------- addresses and agent policy ---------------- */

const LOCAL_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback'])

function bareHost(hostname) {
  return String(hostname == null ? '' : hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function isLocalHostname(hostname) {
  const host = bareHost(hostname)
  if (LOCAL_NAMES.has(host) || host.endsWith('.localhost')) return true
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true
  return host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0.0.0.0'
}

function isPrivateHostname(hostname) {
  const host = bareHost(hostname)
  if (isLocalHostname(host)) return true
  if (/\.(local|lan|internal|intranet|home|corp)$/.test(host)) return true
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
  }
  return host.includes(':') && (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host))
}

/** Same grammar as the host's policy module: `*`, `example.com`, `*.x`, `=host`, `:port`, `<local>`, `<private>`. */
function matchHostPattern(pattern, url) {
  const value = String(pattern == null ? '' : pattern).trim().toLowerCase()
  if (value === '') return false
  if (value === '*') return true
  const hostname = bareHost(url.hostname)
  if (value === '<local>') return isLocalHostname(hostname)
  if (value === '<private>') return isPrivateHostname(hostname)
  let body = value
  let exact = false
  if (body.startsWith('=')) {
    exact = true
    body = body.slice(1)
  }
  let port
  const portMatch = body.match(/^(.*?):(\d+)$/)
  if (portMatch && !body.startsWith('[')) {
    body = portMatch[1]
    port = portMatch[2]
  } else {
    const bracket = body.match(/^\[(.+)\](?::(\d+))?$/)
    if (bracket) {
      body = bracket[1]
      port = bracket[2]
    }
  }
  if (port !== undefined) {
    const actual = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80'
    if (actual !== port) return false
  }
  if (body.startsWith('*.')) return hostname.endsWith(`.${body.slice(2)}`)
  if (exact) return hostname === body
  return hostname === body || hostname.endsWith(`.${body}`)
}

/** A ref of an element inside a frame of another site, read through the frames channel of the patch. */
const FRAME_REF = /^f\d+e\d+$/

function agentDecision(href, policy) {
  let url
  try {
    url = new URL(href)
  } catch (_) {
    return { allowed: false, reason: 'the address is not a valid URL' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { allowed: false, reason: `the ${url.protocol} scheme is not allowed` }
  const source = policy || settings()
  const blocked = (source.blockedHosts || []).find(pattern => matchHostPattern(pattern, url))
  if (blocked !== undefined) return { allowed: false, reason: `${url.host} matches blockedHosts entry "${blocked}"` }
  const allowed = source.allowedHosts && source.allowedHosts.length ? source.allowedHosts : ['*']
  if (!allowed.some(pattern => matchHostPattern(pattern, url))) return { allowed: false, reason: `${url.host} is not in allowedHosts` }
  return { allowed: true }
}

/** Refuse to read or act on a page outside the agent's site policy. Internal pages pass. */
function assertAgentAllowed(href, policy) {
  if (!isWebUrl(href)) return
  const decision = agentDecision(href, policy)
  if (!decision.allowed) throw fail('POLICY_DENIED', `${decision.reason}; the plugin settings decide which sites the agent may use`)
}

/** Address-bar input: URL, bare host, or a search query. */
function parseAddress(input, searchUrl) {
  const raw = String(input == null ? '' : input).trim()
  if (raw === '') return { ok: false, reason: 'empty' }
  if (raw.length > 16_384) return { ok: false, reason: 'invalid' }
  const explicit = /^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/.test(raw)
  let candidate = raw
  if (!explicit) {
    const hostLike = !/\s/.test(raw) && (
      /^[^/?#:]+\.[^/?#.:]{2,}(?::\d+)?(?:[/?#]|$)/.test(raw)
      || /^(localhost|\[[0-9a-f:]+\]|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$)/i.test(raw)
      || /^[^/?#\s:]+:\d+(?:[/?#]|$)/.test(raw)
    )
    if (!hostLike) {
      const template = typeof searchUrl === 'string' && /^https?:\/\//i.test(searchUrl) && searchUrl.includes('%s') ? searchUrl : DEFAULT_SETTINGS.searchUrl
      return { ok: true, url: template.replace('%s', encodeURIComponent(raw)), search: true }
    }
    const hostname = bareHost(raw.split(/[/?#]/, 1)[0].replace(/:\d+$/, ''))
    candidate = `${isLocalHostname(hostname) || isPrivateHostname(hostname) ? 'http' : 'https'}://${raw}`
  }
  let url
  try {
    url = new URL(candidate)
  } catch (_) {
    return { ok: false, reason: 'invalid' }
  }
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'credentials' }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'protocol' }
  try {
    if (url.origin === window.location.origin) return { ok: false, reason: 'app' }
  } catch (_) { /* opaque application origin */ }
  return { ok: true, url: url.href }
}

const LOAD_FAILURES = {
  '-2': 'the request failed',
  '-6': 'the resource was not found',
  '-7': 'the request timed out',
  '-10': 'access was denied',
  '-20': 'the request was blocked',
  '-21': 'the network connection changed',
  '-100': 'the connection was closed',
  '-101': 'the connection was reset',
  '-102': 'the connection was refused (is the server running?)',
  '-105': 'the host name did not resolve',
  '-106': 'the machine is offline',
  '-107': 'the TLS handshake failed',
  '-109': 'the address is unreachable',
  '-111': 'the proxy did not open a connection to the site (an http(s) proxy also answers so when it does not take the login)',
  '-115': 'the proxy asked for a sign-in the browser cannot give',
  '-118': 'the connection timed out',
  '-120': 'the SOCKS proxy did not connect to the site',
  '-121': 'the SOCKS proxy could not reach the site',
  '-127': 'the proxy asked for a sign-in and did not take the login',
  '-130': 'the proxy could not be reached',
  '-131': 'the proxy settings could not be applied',
  '-136': 'the certificate of the https proxy is not valid',
  '-137': 'the host name did not resolve in DNS',
  '-200': 'the certificate common name does not match',
  '-201': 'the certificate date is invalid',
  '-202': 'the certificate authority is not trusted',
  '-310': 'too many redirects',
  '-324': 'the server returned an empty response',
  '-501': 'the address uses an unsupported scheme',
}

/** Network errors that come from the proxy, or from a site past it. */
const PROXY_FAILURES = new Set([-111, -115, -120, -121, -127, -130, -131, -136])

/** What went wrong in a load, without the code. */
function loadFailureDetail(code, description) {
  return LOAD_FAILURES[String(code)] || (description ? String(description) : 'the page could not be loaded')
}

/** @param {object} [choice] - the agent's choice for the tab's cookie jar, when it has one. */
function describeLoadFailure(code, description, url, choice) {
  const detail = loadFailureDetail(code, description)
  return `${detail}${code === undefined ? '' : ` (${code})`}${url ? ` while opening ${clip(url, 300)}` : ''}${PROXY_FAILURES.has(Number(code)) ? proxyHint(choice) : ''}`
}
