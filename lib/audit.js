/** browser_audit helpers: baseline names of a page on a device, and the contact sheet of the screens. */
import { createHash } from 'node:crypto'

const BACKGROUND = [243, 244, 246]
const EMPTY = [209, 213, 219]
/** Frame colors by the worst problem of a screen. */
export const FRAMES = Object.freeze({ error: [220, 38, 38], warning: [217, 119, 6], clean: [22, 163, 74], none: [156, 163, 175] })
const GAP = 12
const BORDER = 4

/**
 * The baseline name of one page on one device, "audit-<host and path>-<device>", within the 64
 * characters a baseline name may have; a long address keeps its start and a hash of the whole.
 * @param {string} url
 * @param {string} device
 * @returns {string}
 */
export function auditBaselineName(url, device) {
  let stem
  try {
    const parsed = new URL(url)
    stem = `${parsed.host}${parsed.pathname}${parsed.search}`
  } catch {
    stem = String(url)
  }
  stem = stem.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'page'
  const tail = `-${device}`
  const room = 64 - 'audit-'.length - tail.length
  if (stem.length > room) {
    const hash = createHash('sha256').update(stem).digest('hex').slice(0, 8)
    stem = `${stem.slice(0, room - hash.length - 1).replace(/-+$/, '')}-${hash}`
  }
  return `audit-${stem}${tail}`
}

/**
 * Shrink an RGBA image to fit a box, each target pixel the average of the source pixels under it.
 * @param {{width: number, height: number, data: Uint8Array}} image
 * @param {number} maxWidth
 * @param {number} maxHeight
 * @returns {{width: number, height: number, data: Uint8Array}}
 */
export function shrink(image, maxWidth, maxHeight) {
  const scale = Math.min(1, maxWidth / image.width, maxHeight / image.height)
  if (scale === 1) return image
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  const data = new Uint8Array(width * height * 4)
  const xStep = image.width / width
  const yStep = image.height / height
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.floor(y * yStep)
    const y1 = Math.min(image.height, Math.max(y0 + 1, Math.floor((y + 1) * yStep)))
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.floor(x * xStep)
      const x1 = Math.min(image.width, Math.max(x0 + 1, Math.floor((x + 1) * xStep)))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0, at = (sy * image.width + x0) * 4; sx < x1; sx += 1, at += 4) {
          r += image.data[at]
          g += image.data[at + 1]
          b += image.data[at + 2]
          a += image.data[at + 3]
        }
      }
      const count = (y1 - y0) * (x1 - x0)
      const out = (y * width + x) * 4
      data[out] = Math.round(r / count)
      data[out + 1] = Math.round(g / count)
      data[out + 2] = Math.round(b / count)
      data[out + 3] = Math.round(a / count)
    }
  }
  return { width, height, data }
}

function fill(sheet, left, top, width, height, color) {
  for (let y = Math.max(0, top); y < Math.min(sheet.height, top + height); y += 1) {
    for (let x = Math.max(0, left), at = (y * sheet.width + x) * 4; x < Math.min(sheet.width, left + width); x += 1, at += 4) {
      sheet.data[at] = color[0]
      sheet.data[at + 1] = color[1]
      sheet.data[at + 2] = color[2]
      sheet.data[at + 3] = 255
    }
  }
}

function paste(sheet, image, left, top) {
  for (let y = 0; y < image.height; y += 1) {
    const from = y * image.width * 4
    sheet.data.set(image.data.subarray(from, from + image.width * 4), ((top + y) * sheet.width + left) * 4)
  }
}

/** The box every screen is shrunk into, smaller as the rows grow. */
export function cellBox(rows) {
  return { width: 280, height: rows <= 3 ? 360 : rows <= 6 ? 260 : 200 }
}

/**
 * One picture of every screen: a row per page and a column per device. Each screen is shrunk into
 * the same box and framed in the color of its worst problem (FRAMES); a screen without a picture
 * is a grey box.
 * @param {{image?: {width: number, height: number, data: Uint8Array}, verdict: keyof typeof FRAMES}[][]} rows
 * @param {{width: number, height: number}} [box]
 * @returns {{width: number, height: number, data: Uint8Array}}
 */
export function contactSheet(rows, box = cellBox(rows.length)) {
  const columns = Math.max(1, ...rows.map(row => row.length))
  const pitchX = box.width + 2 * BORDER + GAP
  const pitchY = box.height + 2 * BORDER + GAP
  const sheet = { width: GAP + columns * pitchX, height: GAP + Math.max(1, rows.length) * pitchY }
  sheet.data = new Uint8Array(sheet.width * sheet.height * 4)
  fill(sheet, 0, 0, sheet.width, sheet.height, BACKGROUND)
  rows.forEach((row, rowIndex) => row.forEach((cell, column) => {
    const image = cell.image ? shrink(cell.image, box.width, box.height) : undefined
    const width = image ? image.width : box.width
    const height = image ? image.height : Math.round(box.height / 2)
    const left = GAP + column * pitchX + Math.floor((box.width - width) / 2)
    const top = GAP + rowIndex * pitchY
    fill(sheet, left, top, width + 2 * BORDER, height + 2 * BORDER, FRAMES[cell.verdict] ?? FRAMES.none)
    if (image) paste(sheet, image, left + BORDER, top + BORDER)
    else fill(sheet, left + BORDER, top + BORDER, width, height, EMPTY)
  }))
  return sheet
}
