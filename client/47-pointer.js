/** Presentation only. A tab owns its pointer; React subscribes to its store.
 * Hiding or superseding a move invalidates any animation still awaiting a frame. */
const CURSOR_SETTLE_MS = 1500
const CURSOR_HIDDEN = Object.freeze({
  visible: false, x: 0, y: 0, duration: 0, kind: 'move', label: '', box: undefined,
  pressed: false, key: '', direction: '', seq: 0,
})

class BrowserPointer {
  constructor(tab) {
    this.tab = tab
    this.store = createStore(CURSOR_HIDDEN)
    this.generation = 0
    this.timer = undefined
  }

  geometry(viewportWidth) {
    const { contentRoot, element } = this.tab
    if (!contentRoot || !element) return
    const outer = contentRoot.getBoundingClientRect()
    const inner = element.getBoundingClientRect()
    if (inner.width < 2 || inner.height < 2) return
    const scale = viewportWidth > 0 ? inner.width / viewportWidth : 1
    return { left: inner.left - outer.left, top: inner.top - outer.top, width: inner.width, height: inner.height, scale }
  }

  /** Target and bounding box use page CSS pixels; the store uses content-root pixels. */
  async move(target, options = {}) {
    const config = settings()
    const tab = this.tab
    if (!config.showAgentCursor || tab.disposed || tab.state.paused || tab.state.takeover || !tab.isPresented()) return false
    const geometry = this.geometry(target.viewport?.width)
    if (!geometry) return false
    const { left, top, width, height, scale } = geometry
    const x = left + (target.center ? width / 2 : Number(target.x) * scale)
    const y = top + (target.center ? height / 2 : Number(target.y) * scale)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false
    const box = target.box?.width > 0 && target.box.height > 0
      ? { x: left + target.box.x * scale, y: top + target.box.y * scale, width: target.box.width * scale, height: target.box.height * scale }
      : undefined
    const duration = Math.max(0, Math.min(2000, Number(options.duration ?? config.cursorAnimationMs) || 0))
    clearTimeout(this.timer)
    const generation = ++this.generation
    let current = this.store.get()
    if (!current.visible) {
      current = { ...CURSOR_HIDDEN, seq: current.seq, visible: true, x: left + width / 2, y: top + height * 0.6 }
      this.store.set(current)
      if (duration > 0) await sleep(40, options.signal)
      if (generation !== this.generation) return false
    }
    const travel = Math.hypot(x - current.x, y - current.y) < 2 ? 0 : duration
    this.store.set({
      ...current, x, y, box, duration: travel, kind: options.kind || 'move',
      label: options.label || '', key: options.key || '', direction: options.direction || '',
      pressed: options.pressed === true,
    })
    if (travel > 0) await sleep(travel + 20, options.signal)
    return generation === this.generation
  }

  mark(patch) {
    const current = this.store.get()
    if (current.visible) this.store.set({ ...current, ...patch })
  }

  settle() {
    clearTimeout(this.timer)
    if (!this.store.get().visible) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.mark({ box: undefined, label: '', key: '', direction: '', pressed: false })
    }, CURSOR_SETTLE_MS)
  }

  hide() {
    this.generation++
    clearTimeout(this.timer)
    this.timer = undefined
    const { visible, seq, x, y } = this.store.get()
    if (visible) this.store.set({ ...CURSOR_HIDDEN, seq, x, y })
  }
}
