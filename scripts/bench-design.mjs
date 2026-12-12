/** Local synthetic workload. Compare runs on the same machine; timings are not CI thresholds. */
import { loadClient } from '../test/support/client-env.mjs'
import { findChrome, loadPuppeteer } from '../test/support/chrome-webview.mjs'

const browser = await loadPuppeteer().launch({ headless: true, pipe: true, executablePath: findChrome() })
try {
  const { api } = loadClient()
  const page = await browser.newPage()
  await page.setViewport({ width: 1000, height: 650, deviceScaleFactor: 1.5 })
  await page.setContent('<main style="height:200vh">Design fixture</main>')
  await page.addScriptTag({ content: `(${api.guestRuntime})("fixture","bench",{popups:false},${api.secretKit})` })
  const result = await page.evaluate(async () => {
    const call = (name, args) => {
      const result = window.__dshBetterBrowser.call(name, args)
      if (result.__error) throw Error(result.__error.message)
      return result.value
    }
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    call('designStart')
    for (let i = 0; i < 100; i++) {
      call('designAnnotate', { kind: 'note', x: 20 + (i % 10) * 85, y: 20 + Math.floor(i / 10) * 48, text: 'Review the spacing here.' })
    }
    const bytes = value => new TextEncoder().encode(JSON.stringify(value)).length
    const fullBytes = bytes(call('designGet'))
    const toolbarBytes = bytes(call('designGet', { summary: true }))
    const durations = []
    for (let pass = 0; pass < 6; pass++) {
      await frame()
      const start = performance.now()
      for (let i = 0; i < 60; i++) window.dispatchEvent(new Event('scroll'))
      durations.push(performance.now() - start)
    }
    const median = durations.slice(1).sort((a, b) => a - b)[2]
    call('designStop', { revert: true })
    return { annotations: 100, fullBytes, toolbarBytes, scrollEvents: 60, medianDispatchMs: +median.toFixed(3) }
  })
  console.log(JSON.stringify(result))
} finally {
  await browser.close()
}
