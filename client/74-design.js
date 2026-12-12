/* Keep the guest's preview operations in order, including a close followed by
 * an immediate remount. The barrier never retains a result or a React owner. */
const designTasks = new WeakMap()

class DesignPreview {
  constructor(tab, toolbar, onChange) {
    this.tab = tab
    this.url = tab.state.url
    this.stack = toolbar?.parentElement
    this.onChange = onChange
    this.controller = new AbortController()
  }

  get live() {
    return !this.controller.signal.aborted && !this.tab.disposed && this.tab.state.url === this.url
  }

  enqueue(task) {
    const next = (designTasks.get(this.tab) || Promise.resolve()).then(task)
    designTasks.set(this.tab, next.then(noop, noop))
    return next
  }

  call(method, args = {}, timeoutMs = 3000) {
    return this.tab.call(method, args, { signal: this.controller.signal, timeoutMs })
  }

  start() {
    void this.poll(true)
    if (!this.stack || typeof ResizeObserver === 'undefined') return
    this.observer = new ResizeObserver(() => this.layout())
    this.observer.observe(this.stack)
    if (this.tab.contentRoot) this.observer.observe(this.tab.contentRoot)
  }

  /** The toolbar, find and recording rows can wrap independently of the webview. */
  inset() {
    const guest = this.tab.element || this.tab.contentRoot
    if (!guest || !this.stack) return 0
    const height = this.stack.getBoundingClientRect().bottom - guest.getBoundingClientRect().top
    return Math.max(0, Math.ceil(height / pageZoom(this.tab)))
  }

  layout() {
    if (!this.live || this.layoutQueued || this.tab.userLocked()) return
    this.layoutQueued = true
    this.enqueue(async () => {
      this.layoutQueued = false
      if (!this.live) return
      const noteInset = this.inset()
      if (noteInset === this.lastInset) return
      await this.call('designLayout', { noteInset })
      this.lastInset = noteInset
    }).catch(noop)
  }

  async refresh(start) {
    if (!this.live) return
    let info = start ? null : await this.call('designGet', { summary: true })
    if (!this.live) return
    if (!info?.active) {
      const noteLabels = {
        prompt: t('design.note.prompt'), edit: t('design.note.edit'), keys: t('design.note.keys'),
        save: t('takeover.done'), cancel: t('takeover.cancel'),
      }
      this.lastInset = this.inset()
      info = await this.call('designStart', { summary: true, noteLabels, noteInset: this.lastInset }, 6000)
    }
    if (this.live && info) {
      const signature = JSON.stringify(info)
      if (signature !== this.signature) this.onChange(info)
      this.signature = signature
    }
  }

  async poll(start = false) {
    if (start || (this.tab.visible && !this.tab.userLocked() && !this.sending)) {
      await this.enqueue(() => this.refresh(start)).catch(noop)
    }
    if (this.live) this.timer = setTimeout(() => this.poll(), 700)
  }

  report(error) {
    if (this.live) this.tab.toast(t('failed', { message: errorMessage(error) }), { kind: 'error' })
  }

  change(method, args) {
    if (this.sending) return
    return this.enqueue(async () => {
      if (!this.live || this.tab.userLocked()) return
      await this.call(method, args, 6000)
      await this.refresh()
    }).catch(error => this.report(error))
  }

  async send(hint) {
    if (!this.live || this.sending || this.tab.userLocked()) return false
    this.sending = true
    try {
      const result = await this.enqueue(async () => {
        if (!this.live || this.tab.userLocked()) return
        await this.call('designPrepareCapture')
        return this.call('designGet')
      })
      if (!this.live || !result || this.tab.userLocked()) return false
      if (!result.counts?.edits && !result.counts?.annotations) {
        this.tab.toast(hint)
        return false
      }
      const frame = await captureVisible(this.tab).catch(noop)
      if (!this.live || this.tab.userLocked()) return false
      const delivered = await sendDesignEdit(this.tab, result, frame, () => this.live)
      return delivered && this.live
    } catch (error) {
      this.report(error)
      return false
    } finally {
      this.sending = false
    }
  }

  stop() {
    if (this.controller.signal.aborted) return
    this.controller.abort()
    clearTimeout(this.timer)
    this.observer?.disconnect()
    const { tab } = this
    const guest = tab.element
    this.enqueue(() => {
      if (!tab.disposed && guest === tab.element) return tab.call('designStop', { revert: true }, { timeoutMs: 6000 })
    }).catch(noop)
  }
}
