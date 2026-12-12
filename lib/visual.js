/**
 * Visual checks: a small PNG codec and a pixel comparison for `browser_visual`. Colour distance in
 * YIQ space with an anti-aliasing check, the approach of pixelmatch, so font smoothing at the edges
 * of glyphs does not count as a change.
 */
import { deflateSync, inflateSync } from 'node:zlib'
import { fail } from './errors.js'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** Larger images are refused before inflating: 50 megapixels is a 1280 x 39000 page. */
const MAX_PIXELS = 50_000_000
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/**
 * Decode a non-interlaced PNG (grey, RGB, palette, with or without alpha; 8 or 16 bits) to RGBA.
 * @param {Uint8Array} input
 * @returns {{width: number, height: number, data: Uint8Array}}
 */
export function decodePng(input) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) throw fail('VISUAL_FAILED', 'the image is not a PNG file')
  let width = 0
  let height = 0
  let depth = 0
  let type = 0
  let interlace = 0
  let palette
  let transparency
  const parts = []
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const kind = bytes.toString('latin1', offset + 4, offset + 8)
    const data = bytes.subarray(offset + 8, offset + 8 + length)
    if (data.length !== length) throw fail('VISUAL_FAILED', 'the PNG file is cut short')
    if (kind === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      depth = data[8]
      type = data[9]
      interlace = data[12]
    } else if (kind === 'PLTE') {
      palette = data
    } else if (kind === 'tRNS') {
      transparency = data
    } else if (kind === 'IDAT') {
      parts.push(data)
    } else if (kind === 'IEND') {
      break
    }
    offset += 12 + length
  }
  const channels = CHANNELS[type]
  if (!width || !height || channels === undefined) throw fail('VISUAL_FAILED', 'the PNG header is missing or unknown')
  if (interlace !== 0 || !(depth === 8 || (depth === 16 && type !== 3))) throw fail('VISUAL_FAILED', `PNG with bit depth ${depth}${interlace ? ' and interlacing' : ''} is not supported; save the baseline again with browser_visual`)
  if (width * height > MAX_PIXELS) throw fail('TOO_LARGE', `the image has ${width}x${height} pixels, more than this check handles`)
  const raw = inflateSync(Buffer.concat(parts))
  const step = channels * (depth / 8)
  const stride = width * step
  if (raw.length < (stride + 1) * height) throw fail('VISUAL_FAILED', 'the PNG image data is cut short')
  const rows = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const source = y * (stride + 1) + 1
    const row = y * stride
    for (let x = 0; x < stride; x += 1) {
      const left = x >= step ? rows[row + x - step] : 0
      const up = y > 0 ? rows[row - stride + x] : 0
      const corner = x >= step && y > 0 ? rows[row - stride + x - step] : 0
      const value = raw[source + x]
      rows[row + x] = filter === 0 ? value
        : filter === 1 ? value + left
        : filter === 2 ? value + up
        : filter === 3 ? value + ((left + up) >> 1)
        : filter === 4 ? value + paeth(left, up, corner)
        : value
    }
  }
  const data = new Uint8Array(width * height * 4)
  const sample = depth === 16 ? 2 : 1
  for (let index = 0, out = 0; index < width * height; index += 1, out += 4) {
    const at = index * step
    if (type === 3) {
      const entry = rows[at]
      data[out] = palette ? palette[entry * 3] : 0
      data[out + 1] = palette ? palette[entry * 3 + 1] : 0
      data[out + 2] = palette ? palette[entry * 3 + 2] : 0
      data[out + 3] = transparency && entry < transparency.length ? transparency[entry] : 255
    } else if (type === 0 || type === 4) {
      const grey = rows[at]
      data[out] = grey
      data[out + 1] = grey
      data[out + 2] = grey
      data[out + 3] = type === 4 ? rows[at + sample] : 255
    } else {
      data[out] = rows[at]
      data[out + 1] = rows[at + sample]
      data[out + 2] = rows[at + 2 * sample]
      data[out + 3] = type === 6 ? rows[at + 3 * sample] : 255
    }
  }
  return { width, height, data }
}

function chunk(kind, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(kind, 4, 'latin1')
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, tail])
}

/**
 * Encode RGBA pixels as an 8-bit PNG.
 * @param {{width: number, height: number, data: Uint8Array}} image
 * @returns {Buffer}
 */
export function encodePng({ width, height, data }) {
  const stride = width * 4
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const out = y * (stride + 1)
    const row = y * stride
    rows[out] = 1
    for (let x = 0; x < stride; x += 1) rows[out + 1 + x] = (data[row + x] - (x >= 4 ? data[row + x - 4] : 0)) & 0xff
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 6 })), chunk('IEND', Buffer.alloc(0))])
}

/* ---------------- comparison ---------------- */

const MAX_DELTA = 35215

function blend(channel, alpha) {
  return 255 + (channel - 255) * alpha
}

/** Squared YIQ distance between two pixels, signed by which is brighter; only the brightness difference with `brightnessOnly`. */
function colorDelta(first, second, k, m, brightnessOnly) {
  let r1 = first[k]
  let g1 = first[k + 1]
  let b1 = first[k + 2]
  let r2 = second[m]
  let g2 = second[m + 1]
  let b2 = second[m + 2]
  const a1 = first[k + 3]
  const a2 = second[m + 3]
  if (a1 === a2 && r1 === r2 && g1 === g2 && b1 === b2) return 0
  if (a1 < 255) {
    const alpha = a1 / 255
    r1 = blend(r1, alpha)
    g1 = blend(g1, alpha)
    b1 = blend(b1, alpha)
  }
  if (a2 < 255) {
    const alpha = a2 / 255
    r2 = blend(r2, alpha)
    g2 = blend(g2, alpha)
    b2 = blend(b2, alpha)
  }
  const y1 = r1 * 0.29889531 + g1 * 0.58662247 + b1 * 0.11448223
  const y2 = r2 * 0.29889531 + g2 * 0.58662247 + b2 * 0.11448223
  const y = y1 - y2
  if (brightnessOnly) return y
  const i = r1 * 0.59597799 - g1 * 0.2741761 - b1 * 0.32180189 - (r2 * 0.59597799 - g2 * 0.2741761 - b2 * 0.32180189)
  const q = r1 * 0.21147017 - g1 * 0.52261711 + b1 * 0.31114694 - (r2 * 0.21147017 - g2 * 0.52261711 + b2 * 0.31114694)
  const delta = 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q
  return y1 > y2 ? -delta : delta
}

/** Whether a pixel has more than two identical neighbours. */
function hasManySiblings(data, x1, y1, width, height) {
  const x0 = Math.max(x1 - 1, 0)
  const y0 = Math.max(y1 - 1, 0)
  const x2 = Math.min(x1 + 1, width - 1)
  const y2 = Math.min(y1 + 1, height - 1)
  const at = (y1 * width + x1) * 4
  let same = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0
  for (let x = x0; x <= x2; x += 1) {
    for (let y = y0; y <= y2; y += 1) {
      if (x === x1 && y === y1) continue
      const other = (y * width + x) * 4
      if (data[at] === data[other] && data[at + 1] === data[other + 1] && data[at + 2] === data[other + 2] && data[at + 3] === data[other + 3]) same += 1
      if (same > 2) return true
    }
  }
  return false
}

/** Whether a pixel lies on an anti-aliased edge: between a darkest and a brightest neighbour that both sit in flat areas. */
function antialiased(data, x1, y1, width, height, other) {
  const x0 = Math.max(x1 - 1, 0)
  const y0 = Math.max(y1 - 1, 0)
  const x2 = Math.min(x1 + 1, width - 1)
  const y2 = Math.min(y1 + 1, height - 1)
  const at = (y1 * width + x1) * 4
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0
  let min = 0
  let max = 0
  let minX = 0
  let minY = 0
  let maxX = 0
  let maxY = 0
  for (let x = x0; x <= x2; x += 1) {
    for (let y = y0; y <= y2; y += 1) {
      if (x === x1 && y === y1) continue
      const delta = colorDelta(data, data, at, (y * width + x) * 4, true)
      if (delta === 0) {
        zeroes += 1
        if (zeroes > 2) return false
      } else if (delta < min) {
        min = delta
        minX = x
        minY = y
      } else if (delta > max) {
        max = delta
        maxX = x
        maxY = y
      }
    }
  }
  if (min === 0 || max === 0) return false
  return (hasManySiblings(data, minX, minY, width, height) && hasManySiblings(other, minX, minY, width, height))
    || (hasManySiblings(data, maxX, maxY, width, height) && hasManySiblings(other, maxX, maxY, width, height))
}

const CELL = 16

/** Changed areas: diff pixels grouped on a 16 px grid into connected boxes, largest first. */
function changedBoxes(cells, columns, rows, width, height) {
  const seen = new Uint8Array(cells.length)
  const boxes = []
  for (let start = 0; start < cells.length; start += 1) {
    if (cells[start] === 0 || seen[start]) continue
    const stack = [start]
    seen[start] = 1
    let left = columns
    let top = rows
    let right = -1
    let bottom = -1
    let pixels = 0
    while (stack.length > 0) {
      const cell = stack.pop()
      const cx = cell % columns
      const cy = (cell - cx) / columns
      pixels += cells[cell]
      left = Math.min(left, cx)
      top = Math.min(top, cy)
      right = Math.max(right, cx)
      bottom = Math.max(bottom, cy)
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = cx + dx
          const ny = cy + dy
          if (nx < 0 || ny < 0 || nx >= columns || ny >= rows) continue
          const next = ny * columns + nx
          if (cells[next] > 0 && !seen[next]) {
            seen[next] = 1
            stack.push(next)
          }
        }
      }
    }
    const x = left * CELL
    const y = top * CELL
    boxes.push({ x, y, width: Math.min(width, (right + 1) * CELL) - x, height: Math.min(height, (bottom + 1) * CELL) - y, pixels })
  }
  return boxes.sort((a, b) => b.pixels - a.pixels)
}

/**
 * Compare two RGBA images aligned at the top-left corner. Pixels outside the shared area count as
 * changed. The diff image shows the current image faded, changes in red and anti-aliasing in yellow.
 * @param {{width: number, height: number, data: Uint8Array}} baseline
 * @param {{width: number, height: number, data: Uint8Array}} current
 * @param {{threshold?: number}} [options]
 */
export function compareImages(baseline, current, options = {}) {
  const threshold = Math.min(1, Math.max(0, options.threshold ?? 0.1))
  const limit = MAX_DELTA * threshold * threshold
  const width = Math.max(baseline.width, current.width)
  const height = Math.max(baseline.height, current.height)
  const shared = { width: Math.min(baseline.width, current.width), height: Math.min(baseline.height, current.height) }
  const diff = new Uint8Array(width * height * 4)
  const columns = Math.ceil(width / CELL)
  const rows = Math.ceil(height / CELL)
  const cells = new Uint32Array(columns * rows)
  let changed = 0
  let smoothing = 0
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const out = (y * width + x) * 4
      let state = 0
      if (x >= shared.width || y >= shared.height) {
        state = 2
      } else {
        const k = (y * baseline.width + x) * 4
        const m = (y * current.width + x) * 4
        const delta = colorDelta(baseline.data, current.data, k, m, false)
        if (Math.abs(delta) > limit) {
          const edge = sameSize(baseline, current) && (antialiased(baseline.data, x, y, width, height, current.data) || antialiased(current.data, x, y, width, height, baseline.data))
          state = edge ? 1 : 2
        }
      }
      if (state === 2) {
        changed += 1
        cells[Math.floor(y / CELL) * columns + Math.floor(x / CELL)] += 1
        diff[out] = 255
        diff[out + 1] = 0
        diff[out + 2] = 0
      } else if (state === 1) {
        smoothing += 1
        diff[out] = 255
        diff[out + 1] = 210
        diff[out + 2] = 0
      } else {
        const m = (y * current.width + x) * 4
        const grey = current.data[m] * 0.29889531 + current.data[m + 1] * 0.58662247 + current.data[m + 2] * 0.11448223
        const faded = blend(grey, 0.15 * current.data[m + 3] / 255)
        diff[out] = faded
        diff[out + 1] = faded
        diff[out + 2] = faded
      }
      diff[out + 3] = 255
    }
  }
  const total = width * height
  const boxes = changed > 0 ? changedBoxes(cells, columns, rows, width, height) : []
  return {
    width,
    height,
    total,
    changed,
    smoothing,
    ratio: total === 0 ? 0 : changed / total,
    sizeMismatch: !sameSize(baseline, current),
    boxes: boxes.slice(0, 10),
    areas: boxes.length,
    diff: { width, height, data: diff },
  }
}

function sameSize(first, second) {
  return first.width === second.width && first.height === second.height
}
