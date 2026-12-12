/** Real React + Chromium layout checks. No DSH installation, profile or network access.
 * npm run preview also exports the store images from these same components. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { fragmentSource } from './support/client-env.mjs'
import { findChrome, loadPuppeteer } from './support/chrome-webview.mjs'

const local = path => fileURLToPath(new URL(path, import.meta.url))
const exportImages = process.argv.includes('--preview')
const puppeteer = loadPuppeteer()
const executablePath = findChrome()
const desktop = { width: 920, height: 620, deviceScaleFactor: 1.5 }
const cover = readFileSync(local('./support/alpine.webp')).toString('base64')

/** Exercise the small installed-plugin row, not just the full-size storefront tile. */
async function checkPluginCard(browser) {
  const page = await browser.newPage()
  const pkg = JSON.parse(readFileSync(local('../package.json'), 'utf8'))
  const svg = readFileSync(local(`../${pkg.icon}`), 'utf8')
  if (exportImages) {
    await page.setViewport({ width: 512, height: 512 })
    await page.setContent(`<style>body {margin:0}</style>${svg}`)
    await page.screenshot({ path: local('../docs/icon.png'), omitBackground: true })
  }
  await page.setViewport({ width: 810, height: 84, deviceScaleFactor: 1.5 })
  await page.setContent(`<style>
    body { margin:0; padding:18px; background:#161618; color:#f6f6f7; font:13px/20px "Segoe UI",sans-serif; display:flex; align-items:center; gap:14px }
    img { width:34px; height:34px; padding:6px; border:1px solid #343437; border-radius:12px }
    div { min-width:0 }
    p { margin:2px 0 0; color:#b3b3b8; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
  </style><img alt=""><div><strong></strong><p></p></div>`)
  for (const lang of ['ru', 'en']) {
    const { meta } = JSON.parse(readFileSync(local(`../locale/${lang}.json`), 'utf8'))
    const width = await page.evaluate(async (name, summary, icon) => {
      const img = document.querySelector('img')
      img.src = `data:image/svg+xml;base64,${icon}`
      await img.decode()
      document.querySelector('strong').textContent = name
      const line = document.querySelector('p')
      line.textContent = summary
      return line.scrollWidth
    }, pkg.name, meta.description, Buffer.from(svg).toString('base64'))
    assert.ok(width <= 630, `${lang} description needs ${width}px`)
    if (exportImages) await page.screenshot({ path: local(`./.fixtures/card.${lang}.png`) })
  }
  await page.close()
}

function fixture(ru) {
  return `<!doctype html><html lang="${ru ? 'ru' : 'en'}"><meta charset="utf-8"><style>
    * { box-sizing: border-box }
    body { margin:0; background:#dfe7fc; font:14px/1.5 system-ui, sans-serif; }
    #dock { height:100vh; background:#fff; }
    .dark { --dsw-alias-bg-base:#171b28; --dsw-alias-bg-layer-1:#232938; --dsw-alias-bg-layer-2:#343a4a;
      --dsw-alias-label-primary:#f4f7ff; --dsw-alias-label-secondary:#c3cee7; --dsw-alias-label-tertiary:#a2acc1;
      --dsw-alias-label-quaternary:#798296; --dsw-alias-state-business-primary:#809aff; }
    article { width:100%; height:100%; overflow:hidden; background:#f9f8f4; color:#18233c; }
    header { display:flex; align-items:center; gap:24px; padding:19px 6%; font-size:13px; font-weight:500; white-space:nowrap }
    header b { margin-right:auto; font: bold 23px/1.25 Georgia,serif; letter-spacing:-.8px }
    header b::before { content:"✳"; color:#e47849; margin-right:8px; font:24px/1 Georgia }
    section { margin:0 4%; height:calc(100% - 96px); overflow:hidden; position:relative; border-radius:20px;
      background:linear-gradient(90deg,#0b1a3ae0, #13234780 38%, transparent 70%),url(data:image/webp;base64,${cover}) center / cover; color:white; padding:6%; }
    section p { margin:0; font-weight:600; font-size:11px; letter-spacing:2px; text-transform:uppercase; color:#f9ceac; }
    section h1 { margin:18px 0; font: normal 58px/1.02 Georgia,serif; letter-spacing:-1.5px; }
    section div { margin-bottom:30px; font-size:14px; color:#f4f6ff; }
    section button { border:0; border-radius:24px; color:#172350; background:#fff; font:600 14px system-ui; padding:13px 22px; }
    section button::after { content:'↗'; font-size:16px; padding-left:16px }
  </style>
  <div data-dockkit-pane="demo">
    <div data-dockkit-strip="demo" style="position:fixed;left:-2000px">
      <div data-dockkit-tab="dock" aria-selected="true"><span id="title"></span><button data-dockkit-tab-close="dock"></button></div>
      <div data-dockkit-tab="other" aria-selected="false"></div>
      <button data-dockkit-add-tab="demo"></button>
      <button data-dockkit-split-button="demo"></button>
    </div>
    <main id="dock"></main>
  </div>
  <button id="unrelated" style="position:fixed;left:-2000px"></button>
  <template id="site"><article>
    <header><b>Atlas Notes</b>${ru ? '<span>Маршруты</span><span>Журнал</span><span>О проекте</span>' : '<span>Routes</span><span>Journal</span><span>About</span>'}</header>
    <section>
      <p>${ru ? 'Япония  ·  Путеводитель  04' : 'Japan  ·  Field guide  04'}</p>
      <h1>${ru ? 'В тишине<br>японских Альп' : 'Through the<br>Japanese Alps'}</h1>
      <div>${ru ? 'Пять дней среди гор, сосен и озёр.' : 'Five days of mountain trails and lakes.'}</div>
      <button>${ru ? 'Смотреть маршрут' : 'Explore the route'}</button>
    </section>
  </article></template></html>`
}

async function mount(page, ru) {
  await page.setViewport(desktop)
  await page.setContent(fixture(ru))
  for (const name of ['react', 'react-dom']) {
    await page.addScriptTag({ path: local(`../node_modules/${name}/umd/${name}.production.min.js`) })
  }
  await page.addScriptTag({ content: `(() => {
    const require = name => name === 'react' ? window.React : undefined
    window.dshDesktop = { protocolVersion: 1, browser: {} }
    ${fragmentSource()}
    installStyles()
    const session = manager.session('demo')
    const dock = { id: 'dock', visible: true, actions: { bindCommands: cmds => { window.commands = cmds } } }
    const tab = session.ensureTab('dock')
    window.reloads = 0
    tab.reload = () => { window.reloads++ }
    window.ReactDOM.createRoot(document.querySelector('#title')).render(h(BrowserTitle, {
      sessionId: session.id, useTabInfo: () => ({ tab: dock }),
    }))
    tab.attach = node => node.replaceChildren(document.querySelector('#site').content.cloneNode(true))
    window.mountDesign = async () => {
      const frame = document.createElement('iframe')
      frame.style.cssText = 'width:100%;height:100%;border:0'
      const ready = new Promise(resolve => { frame.onload = resolve })
      frame.srcdoc = '<!doctype html>' + document.querySelector('style').outerHTML +
        '<style>html,body{height:100%}article{padding-top:48px}</style>' + document.querySelector('#site').innerHTML
      document.querySelector('article').replaceWith(frame)
      await ready
      const script = frame.contentDocument.createElement('script')
      script.textContent = '(' + guestRuntime + ')("demo", "preview", {}, ' + secretKit + ')'
      frame.contentDocument.body.appendChild(script)
      tab.call = async (method, args) => {
        const result = await frame.contentWindow.__dshBetterBrowser.call(method, args)
        if (result.__error) throw Error(result.__error.message)
        return result.value
      }
    }
    tab.guardPageKeys = () => {}
    tab.store.patch({ started: true, url: 'https://atlas.example/guides/japan', canGoBack: true })
    window.finishDemo = tab.beginActivity(activityLabel('click', { element: document.querySelector('#site').content.querySelector('button').textContent }))
    window.demoTab = tab
    window.ReactDOM.createRoot(document.querySelector('#dock')).render(h(BrowserBody, {
      sessionId: session.id, browserSession: session, useTabInfo: () => ({ tab: dock }),
    }))
  })()` })
  await page.waitForSelector('.dbb-agent-panel', { timeout: 4000 })
  await page.evaluate(() => {
    const button = document.querySelector('section button')
    const { left, top, width, height } = button.getBoundingClientRect()
    const box = { x: left, y: top - document.querySelector('.dbb-content').getBoundingClientRect().top, width, height }
    window.demoTab.cursor.set({ visible: true, x: box.x + width - 25, y: box.y + height - 10, box, label: '', seq: 0 })
  })
  await page.waitForSelector('.dbb-agent-tags')
}

async function checkGuard(page, locked) {
  await page.waitForSelector(`.dbb-title[data-locked="${locked}"]`)
  const result = await page.evaluate(() => {
    const dispatch = (selector, event) => document.querySelector(selector).dispatchEvent(event)
    const options = { bubbles: true, cancelable: true }
    const shortcut = () => new KeyboardEvent('keydown', { ...options, code: 'KeyW', ctrlKey: true })
    const reloads = window.reloads
    window.commands.refresh()
    return {
      outside: dispatch('#unrelated', shortcut()),
      blocked: [
        ['[data-dockkit-tab-close]', 'click'], ['[data-dockkit-tab]', 'auxclick'],
        ['[data-dockkit-tab]', 'contextmenu'], ['[data-dockkit-tab="other"]', 'pointerdown'],
        ['[data-dockkit-tab="other"]', 'click'], ['[data-dockkit-add-tab]', 'click'],
        ['[data-dockkit-split-button]', 'click'],
      ].map(([selector, type]) => !dispatch(selector, new MouseEvent(type, { ...options, button: type === 'auxclick' ? 1 : 0 })))
        .concat(!dispatch('.dbb-root', shortcut()), reloads === window.reloads,
          document.querySelector('[data-tool="more"] button').disabled,
          document.querySelector('[data-tool="console"] button').disabled),
    }
  })
  assert.equal(result.outside, true)
  assert.deepEqual(result.blocked, result.blocked.map(() => locked))
}

async function checkDesign(page, lang) {
  await page.setViewport(desktop)
  await page.evaluate(() => window.mountDesign())
  await page.click('[data-tool="edit"] button')
  await page.waitForSelector('[data-design-tool="edit"][aria-pressed="true"]')
  const pencil = '[data-design-tool="freehand"]'
  assert.match(await page.$eval(pencil, el => el.title), lang === 'ru' ? /Карандаш/ : /Pencil/)
  await page.click(pencil)
  await page.waitForSelector(`${pencil}[aria-pressed="true"]`)
  const frame = await (await page.$('iframe')).contentFrame()
  const button = await (await frame.$('section button')).boundingBox()
  const cx = button.x + button.width / 2
  const cy = button.y + button.height / 2
  for (let i = 0; i <= 100; i++) {
    const angle = i * 0.068 - 1.1
    await page.mouse.move(cx + (button.width / 2 + 20) * Math.cos(angle) + i * .05,
      cy + (button.height / 2 + 13) * Math.sin(angle) - 5 * Math.cos(angle) + 2 * Math.sin(3 * angle))
    if (i === 0) await page.mouse.down()
  }
  await page.mouse.up()
  await page.waitForFunction(() => document.querySelector('.dbb-dcount').textContent.includes('1'))
  await checkNote(page, lang, button)
  await page.setViewport({ ...desktop, width: 300 })
  assert.ok(await page.$eval('.dbb-designbar', el => el.scrollWidth <= el.clientWidth))
  await page.click('[data-design-tool="edit"]')
  await page.waitForSelector('[data-design-tool="edit"][aria-pressed="true"]')
  await frame.click('section p', { clickCount: 2 })
  await page.waitForSelector('.dbb-dcolor')
  await checkSharedTools(page, lang)
}

/** Exercise the visible editor through its accessible controls, including the closed shadow root. */
async function checkNote(page, lang, button) {
  const ru = lang === 'ru'
  const caption = ru ? 'Текст кнопки: «На карту»' : 'Button label: “View map”'
  const prompt = ru ? 'Напишите заметку…' : 'Write a note…'
  const note = '[data-design-tool="note"]'
  await page.click(note)
  await page.waitForSelector(`${note}[aria-pressed="true"]`)
  const x = Math.round(button.x + button.width + 47)
  const y = Math.round(button.y + button.height / 2)
  await page.mouse.click(x, y)
  const cdp = await page.createCDPSession()
  const { frameTree } = await cdp.send('Page.getFrameTree')
  const frameId = frameTree.childFrames[0].frame.id
  const bounds = async (role, name) => {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree', { frameId })
    const node = nodes.find(n => n.role?.value === role && n.name?.value === name)
    assert.ok(node, `${lang}: ${role} ${name}`)
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId })
    const [left, top, , , right, bottom] = model.border
    return { left, top, right, bottom }
  }
  const input = await bounds('textbox', prompt)
  const done = await bounds('button', ru ? 'Готово' : 'Done')
  assert.ok(input.left > x && input.left < x + 40 && input.top <= y && done.bottom >= y,
    `${lang} editor placement: ${JSON.stringify({ x, y, input, done })}`)
  await page.keyboard.type(caption)
  if (exportImages) {
    // Keep the circled target and editor together. The next screenshot shows the full page.
    const left = Math.floor(button.x - 44)
    const top = Math.floor(input.top - 20)
    const right = Math.ceil(done.right + 32)
    const bottom = Math.ceil(Math.max(done.bottom, button.y + button.height) + 26)
    await page.screenshot({
      path: local(`../docs/note.${lang}.png`),
      clip: { x: left, y: top, width: right - left, height: bottom - top },
    })
  }
  await page.keyboard.press('Enter')
  const label = await bounds('button', caption)
  assert.ok(label.left > x && label.left < x + 30 && label.top <= y && label.bottom >= y,
    `${lang} caption placement: ${JSON.stringify({ x, y, label })}`)
  const annotations = () => page.evaluate(async () => (await window.demoTab.call('designGet')).annotations)
  assert.equal((await annotations())[1].text, caption)
  await page.waitForFunction(() => document.querySelector('.dbb-dcount').textContent.includes('2'))
  if (exportImages) await page.screenshot({ path: local(`../docs/design.${lang}.png`) })
  await page.mouse.click(label.left + 10, label.top + 10)
  await bounds('textbox', prompt)
  await page.keyboard.type('!')
  await page.keyboard.press('Escape')
  assert.equal((await annotations())[1].text, caption)
  await page.click(`.dbb-designbar button[aria-label="${ru ? 'Отменить' : 'Undo'}"]`)
  await page.waitForFunction(() => document.querySelector('.dbb-dcount').textContent.includes('1'))
  assert.equal((await annotations()).length, 1)

  // When the toolbars wrap, the card must leave the toolbar, pin and actions accessible.
  await page.evaluate(() => window.demoTab.store.patch({ findOpen: true }))
  await page.waitForSelector('.dbb-find')
  for (const width of [300, 395, 540, 920]) {
    await page.setViewport({ ...desktop, width, height: 345 })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const tools = await page.$eval('.dbb-find', el => el.getBoundingClientRect().bottom)
    const center = Math.round((tools + page.viewport().height) / 2)
    await page.mouse.click(width / 2, center)
    const field = await bounds('textbox', prompt)
    const action = await bounds('button', ru ? 'Готово' : 'Done')
    const pin = await bounds('button', (ru ? 'Изменить заметку' : 'Edit note') + ' 1')
    const detail = `${lang} ${width}: ${JSON.stringify({ field, action, pin, tools })}`
    assert.ok(field.top >= tools && field.left >= 0 && action.right <= width && action.bottom <= page.viewport().height, detail)
    assert.ok(pin.right <= field.left - 6 || pin.left >= field.right + 6 ||
      pin.bottom <= field.top - 6 || pin.top >= action.bottom + 6, detail)
    await page.keyboard.press('Escape')
    assert.equal((await annotations()).length, 1)
  }
  await page.evaluate(() => window.demoTab.store.patch({ findOpen: false }))
  await cdp.detach()
}

async function checkSharedTools(page, lang) {
  await page.evaluate(() => {
    const tab = window.demoTab
    tab.touchTurn({ last: document.documentElement.lang === 'ru' ? 'сделал скриншот' : 'took a screenshot' })
  })
  await page.waitForSelector('.dbb-agent-panel[data-locked="true"]')
  await page.click('.dbb-agent-actions button:first-child')
  await page.waitForSelector('.dbb-agent-panel[data-locked="false"]')
  await page.waitForSelector('.dbb-designbar', { visible: true })
  assert.match(await page.$eval('.dbb-dcount', el => el.textContent), /1/)
  for (const width of [300, 390, 551, 825, 920]) {
    await page.setViewport({ ...desktop, width, height: width === 825 ? 330 : desktop.height })
    const positions = []
    for (const bottom of [false, true]) {
      await page.evaluate(async bottom => {
        const tab = window.demoTab
        tab.cursor.set({ visible: true, x: Math.floor(innerWidth * 0.72), y: bottom ? tab.contentRoot.clientHeight - 30 : 20, seq: 1 })
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      }, bottom)
      const layout = await page.evaluate(() => {
        const panel = document.querySelector('.dbb-agent-panel')
        const { top, bottom } = panel.getBoundingClientRect()
        const bar = document.querySelector('.dbb-designbar')
        const visible = [...document.querySelectorAll('.dbb-designbar button, .dbb-agent-panel button')].every(btn => {
          const r = btn.getBoundingClientRect()
          return btn.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        })
        return { top, separated: bottom <= bar.getBoundingClientRect().top, visible, overflow: panel.scrollWidth - panel.clientWidth }
      })
      assert.ok(layout.separated && layout.visible && layout.overflow === 0, `${lang} ${width}: ${JSON.stringify(layout)}`)
      positions.push(layout.top)
    }
    assert.equal(positions[0], positions[1], 'shared controls must not chase the cursor')
    if (exportImages && width === 920) await page.screenshot({ path: local(`./.fixtures/shared.${lang}.png`) })
  }
  await page.click('[data-design-tool="freehand"]')
  await page.waitForSelector('[data-design-tool="freehand"][aria-pressed="true"]')
  await page.evaluate(() => window.demoTab.store.patch({ findOpen: true, recording: true }))
  await page.waitForSelector('.dbb-find')
  assert.ok(await page.evaluate(() => {
    const bars = [...document.querySelectorAll('.dbb-tool-stack > *')].map(el => el.getBoundingClientRect())
    return bars.length === 3 && bars.every((r, i) => !i || bars[i - 1].bottom <= r.top)
  }))
  await page.click('.dbb-agent-actions .dbb-primary')
  await page.waitForSelector('.dbb-banner')
  assert.equal(await page.$('.dbb-agent-panel'), null)
}

async function checkLayout(page) {
  const result = await page.evaluate(() => {
    const pane = document.querySelector('.dbb-content').getBoundingClientRect()
    const frame = document.querySelector('.dbb-agent-frame')
    const outline = frame.getBoundingClientRect()
    const style = getComputedStyle(frame)
    const panel = document.querySelector('.dbb-agent-panel')
    return {
      edges: ['Top', 'Right', 'Bottom', 'Left'].map(side => style[`border${side}Width`]),
      inset: [outline.left - pane.left, pane.right - outline.right, outline.top - pane.top, pane.bottom - outline.bottom],
      visible: [...document.querySelectorAll('.dbb-agent-panel button, .dbb-agent-tags, .dbb-agent-frame')].every(node => {
        const r = node.getBoundingClientRect()
        return r.left >= pane.left && r.top >= pane.top && r.right <= pane.right && r.bottom <= pane.bottom
      }),
      overflow: panel.scrollWidth - panel.clientWidth,
    }
  })
  assert.deepEqual(result.edges, ['3px', '3px', '3px', '3px'])
  assert.deepEqual(result.inset, [1, 1, 1, 1])
  assert.ok(result.visible)
  assert.equal(result.overflow, 0)
}

async function checkMenuKeys(page, lang) {
  const focused = async (selector, ...keys) => {
    for (const key of keys) await page.keyboard.press(key)
    const visible = await page.evaluate(selector => {
      const button = document.activeElement
      if (!button.matches(selector) || button.disabled) return false
      const menu = button.closest('.dbb-menu')
      if (!menu) return true
      const bounds = menu.getBoundingClientRect()
      const rect = button.getBoundingClientRect()
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom && rect.left >= bounds.left && rect.right <= bounds.right
    }, selector)
    assert.ok(visible, `${lang} ${keys.join(' ')}: expected visible keyboard focus on ${selector}`)
  }

  await focused('[data-panel="main"] > button:first-child')
  await page.click('[data-next="devices"]')
  await page.waitForSelector('[data-panel="devices"]')
  await focused('[data-next="devices"]', 'ArrowLeft')
  assert.ok(await page.$eval('.dbb-menu', menu =>
    [...menu.querySelectorAll('button')].every(el => el.matches('[role="menuitem"]') && el.tabIndex === -1) &&
    [...menu.querySelectorAll('[data-next]')].every(el => el.matches('[aria-haspopup="menu"][aria-expanded="false"]'))))

  // Skip the disabled reset at 100%, then keep focus when it disables itself.
  await focused('[data-tool="zoomIn"] button', 'ArrowUp')
  await focused('[data-tool="zoomOut"] button', 'ArrowUp')
  await focused('.dbb-zoom', 'ArrowDown', 'Enter', 'ArrowUp')
  await focused('.dbb-menu-row button:enabled', 'Enter')
  assert.equal(await page.evaluate(() => window.demoTab.state.zoom), 1)

  await focused('[data-panel="main"] > button:last-child', 'Home', 'ArrowUp')
  await focused('[data-panel="main"] > button:first-child', 'ArrowDown')
  await focused('[data-next="data"]', 'End', 'ArrowUp')
  await page.keyboard.down('Control')
  await focused('[data-next="data"]', 'ArrowRight')
  await page.keyboard.up('Control')

  const cancelClear = '[data-panel="clear"] .dbb-menu-item:not(.dbb-danger)'
  const cancelReset = '[data-panel="reset"] .dbb-menu-item:not(.dbb-danger)'
  await focused('[data-next="clear"]', 'ArrowRight')
  await focused(cancelClear, 'ArrowRight')
  await focused(cancelClear, 'ArrowRight') // A leaf is never a shortcut to an action.
  await focused('[data-next="clear"]', 'Space')
  await focused('[data-next="reset"]', 'ArrowDown')
  await page.keyboard.down('Enter')
  await focused(cancelReset)
  await page.keyboard.down('Enter') // Auto-repeat must not activate Cancel.
  await page.keyboard.up('Enter')
  await focused(cancelReset)
  assert.ok(await page.$eval('.dbb-danger', button =>
    document.getElementById(button.getAttribute('aria-describedby'))?.matches('.dbb-menu-note')))
  await focused('[data-next="reset"]', 'Escape')
  await focused(cancelReset, 'ArrowRight')
  await focused('[data-next="reset"]', 'ArrowLeft')
  await focused('[data-next="data"]', 'Escape')

  // A previously enabled opener can become unavailable while its panel is open.
  await focused(cancelClear, 'ArrowRight', 'ArrowRight')
  await page.evaluate(() => window.demoTab.store.patch({ started: false }))
  await page.waitForSelector('[data-panel="clear"] .dbb-danger:disabled')
  await focused('[data-next="reset"]', 'Escape')
  await focused('.dbb-menu-back[aria-label]', 'ArrowUp')
  await focused('[data-next="data"]', 'Enter')
  await page.evaluate(() => window.demoTab.store.patch({ started: true }))
  await focused('[data-tool="more"] button[aria-expanded="false"]', 'Escape')
  assert.equal(await page.$('.dbb-menu'), null)

  // Tab leaves the entire menu in the toolbar trigger's natural tab order.
  await page.keyboard.press('Enter')
  await page.click('[data-next="data"]')
  await page.click('[data-next="reset"]')
  await focused(cancelReset)
  await focused('section button', 'Tab')
  assert.equal(await page.$('.dbb-menu'), null)
  for (const [modifier, key] of [['Shift', 'Tab'], ['Control', 'l']]) {
    await page.click('[data-tool="more"] button')
    await page.keyboard.down(modifier)
    await focused('.dbb-address', key)
    await page.keyboard.up(modifier)
    assert.equal(await page.$('.dbb-menu'), null)
  }
}

test('browser chrome: both locales, dock sizes, focus, menus and handoff', { timeout: 40000 }, async t => {
  if (!puppeteer || !executablePath) {
    if (exportImages) throw Error('Preview requires puppeteer-core and Chrome (DBB_CHROME, DBB_PUPPETEER)')
    return t.skip('Chrome or puppeteer-core unavailable')
  }
  const browser = await puppeteer.launch({ executablePath, headless: true, pipe: true })
  try {
    if (exportImages) mkdirSync(local('./.fixtures'), { recursive: true })
    for (const lang of ['en', 'ru']) {
      const page = await browser.newPage()
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
      await mount(page, lang === 'ru')
      await checkLayout(page)
      await checkGuard(page, true)
      if (exportImages) {
        // Capture the settled frame, not a partially painted status badge.
        await page.evaluate(async () => {
          await document.fonts.ready
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })
        await page.screenshot({ path: local(`../docs/browser.${lang}.png`) })
      }
      await page.evaluate(() => document.body.classList.add('dark'))
      for (const width of [320, 420, 551, 815]) {
        await page.setViewport({ ...desktop, width })
        await page.evaluate(w => window.demoTab.cursor.set({ visible: true, x: w - 8, y: 250, label: 'Long label '.repeat(40) }), width)
        await checkLayout(page)
      }
      await page.click('.dbb-agent-actions button:first-child')
      await page.waitForSelector('.dbb-agent-panel[data-locked="false"]')
      await checkGuard(page, false)
      await page.evaluate(() => window.finishDemo())
      await page.click('.dbb-agent-panel .dbb-primary')
      await page.waitForSelector('.dbb-banner')
      assert.equal(await page.$('.dbb-agent-cursor, .dbb-agent-frame'), null)
      await page.click('.dbb-banner button')
      await page.waitForSelector('.dbb-agent-panel', { hidden: true })
      await page.setViewport(desktop)
      await page.click('[aria-haspopup="menu"]')
      await page.waitForSelector('[data-panel="main"]')
      if (exportImages) await page.screenshot({ path: local(`../docs/menu.${lang}.png`) })
      await page.setViewport({ ...desktop, width: 300, height: 315 })
      const menu = await page.$eval('.dbb-menu', el => el.getBoundingClientRect().toJSON())
      assert.ok(menu.right <= 300 && menu.left >= 0 && menu.bottom <= 315)
      await checkMenuKeys(page, lang)
      await page.click('[aria-haspopup="menu"]')
      await page.waitForSelector('.dbb-menu')
      await page.evaluate(() => {
        window.demoTab.store.patch({ consoleOpen: true, findOpen: true, contextMenu: { x: 1, y: 1 } })
        window.demoTab.touchTurn()
      })
      await checkGuard(page, true)
      assert.equal(await page.$('.dbb-menu, .dbb-console, .dbb-find'), null)
      await page.evaluate(() => window.demoTab.endAgentTurn())
      await checkGuard(page, false)
      assert.equal(await page.$('.dbb-menu, .dbb-console, .dbb-find'), null)
      await page.click('[aria-haspopup="menu"]')
      await page.click('[data-next="devices"]')
      await page.$$eval('[data-panel="devices"] .dbb-menu-item', items => items.find(el => el.textContent.includes('iPhone 15')).click())
      assert.equal(await page.evaluate(() => window.demoTab.state.emulation.touch), true)
      await page.click('[aria-haspopup="menu"]')
      await page.click('[data-next="devices"]')
      await page.click('[data-panel="devices"] .dbb-menu-item')
      assert.equal(await page.evaluate(() => window.demoTab.state.emulation), undefined)
      await checkDesign(page, lang)
      assert.deepEqual(errors, [])
      await page.close()
    }
    await checkPluginCard(browser)
  } finally {
    await browser.close()
  }
})
