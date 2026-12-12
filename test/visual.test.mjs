import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crc32, deflateSync } from 'node:zlib'
import { compareImages, decodePng, encodePng } from '../lib/visual.js'

function solid(width, height, color) {
  const data = new Uint8Array(width * height * 4)
  for (let index = 0; index < data.length; index += 4) data.set(color, index)
  return { width, height, data }
}

function paint(image, x0, y0, width, height, color) {
  for (let y = y0; y < y0 + height; y += 1) {
    for (let x = x0; x < x0 + width; x += 1) image.data.set(color, (y * image.width + x) * 4)
  }
  return image
}

const pixel = (image, x, y) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)]

/** A PNG built the long way: any colour type, one filter per row, to check the decoder against encoders other than ours. */
function handmadePng(width, height, type, samples, filters, extra = []) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type]
  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const filter = filters[y % filters.length]
    raw[y * (stride + 1)] = filter
    for (let x = 0; x < stride; x += 1) {
      const value = samples[y * stride + x]
      const left = x >= channels ? samples[y * stride + x - channels] : 0
      const up = y > 0 ? samples[(y - 1) * stride + x] : 0
      const corner = x >= channels && y > 0 ? samples[(y - 1) * stride + x - channels] : 0
      const p = left + up - corner
      const predictor = filter === 1 ? left
        : filter === 2 ? up
        : filter === 3 ? (left + up) >> 1
        : filter === 4 ? (Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - corner) ? left : Math.abs(p - up) <= Math.abs(p - corner) ? up : corner)
        : 0
      raw[y * (stride + 1) + 1 + x] = (value - predictor) & 0xff
    }
  }
  const chunk = (kind, data) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(kind, 4, 'latin1')
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, tail])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = type
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    ...extra.map(([kind, data]) => chunk(kind, data)),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('PNG images survive a round trip through the encoder and decoder', () => {
  const image = { width: 37, height: 23, data: new Uint8Array(37 * 23 * 4) }
  for (let index = 0; index < image.data.length; index += 1) image.data[index] = (index * 7919 + (index >> 3) * 31) & 0xff
  const decoded = decodePng(encodePng(image))
  assert.equal(decoded.width, 37)
  assert.equal(decoded.height, 23)
  assert.deepEqual(decoded.data, image.data)
})

test('the decoder reads grey, RGB, palette and grey-alpha PNGs with every row filter', () => {
  const rgb = []
  for (let y = 0; y < 6; y += 1) for (let x = 0; x < 5; x += 1) rgb.push((x * 40) & 0xff, (y * 50) & 0xff, (x * y * 13) & 0xff)
  const fromRgb = decodePng(handmadePng(5, 6, 2, rgb, [0, 1, 2, 3, 4]))
  assert.deepEqual(pixel(fromRgb, 4, 5), [160, 250, (4 * 5 * 13) & 0xff, 255])
  assert.deepEqual(pixel(fromRgb, 2, 3), [80, 150, 78, 255])

  const grey = decodePng(handmadePng(3, 2, 0, [0, 128, 255, 10, 20, 30], [4, 3]))
  assert.deepEqual(pixel(grey, 1, 0), [128, 128, 128, 255])
  assert.deepEqual(pixel(grey, 2, 1), [30, 30, 30, 255])

  const palette = Buffer.from([255, 0, 0, 0, 0, 255])
  const indexed = decodePng(handmadePng(2, 1, 3, [1, 0], [0], [['PLTE', palette], ['tRNS', Buffer.from([255, 64])]]))
  assert.deepEqual(pixel(indexed, 0, 0), [0, 0, 255, 64])
  assert.deepEqual(pixel(indexed, 1, 0), [255, 0, 0, 255])

  const greyAlpha = decodePng(handmadePng(1, 1, 4, [200, 100], [1]))
  assert.deepEqual(pixel(greyAlpha, 0, 0), [200, 200, 200, 100])

  assert.throws(() => decodePng(Buffer.from('not a png at all, just some words here')), error => error.code === 'VISUAL_FAILED' && /not a PNG file/.test(error.message))
})

test('identical images match, a changed block is counted, boxed and drawn red', () => {
  const white = [255, 255, 255, 255]
  const baseline = solid(100, 60, white)
  assert.equal(compareImages(baseline, solid(100, 60, white)).changed, 0)

  const current = paint(solid(100, 60, white), 40, 20, 10, 10, [0, 90, 200, 255])
  const result = compareImages(baseline, current)
  assert.equal(result.changed, 100)
  assert.equal(result.total, 6000)
  assert.equal(result.sizeMismatch, false)
  assert.equal(result.areas, 1)
  assert.deepEqual(result.boxes[0], { x: 32, y: 16, width: 32, height: 16, pixels: 100 })
  assert.deepEqual(pixel(result.diff, 45, 25), [255, 0, 0, 255])
  assert.ok(pixel(result.diff, 5, 5)[0] > 240, 'unchanged pixels are faded')
  assert.deepEqual(decodePng(encodePng(result.diff)).data, result.diff.data)

  const far = paint(paint(solid(100, 60, white), 0, 0, 4, 4, [0, 0, 0, 255]), 90, 50, 6, 6, [0, 0, 0, 255])
  const two = compareImages(baseline, far)
  assert.equal(two.areas, 2)
  assert.deepEqual(two.boxes.map(box => box.pixels), [36, 16], 'largest area first')
})

test('the threshold decides how different a pixel must be, and a size change fails the shared area plus the rest', () => {
  const baseline = solid(20, 10, [200, 200, 200, 255])
  const faint = solid(20, 10, [203, 203, 203, 255])
  assert.equal(compareImages(baseline, faint).changed, 0)
  assert.equal(compareImages(baseline, faint, { threshold: 0 }).changed, 200)

  const taller = solid(20, 14, [200, 200, 200, 255])
  const grown = compareImages(baseline, taller)
  assert.equal(grown.sizeMismatch, true)
  assert.equal(grown.changed, 80)
  assert.equal(grown.total, 280)
})

test('anti-aliased edge pixels are not counted as changes', () => {
  const baseline = paint(solid(20, 12, [255, 255, 255, 255]), 0, 0, 10, 12, [0, 0, 0, 255])
  const current = paint(paint(solid(20, 12, [255, 255, 255, 255]), 0, 0, 10, 12, [0, 0, 0, 255]), 10, 0, 1, 12, [128, 128, 128, 255])
  const result = compareImages(baseline, current)
  assert.equal(result.changed, 0)
  assert.equal(result.smoothing, 12)
  assert.deepEqual(pixel(result.diff, 10, 5), [255, 210, 0, 255])
})
