/** Identifiers shared by the host modules. The Desktop client repeats the route prefix and the protocol version. */

export const PLUGIN_NAME = 'dsh-better-browser'

/** Bumped when the host/client command protocol changes incompatibly. */
export const PROTOCOL_VERSION = 4

/** The first protocol whose windows put the proxy of the settings on their tabs before loading. */
export const PROXY_PROTOCOL = 3

/** The first protocol whose windows put the proxy the agent chose for a cookie jar on its tabs. */
export const AGENT_PROXY_PROTOCOL = 4

export const ROUTE_PREFIX = '/api/better-browser'

export const ROUTES = Object.freeze({
  hello: `${ROUTE_PREFIX}/hello`,
  poll: `${ROUTE_PREFIX}/poll`,
  result: `${ROUTE_PREFIX}/result`,
  blob: `${ROUTE_PREFIX}/blob`,
  upload: `${ROUTE_PREFIX}/upload`,
  download: `${ROUTE_PREFIX}/download`,
  capture: `${ROUTE_PREFIX}/capture`,
  status: `${ROUTE_PREFIX}/status`,
  proxy: `${ROUTE_PREFIX}/proxy`,
  proxyPassword: `${ROUTE_PREFIX}/proxy-password`,
})

/** Upper bound of one JSON request body accepted from the client (screenshots travel as base64). */
export const MAX_BODY_BYTES = 48 * 1024 * 1024

/** Largest piece of a file one upload or download request carries; files of any size move as many pieces. */
export const TRANSFER_PIECE_BYTES = 8 * 1024 * 1024

/** A file transfer that moves no piece for this long is stopped. */
export const TRANSFER_IDLE_MS = 120_000

/** Time a file transfer gets beyond the time to move it at `TRANSFER_MIN_BYTES_PER_S`. */
export const TRANSFER_BASE_MS = 180_000

/** The slowest steady rate a transfer is given time for; a stall is caught by `TRANSFER_IDLE_MS`. */
export const TRANSFER_MIN_BYTES_PER_S = 1024 * 1024

/** A browser window that has not polled for this long no longer receives commands. */
export const CLIENT_STALE_MS = 45_000

/** A client with nothing queued is forgotten after this long without a poll. */
export const CLIENT_IDLE_MS = 5 * 60_000

/** Maximum commands waiting for one client. */
export const MAX_QUEUE = 32

/** One-time upload tokens expire after this long. */
export const BLOB_TTL_MS = 5 * 60_000

/** A turn that never reported its end stops holding a browser tab after this long without commands. */
export const TURN_TTL_MS = 30 * 60_000

/** Agent turns tracked at once; the oldest is released first. */
export const MAX_TURNS = 512

/** User selections kept per chat. */
export const MAX_CAPTURES_PER_SESSION = 50
