/* ---------------- user flow recording ---------------- */

/** Live reports can arrive before, after or instead of the page's snapshot. */
class FlowBuffer {
  constructor() {
    this.startAt = Date.now()
    this.steps = []
    this.ranges = new Map()
  }

  cursor(doc) {
    return doc ? { doc, from: this.ranges.get(doc)?.next || 0 } : {}
  }

  take(doc, step) {
    if (typeof doc !== 'string' || !doc || typeof step?.type !== 'string' || !step.type) return
    const seq = step.seq
    if (!Number.isSafeInteger(seq) || seq < 0) return
    let range = this.ranges.get(doc)
    if (!range) {
      range = { next: 0, ahead: new Set() }
      this.ranges.set(doc, range)
    }
    if (seq < range.next || range.ahead.has(seq)) return
    // Only acknowledge a contiguous prefix, never the guest's count or the highest seq seen.
    if (seq === range.next) {
      range.next++
      while (range.ahead.delete(range.next)) range.next++
    } else range.ahead.add(seq)
    const { seq: _seq, at, ...data } = step
    data.t = this.elapsed(Number(at) || Date.now())
    this.steps.push(data)
    return data
  }

  merge(doc, steps, navigation) {
    const before = this.steps.length
    const marker = navigation && { type: 'navigate', url: navigation, t: this.elapsed() }
    if (marker) this.steps.push(marker)
    if (Array.isArray(steps)) {
      for (const step of steps) {
        const added = this.take(doc, step)
        // A newly discovered document can already have actions in its first reply.
        if (marker && added) marker.t = Math.min(marker.t, added.t)
      }
    }
    return this.steps.length !== before
  }

  elapsed(at = Date.now()) {
    return Math.max(0, at - this.startAt)
  }

  snapshot(startUrl, url) {
    return { startUrl, url, durationMs: this.elapsed(), steps: this.steps.slice().sort((a, b) => a.t - b.t) }
  }
}

// A quick remount must not start a new recording before the old one stops in the same tab.
const pendingFlowStops = new WeakMap()

class FlowRecorder {
  constructor(tab, onCount = noop) {
    this.tab = tab
    this.buffer = new FlowBuffer()
    this.startUrl = tab.state.url
    this.lastUrl = this.startUrl
    this.onCount = onCount
    this.closed = false
    this.listen = (doc, step) => {
      if (!this.closed && this.buffer.take(doc, step)) this.onCount(this.buffer.steps.length)
    }
  }

  start() {
    if (this.pending || this.stopping) return
    const previous = pendingFlowStops.get(this.tab)
    this.pending = previous ? previous.then(() => this.poll(true)) : this.poll(true)
    return this.pending
  }

  read(flush = false) {
    const args = this.buffer.cursor(this.doc)
    if (flush) args.flush = true
    return this.tab.call('recordGet', args, { timeoutMs: 3000 }).catch(noop)
  }

  merge(value, source) {
    if (this.closed || !value) return
    const doc = typeof value.doc === 'string' ? value.doc : ''
    const loaded = source === 'resume' || (doc ? this.doc && doc !== this.doc : value.active === false)
    const url = value.url || (loaded ? this.tab.state.url : '')
    const navigation = loaded && this.lastUrl && url !== this.lastUrl && url
    if (source === 'initial' && url) this.startUrl = url
    if (url && (doc || loaded || source)) this.lastUrl = url
    // Only a reply identifies the current document. A late live step can belong to the previous one.
    if (doc) this.doc = doc
    if (this.buffer.merge(doc, value.steps, navigation)) this.onCount(this.buffer.steps.length)
  }

  async poll(initial = false) {
    if (this.stopping) return
    if (initial) this.tab.flowListeners.add(this.listen)
    const value = initial ? undefined : await this.read()
    this.merge(value)
    if (!this.stopping && (initial || value?.active === false)) {
      const started = await this.tab.call('recordStart', {}, { timeoutMs: 6000 }).catch(noop)
      this.merge(started, initial ? 'initial' : 'resume')
    }
    if (!this.stopping) this.timer = setTimeout(() => { this.pending = this.poll() }, 800)
  }

  stop() {
    if (!this.stopping) {
      clearTimeout(this.timer)
      this.stopping = this.finish().finally(() => {
        if (pendingFlowStops.get(this.tab) === this.stopping) pendingFlowStops.delete(this.tab)
      })
      pendingFlowStops.set(this.tab, this.stopping)
    }
    return this.stopping
  }

  async finish() {
    await this.pending
    if (!this.closed) this.merge(await this.read(true))
    // Keep listening through the flush. recordStop also returns a final snapshot, even when inactive.
    const final = await this.tab.call('recordStop', {}, { timeoutMs: 6000 }).catch(noop)
    this.tab.flowListeners.delete(this.listen)
    if (this.closed) return
    this.merge(final)
    this.closed = true
    return this.buffer.snapshot(this.startUrl, this.tab.state.url)
  }

  cancel() {
    this.closed = true
    this.tab.flowListeners.delete(this.listen)
    return this.stop()
  }
}
