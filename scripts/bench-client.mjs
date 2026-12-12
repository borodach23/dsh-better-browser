/** Repeatable renderer workload. The VM measures notifications, not React commits or FPS. */
import { loadClient } from '../test/support/client-env.mjs'

const { api, globals } = loadClient()
const frames = new Map()
let id = 0
globals.requestAnimationFrame = fn => { frames.set(++id, fn); return id }
globals.cancelAnimationFrame = key => frames.delete(key)
const tab = api.manager.session('bench').ensureTab('dock')
const messages = 5000
const times = []
let updates
const unsubscribe = tab.store.subscribe(() => { updates++ })
for (let pass = 0; pass < 6; pass++) {
  tab.clearConsole()
  updates = 0
  const start = performance.now()
  for (let i = 0; i < messages; i++) tab.addConsole(i % 20 ? 'info' : 'error', `Fixture ${i}`, 'fixture.js', i)
  for (const fn of frames.values()) fn(performance.now())
  frames.clear()
  if (pass) times.push(performance.now() - start)
}
const consoleUpdates = updates
updates = 0
for (let i = 0; i < messages; i++) tab.store.patch({ loading: false })
for (let i = 0; i < 100; i++) tab.toast(`Notice ${i}`)
console.log(JSON.stringify({
  messages, retained: tab.console.length, consoleUpdates, unchangedUpdates: updates,
  toastTimers: tab.toastTimers.size, medianBurstMs: +times.sort((a, b) => a - b)[2].toFixed(2),
}))
unsubscribe()
api.manager.dispose()
