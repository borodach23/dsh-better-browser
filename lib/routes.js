/**
 * Exact `/api/better-browser/*` routes between the host and the Desktop window. They are mounted on
 * the DSH connection service, which applies its own authentication; the handlers additionally
 * refuse requests from web pages (cross-site, foreign or DNS-rebinding origins), unknown windows
 * and oversized bodies.
 */
import { MAX_BODY_BYTES, PLUGIN_NAME, PROTOCOL_VERSION, ROUTES, TRANSFER_PIECE_BYTES } from './constants.js'
import { safeStem, writeCapture } from './captures.js'
import { isJarKey } from './proxy.js'

const SELECTION_KINDS = new Set(['element', 'region', 'text', 'console', 'screenshot', 'design-edit', 'flow-recording'])
const MAX_DATA_CHARS = 2 * 1024 * 1024
const MAX_IMAGE_BYTES = 24 * 1024 * 1024
const MAX_PDF_BYTES = 40 * 1024 * 1024

const STATUS_OF_CODE = { BAD_REQUEST: 400, NOT_FOUND: 404, BUSY: 409, OUT_OF_ORDER: 409, TOO_LARGE: 413, PROXY_PASSWORD_UNAVAILABLE: 409 }

/** JSON response helper. */
export function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  })
}

/** Stable error body. */
function refuse(status, code, message) {
  return json({ error: { code, message } }, status)
}

const LOOPBACK_HOSTNAME = /^(?:127(?:\.\d{1,3}){3}|localhost|[a-z0-9-]+\.localhost|\[::1\])$/i

/**
 * Why a request may not reach the routes, or undefined when it may. The DSH window calls them
 * same-origin from its `dsh-app:` page. A web page elsewhere is refused: another site or a
 * sandboxed frame (`Sec-Fetch-Site: cross-site`, `Origin: null`), a foreign http(s) origin, and a
 * DNS-rebinding name that resolves to loopback but is not a loopback name.
 * @param {Request} request
 * @returns {string | undefined}
 */
export function refusalOf(request) {
  const site = request.headers.get('sec-fetch-site')
  if (site === 'cross-site' || site === 'same-site') return `${site} requests are refused`
  const origin = request.headers.get('origin')
  if (origin === null || origin === '' || !/^https?:/i.test(origin)) return undefined
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return 'the Origin header is malformed'
  }
  if (!LOOPBACK_HOSTNAME.test(parsed.hostname)) return `requests from ${parsed.origin} are refused`
  if (parsed.origin !== new URL(request.url).origin) return 'cross-origin requests are refused'
  return undefined
}

/** Read a bounded JSON body. */
async function readJson(request) {
  const declared = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { error: refuse(413, 'TOO_LARGE', 'request body is too large') }
  let raw
  try {
    raw = await request.text()
  } catch {
    return { error: refuse(400, 'BAD_REQUEST', 'request body could not be read') }
  }
  if (raw.length > MAX_BODY_BYTES) return { error: refuse(413, 'TOO_LARGE', 'request body is too large') }
  try {
    const value = JSON.parse(raw)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: refuse(400, 'BAD_REQUEST', 'body must be a JSON object') }
    return { value }
  } catch {
    return { error: refuse(400, 'INVALID_JSON', 'body must be JSON') }
  }
}

/** A whole number from a query parameter, or -1. */
function whole(value) {
  const number = value === null || value === '' ? Number.NaN : Number(value)
  return Number.isSafeInteger(number) ? number : -1
}

function bytesResponse(bytes) {
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.byteLength),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

/** Decode base64 with a size cap. */
function decode(base64, max) {
  if (typeof base64 !== 'string' || base64 === '') return undefined
  const body = base64.startsWith('data:') ? base64.slice(base64.indexOf(',') + 1) : base64
  if (Math.floor((body.length * 3) / 4) > max) return null
  const bytes = Buffer.from(body, 'base64')
  return bytes.byteLength > max ? null : new Uint8Array(bytes)
}

/**
 * Build the route handlers. Exported separately from registration for tests.
 * @param {object} deps
 * @param {import('./bridge.js').BridgeCore} deps.core
 * @param {import('./captures.js').CaptureStore} deps.captures
 * @param {import('./transfers.js').Transfers} [deps.transfers] - uploads and downloads in pieces.
 * @param {() => string} deps.fileRoot - capture root for UI-originated files.
 * @param {string} deps.version
 * @param {import('./proxy.js').ProxyService} [deps.proxy] - the proxy of the tabs and its password.
 */
export function createHandlers({ core, captures, transfers, fileRoot, version, proxy }) {
  const known = (payload) => {
    const client = core.clients.get(typeof payload.clientId === 'string' ? payload.clientId : '')
    return client !== undefined && client.epoch === Number(payload.epoch) ? client : undefined
  }

  const guard = handler => async (request) => {
    const refusal = refusalOf(request)
    if (refusal !== undefined) return refuse(403, 'FORBIDDEN', refusal)
    try {
      return await handler(request)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'HOST_ERROR'
      return refuse(STATUS_OF_CODE[code] ?? 500, code, typeof error?.message === 'string' ? error.message : 'host route failed')
    }
  }

  return {
    hello: guard(async (request) => {
      const body = await readJson(request)
      if (body.error) return body.error
      return json(core.hello(body.value))
    }),

    poll: guard(async (request) => {
      const body = await readJson(request)
      if (body.error) return body.error
      return json(await core.poll(body.value, request.signal))
    }),

    result: guard(async (request) => {
      const body = await readJson(request)
      if (body.error) return body.error
      return json(core.result(body.value))
    }),

    blob: guard(async (request) => {
      const params = new URL(request.url).searchParams
      const blob = core.takeBlob(params.get('token') ?? '', params.get('clientId') ?? '')
      if (blob === undefined) return refuse(404, 'NOT_FOUND', 'upload token not found or expired')
      return bytesResponse(blob.bytes)
    }),

    upload: guard(async (request) => {
      const params = new URL(request.url).searchParams
      const bytes = await transfers?.read(params.get('token') ?? '', params.get('clientId') ?? '', whole(params.get('file')), whole(params.get('offset')), whole(params.get('length')))
      if (bytes === undefined) return refuse(404, 'NOT_FOUND', 'the upload is over or belongs to another window')
      return bytesResponse(bytes)
    }),

    download: guard(async (request) => {
      const declared = Number(request.headers.get('content-length') ?? 0)
      if (Number.isFinite(declared) && declared > TRANSFER_PIECE_BYTES) return refuse(413, 'TOO_LARGE', 'a piece of a download is too large')
      let bytes
      try {
        bytes = new Uint8Array(await request.arrayBuffer())
      } catch {
        return refuse(400, 'BAD_REQUEST', 'request body could not be read')
      }
      if (bytes.byteLength > TRANSFER_PIECE_BYTES) return refuse(413, 'TOO_LARGE', 'a piece of a download is too large')
      const params = new URL(request.url).searchParams
      const written = await transfers?.write(params.get('token') ?? '', params.get('clientId') ?? '', whole(params.get('offset')), bytes)
      if (written === undefined) return refuse(404, 'NOT_FOUND', 'the download is over or belongs to another window')
      return json({ written })
    }),

    capture: guard(async (request) => {
      const body = await readJson(request)
      if (body.error) return body.error
      const payload = body.value
      if (known(payload) === undefined) return refuse(403, 'UNKNOWN_CLIENT', 'say hello first')
      const sessionId = typeof payload.sessionId === 'string' && payload.sessionId !== '' ? payload.sessionId.slice(0, 256) : 'anonymous'
      if (payload.kind === 'pdf') {
        const pdf = decode(payload.pdfBase64, MAX_PDF_BYTES)
        if (pdf === null) return refuse(413, 'TOO_LARGE', 'the PDF is too large')
        if (pdf === undefined) return refuse(400, 'BAD_REQUEST', 'pdfBase64 is required')
        const name = `${safeStem(payload.fileName, 'page')}-${Date.now().toString(36)}.pdf`
        const path = await writeCapture(fileRoot(), sessionId, name, pdf)
        return json({ path, bytes: pdf.byteLength })
      }
      if (!SELECTION_KINDS.has(payload.kind)) return refuse(400, 'BAD_REQUEST', 'unknown capture kind')
      let data = payload.data !== null && typeof payload.data === 'object' && !Array.isArray(payload.data) ? payload.data : {}
      if (JSON.stringify(data).length > MAX_DATA_CHARS) data = { truncated: true }
      const image = decode(payload.imageBase64, MAX_IMAGE_BYTES)
      if (image === null) return refuse(413, 'TOO_LARGE', 'the image is too large')
      const size = payload.imageSize
      const capture = await captures.add(sessionId, {
        kind: payload.kind,
        title: payload.title,
        url: payload.url,
        pageTitle: payload.pageTitle,
        data,
        ...(image === undefined ? {} : { image }),
        ...(size !== null && typeof size === 'object' && Number.isFinite(size.width) && Number.isFinite(size.height)
          ? { imageSize: { width: Math.round(size.width), height: Math.round(size.height) } }
          : {}),
      })
      return json({ id: capture.id, ...(capture.imagePath === undefined ? {} : { path: capture.imagePath }) })
    }),

    // The plan of an http(s) proxy with a login holds its password: only the main process of DSH
    // needs it, to answer the proxy's sign-in. It goes to known windows only. `forget` and
    // `forget-all` are the user's buttons that put tabs back on the proxy of the settings.
    proxy: guard(async (request) => {
      const body = await readJson(request)
      if (body.error) return body.error
      const payload = body.value
      if (known(payload) === undefined) return refuse(403, 'UNKNOWN_CLIENT', 'say hello first')
      if (proxy === undefined) return refuse(404, 'NOT_FOUND', 'this host has no proxy settings')
      if (payload.key !== undefined && !isJarKey(payload.key)) return refuse(400, 'BAD_REQUEST', 'key must name the cookie jar of a tab')
      if (payload.action === 'forget') {
        if (payload.key === undefined) return refuse(400, 'BAD_REQUEST', 'forget needs the key of the cookie jar')
        return json({ forgotten: proxy.forget(payload.key) ? 1 : 0 })
      }
      if (payload.action === 'forget-all') return json({ forgotten: proxy.forgetAll() })
      if (payload.action !== undefined && payload.action !== 'plan') return refuse(400, 'BAD_REQUEST', 'action must be plan, forget or forget-all')
      return json(await proxy.plan(payload.key))
    }),

    // The password field of the plugin's page; the answer never holds the password.
    proxyPassword: guard(async (request) => {
      const body = await readJson(request)
      if (body.error) return body.error
      const payload = body.value
      if (known(payload) === undefined) return refuse(403, 'UNKNOWN_CLIENT', 'say hello first')
      if (proxy === undefined) return refuse(404, 'NOT_FOUND', 'this host has no proxy settings')
      if (payload.action === 'set') return json(await proxy.setPassword(payload.value))
      if (payload.action === 'clear') return json(await proxy.clearPassword())
      if (payload.action === undefined || payload.action === 'status') return json(await proxy.passwordInfo())
      return refuse(400, 'BAD_REQUEST', 'action must be status, set or clear')
    }),

    status: guard(async () => json({ plugin: PLUGIN_NAME, version, protocol: PROTOCOL_VERSION, ...core.stats() })),
  }
}

/**
 * Register every route for the plugin's lifetime.
 * @param {any} ctx - host context with the `connection` service.
 * @param {Parameters<typeof createHandlers>[0]} deps
 * @returns {() => void} disposer.
 */
export function registerRoutes(ctx, deps) {
  const handlers = createHandlers(deps)
  const table = [
    [ROUTES.hello, ['POST'], handlers.hello],
    [ROUTES.poll, ['POST'], handlers.poll],
    [ROUTES.result, ['POST'], handlers.result],
    [ROUTES.blob, ['GET'], handlers.blob],
    [ROUTES.upload, ['GET'], handlers.upload],
    [ROUTES.download, ['POST'], handlers.download],
    [ROUTES.capture, ['POST'], handlers.capture],
    [ROUTES.proxy, ['POST'], handlers.proxy],
    [ROUTES.proxyPassword, ['POST'], handlers.proxyPassword],
    [ROUTES.status, ['GET'], handlers.status],
  ]
  const disposers = table.map(([path, methods, fetch]) => ctx.connection.fetch.register({ path, methods, requestBody: 'buffered', fetch }))
  return () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') void dispose()
      } catch {
        // A route that is already gone must not stop the remaining disposals.
      }
    }
  }
}
