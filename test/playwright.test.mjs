import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { flowTrace, playwrightConfig, playwrightResults, playwrightTest, quote, selectorCode } from '../lib/playwright.js'

/** Trace steps and their replay records, as the host keeps them while a trace records. */
function recording(entries) {
  const steps = []
  const replay = new Map()
  entries.forEach((entry, position) => {
    const index = position + 1
    const tabId = entry.tabId ?? 't1'
    steps.push({
      index,
      tool: `browser_${entry.suffix}`,
      at: index * 100,
      durationMs: 5,
      ok: entry.ok !== false,
      args: {},
      summary: entry.summary ?? '',
      tabId,
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.locator !== undefined ? { locator: entry.locator } : {}),
    })
    replay.set(index, entry.ok === false ? { suffix: entry.suffix } : { suffix: entry.suffix, args: entry.args ?? {}, value: { tabId, ...(entry.value ?? {}) } })
  })
  return { steps, replay }
}

/** Whether Node accepts the file: TypeScript is checked as such where Node strips types, else without its annotations. */
async function syntaxError(source, name) {
  const folder = await mkdtemp(join(tmpdir(), 'dbb-pw-'))
  try {
    const typed = Boolean(process.features?.typescript)
    const file = join(folder, typed ? name : name.replace(/\.ts$/, '.mjs'))
    await writeFile(file, typed ? source : source.replace(/: string\[\]/g, '').replace(/\(url: URL\)/g, '(url)'))
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    return result.status === 0 ? '' : result.stderr
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

const has = (spec, line) => assert.ok(spec.split('\n').includes(`  ${line}`), `missing line:\n  ${line}\nin:\n${spec}`)

test('a recorded flow becomes a Playwright test: locators of the moment, secrets from the environment, checks, mocks and the environment', async () => {
  const workspace = join(tmpdir(), 'project')
  const heading = { frames: [], kind: 'role', role: 'heading', name: 'Dashboard' }
  const { steps, replay } = recording([
    { suffix: 'navigate', args: { url: 'localhost:5173/login' }, value: { newTab: true, url: 'http://localhost:5173/login' } },
    { suffix: 'type', args: { ref: 'e3', text: 'ann@example.com' }, locator: { frames: [], kind: 'label', value: 'Email' } },
    { suffix: 'type', args: { ref: 'e4', text: 'hunter2', submit: true }, locator: { frames: [], kind: 'label', value: 'Password', secret: true }, value: { navigated: true, url: 'http://localhost:5173/dashboard' } },
    { suffix: 'click', ok: false, summary: 'NOT_FOUND: no element matches\nthe selector' },
    { suffix: 'snapshot', args: {} },
    {
      suffix: 'expect',
      args: { checks: [{ what: 'visible', ref: 'e9' }, { selector: 'li.item', count: 3 }, { what: 'url', contains: '/dashboard' }, { what: 'consoleErrors' }, { what: 'text', ref: 'e9', contains: 'Welcome', ignoreCase: true }, { ref: 'e9', checked: false }] },
      locator: [heading, null, null, null, heading, heading],
      value: { passed: [true, true, true, false, true, true] },
    },
    {
      suffix: 'fill_form',
      args: { fields: [{ ref: 'e11', value: 'true' }, { ref: 'e12', value: 'Admin' }, { ref: 'e13', value: '4711' }, { ref: 'e14', value: 'x' }] },
      locator: [{ frames: [], kind: 'role', role: 'checkbox', name: 'Remember me', control: 'checkbox' }, { frames: [], kind: 'label', value: 'Role', control: 'select' }, { frames: [], kind: 'placeholder', value: 'PIN', secret: true }, null],
      value: { filled: [true, true, true, false] },
    },
    { suffix: 'mock', args: { action: 'add', url: '/api/items', method: 'GET', status: 500, body: '{"error":"boom"}', times: 2, delayMs: 300 }, value: { mockId: 'm1' } },
    { suffix: 'mock', args: { action: 'add', url: 'https://cdn.example.com/*.json', block: true }, value: { mockId: 'm2' } },
    { suffix: 'mock', args: { action: 'remove', id: 'm1' } },
    {
      suffix: 'emulate',
      args: { device: 'iphone-15', colorScheme: 'dark' },
      value: { emulation: { active: true, device: 'iphone-15', label: 'iPhone 15', width: 393, height: 852, userAgent: 'Mozilla/5.0 (iPhone)', touch: true }, environment: { colorScheme: 'dark', locale: 'de-DE', geolocation: { latitude: 52.52, longitude: 13.405, accuracy: 50 } } },
    },
    { suffix: 'click', args: { ref: 'e20', touch: true }, locator: { frames: [], kind: 'testid', value: 'menu' } },
    { suffix: 'handle_dialog', args: { accept: true, promptText: 'Bob', mode: 'next' } },
    { suffix: 'click', args: { ref: 'e21', modifiers: ['Shift'] }, locator: { frames: ['iframe#help'], kind: 'role', role: 'link', name: 'Help', exact: true, nth: 1 }, value: { openedTab: 't2' } },
    { suffix: 'wait_for', tabId: 't2', args: { text: 'Help center', request: '/api/help' } },
    { suffix: 'visual', args: { action: 'compare', name: 'dashboard' }, value: { fullPage: true, mask: ['.clock'] } },
    { suffix: 'evaluate', args: { function: '() => 1' } },
    { suffix: 'swipe', args: { direction: 'left' } },
    { suffix: 'press_key', args: { key: 'Control+A' } },
    { suffix: 'drag', args: { startRef: 'e30', endRef: 'e31' }, locator: { from: { frames: [], kind: 'text', value: 'Card A', exact: true }, to: { frames: [], kind: 'testid', value: 'done-column' } } },
    { suffix: 'emulate', args: { device: 'none' }, value: { emulation: { active: false }, environment: { colorScheme: 'dark', locale: 'de-DE', geolocation: { latitude: 52.52, longitude: 13.405, accuracy: 50 }, network: { preset: 'offline' } } } },
    { suffix: 'navigate', tabId: 't3', args: { url: 'http://localhost:5173/admin', profile: 'Admin' }, value: { newTab: true, url: 'http://localhost:5173/admin' } },
    { suffix: 'file_upload', tabId: 't3', args: { paths: [join(workspace, 'fixtures', 'a.png')] }, locator: { frames: [], kind: 'label', value: 'Avatar' } },
    { suffix: 'scroll', tabId: 't3', args: { direction: 'down' } },
  ])
  const result = playwrightTest(steps, replay, { title: 'trace-2026-12-10', startedAt: new Date(2026, 11, 10, 14, 3).getTime(), workspace })
  const spec = result.spec

  assert.ok(spec.startsWith('import { test, expect } from \'@playwright/test\'\n'))
  assert.match(spec, /^\/\/ Recorded with the DSH browser plugin on 2026-12-10 14:03\./m)
  assert.match(spec, /^\/\/ {3}E2E_PASSWORD: the field "Password"$/m)
  assert.match(spec, /^\/\/ {3}E2E_PIN: the field "PIN"$/m)
  assert.match(spec, /^const MOCKED_TYPES = \['fetch', 'xhr', 'ping', 'beacon'\]$/m)
  assert.match(spec, /^test\.use\(\{ locale: 'de-DE', hasTouch: true \}\)$/m)
  assert.match(spec, /^test\('trace-2026-12-10', async \(\{ page, context, browser \}\) => \{$/m)
  assert.equal(spec.includes('hunter2'), false, 'the password is never written')
  assert.equal(spec.includes('4711'), false, 'the PIN is never written')
  assert.deepEqual(result.env, [['E2E_PASSWORD', 'the field "Password"'], ['E2E_PIN', 'the field "PIN"']])
  assert.equal(result.baseURL, 'http://localhost:5173')

  for (const line of [
    'const consoleErrors: string[] = []',
    'context.on(\'console\', message => { if (message.type() === \'error\') consoleErrors.push(message.text()) })',
    'const finishedRequests: string[] = []',
    'await page.goto(\'/login\')',
    'await page.getByLabel(\'Email\').fill(\'ann@example.com\')',
    'await page.getByLabel(\'Password\').fill(process.env.E2E_PASSWORD ?? \'\')',
    'await page.getByLabel(\'Password\').press(\'Enter\')',
    'await expect(page).toHaveURL(\'/dashboard\')',
    '// step 4 (click) failed when recorded: NOT_FOUND: no element matches the selector',
    'await expect(page.getByRole(\'heading\', { name: \'Dashboard\' })).toBeVisible()',
    'await expect(page.locator(\'li.item\')).toHaveCount(3)',
    'await expect(page).toHaveURL(/\\/dashboard/)',
    'await expect.poll(() => consoleErrors.length).toBe(0) // failed when recorded',
    'await expect(page.getByRole(\'heading\', { name: \'Dashboard\' })).toContainText(\'Welcome\', { ignoreCase: true })',
    'await expect(page.getByRole(\'heading\', { name: \'Dashboard\' })).not.toBeChecked()',
    'await page.getByRole(\'checkbox\', { name: \'Remember me\' }).setChecked(true)',
    'await page.getByLabel(\'Role\').selectOption(\'Admin\')',
    'await page.getByPlaceholder(\'PIN\').fill(process.env.E2E_PIN ?? \'\')',
    '// field 4 was not filled when recorded',
    'const mockM1 = (url: URL) => url.href.includes(\'/api/items\')',
    'let mockLeft = 2',
    'await page.route(mockM1, async (route) => {',
    '  if (mockLeft <= 0 || !MOCKED_TYPES.includes(route.request().resourceType()) || route.request().method() !== \'GET\') return route.fallback()',
    '  mockLeft -= 1',
    '  await new Promise(resolve => setTimeout(resolve, 300))',
    '  await route.fulfill({ status: 500, contentType: \'application/json\', body: \'{"error":"boom"}\' })',
    'await page.route(/^https:\\/\\/cdn\\.example\\.com\\/.*\\.json$/, async (route) => {',
    '  await route.abort()',
    'await page.unroute(mockM1)',
    'await page.setViewportSize({ width: 393, height: 852 }) // iPhone 15',
    'await page.emulateMedia({ colorScheme: \'dark\' })',
    'await context.grantPermissions([\'geolocation\'])',
    'await context.setGeolocation({ latitude: 52.52, longitude: 13.405, accuracy: 50 })',
    'await page.getByTestId(\'menu\').tap()',
    'page.once(\'dialog\', dialog => dialog.accept(\'Bob\'))',
    'const popupPromise = page.waitForEvent(\'popup\')',
    'await page.frameLocator(\'iframe#help\').getByRole(\'link\', { name: \'Help\', exact: true }).nth(1).click({ modifiers: [\'Shift\'] })',
    'const popup = await popupPromise',
    'await expect(popup.getByText(\'Help center\').first()).toBeVisible()',
    'await expect.poll(() => finishedRequests.some(url => url.includes(\'/api/help\'))).toBe(true)',
    'await expect(page).toHaveScreenshot(\'dashboard.png\', { fullPage: true, mask: [page.locator(\'.clock\')] })',
    '// browser_evaluate ran a script in the page here; scripts are not exported',
    'await page.keyboard.press(\'Control+A\')',
    'await page.getByText(\'Card A\', { exact: true }).dragTo(page.getByTestId(\'done-column\'))',
    'await page.setViewportSize(test.info().project.use.viewport ?? { width: 1280, height: 720 })',
    'await context.setOffline(true)',
    'const adminContext = await browser.newContext() // profile "admin": its own cookies and storage',
    'const adminPage = await adminContext.newPage()',
    'await adminPage.goto(\'http://localhost:5173/admin\')',
    'await adminPage.getByLabel(\'Avatar\').setInputFiles(\'fixtures/a.png\')',
    'await adminPage.evaluate(() => window.scrollBy(0, window.innerHeight * 0.8))',
  ]) has(spec, line)

  assert.equal(spec.includes('snapshot'), false, 'read-only steps leave nothing behind')
  assert.equal(result.exported, 20)
  assert.deepEqual(result.comments.map(item => item.tool), ['click', 'evaluate', 'swipe'])
  assert.equal(await syntaxError(spec, 'test.spec.ts'), '')

  const config = result.config
  assert.match(config, /^ {4}baseURL: 'http:\/\/localhost:5173',$/m)
  assert.match(config, /^ {4}trace: 'on-first-retry',$/m)
  for (const device of ['Desktop Chrome', 'Desktop Firefox', 'Desktop Safari', 'Pixel 7', 'iPhone 14', 'iPad (gen 7)']) assert.ok(config.includes(`devices['${device}']`), device)
  assert.equal(await syntaxError(config, 'playwright.config.ts'), '')
})

test('waits count requests and console messages from the last action in the tab, failed requests from the current page', async () => {
  const { steps, replay } = recording([
    { suffix: 'navigate', args: { url: 'https://shop.test/login' }, value: { url: 'https://shop.test/login' } },
    { suffix: 'navigate', args: { url: 'https://shop.test/orders' }, value: { url: 'https://shop.test/orders' } },
    { suffix: 'click', args: { ref: 'e3' }, locator: { frames: [], kind: 'role', role: 'button', name: 'Save' } },
    { suffix: 'wait_for', args: { request: '/api/orders' } },
    { suffix: 'wait_for', args: { consoleError: true } },
    { suffix: 'expect', args: { checks: [{ what: 'failedRequests' }, { what: 'consoleErrors', contains: 'Boom', equals: 1 }] }, value: { passed: [true, true] } },
  ])
  const { spec } = playwrightTest(steps, replay)
  const body = spec.split('\n').slice(spec.split('\n').findIndex(line => line.startsWith('test('))).filter(line => line.startsWith('  ')).map(line => line.slice(2))
  assert.deepEqual(body.filter(line => line !== '' && !/^(const \w+: string\[\] = \[\]|context\.on\()/.test(line)), [
    'await page.goto(\'/login\')',
    'const failedRequestsBefore = failedRequests.length',
    'await page.goto(\'/orders\')',
    'const finishedRequestsBefore = finishedRequests.length',
    'const consoleErrorsBefore = consoleErrors.length',
    'await page.getByRole(\'button\', { name: \'Save\' }).click()',
    'await expect.poll(() => finishedRequests.slice(finishedRequestsBefore).some(url => url.includes(\'/api/orders\'))).toBe(true)',
    'await expect.poll(() => consoleErrors.slice(consoleErrorsBefore).length).toBeGreaterThan(0)',
    'await expect.poll(() => failedRequests.slice(failedRequestsBefore).length).toBe(0)',
    'await expect.poll(() => consoleErrors.filter(entry => entry.toLowerCase().includes(\'boom\')).length).toBe(1)',
  ], spec)
  assert.equal(await syntaxError(spec, 'test.spec.ts'), '')
})

test('typing into a frame of another site goes to the focused field from an environment variable, never as text', async () => {
  const frame = { frames: [], kind: 'title', value: 'Secure card payment', foreign: 'js.stripe.com' }
  const { steps, replay } = recording([
    { suffix: 'navigate', args: { url: 'https://shop.test/pay' }, value: { url: 'https://shop.test/pay' } },
    { suffix: 'mouse_click_xy', args: { x: 120, y: 340 } },
    { suffix: 'type', args: { ref: 'e5', text: '4242424242424242' }, locator: { ...frame, secret: true } },
    { suffix: 'type', args: { ref: 'e5', text: '4000056655665556', append: true, submit: true }, locator: frame },
    { suffix: 'press_key', args: { ref: 'e5', key: 'Tab' }, locator: frame },
    { suffix: 'click', args: { ref: 'e5' }, locator: frame },
  ])
  const { spec, env } = playwrightTest(steps, replay)
  const body = spec.split('\n').filter(line => line.startsWith('  ')).map(line => line.slice(2))
  const note = '// inside the cross-site frame of js.stripe.com: the recording saw the frame, not what is inside it'
  assert.deepEqual(body, [
    'await page.goto(\'/pay\')',
    'await page.mouse.click(120, 340)',
    note,
    'await page.keyboard.press(\'ControlOrMeta+A\')',
    'await page.keyboard.type(process.env.E2E_SECURE_CARD_PAYMENT ?? \'\')',
    note,
    'await page.keyboard.type(process.env.E2E_SECURE_CARD_PAYMENT ?? \'\')',
    'await page.keyboard.press(\'Enter\')',
    note,
    'await page.keyboard.press(\'Tab\')',
    note,
    'await page.getByTitle(\'Secure card payment\').click()',
  ], spec)
  assert.equal(/4242|4000/.test(spec), false, 'card numbers are never written')
  assert.deepEqual(env, [['E2E_SECURE_CARD_PAYMENT', 'the field "Secure card payment"']])
  assert.equal(await syntaxError(spec, 'test.spec.ts'), '')
})

test('a recording that starts on an open page goes there first and keeps the test runnable without steps', async () => {
  const { steps, replay } = recording([
    { suffix: 'click', url: 'http://shop.test/cart', args: { ref: 'e2' }, locator: { frames: [], kind: 'role', role: 'button', name: 'Checkout' } },
  ])
  const { spec, baseURL } = playwrightTest(steps, replay)
  assert.equal(baseURL, 'http://shop.test')
  has(spec, 'await page.goto(\'/cart\') // the recording started on this page')
  has(spec, 'await page.getByRole(\'button\', { name: \'Checkout\' }).click()')
  assert.match(spec, /^test\('recorded flow', async \(\{ page \}\) => \{$/m)

  const empty = playwrightTest([], new Map())
  has(empty.spec, '// nothing in the recording can be repeated by a test')
  assert.equal(empty.config.includes('baseURL'), false)
  assert.equal(await syntaxError(empty.spec, 'test.spec.ts'), '')
})

test('nothing a page controls can turn into code in the test', async () => {
  const evil = 'x\'); require(\'child_process\').execSync(\'calc\'); (\'\n\u2028require("fs")\\'
  const { steps, replay } = recording([
    { suffix: 'navigate', args: { url: 'https://evil.test/' }, value: { url: 'https://evil.test/' } },
    { suffix: 'click', args: { ref: 'e1' }, locator: { frames: [evil], kind: 'role', role: evil, name: evil, nth: 'require("fs")' } },
    { suffix: 'click', args: { ref: 'e2' }, locator: { frames: [], kind: `css'); require('fs'); ('`, value: evil } },
    { suffix: 'type', args: { ref: 'e3', text: evil }, locator: { frames: [], kind: 'label', value: evil, secret: true } },
    { suffix: 'click', ok: false, summary: `boom\n${evil}\u2029require('fs')` },
    { suffix: 'expect', args: { checks: [{ what: 'title', matches: evil }, { what: 'url', equals: evil }] } },
    { suffix: 'request_user_action', args: { message: evil } },
  ])
  const { spec, env } = playwrightTest(steps, replay, { title: evil })
  assert.equal(await syntaxError(spec, 'test.spec.ts'), '')
  for (const line of spec.split('\n')) assert.equal(/^\s*require\(/.test(line), false, line)
  assert.equal(/[\u2028\u2029]/.test(spec.replace(/'(?:[^'\\]|\\.)*'/g, '')), false, 'no line separator outside a string')
  assert.ok(env.every(([name]) => /^E2E_[A-Z0-9_]+$/.test(name)))
  assert.equal(spec.includes('.nth('), false, 'nth must be a number')

  for (const text of [evil, '', '\u0000\t\r\n', '😀 "quotes" \'single\' \\back\\', '\u2028\u2029']) {
    assert.equal(new Function(`return ${quote(text)}`)(), text)
  }
})

test('selectors with >>> step into frames and shadow roots, and XPath stays XPath', () => {
  assert.equal(selectorCode('page', 'iframe#pay >>> button.buy'), 'page.frameLocator(\'iframe#pay\').locator(\'button.buy\')')
  assert.equal(selectorCode('page', 'my-card >>> .title'), 'page.locator(\'my-card\').locator(\'.title\')')
  assert.equal(selectorCode('page', 'xpath=//main//button'), 'page.locator(\'xpath=//main//button\')')
})

test('a flow the user recorded becomes a test: its start page, the locators of the moment, masked fields from the environment, where steps led', async () => {
  const label = value => ({ frames: [], kind: 'label', value })
  const gift = { frames: [], kind: 'role', role: 'checkbox', name: 'Gift wrap', control: 'checkbox' }
  const plan = { ...label('Plan'), control: 'select' }
  const { steps, replay } = flowTrace({
    startUrl: 'https://shop.example/orders',
    steps: [
      { t: 100, type: 'click', selector: '#customer', locator: label('Customer') },
      { t: 900, type: 'input', selector: '#customer', value: 'Ada', locator: label('Customer') },
      { t: 1500, type: 'input', selector: '#pw', value: '••••(7)', locator: label('Password') },
      { t: 2000, type: 'click', selector: '#gift', locator: gift },
      { t: 2001, type: 'input', selector: '#gift', value: 'checked', checked: true, locator: gift },
      { t: 2200, type: 'input', selector: '#news', value: 'unchecked', checked: false, locator: { frames: [], kind: 'label', value: 'News', control: 'checkbox' } },
      { t: 2500, type: 'click', selector: '#plan', locator: plan },
      { t: 2600, type: 'input', selector: '#plan', value: 'pro', locator: plan },
      { t: 3000, type: 'key', key: 'Ctrl+Enter', selector: '#notes', locator: { frames: [], kind: 'placeholder', value: 'Notes' } },
      { t: 3500, type: 'click', selector: 'button', locator: { frames: [], kind: 'role', role: 'button', name: 'Save' } },
      { t: 3510, type: 'submit', selector: 'form' },
      { t: 4200, type: 'navigate', url: 'https://shop.example/orders/1' },
      { t: 12_000, type: 'navigate', url: 'https://shop.example/orders/1/done' },
      { t: 13_000, type: 'goto', url: 'https://shop.example/help' },
      { t: 13_800, type: 'navigate', url: 'https://shop.example/help/' },
      { t: 15_000, type: 'back' },
      { t: 15_400, type: 'navigate', url: 'https://shop.example/orders/1/done' },
      { t: 16_000, type: 'click', x: 10, y: 20 },
      { t: 16_500, type: 'input', selector: '#card', value: '4242', locator: { ...label('Card'), secret: true } },
      { t: 17_000, type: 'something new' },
      null,
    ],
  })
  const { spec, env } = playwrightTest(steps, replay, { title: 's1 2 step(s)' })
  const lines = spec.split('\n').map(line => line.trim()).filter(line => line.startsWith('await '))
  assert.deepEqual(lines, [
    'await page.goto(\'/orders\')',
    'await page.getByLabel(\'Customer\').click()',
    'await page.getByLabel(\'Customer\').fill(\'Ada\')',
    'await page.getByLabel(\'Password\').fill(process.env.E2E_PASSWORD ?? \'\')',
    'await page.getByRole(\'checkbox\', { name: \'Gift wrap\' }).click()',
    'await page.getByLabel(\'News\').setChecked(false)',
    'await page.getByLabel(\'Plan\').selectOption(\'pro\')',
    'await page.getByPlaceholder(\'Notes\').press(\'Control+Enter\')',
    'await page.getByRole(\'button\', { name: \'Save\' }).click()',
    'await expect(page).toHaveURL(\'/orders/1\')',
    'await expect(page).toHaveURL(\'/orders/1/done\')',
    'await page.goto(\'/help\')',
    'await expect(page).toHaveURL(\'/help/\')',
    'await page.goBack()',
    'await expect(page).toHaveURL(\'/orders/1/done\')',
    'await page.mouse.click(10, 20)',
    'await page.getByLabel(\'Card\').fill(process.env.E2E_CARD ?? \'\')',
  ])
  assert.deepEqual(env.map(([name]) => name), ['E2E_PASSWORD', 'E2E_CARD'])
  assert.equal(spec.includes('••••') || spec.includes('4242'), false, 'masked and secret values are not written')
  assert.equal(await syntaxError(spec, 'test.spec.ts'), '')
  assert.deepEqual(flowTrace({ steps: 'nope' }), { steps: [], replay: new Map() })
})

test('emulated permissions become permissions granted to the context, and the clipboard text a write', async () => {
  const environment = (permissions, clipboard) => ({ emulation: { active: false }, environment: { ...(permissions ? { permissions } : {}), ...(clipboard ? { clipboard } : {}) } })
  const { steps, replay } = recording([
    { suffix: 'navigate', args: { url: 'https://app.example/' }, value: { url: 'https://app.example/' } },
    { suffix: 'emulate', args: { permissions: { notifications: 'granted', camera: 'granted' }, clipboard: 'it\'s me' }, value: environment({ notifications: 'granted', camera: 'granted' }, '‹7 characters›') },
    { suffix: 'emulate', args: { permissions: { camera: 'denied', microphone: 'prompt' } }, value: environment({ notifications: 'granted', camera: 'denied', microphone: 'prompt' }, '‹7 characters›') },
  ])
  const { spec } = playwrightTest(steps, replay, {})
  const lines = spec.split('\n').filter(line => /^ {2}(await|\/\/)/.test(line)).map(line => line.trim())
  assert.deepEqual(lines, [
    'await page.goto(\'/\')',
    'await context.grantPermissions([\'clipboard-read\', \'clipboard-write\', \'notifications\', \'camera\']).catch(() => {}) // not every engine knows every permission',
    '// the camera and the microphone need a fake device: Chromium launchOptions.args [\'--use-fake-device-for-media-stream\'], Firefox the pref media.navigator.streams.fake',
    'await page.evaluate(text => navigator.clipboard.writeText(text), \'it\\\'s me\')',
    'await context.clearPermissions()',
    'await context.grantPermissions([\'clipboard-read\', \'clipboard-write\', \'notifications\']).catch(() => {}) // not every engine knows every permission',
    '// camera blocked: a Playwright browser refuses what it was not granted',
    '// microphone dismissed: a Playwright browser refuses what it was not granted',
  ], spec)
  assert.equal(await syntaxError(spec, 'test.spec.ts'), '')
})

test('WebSocket rules become page.routeWebSocket: refused, echoed, counted, closing, switched off, and real sockets stay comments', async () => {
  const { steps, replay } = recording([
    { suffix: 'navigate', args: { url: 'https://app.example/' }, value: { url: 'https://app.example/' } },
    { suffix: 'mock', args: { action: 'add', url: 'wss://app.example/live', websocket: { refuse: true }, times: 1 }, value: { mockId: 'm1' } },
    { suffix: 'mock', args: { action: 'add', url: 'wss://app.example/*', websocket: { echo: true, replies: [{ match: '', send: ['any', 'more'], delayMs: 50 }], closeAfterMs: 2000, closeCode: 1006 }, delayMs: 300 }, value: { mockId: 'm2' } },
    { suffix: 'websocket', args: { action: 'list' }, value: {} },
    { suffix: 'websocket', args: { action: 'send', socket: 'w1', data: 'it\'s live' }, value: { socketId: 'w1' } },
    { suffix: 'mock', args: { action: 'remove', id: 'm2' } },
    { suffix: 'mock', args: { action: 'clear' } },
  ])
  const { spec, comments } = playwrightTest(steps, replay, {})
  assert.ok(spec.startsWith('import { test, expect } from \'@playwright/test\''), spec)
  const lines = spec.split('\n').filter(line => line.startsWith('  ') && !line.startsWith('  //')).map(line => line.slice(2))
  assert.deepEqual(lines.slice(lines.indexOf('await page.goto(\'/\')')), [
    'await page.goto(\'/\')',
    'let socketM1On = true',
    'let socketM1Left = 1',
    'await page.routeWebSocket(url => url.href.includes(\'wss://app.example/live\'), (ws) => {',
    '  if (!socketM1On || socketM1Left <= 0) {',
    '    ws.connectToServer()',
    '    return',
    '  }',
    '  socketM1Left -= 1',
    '  void ws.close({ code: 1006 })',
    '})',
    'let socketM2On = true',
    'await page.routeWebSocket(/^wss:\\/\\/app\\.example\\/.*$/, (ws) => {',
    '  if (!socketM2On) {',
    '    ws.connectToServer()',
    '    return',
    '  }',
    '  ws.onMessage((message) => {',
    '    ws.send(message)',
    '    setTimeout(() => { ws.send(\'any\'); ws.send(\'more\') }, 50)',
    '  })',
    '  setTimeout(() => { void ws.close({ code: 1006 }) }, 2000)',
    '})',
    'socketM2On = false',
    'await page.unrouteAll()',
    'socketM1On = false',
  ], spec)
  assert.match(spec, /\/\/ the browser plugin opened these sockets after 300 ms; Playwright opens a routed socket at once/)
  assert.deepEqual(comments.map(item => item.reason), ['browser_websocket send on a socket its server answers; route it with page.routeWebSocket() and ws.connectToServer() to do that in Playwright'])
  assert.equal(await syntaxError(spec, 'test.spec.ts'), '')
})

test('mock rules with types route their own kinds of requests, with binary bodies as bytes', async () => {
  const { steps, replay } = recording([
    { suffix: 'navigate', args: { url: 'https://app.example/' }, value: { url: 'https://app.example/' } },
    { suffix: 'mock', args: { action: 'add', url: 'https://cdn.example/*.js', types: ['script'], body: 'window.patched = true', times: 1 }, value: { mockId: 'm1' } },
    { suffix: 'mock', args: { action: 'add', url: '/down', types: ['document', 'document'], status: 503, body: '<h1>Down</h1>', method: 'GET' }, value: { mockId: 'm2' } },
    { suffix: 'mock', args: { action: 'add', url: '/pixel.gif', types: ['image'], body: 'R0lGODlhAQABAAAAACw=', base64: true, headers: [{ name: 'Cache-Control', value: 'no-store' }] }, value: { mockId: 'm3' } },
    { suffix: 'mock', args: { action: 'add', url: '/logo.png', types: ['image', 'other'], block: true, delayMs: 200 }, value: { mockId: 'm4' } },
    { suffix: 'mock', args: { action: 'remove', id: 'm2' } },
  ])
  const { spec } = playwrightTest(steps, replay, {})
  assert.equal(spec.includes('MOCKED_TYPES'), false, 'rules with types need no list of fetch/XHR kinds')
  const lines = spec.split('\n').filter(line => line.startsWith('  ') && !line.startsWith('  //')).map(line => line.slice(2))
  assert.deepEqual(lines.slice(lines.indexOf('await page.goto(\'/\')')), [
    'await page.goto(\'/\')',
    'let mockLeft = 1',
    'await page.route(/^https:\\/\\/cdn\\.example\\/.*\\.js$/, async (route) => {',
    '  if (mockLeft <= 0 || ![\'script\'].includes(route.request().resourceType())) return route.fallback()',
    '  mockLeft -= 1',
    '  await route.fulfill({ status: 200, contentType: \'text/javascript;charset=UTF-8\', body: \'window.patched = true\' })',
    '})',
    'const mockM2 = (url: URL) => url.href.includes(\'/down\')',
    'await page.route(mockM2, async (route) => {',
    '  if (![\'document\'].includes(route.request().resourceType()) || route.request().method() !== \'GET\') return route.fallback()',
    '  await route.fulfill({ status: 503, contentType: \'text/html;charset=UTF-8\', body: \'<h1>Down</h1>\' })',
    '})',
    'await page.route(url => url.href.includes(\'/pixel.gif\'), async (route) => {',
    '  if (![\'image\'].includes(route.request().resourceType())) return route.fallback()',
    '  await route.fulfill({ status: 200, headers: { \'Cache-Control\': \'no-store\' }, body: Buffer.from(\'R0lGODlhAQABAAAAACw=\', \'base64\') })',
    '})',
    'await page.route(url => url.href.includes(\'/logo.png\'), async (route) => {',
    '  if (![\'image\', \'other\'].includes(route.request().resourceType())) return route.fallback()',
    '  await new Promise(resolve => setTimeout(resolve, 200))',
    '  await route.abort()',
    '})',
    'await page.unroute(mockM2)',
  ], spec)
  assert.equal(await syntaxError(spec, 'test.spec.ts'), '')
})

test('the config keeps the outcome as JSON, and a report reads as counts by project with errors and files', () => {
  const config = playwrightConfig('https://shop.example')
  assert.ok(config.includes('reporter: [[\'list\'], [\'json\', { outputFile: \'results.json\' }]],'), config)
  assert.ok(config.includes('screenshot: \'only-on-failure\','), config)
  assert.ok(config.includes('outputDir: \'test-results\','), config)

  const summary = playwrightResults({
    config: {},
    suites: [{
      title: 'test.spec.ts',
      file: 'test.spec.ts',
      specs: [],
      suites: [{
        title: 'checkout',
        specs: [{
          title: 'pays',
          file: 'test.spec.ts',
          line: 12,
          tests: [
            { projectName: 'chromium', status: 'expected', results: [{ status: 'passed' }] },
            { projectName: 'firefox', status: 'unexpected', results: [{ status: 'failed', retry: 0, error: { message: '\u001b[31mError: expect(locator).toBeVisible() failed\u001b[39m\n\nLocator: getByRole(\'button\', { name: \'Pay\' })' }, attachments: [{ name: 'screenshot', path: '/p/test-results/a/test-failed-1.png', contentType: 'image/png' }, { name: 'stdout', body: 'x' }] }] },
            { projectName: 'webkit', status: 'flaky', results: [{ status: 'timedOut', retry: 0, errors: [{ message: 'Test timeout of 60000ms exceeded.' }] }, { status: 'passed', retry: 1 }] },
            { projectName: 'tablet', status: 'skipped', results: [] },
          ],
        }],
      }],
    }],
    errors: [{ message: '\u001b[2mbrowserType.launch: Executable doesn\'t exist\u001b[22m' }],
    stats: { startTime: '2026-12-10T10:00:00.000Z', duration: 12_345.6, expected: 1, unexpected: 1, flaky: 1, skipped: 1 },
  })
  assert.deepEqual(summary.projects, [
    { name: 'chromium', passed: 1, failed: 0, flaky: 0, skipped: 0 },
    { name: 'firefox', passed: 0, failed: 1, flaky: 0, skipped: 0 },
    { name: 'webkit', passed: 0, failed: 0, flaky: 1, skipped: 0 },
    { name: 'tablet', passed: 0, failed: 0, flaky: 0, skipped: 1 },
  ])
  assert.deepEqual([summary.passed, summary.failed, summary.flaky, summary.skipped, summary.durationMs, summary.startedAt], [1, 1, 1, 1, 12_346, '2026-12-10T10:00:00.000Z'])
  assert.deepEqual(summary.failures, [
    { project: 'firefox', title: 'checkout › pays', file: 'test.spec.ts', line: 12, status: 'failed', error: 'Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole(\'button\', { name: \'Pay\' })', files: [{ name: 'screenshot', path: '/p/test-results/a/test-failed-1.png' }] },
    { project: 'webkit', title: 'checkout › pays', file: 'test.spec.ts', line: 12, status: 'flaky', error: 'Test timeout of 60000ms exceeded.', files: [] },
  ])
  assert.deepEqual(summary.errors, ['browserType.launch: Executable doesn\'t exist'])
  assert.throws(() => playwrightResults({ nope: true }), /not a Playwright JSON report/)
})
