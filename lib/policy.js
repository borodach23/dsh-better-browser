/**
 * Pure security policy: which URLs the agent may open, which hosts it may act on, which local
 * files may be uploaded, and which page actions need the user's approval. No I/O here, so every
 * rule is unit-tested in isolation.
 */
import { posix, win32 } from 'node:path'
import { fail } from './errors.js'

export const MAX_URL_LENGTH = 8192

/** Schemes the agent may load. Everything else (file:, data:, javascript:, chrome:, dsh-app:) is refused. */
const WEB_SCHEMES = new Set(['http:', 'https:'])

/** Hostnames that resolve to the local machine. */
const LOCAL_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback'])

/**
 * Turn what a model or a user typed into an absolute http(s) URL.
 * Bare hosts get a scheme: `http:` for local addresses, `https:` otherwise.
 * @param {unknown} input
 * @returns {string} canonical `URL.href`.
 * @throws {BrowserError} INVALID_URL or POLICY_DENIED.
 */
export function normalizeUrl(input) {
  if (typeof input !== 'string') throw fail('INVALID_URL', 'url must be a string')
  const raw = input.trim()
  if (raw === '') throw fail('INVALID_URL', 'url is empty')
  if (raw.length > MAX_URL_LENGTH) throw fail('INVALID_URL', `url is longer than ${MAX_URL_LENGTH} characters`)
  if (raw === 'about:blank') return raw
  let candidate = raw
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw) || /^[^/:]+:\d+(?:[/?#]|$)/.test(raw)) {
    const hostPart = raw.split(/[/?#]/, 1)[0]
    const hostname = hostPart.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
    candidate = `${isLocalHostname(hostname) || isPrivateHostname(hostname) ? 'http' : 'https'}://${raw}`
  }
  let url
  try {
    url = new URL(candidate)
  } catch {
    throw fail('INVALID_URL', `not a valid URL: ${truncate(raw, 200)}`)
  }
  if (!WEB_SCHEMES.has(url.protocol)) {
    throw fail('POLICY_DENIED', `the ${url.protocol} scheme is not allowed; only http(s) pages can be opened`)
  }
  if (url.username !== '' || url.password !== '') {
    throw fail('POLICY_DENIED', 'URLs with embedded credentials (user:password@host) are refused')
  }
  if (url.hostname === '') throw fail('INVALID_URL', 'the URL has no host')
  return url.href
}

/**
 * Whether a URL is Chromium's own error page or a bootstrap document rather than site content.
 * @param {unknown} url
 */
export function isInternalUrl(url) {
  return typeof url === 'string' && (url === '' || url.startsWith('about:') || url.startsWith('chrome-error:') || url.startsWith('chrome:') || url.startsWith('devtools:'))
}

/** @returns {boolean} whether the hostname names this machine. */
export function isLocalHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (LOCAL_NAMES.has(host) || host.endsWith('.localhost')) return true
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0.0.0.0') return true
  return false
}

/** @returns {boolean} whether the hostname is a private-network address or a LAN-only name. */
export function isPrivateHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isLocalHostname(host)) return true
  if (/\.(local|lan|internal|intranet|home|corp)$/.test(host)) return true
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4 !== null) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (host.includes(':')) {
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true
  }
  return false
}

/**
 * Match one host pattern against a URL.
 * - `*` matches every host;
 * - `example.com` matches the host and its subdomains;
 * - `*.example.com` matches subdomains only;
 * - `=example.com` matches that exact host only;
 * - a `:port` suffix narrows the match to that port;
 * - `<local>` matches loopback names, `<private>` matches loopback and private networks.
 * @param {string} pattern
 * @param {URL} url
 * @returns {boolean}
 */
export function matchHostPattern(pattern, url) {
  const value = String(pattern ?? '').trim().toLowerCase()
  if (value === '') return false
  if (value === '*') return true
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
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
  if (portMatch !== null && !body.startsWith('[')) {
    body = portMatch[1]
    port = portMatch[2]
  } else {
    const bracket = body.match(/^\[(.+)\](?::(\d+))?$/)
    if (bracket !== null) {
      body = bracket[1]
      port = bracket[2]
    }
  }
  if (port !== undefined) {
    const actual = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80'
    if (actual !== port) return false
  }
  if (body.startsWith('*.')) {
    const suffix = body.slice(2)
    return hostname.endsWith(`.${suffix}`)
  }
  if (exact) return hostname === body
  return hostname === body || hostname.endsWith(`.${body}`)
}

/**
 * Decide whether the agent may use a page. Deny entries win over allow entries.
 * @param {string} href
 * @param {{allowedHosts: readonly string[], blockedHosts: readonly string[]}} policy
 * @returns {{allowed: true} | {allowed: false, reason: string}}
 */
export function hostDecision(href, policy) {
  if (href === 'about:blank') return { allowed: true }
  let url
  try {
    url = new URL(href)
  } catch {
    return { allowed: false, reason: 'the address is not a valid URL' }
  }
  if (!WEB_SCHEMES.has(url.protocol)) return { allowed: false, reason: `the ${url.protocol} scheme is not allowed` }
  const blocked = (policy.blockedHosts ?? []).find(pattern => matchHostPattern(pattern, url))
  if (blocked !== undefined) return { allowed: false, reason: `${url.host} matches blockedHosts entry "${blocked}"` }
  const allowed = policy.allowedHosts ?? ['*']
  if (!allowed.some(pattern => matchHostPattern(pattern, url))) {
    return { allowed: false, reason: `${url.host} is not in allowedHosts` }
  }
  return { allowed: true }
}

/**
 * @param {string} href
 * @param {{allowedHosts: readonly string[], blockedHosts: readonly string[]}} policy
 * @throws {BrowserError} POLICY_DENIED when the host is outside policy.
 */
export function assertHostAllowed(href, policy) {
  const decision = hostDecision(href, policy)
  if (!decision.allowed) {
    throw fail('POLICY_DENIED', `${decision.reason}; the plugin settings decide which sites the agent may use`)
  }
}

/**
 * Re-check the URL a client reports after an action (redirects and user navigation can move a tab
 * to another host). Internal pages are not site content and pass.
 * @param {unknown} href
 * @param {{allowedHosts: readonly string[], blockedHosts: readonly string[]}} policy
 */
export function assertResultUrl(href, policy) {
  if (typeof href !== 'string' || isInternalUrl(href)) return
  assertHostAllowed(href, policy)
}

/** @returns {string} `host[:port]` used to remember approved sites. */
export function siteKey(href) {
  try {
    return new URL(href).host.toLowerCase()
  } catch {
    return ''
  }
}

/** Credential and secret file shapes that are never uploaded, whatever the roots allow. */
export const SENSITIVE_PATTERNS = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.azure([\\/]|$)/i,
  /(^|[\\/])\.kube([\\/]|$)/i,
  /(^|[\\/])\.docker[\\/]config\.json$/i,
  /(^|[\\/])\.config[\\/]gcloud([\\/]|$)/i,
  /(^|[\\/])\.env(\.[^\\/]*)?$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])\.pypirc$/i,
  /(^|[\\/])\.netrc$/i,
  /(^|[\\/])\.git-credentials$/i,
  /(^|[\\/])\.git[\\/]config$/i,
  /(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|[\\/])known_hosts$/i,
  /(^|[\\/])authorized_keys$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ovpn|asc|gpg)$/i,
  /(^|[\\/])(credentials|secrets?)(\.[^\\/]*)?$/i,
  /(^|[\\/])(Login Data|Cookies|Web Data|Local State)$/i,
  /(^|[\\/])wallet\.dat$/i,
]

/** @returns {boolean} whether the path looks like a credential or secret store. */
export function isSensitivePath(filePath) {
  const value = String(filePath ?? '')
  return SENSITIVE_PATTERNS.some(pattern => pattern.test(value))
}

/**
 * @param {string} candidate - resolved real path.
 * @param {readonly string[]} roots - resolved real roots.
 * @param {boolean} [windows] - compare with Windows rules (case-insensitive, both separators).
 * @returns {boolean} whether the candidate lies inside one root.
 */
export function insideRoots(candidate, roots, windows = process.platform === 'win32') {
  const path = windows ? win32 : posix
  const normal = (value) => {
    const resolved = path.resolve(value)
    return windows ? resolved.toLowerCase() : resolved
  }
  const target = normal(candidate)
  return roots.some((root) => {
    const rel = path.relative(normal(root), target)
    if (rel === '') return true
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  })
}

/**
 * Words that mark an irreversible or costly action: deleting data, paying, ordering, transferring
 * money, closing accounts, publishing, granting access. Matched against the target's role, name
 * and text in every language the product ships.
 */
export const RISKY_ACTION_SOURCE = [
  '\\b(delete|remove|destroy|erase|wipe|purge|terminate|deactivate|unsubscribe)\\b',
  '\\b(pay|payment|checkout|purchase|buy|subscribe|donate|transfer|withdraw|deposit)\\b',
  '\\b(place order|order now|confirm order|confirm purchase|close account|delete account|cancel subscription)\\b',
  '\\b(publish|deploy|merge|force push|revoke|authorize|grant access)\\b',
  'удал(и|ить|ите|ение|ять|яю)|стер(еть|ет|ите)|уничтож|очистить вс|оплат|купить|оформить|заказать|подтвердить заказ|перевест|перевод средств|списа(ть|ние)|вывест|снять деньги|закрыть (счёт|счет|аккаунт)|отписат|опубликов|отозвать|предостав(ить|ь) доступ',
  '删除|移除|清空|支付|付款|购买|下单|结账|转账|提现|充值|订阅|发布|部署|合并|授权|注销',
].join('|')

const RISKY_ACTION = new RegExp(RISKY_ACTION_SOURCE, 'iu')

/**
 * Host-side reference of the client guard: why one target needs approval, if it does.
 * @param {{role?: string, name?: string, text?: string, type?: string, password?: boolean, card?: boolean, foreignFrame?: string, submitLabel?: string}} meta
 * @param {{confirmActions: string, passwordFields: string}} policy
 * @param {'click'|'type'|'fill'|'select'|'press'} action
 * @returns {string | undefined}
 */
export function riskOf(meta, policy, action) {
  if (meta === null || typeof meta !== 'object') return undefined
  const typing = action === 'type' || action === 'fill'
  if (typing && meta.password === true && policy.passwordFields === 'ask') return 'entering text into a password field'
  if (typing && meta.card === true && policy.confirmActions !== 'never') return 'entering payment card data'
  if (typing && typeof meta.foreignFrame === 'string' && meta.foreignFrame !== '' && policy.confirmActions !== 'never') return 'entering text into a frame of another site'
  if (policy.confirmActions === 'always' && (action === 'click' || action === 'press' || action === 'select')) {
    return `${action} on ${describeTarget(meta)}`
  }
  if (policy.confirmActions !== 'risky') return undefined
  if (action === 'click' || action === 'press') {
    const label = [meta.name, meta.text, action === 'press' ? meta.submitLabel : undefined].filter(Boolean).join(' ')
    if (label !== '' && RISKY_ACTION.test(label)) return `a possibly irreversible action: ${describeTarget(meta)}`
  }
  return undefined
}

/** @returns {string} short human label for approval prompts and errors. */
export function describeTarget(meta) {
  const role = meta?.role || meta?.tag || 'element'
  const name = truncate(String(meta?.name || meta?.text || '').replace(/\s+/g, ' ').trim(), 80)
  return name === '' ? role : `${role} "${name}"`
}

/** Chromium network error codes the model can act on. */
const LOAD_FAILURES = {
  '-2': 'the request failed',
  '-6': 'the file or resource was not found',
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
  '-118': 'the connection timed out',
  '-137': 'the host name did not resolve in DNS',
  '-200': 'the certificate common name does not match',
  '-201': 'the certificate date is invalid',
  '-202': 'the certificate authority is not trusted',
  '-310': 'too many redirects',
  '-324': 'the server returned an empty response',
  '-501': 'the address uses an unsupported scheme',
}

/** @returns {string} explanation of a main-frame load failure. */
export function describeLoadFailure(code, description, url) {
  const known = LOAD_FAILURES[String(code)]
  const detail = known ?? (typeof description === 'string' && description !== '' ? description : 'the page could not be loaded')
  return `${detail}${code === undefined ? '' : ` (${code})`}${url ? ` while opening ${truncate(String(url), 300)}` : ''}`
}

/** @returns {string} the string cut to `max` characters with an ellipsis. */
export function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}
