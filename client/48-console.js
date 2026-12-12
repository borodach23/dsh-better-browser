/** Keep messages available synchronously for tools. Publish only the counters
 * to the renderer, once per frame, even if the page logs in a tight loop. */
const CONSOLE_LIMIT = 1000

class TabConsole {
  constructor(store) {
    this.store = store
    this.entries = []
    this.count = 0
    this.errors = 0
    this.frame = null
  }

  append(level, message, source, line) {
    const last = this.entries.at(-1)
    const at = Date.now()
    if (last && last.text === message && last.level === level && last.source === source && last.line === line) {
      last.count++
      last.at = at
    } else {
      if (this.entries.length === CONSOLE_LIMIT) {
        const dropped = this.entries.shift()
        this.count -= dropped.count
        if (dropped.level === 'error') this.errors -= dropped.count
      }
      this.entries.push({ level, text: clip(message, 10_000), source, line, at, count: 1 })
    }
    this.count++
    if (level === 'error') this.errors++
    if (this.frame != null) return
    this.frame = requestAnimationFrame(() => {
      this.frame = null
      this.publish()
    })
  }

  publish() {
    this.store.patch({
      consoleCount: this.count,
      consoleErrors: this.errors,
      consoleRevision: this.store.get().consoleRevision + 1,
    })
  }

  clear() {
    this.dispose()
    this.publish()
  }

  dispose() {
    if (this.frame != null) cancelAnimationFrame(this.frame)
    this.frame = null
    this.entries = []
    this.count = 0
    this.errors = 0
  }
}
