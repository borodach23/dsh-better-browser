/**
 * End-to-end: agent tool call → host → bridge → Desktop client → <webview> → page runtime and
 * back. The Chrome block runs the real runtime in headless Chrome with trusted CDP input; it is
 * skipped when Chrome or puppeteer-core is not available (set DBB_CHROME / DBB_PUPPETEER).
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { parseTypeScript } from './support/typescript.mjs'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createStack } from './support/stack.mjs'
import { scriptedPage } from './support/client-env.mjs'
import { ChromeWebview, findChrome, loadPuppeteer } from './support/chrome-webview.mjs'
import { compareImages, decodePng } from '../lib/visual.js'
import { COOKIES_CHANNEL, DRAG_CHANNEL, EARLY_CHANNEL, EMULATION_CHANNEL, FETCH_CHANNEL, FRAMES_CHANNEL, INPUT_CHANNEL, MAIN_SNIPPET, NETWORK_CHANNEL, PROFILE_CHANNEL } from '../scripts/dsh-patch.mjs'

const until = async (predicate, ms = 5000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return
    } catch { /* the page is between documents */ }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('condition not reached')
}

test('the stack wires host tools to the Desktop client (scripted page)', async (t) => {
  const stack = await createStack()
  t.after(() => {
    stack.stop()
    assert.deepEqual(stack.client.env.logs.filter(entry => entry[0] === 'error'), [])
  })
  stack.client.env.execute = scriptedPage({ snapshot: () => ({ url: 'https://example.com/', title: 'Example', outline: '- heading "Example" [ref=e1]', viewport: { width: 1280, height: 800 } }) })
  const opened = await stack.tool('navigate', { url: 'example.com' })
  assert.match(opened.text, /Opened .*Title of \//)
  assert.equal(opened.value.newTab, true)
  const snapshot = await stack.tool('snapshot')
  assert.match(snapshot.text, /ref=e1/)
  const info = await stack.tool('session', { action: 'info' })
  assert.match(info.text, /Cookie scope: chat/)
  assert.match(info.text, /t1 https:\/\/example\.com\//)
})

/* ---------------- real Chrome ---------------- */

const puppeteer = loadPuppeteer()
const chromePath = findChrome()
const skip = !puppeteer || !chromePath ? 'headless Chrome or puppeteer-core is not available' : false

const PAGES = {
  '/': `<!doctype html><title>Home</title><h1 style="font-size:32px">Welcome</h1><p>Start page.</p>
    <a href="/form">Open the form</a> <a href="/actions">Actions</a>`,
  '/form': `<!doctype html><title>Sign in</title><h1>Sign in</h1>
    <form action="/done" method="get">
      <label>Email <input name="email" type="email"></label>
      <label>Password <input name="password" type="password"></label>
      <label><input name="remember" type="checkbox"> Remember me</label>
      <label>Country <select name="country"><option value="">Choose</option><option value="ru">Russia</option><option value="de">Germany</option></select></label>
      <fieldset><legend>Plan</legend><label><input type="radio" name="plan" value="free" checked> Free</label><label><input type="radio" name="plan" value="pro"> Pro</label></fieldset>
      <label>Bio <textarea name="bio"></textarea></label>
      <button type="submit">Sign in</button>
    </form>`,
  '/done': null,
  '/actions': `<!doctype html><title>Actions</title>
    <style>#hover-target:hover { color: rgb(255, 0, 0) } .spacer { height: 3000px }</style>
    <h1>Actions</h1>
    <button id="counter" onclick="this.dataset.count = (+this.dataset.count || 0) + 1; this.textContent = 'Clicked ' + this.dataset.count">Counter</button>
    <button id="danger" onclick="document.getElementById('status').textContent = 'account deleted'">Delete account</button>
    <button id="ask" onclick="document.getElementById('status').textContent = confirm('Really?') ? 'confirmed' : 'cancelled'">Ask</button>
    <button id="log" onclick="console.error('Boom from page')">Log error</button>
    <button id="refetch" onclick="fetch('/api/data').then(r => r.json())">Refetch</button>
    <button id="later" onclick="setTimeout(() => { document.getElementById('status').textContent = 'Ready now' }, 700)">Later</button>
    <p id="status">idle</p>
    <div id="hover-target" onmouseover="this.dataset.hovered = 'yes'">Hover me</div>
    <div id="drag-source" draggable="true" ondragstart="event.dataTransfer.setData('text/plain', 'card-1')">Drag me</div>
    <div id="drop-zone" ondragover="event.preventDefault()" ondrop="event.preventDefault(); this.textContent = 'Dropped ' + event.dataTransfer.getData('text/plain')">Drop here</div>
    <input id="file" type="file">
    <input id="slider" type="range" min="0" max="100" value="0" style="width:200px">
    <a href="/" target="_blank">Open home in a new window</a>
    <div class="spacer"></div><p id="bottom">Bottom of the page</p>
    <script>fetch('/api/data').then(r => r.json()).then(d => { document.getElementById('status').dataset.api = d.value }); localStorage.setItem('k', 'v')
      addEventListener('mousedown', event => { window.__lastDown = { x: Math.round(event.clientX), y: Math.round(event.clientY) } })
      addEventListener('mouseup', event => { window.__lastUp = { x: Math.round(event.clientX), y: Math.round(event.clientY) } })
      addEventListener('wheel', event => { window.__wheel = { dy: Math.round(event.deltaY), dx: Math.round(event.deltaX), ctrl: event.ctrlKey } }, { passive: true })
      addEventListener('touchstart', event => { window.__touch = { phase: 'start', points: event.touches.length, moves: 0, x: Math.round(event.touches[0] ? event.touches[0].clientX : -1), y: Math.round(event.touches[0] ? event.touches[0].clientY : -1) } }, { passive: true })
      addEventListener('touchmove', () => { if (window.__touch) window.__touch.moves += 1 }, { passive: true })
      addEventListener('touchend', () => { if (window.__touch) window.__touch.phase = 'end' }, { passive: true })</script>`,
  '/redirect-evil': null,
  '/frames': null,
  '/frame-inner': `<!doctype html><title>Inner</title><style>body { margin: 0 } #tile { display: block; width: 120px; height: 60px } #code { display: block; box-sizing: border-box; width: 200px; height: 24px }</style>
    <button id="tile" aria-pressed="false" onclick="this.dataset.count = (+this.dataset.count || 0) + 1; this.setAttribute('aria-pressed', String(this.getAttribute('aria-pressed') !== 'true'))">Tile</button>
    <input id="code" aria-label="Code">`,
  '/menu': `<!doctype html><title>Menu</title>
    <style>.menu .drop{display:none}.menu:hover .drop{display:block}.drop{position:absolute;background:#eee;padding:8px}</style>
    <div class="menu"><button id="trigger">Menu</button><div class="drop"><a id="item" href="#x">Item</a></div></div>`,
  '/spa': `<!doctype html><title>SPA</title><h1 id="view">Home view</h1>
    <button id="details" onclick="history.pushState({}, '', '/spa/details'); render()">Details</button>
    <script>
      const render = () => { document.getElementById('view').textContent = location.pathname === '/spa/details' ? 'Details view' : 'Home view' }
      addEventListener('popstate', render)
    </script>`,
  '/widgets': `<!doctype html><title>Widgets</title><h1>Widgets</h1>
    <ul id="list"><li data-id="a1" class="item">Alpha</li><li data-id="b2" class="item">Beta</li><li data-id="c3" class="item">Gamma</li></ul>
    <label><input id="agree" type="checkbox"> I agree</label>
    <button id="submit" disabled>Submit</button>
    <input id="name" value="Ada"> <input id="secret" type="password" value="hunter2">
    <p id="msg" style="color: rgb(0, 128, 0)">Saved</p>
    <button id="fail" onclick="fetch('/api/missing')">Fail</button>
    <button id="ok" onclick="fetch('/api/data')">Ok</button>
    <button id="err" onclick="setTimeout(() => console.error('Late failure'), 300)">Error later</button>
    <x-card></x-card>
    <script>
      customElements.define('x-card', class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<button id="inner" onclick="this.textContent = \\'Pressed\\'">Shadow button</button><span class="tag">deep</span>' }
      })
      document.getElementById('agree').addEventListener('change', event => { document.getElementById('submit').disabled = !event.target.checked })
    </script>`,
  '/files': `<!doctype html><title>Files</title><h1>Files</h1>
    <a id="csv" href="/report.csv" download>Report</a>
    <a id="attach" href="/export">Export</a>
    <button id="blob">Make notes</button>
    <canvas id="art" width="20" height="10"></canvas>
    <script>
      document.getElementById('blob').addEventListener('click', () => {
        const url = URL.createObjectURL(new Blob(['hello from a blob'], { type: 'text/plain' }))
        const link = document.createElement('a')
        link.href = url
        link.download = 'notes.txt'
        link.click()
        URL.revokeObjectURL(url)
      })
      const paint = document.getElementById('art').getContext('2d')
      paint.fillStyle = 'red'
      paint.fillRect(0, 0, 20, 10)
      localStorage.setItem('theme', 'dark')
      document.cookie = 'sid=abc123; path=/'
    </script>`,
  '/mocks': `<!doctype html><title>Mocks</title><h1>Mocks</h1>
    <button id="load">Load</button> <button id="save">Save</button> <button id="beacon">Beacon</button>
    <p id="out">idle</p>
    <script>
      const out = text => { document.getElementById('out').textContent = text }
      document.getElementById('load').addEventListener('click', async () => {
        out('loading')
        try {
          const response = await fetch('/api/data')
          out('fetch ' + response.status + ' ' + JSON.stringify(await response.json()))
        } catch (error) {
          out('fetch failed: ' + error.message)
        }
      })
      document.getElementById('save').addEventListener('click', () => {
        const request = new XMLHttpRequest()
        request.open('POST', '/api/save')
        request.responseType = 'json'
        request.onload = () => out('xhr ' + request.status + ' ' + JSON.stringify(request.response) + ' ' + request.getResponseHeader('x-mock'))
        request.onerror = () => out('xhr error')
        request.send('{}')
      })
      document.getElementById('beacon').addEventListener('click', () => { out('beacon ' + navigator.sendBeacon('/api/track', 'x')) })
    </script>`,
  '/visual': `<!doctype html><title>Visual</title>
    <style>
      body { margin: 0 }
      #spin { width: 20px; height: 20px; background: red; animation: spin 1s linear infinite }
      @keyframes spin { to { transform: rotate(360deg) } }
      #fade { opacity: 0; transition: opacity 30s linear }
      #fade.on { opacity: 1 }
      #fixed { position: fixed; top: 0; right: 0; width: 50px; height: 20px }
    </style>
    <div id="spin"></div><div id="fade">Fading in</div><input id="field" value="text">
    <p class="clock" style="margin: 300px 0 0; height: 20px">12:00:01</p>
    <div id="fixed">Fixed</div><div style="height: 2000px"></div>
    <script>requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById('fade').classList.add('on')))</script>`,
  '/busy': `<!doctype html><title>Busy</title><h1>Busy</h1>
    <script>
      function dbbHeavyWork() { let sum = 0; for (let i = 0; i < 300000; i += 1) sum += Math.sqrt(i * 1.7); window.__sink = sum }
      let running = true
      setTimeout(() => { running = false }, 8000)
      const channel = new MessageChannel()
      channel.port1.onmessage = () => { if (!running) return; dbbHeavyWork(); channel.port2.postMessage(0) }
      channel.port2.postMessage(0)
    </script>`,
  '/env': `<!doctype html><title>Environment</title>
    <style>body { background: rgb(255, 255, 255) } @media (prefers-color-scheme: dark) { body { background: rgb(0, 0, 0) } }</style>
    <h1>Environment</h1>`,
  '/mobile': `<!doctype html><title>Mobile</title><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body { margin: 0 } #tap { position: absolute; left: 120px; top: 300px; width: 120px; height: 40px } #tall { height: 3000px }</style>
    <button id="tap">Tap me</button><p id="out">idle</p><div id="tall"></div>
    <script>
      window.__first = { coarse: matchMedia('(pointer: coarse)').matches, hover: matchMedia('(hover: hover)').matches, touchPoints: navigator.maxTouchPoints, width: innerWidth, screen: screen.width }
      const out = document.getElementById('out')
      document.getElementById('tap').addEventListener('touchstart', () => { out.textContent = 'touched' })
    </script>`,
  '/early': `<!doctype html><title>Early</title><p id="fetch">waiting</p><p id="xhr">waiting</p>
    <script>
      fetch('/api/early').then(response => response.json()).then(data => { document.getElementById('fetch').textContent = 'fetch ' + data.source }, error => { document.getElementById('fetch').textContent = 'fetch failed ' + error.message })
      const request = new XMLHttpRequest()
      request.open('GET', '/api/early?via=xhr')
      request.onload = () => { document.getElementById('xhr').textContent = 'xhr ' + JSON.parse(request.responseText).source }
      request.send()
    </script>`,
  '/sockets': `<!doctype html><title>Sockets</title><p id="state">idle</p><ul id="log"></ul>
    <button id="connect">Connect</button> <button id="say">Say</button>
    <form id="login"><input id="user" name="user" value="ann" aria-label="User"><input id="pass" name="password" type="password" aria-label="Password"><button id="sign">Sign in</button></form>
    <script>
      const log = text => { const item = document.createElement('li'); item.textContent = text; document.getElementById('log').appendChild(item) }
      let socket
      document.getElementById('connect').onclick = () => {
        socket = new WebSocket('ws://' + location.host + '/ws', ['chat.v1'])
        socket.onopen = () => { document.getElementById('state').textContent = 'open:' + socket.protocol + ':' + (socket instanceof WebSocket) }
        socket.onmessage = event => log('got ' + event.data)
        socket.onclose = event => { document.getElementById('state').textContent = 'closed:' + event.code + ':' + event.wasClean }
        socket.addEventListener('error', () => log('error'))
      }
      document.getElementById('say').onclick = () => socket.send(JSON.stringify({ type: 'say', text: 'hi', token: 'abc123' }))
      document.getElementById('login').onsubmit = async (event) => {
        event.preventDefault()
        const pass = document.getElementById('pass').value
        const response = await fetch('/api/data', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: document.getElementById('user').value, password: pass, note: 'pw is ' + pass }) })
        log('login ' + response.status)
      }
    </script>`,
  '/perms': `<!doctype html><title>Permissions</title>
    <button id="notify">Notify</button> <button id="camera">Camera</button> <button id="copy">Copy</button> <button id="read">Read</button>
    <textarea id="paste" aria-label="Paste here"></textarea><video id="video" autoplay muted playsinline width="160" height="120"></video><p id="out">idle</p>
    <script>
      const out = text => { document.getElementById('out').textContent = text }
      document.getElementById('notify').onclick = async () => { const answer = await Notification.requestPermission(); if (answer === 'granted') new Notification('Order shipped', { body: 'Track it here' }); out('notify:' + answer + ':' + Notification.permission) }
      document.getElementById('camera').onclick = async () => {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240 }, audio: true })
          document.getElementById('video').srcObject = stream
          out('camera:' + stream.getTracks().map(track => track.kind + '=' + track.label).join(','))
        } catch (error) { out('camera:' + error.name) }
      }
      document.getElementById('copy').onclick = async () => { try { await navigator.clipboard.writeText('coupon-123'); out('copied') } catch (error) { out('copy:' + error.name) } }
      document.getElementById('read').onclick = async () => { try { out('read:' + await navigator.clipboard.readText()) } catch (error) { out('read:' + error.name) } }
    </script>`,
  '/geo-early': `<!doctype html><title>Early position</title><p id="out">waiting</p>
    <script>
      navigator.geolocation.getCurrentPosition(found => { document.getElementById('out').textContent = 'at ' + found.coords.latitude + ',' + found.coords.longitude }, error => { document.getElementById('out').textContent = 'error ' + error.code })
    </script>`,
  '/audit-bad': `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
    <style>
      body { margin: 0; font: 16px sans-serif }
      .hero { width: 900px; height: 40px; background: #eee }
      .cut { width: 90px; white-space: nowrap; overflow: hidden }
      .spill { width: 70px; white-space: nowrap }
      .pale { color: #aaaaaa }
      .cover { position: relative; height: 60px }
      .veil { position: absolute; inset: 0; background: rgba(255, 255, 255, 0.4) }
      .tiny { width: 16px; height: 16px; padding: 0; margin: 0 }
    </style>
    <div class="hero">Wide banner</div>
    <h1>Shop</h1>
    <h3>Skips a level</h3>
    <p class="pale">Pale text</p>
    <div class="cut">This sentence is much longer than its box</div>
    <div class="spill">This sentence spills out of its box</div>
    <div class="cover"><button id="buy">Buy now</button><div class="veil"></div></div>
    <div><button class="tiny" aria-label="Previous">&lt;</button><button class="tiny" aria-label="Next">&gt;</button></div>
    <button id="icon"><svg width="16" height="16" aria-hidden="true"><rect width="16" height="16"></rect></svg></button>
    <img src="/missing.png" width="40" height="40">
    <label for="mail">Email</label><input id="mail"><input id="mail">
    <div aria-hidden="true"><a href="/">Hidden link</a></div>
    <input aria-label="Search" tabindex="2">
    <script>console.error('boom from the page'); fetch('/api/missing')</script>`,
  '/audit-good': `<!doctype html><html lang="en"><title>Clean</title><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      body { margin: 0; font: 16px/1.5 sans-serif; color: #222; background: #fff }
      header, main, footer { padding: 16px }
      nav a { display: inline-block; padding: 12px; margin-right: 8px; color: #0645ad }
      .card { box-sizing: border-box; max-width: 100%; border: 1px solid #ccc; padding: 16px; margin: 16px 0 }
      .muted { color: #595959 }
      .line { max-width: 200px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
      label { display: block; margin: 8px 0 }
      input[type=email] { box-sizing: border-box; width: 100%; padding: 8px; font-size: 16px }
      button { min-width: 44px; min-height: 44px; font-size: 16px }
    </style>
    <header><nav aria-label="Main"><a href="/">Home</a><a href="/form">Form</a></nav></header>
    <main>
      <h1>A clean page</h1>
      <p>Nothing here should be reported.</p>
      <div class="card"><h2>Card</h2><p class="muted">Secondary text with enough contrast.</p>
        <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" alt="A dot" width="120" height="80"></div>
      <form><label>Email <input type="email" name="email"></label>
        <label><input type="checkbox" name="news"> Send me news</label>
        <button type="submit">Subscribe</button></form>
      <p class="line">A long line that ends with an ellipsis where its box cuts it off</p>
      <h2>Details</h2><p>More text with <a href="/form">a link inside the sentence</a>, which is fine.</p>
    </main>
    <footer><p>Footer</p></footer>`,
  '/audit-own-axe': `<!doctype html><html lang="en"><title>Own axe</title><meta name="viewport" content="width=device-width, initial-scale=1">
    <script>window.axe = { mine: true }</script>
    <main><h1>A page with its own axe</h1><p>It keeps it.</p></main>`,
  '/state-app': `<!doctype html><html lang="en"><title>Account</title><p id="who"></p>
    <script>
      if (location.search === '?login') {
        document.cookie = 'sid=abc123; path=/'
        localStorage.setItem('token', 'tok-1')
        localStorage.setItem('user', JSON.stringify({ name: 'Ada' }))
      }
      const signedIn = document.cookie.split('; ').includes('sid=abc123') && localStorage.getItem('token') === 'tok-1'
      document.getElementById('who').textContent = signedIn ? 'signed in as ' + JSON.parse(localStorage.getItem('user')).name : 'signed out'
    </script>`,
  '/popup-app': `<!doctype html><html lang="en"><title>App</title>
    <button id="login" onclick="signIn('/popup-callback?code=abc')">Sign in</button>
    <button id="provider" onclick="signIn(location.protocol + '//auth.localhost:' + location.port + '/popup-provider?to=' + encodeURIComponent(location.origin))">Sign in with a provider</button>
    <button id="blank" onclick="signInBlank()">Sign in, blank first</button>
    <button id="instant" onclick="signIn('/popup-instant')">Sign in at once</button>
    <pre id="log"></pre>
    <script>
      let popup
      const log = line => { document.getElementById('log').textContent += line + '\\n' }
      const watch = () => { const timer = setInterval(() => { if (popup.closed) { clearInterval(timer); log('closed') } }, 50) }
      function signIn(url) {
        popup = window.open(url, 'signin', 'popup,width=480,height=640')
        log(popup ? 'handle' : 'null')
        if (popup) watch()
      }
      function signInBlank() {
        popup = window.open('', 'signin')
        log(popup ? 'handle' : 'null')
        if (!popup) return
        log('blank at ' + popup.location.href)
        setTimeout(() => { popup.location.href = '/popup-callback?code=blank' }, 100)
        watch()
      }
      window.addEventListener('message', (event) => {
        const data = event.data || {}
        if (data.type === 'ready') event.source.postMessage({ type: 'hello', text: 'hi' }, event.origin)
        if (data.type === 'auth') log('auth ' + JSON.stringify({ code: data.code, hello: data.hello, origin: event.origin, fromPopup: event.source === popup }))
      })
    </script>`,
  '/popup-callback': `<!doctype html><html lang="en"><title>Signing in</title><h1>Signing in…</h1>
    <script>
      const code = new URLSearchParams(location.search).get('code')
      window.addEventListener('message', (event) => {
        if (!event.data || event.data.type !== 'hello' || event.source !== window.opener) return
        window.opener.postMessage({ type: 'auth', code, hello: event.data.text }, event.origin)
        setTimeout(() => window.close(), 50)
      })
      const ready = setInterval(() => {
        if (!window.opener) return
        clearInterval(ready)
        window.opener.postMessage({ type: 'ready' }, location.origin)
      }, 50)
    </script>`,
  '/popup-instant': `<!doctype html><html lang="en"><title>Signed in</title><h1>Signed in</h1>
    <script>
      if (window.opener) {
        window.opener.postMessage({ type: 'auth', code: 'instant', hello: 'first script' }, location.origin)
        window.close()
      } else document.title = 'No opener'
    </script>`,
  '/dnd': `<!doctype html><html lang="en"><title>Board</title>
    <style>body { margin: 0 } .box { display: block; width: 160px; height: 60px; margin: 20px; border: 1px solid #888 }</style>
    <div id="card" class="box" draggable="true">Card A</div>
    <div id="column" class="box">Done column</div>
    <div id="handle" class="box" style="width: 40px; height: 40px; background: #08f">Handle</div>
    <p id="log">none</p><p id="moved">still</p>
    <script>
      const card = document.getElementById('card')
      const column = document.getElementById('column')
      card.addEventListener('dragstart', (event) => { if (event.isTrusted) event.dataTransfer.setData('text/plain', 'card-a'); event.dataTransfer.effectAllowed = 'move' })
      card.addEventListener('dragend', (event) => { document.getElementById('log').dataset.ended = event.dataTransfer.dropEffect })
      column.addEventListener('dragover', event => event.preventDefault())
      column.addEventListener('drop', (event) => { event.preventDefault(); document.getElementById('log').textContent = (event.isTrusted ? 'trusted ' : 'synthetic ') + (event.dataTransfer.getData('text/plain') || '(no data)') })
      let down
      document.getElementById('handle').addEventListener('mousedown', (event) => { down = { x: event.clientX, y: event.clientY } })
      addEventListener('mouseup', (event) => { if (down) document.getElementById('moved').textContent = 'moved ' + Math.round(event.clientX - down.x) + ',' + Math.round(event.clientY - down.y); down = undefined })
    </script>`,
  '/socket-early': `<!doctype html><html lang="en"><title>Live</title><p id="state">waiting</p><ul id="log"></ul>
    <script>
      const log = text => { const item = document.createElement('li'); item.textContent = text; document.getElementById('log').appendChild(item) }
      const socket = new WebSocket('ws://' + location.host + '/ws')
      socket.onopen = () => { document.getElementById('state').textContent = 'open:' + (socket instanceof WebSocket) }
      socket.onmessage = event => log('got ' + event.data)
    </script>`,
  '/closed-shadow': `<!doctype html><html lang="en"><title>Closed</title><h1>Widget</h1><x-secret></x-secret><p id="out">idle</p>
    <script>
      customElements.define('x-secret', class extends HTMLElement {
        constructor() {
          super()
          const root = this.attachShadow({ mode: 'closed' })
          root.innerHTML = '<button>Closed action</button>'
          root.querySelector('button').onclick = () => { document.getElementById('out').textContent = 'clicked inside' }
        }
      })
    </script>`,
  '/hints': `<!doctype html><html lang="en"><title>Hints</title><p>Hints</p>`,
  '/coverage': `<!doctype html><html lang="en"><title>Coverage</title><button id="go">Go</button><p id="out">idle</p><script src="/coverage.js"></script>`,
  '/popup-provider': `<!doctype html><html lang="en"><title>Provider</title><h1>Provider</h1>
    <script>
      const to = new URLSearchParams(location.search).get('to')
      const ready = setInterval(() => {
        if (!window.opener) return
        clearInterval(ready)
        let where
        try { where = window.opener.location.href } catch (error) { where = error.name }
        window.opener.postMessage({ type: 'auth', code: 'wrong-target' }, 'http://elsewhere.localhost')
        window.opener.postMessage({ type: 'auth', code: 'provider', hello: where }, to)
        window.close()
      }, 50)
    </script>`,
  '/recorder': `<!doctype html><html lang="en"><title>Recorder</title><h1>Orders</h1>
    <form onsubmit="event.preventDefault(); document.getElementById('result').textContent = 'Saved ' + this.elements.customer.value + (this.elements.gift.checked ? ' with gift wrap' : '') + ' on ' + this.elements.plan.value">
      <label>Customer <input name="customer"></label>
      <label>Password <input name="password" type="password"></label>
      <input name="search" placeholder="Search orders">
      <label><input type="checkbox" name="gift"> Gift wrap</label>
      <label>Plan <select name="plan"><option>Basic</option><option>Pro</option></select></label>
      <button type="submit">Save</button>
    </form>
    <p id="result"></p>
    <ul><li>Order 1 <button onclick="this.parentElement.dataset.gone = 1">Delete</button></li><li>Order 2 <button onclick="this.parentElement.dataset.gone = 1">Delete</button></li></ul>
    <button data-testid="export-button" onclick="this.textContent = 'Exported'">Export</button>
    <button>Save draft</button>
    <div class="toolbar"><span class="icon-only" style="display:inline-block;width:24px;height:24px;background:#888" onclick="this.dataset.done = 1"></span></div>
    <img alt="Company logo" width="40" height="20" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==">
    <x-panel></x-panel>
    <iframe id="inner" title="Inner" src="/recorder-frame" style="width:300px;height:80px"></iframe>
    <p><a href="/done?from=recorder">Finish</a></p>
    <script>customElements.define('x-panel', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<button onclick="this.textContent = \\'Done\\'">Shadow action</button>' } })</script>`,
  '/recorder-frame': `<!doctype html><title>Frame</title><button onclick="this.textContent = 'Pressed'">Inside frame</button>`,
}

/**
 * The patched DSH main process's channels on a DevTools session of the leased page's own, like the
 * patch's one debugger session in DSH, and the guest's cookie jar the way Electron's session.cookies
 * gives it. `level` 1 is the patch of plugin 1.6.
 */
function patchedDsh(holder, { level = 2 } = {}) {
  const owner = { executeJavaScript: async () => 1 }
  const handlers = new Map()
  // the DevTools events the patch listens to, as Electron's debugger "message" events, those of
  // the sessions of frames and workers it attaches to with their session id
  const EVENTS = [
    'Input.dragIntercepted', 'Target.attachedToTarget', 'Target.detachedFromTarget', 'Fetch.requestPaused',
    ...['requestWillBeSent', 'requestWillBeSentExtraInfo', 'responseReceived', 'responseReceivedExtraInfo', 'requestServedFromCache', 'loadingFinished', 'loadingFailed',
      'webSocketCreated', 'webSocketWillSendHandshakeRequest', 'webSocketHandshakeResponseReceived', 'webSocketFrameSent', 'webSocketFrameReceived', 'webSocketFrameError', 'webSocketClosed',
      'eventSourceMessageReceived'].map(name => `Network.${name}`),
  ]
  const guestOf = (view) => {
    const forwards = new Map()
    const session = async () => {
      await view.started
      view.patchSession ||= view.page.createCDPSession()
      return await view.patchSession
    }
    view.patchGuest ||= {
      id: 1,
      isDestroyed: () => false,
      debugger: {
        isAttached: () => true,
        attach() {},
        once() {},
        on(name, listener) {
          if (name !== 'message') return
          const subscriptions = []
          const follow = (cdp, sessionId) => {
            for (const method of EVENTS) {
              const handler = (params) => {
                listener({}, method, params, sessionId)
                const child = method === 'Target.attachedToTarget' ? cdp.connection()?.session(params.sessionId) : undefined
                if (child) follow(child, params.sessionId)
              }
              cdp.on(method, handler)
              subscriptions.push([cdp, method, handler])
            }
          }
          forwards.set(listener, subscriptions)
          void session().then(cdp => follow(cdp, undefined))
        },
        removeListener(name, listener) {
          const subscriptions = forwards.get(listener) ?? []
          forwards.delete(listener)
          for (const [cdp, method, handler] of subscriptions) cdp.off(method, handler)
        },
        sendCommand: async (method, params, sessionId) => {
          const cdp = await session()
          if (sessionId === undefined) return await cdp.send(method, params)
          const child = cdp.connection()?.session(sessionId)
          if (!child) throw new Error(`No session with given id: ${sessionId}`)
          return await child.send(method, params)
        },
      },
      session: { cookies: cookieJar(session) },
      // Electron's WebFrameMain tree over the page's frames: child frames in tree order, scripts in the main world
      get mainFrame() {
        const frameOf = frame => ({
          get frames() { return frame.childFrames().map(frameOf) },
          get detached() { return frame.detached },
          isDestroyed: () => frame.detached,
          executeJavaScript: async code => await frame.evaluate(code),
        })
        return view.page ? frameOf(view.page.mainFrame()) : undefined
      },
    }
    return view.patchGuest
  }
  const browserGuests = {
    leases: {
      get(id) {
        const view = holder.stack?.client.env.webviews.find(item => item.getAttribute('name') === id)
        return view ? { owner, guest: guestOf(view) } : undefined
      },
    },
  }
  new Function('ipcMain', 'browserGuests', 'assertProductSender', MAIN_SNIPPET)({ handle: (channel, handler) => handlers.set(channel, handler) }, browserGuests, () => {})
  const channel = name => async (lease, payload) => await handlers.get(name)({ sender: owner }, lease, JSON.parse(JSON.stringify(payload)))
  const older = { frameEmulate: channel(EMULATION_CHANNEL), frameInput: channel(INPUT_CHANNEL), frameEarly: channel(EARLY_CHANNEL) }
  return level < 2 ? older : { ...older, frameProfile: channel(PROFILE_CHANNEL), frameDrag: channel(DRAG_CHANNEL), frameCookies: channel(COOKIES_CHANNEL), frameNetwork: channel(NETWORK_CHANNEL), frameFetch: channel(FETCH_CHANNEL), frameFrames: channel(FRAMES_CHANNEL), patchLevel: 2 }
}

/** Electron's session.cookies of a stand-in webview, over the page's DevTools session, which reaches its own browser context. */
function cookieJar(session) {
  const SAME_SITE = { Strict: 'strict', Lax: 'lax', None: 'no_restriction' }
  const electronOf = cookie => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: !cookie.domain.startsWith('.'),
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    session: cookie.session,
    ...(cookie.session ? {} : { expirationDate: cookie.expires }),
    sameSite: SAME_SITE[cookie.sameSite] ?? 'unspecified',
  })
  return {
    async get(filter) {
      const cdp = await session()
      if (filter.url) return (await cdp.send('Network.getCookies', { urls: [filter.url] })).cookies.map(electronOf)
      const { cookies } = await cdp.send('Storage.getCookies', {})
      return cookies.filter((cookie) => {
        const host = cookie.domain.replace(/^\./, '')
        return host === filter.domain || host.endsWith(`.${filter.domain}`)
      }).map(electronOf)
    },
    async set(details) {
      const sameSite = Object.entries(SAME_SITE).find(([, value]) => value === details.sameSite)?.[0]
      const { success } = await (await session()).send('Network.setCookie', {
        url: details.url,
        name: details.name,
        value: details.value,
        ...(details.domain ? { domain: details.domain } : {}),
        ...(details.path ? { path: details.path } : {}),
        secure: details.secure === true,
        httpOnly: details.httpOnly === true,
        ...(details.expirationDate ? { expires: details.expirationDate } : {}),
        ...(sameSite ? { sameSite } : {}),
      })
      if (success === false) throw new Error('Failed to set cookie')
    },
    async remove(url, name) {
      await (await session()).send('Network.deleteCookies', { url, name })
    },
    async flushStore() {},
  }
}

/** What the test WebSocket server saw: connections and the text messages they sent. */
const socketServer = { connections: 0, received: [] }

function socketFrame(payload, opcode = 1) {
  const body = Buffer.from(payload)
  const head = body.length < 126 ? Buffer.from([0x80 | opcode, body.length]) : Buffer.from([0x80 | opcode, 126, body.length >> 8, body.length & 255])
  return Buffer.concat([head, body])
}

/** A WebSocket server for one connection: it says hello and echoes each text message. */
function serveSocket(request, socket) {
  socketServer.connections += 1
  const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  const offered = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map(item => item.trim()).filter(Boolean)
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, ...(offered.length ? [`Sec-WebSocket-Protocol: ${offered[0]}`] : []), '', ''].join('\r\n'))
  socket.write(socketFrame('hello from server'))
  let buffer = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 15
      let length = buffer[1] & 127
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      }
      const masked = (buffer[1] & 128) !== 0
      const total = offset + (masked ? 4 : 0) + length
      if (buffer.length < total) return
      const payload = Buffer.from(buffer.subarray(offset + (masked ? 4 : 0), total))
      if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] ^= buffer[offset + (i % 4)]
      buffer = buffer.subarray(total)
      if (opcode === 1) {
        socketServer.received.push(payload.toString())
        socket.write(socketFrame(`echo:${payload.toString()}`))
      } else if (opcode === 8) {
        socket.end(socketFrame(payload, 8))
      }
    }
  })
  socket.on('error', () => {})
}

/** Bytes `start…start+length` of a large test file; each depends on its position, so a lost or swapped piece changes the hash. */
function patternBytes(start, length) {
  const bytes = Buffer.alloc(length)
  for (let index = 0; index < length; index += 1) {
    const at = start + index
    bytes[index] = (at % 251) ^ ((at >>> 12) & 0xff)
  }
  return bytes
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

describe('real Chrome', { skip }, () => {
  let browser
  let server
  let origin
  let beacons = 0
  const fixtures = join(process.cwd(), 'test', '.fixtures', `e2e-${process.pid}`)
  const outside = join(tmpdir(), `dbb-outside-${process.pid}.txt`)

  before(async () => {
    server = createServer((request, response) => {
      const url = new URL(request.url, 'http://localhost')
      if (url.pathname === '/api/data') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ value: 42 }))
        return
      }
      if (url.pathname === '/api/early') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ source: 'server' }))
        return
      }
      if (url.pathname === '/api/lang') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ language: request.headers['accept-language'] ?? '' }))
        return
      }
      if (url.pathname === '/api/hints') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ agent: request.headers['user-agent'] ?? '', mobile: request.headers['sec-ch-ua-mobile'] ?? '', platform: request.headers['sec-ch-ua-platform'] ?? '' }))
        return
      }
      if (url.pathname === '/coverage.js') {
        response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
        response.end([
          'function dbbStartUp() { return document.title.length }',
          'function dbbNeverCalled(items) {',
          ...Array.from({ length: 12 }, (_, index) => `  items.push({ index: ${index}, label: 'unused branch ${index}', value: Math.sqrt(${index} * 17) })`),
          '  return items',
          '}',
          'function dbbOnClick() { document.getElementById("out").textContent = "clicked " + dbbStartUp() }',
          'dbbStartUp()',
          'document.getElementById("go").addEventListener("click", dbbOnClick)',
          '',
        ].join('\n'))
        return
      }
      if (url.pathname === '/jar-app') {
        // a sign-in kept in an HttpOnly cookie, as most server sessions are
        const login = url.search === '?login'
        const signedIn = login || (request.headers.cookie ?? '').split('; ').includes('auth=s3cret-token')
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          ...(login ? { 'set-cookie': ['auth=s3cret-token; HttpOnly; Path=/; SameSite=Lax', 'theme=dark; Path=/; Max-Age=3600'] } : {}),
        })
        response.end(`<!doctype html><html lang="en"><title>Jar</title><p id="who">${signedIn ? 'signed in' : 'signed out'}</p>`)
        return
      }
      if (url.pathname === '/api/track') {
        beacons += 1
        response.writeHead(204)
        response.end()
        return
      }
      if (url.pathname === '/report.csv') {
        response.writeHead(200, { 'content-type': 'text/csv', 'content-length': '14' })
        response.end('id,name\n1,Ada\n')
        return
      }
      if (url.pathname === '/big.bin') {
        // no Content-Length: the size is known only at the end of the stream
        const size = Number(url.searchParams.get('size')) || 0
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="big.bin"', 'cache-control': 'no-store' })
        let sent = 0
        const pump = () => {
          while (sent < size) {
            const length = Math.min(256 * 1024, size - sent)
            const more = response.write(patternBytes(sent, length))
            sent += length
            if (!more) {
              response.once('drain', pump)
              return
            }
          }
          response.end()
        }
        pump()
        return
      }
      if (url.pathname === '/export') {
        response.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="export.json"' })
        response.end('{"ok":true}')
        return
      }
      if (url.pathname === '/done') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        const fields = [...url.searchParams].map(([key, value]) => `<li>${key}=${value.replace(/</g, '&lt;')}</li>`).join('')
        response.end(`<!doctype html><title>Done</title><h1>Signed in</h1><ul>${fields}</ul>`)
        return
      }
      if (url.pathname === '/redirect-evil') {
        response.writeHead(302, { location: `http://evil.localhost:${server.address().port}/` })
        response.end()
        return
      }
      if (url.pathname === '/frames') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(`<!doctype html><title>Frames</title><style>iframe { display: block; width: 300px; height: 100px; margin: 10px; border: 0 } #cross { border: 12px solid #ccc }</style>
          <h1>Frames</h1>
          <iframe id="same" title="Same site" src="/frame-inner"></iframe>
          <iframe id="cross" title="Other site" src="http://other.localhost:${server.address().port}/frame-inner"></iframe>`)
        return
      }
      if (url.pathname === '/net-app') {
        // a sign-in over fetch, a call another site refuses (CORS), a missing endpoint and a frame of another site
        const port = server.address().port
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end(`<!doctype html><html lang="en"><title>Net</title><script src="/net-app.js"></script>
          <input id="user" value="ann"><input id="pass" type="password"><button id="go" onclick="signIn(${port})">Sign in</button><p id="out">idle</p>
          <iframe id="pay" title="Payments" src="http://other.localhost:${port}/net-frame"></iframe>`)
        return
      }
      if (url.pathname === '/net-app.js') {
        response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
        response.end([
          'async function signIn(port) {',
          "  const answer = await fetch('/api/net-login', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret-bearer' }, body: JSON.stringify({ user: document.getElementById('user').value, p: document.getElementById('pass').value }) })",
          '  const data = await answer.json()',
          "  await fetch('http://other.localhost:' + port + '/api/data').catch(() => {})",
          "  await fetch('/api/missing').catch(() => {})",
          "  document.getElementById('out').textContent = 'done ' + data.name",
          '}',
          "window.dbbNetMarker = 'net-app-script'",
          '',
        ].join('\n'))
        return
      }
      if (url.pathname === '/api/net-login') {
        let sent = ''
        request.on('data', (chunk) => { sent += chunk })
        request.on('end', () => {
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': 'session=srv-77; HttpOnly; Path=/' })
          response.end(JSON.stringify({ name: 'Ann', token: 'tok-123', length: sent.length }))
        })
        return
      }
      if (url.pathname === '/net-frame') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end("<!doctype html><title>Pay</title><p id=\"state\">waiting</p><script>fetch('/frame-data.json').then(answer => answer.json()).then((data) => { document.getElementById('state').textContent = data.ok })</script>")
        return
      }
      if (url.pathname === '/pay-app') {
        // a checkout whose payment form is a frame of another site; the frame tells the page what was paid
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end(`<!doctype html><html lang="en"><title>Checkout</title><style>iframe { display: block; width: 420px; height: 300px; border: 2px solid #ccc; margin: 8px }</style>
          <h1>Checkout</h1><p id="paid">unpaid</p>
          <iframe id="pay" title="Secure payment" src="http://other.localhost:${server.address().port}/pay-frame"></iframe>
          <script>addEventListener('message', (event) => { document.getElementById('paid').textContent = String(event.data) })</script>`)
        return
      }
      if (url.pathname === '/pay-frame') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end(`<!doctype html><html lang="en"><title>Pay</title><h2>Card details</h2>
          <form onsubmit="return false">
          <label>Name on receipt <input id="receipt"></label>
          <label>Card number <input id="card" autocomplete="cc-number" inputmode="numeric"></label>
          <label><input type="checkbox" id="save"> Save card</label>
          <button type="button" onclick="parent.postMessage(['paid', document.getElementById('card').value.length, document.getElementById('save').checked, document.getElementById('receipt').value].join(' '), '*')">Pay now</button>
          </form><p>Card 4111 1111 1111 1111 is on file</p>`)
        return
      }
      if (url.pathname === '/frame-data.json') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: 'frame-ok' }))
        return
      }
      if (url.pathname === '/leak-app') {
        // every click keeps 200 rows that left the page, each with an array, in a global list
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end(`<!doctype html><html lang="en"><title>Rows</title><button id="add" onclick="dbbAddRows()">Add rows</button><p id="count">0</p>
          <script>
          window.dbbKept = []
          function dbbMakeRow(index) {
            const row = document.createElement('div')
            row.textContent = 'row ' + index
            row.cells = new Array(2000).fill(index)
            return row
          }
          function dbbAddRows() {
            for (let index = 0; index < 200; index += 1) window.dbbKept.push(dbbMakeRow(index))
            document.getElementById('count').textContent = String(window.dbbKept.length)
          }
          </script>`)
        return
      }
      if (url.pathname === '/mock-app') {
        // a page whose script, stylesheet and images the fetch channel answers or blocks; /mock-logo.png is missing
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end(`<!doctype html><html lang="en"><title>Mocked</title><link rel="stylesheet" href="/mock-app.css">
          <p id="out">no script</p>
          <img id="logo" alt="Logo" src="/mock-logo.png" onload="this.dataset.state = 'loaded ' + this.naturalWidth" onerror="this.dataset.state = 'failed'">
          <img id="banner" alt="Banner" src="/mock-banner.png" onload="this.dataset.state = 'loaded ' + this.naturalWidth" onerror="this.dataset.state = 'failed'">
          <script src="/mock-app.js"></script>`)
        return
      }
      if (url.pathname === '/mock-app.js') {
        response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
        response.end("document.getElementById('out').textContent = 'server script'")
        return
      }
      if (url.pathname === '/mock-app.css') {
        response.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' })
        response.end('#out { color: rgb(0, 0, 255) }')
        return
      }
      if (url.pathname === '/mock-banner.png') {
        response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
        response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
        return
      }
      const body = PAGES[url.pathname]
      if (typeof body !== 'string') {
        response.writeHead(404)
        response.end('not found')
        return
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(body)
    })
    server.on('upgrade', (request, socket) => {
      if (new URL(request.url, 'http://localhost').pathname !== '/ws') socket.destroy()
      else serveSocket(request, socket)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${server.address().port}`
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      pipe: true,
      // Electron's <webview> has no back/forward cache: going back reloads the document.
      args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-features=BackForwardCache'],
    })
    // DSH cancels every download of the guest session; nothing may land in the real Downloads folder.
    const control = await browser.target().createCDPSession()
    await control.send('Browser.setDownloadBehavior', { behavior: 'deny' })
    await mkdir(fixtures, { recursive: true })
    await writeFile(join(fixtures, 'report.txt'), 'hello upload')
    await writeFile(join(fixtures, '.env'), 'TOKEN=secret')
    await writeFile(outside, 'not in the workspace')
  })

  after(async () => {
    await browser?.close()
    await new Promise(resolve => server ? server.close(resolve) : resolve())
    await rm(fixtures, { recursive: true, force: true })
    await rm(outside, { force: true })
  })

  async function chromeStack(t, config = {}, services = {}, options = {}) {
    const stack = await createStack({ config: { uploads: 'allow', uploadRoots: [fixtures], ...config }, services, createWebview: env => new ChromeWebview(env, browser), ...options })
    t.after(() => {
      stack.stop()
      const problems = stack.client.env.logs.filter(entry => entry[0] === 'error' || entry[0] === 'warn').map(entry => entry.slice(1).map(String).join(' '))
      assert.deepEqual(problems, [], 'the client logged errors or warnings')
    })
    return stack
  }

  /** The visible webview is the one the agent works with, so input lands like on screen. */
  const presentLatest = stack => { stack.client.env.hit = stack.client.env.webviews.at(-1) }
  const page = stack => stack.client.env.webviews.at(-1).page
  /** The text blocks a tool result shows the model. */
  const shown = result => JSON.parse(result.text).filter(block => block.type === 'text').map(block => block.text).join('\n')
  const refOf = (outline, pattern) => {
    const line = outline.split('\n').find(text => pattern.test(text))
    assert.ok(line, `no line matches ${pattern} in\n${outline}`)
    return /\[ref=((?:f\d+)?e\d+)\]/.exec(line)[1]
  }

  const PROJECTS = ['chromium', 'firefox', 'webkit', 'mobile-chrome', 'mobile-safari', 'tablet']

  /**
   * Runs an exported test in Playwright on this Chrome when DBB_PLAYWRIGHT names a folder where
   * @playwright/test is installed, and reads the outcome back with browser_trace results. With
   * DBB_PLAYWRIGHT_ENGINES=1 the config the plugin wrote also runs the test on every project
   * (Playwright's own Chromium, Firefox and WebKit, phones and a tablet; npx playwright install).
   */
  const playwrightRun = async (project, folder, stack) => {
    const runner = process.env.DBB_PLAYWRIGHT
    if (!runner) return
    await symlink(join(runner, 'node_modules'), join(project, 'node_modules'), 'junction')
    const config = join(project, 'run.config.mjs')
    await writeFile(config, `import { defineConfig } from '@playwright/test'
export default defineConfig({ testDir: ${JSON.stringify(folder)}, reporter: [['line'], ['json', { outputFile: ${JSON.stringify(join(folder, 'results.json'))} }]], workers: 1, use: { baseURL: ${JSON.stringify(origin)}, launchOptions: { executablePath: ${JSON.stringify(chromePath)} } } })
`)
    // asynchronously: the fixture server answers from this process
    const playwright = args => new Promise((resolve) => {
      const child = spawn(process.execPath, [join(runner, 'node_modules', '@playwright', 'test', 'cli.js'), ...args], { cwd: project, env: { ...process.env, E2E_PASSWORD: 'hunter2-secret' } })
      let output = ''
      child.stdout.on('data', (chunk) => { output += chunk })
      child.stderr.on('data', (chunk) => { output += chunk })
      child.on('close', status => resolve({ status, output }))
    })
    const run = await playwright(['test', '--config', config])
    assert.equal(run.status, 0, run.output)
    if (stack) {
      const results = await stack.tool('trace', { action: 'results', folder })
      assert.equal(results.value.failed, 0, results.text)
      assert.ok(results.value.passed >= 1, results.text)
    }
    const listed = await playwright(['test', '--config', join(folder, 'playwright.config.ts'), '--list'])
    assert.equal(listed.status, 0, listed.output)
    for (const name of PROJECTS) assert.ok(listed.output.includes(`[${name}]`), listed.output)
    if (stack && process.env.DBB_PLAYWRIGHT_ENGINES === '1') {
      const engines = await playwright(['test', '--config', join(folder, 'playwright.config.ts')])
      const results = await stack.tool('trace', { action: 'results', folder })
      assert.deepEqual(results.value.projects.map(slot => slot.name).sort(), [...PROJECTS].sort(), results.text)
      assert.equal(results.value.failed, 0, `${results.text}\n${engines.output}`)
      assert.equal(engines.status, 0, engines.output)
    }
  }

  test('navigate opens a tab in the sidebar and the snapshot lists elements with refs', async (t) => {
    const stack = await chromeStack(t)
    const opened = await stack.tool('navigate', { url: `${origin}/` })
    assert.equal(opened.value.title, 'Home')
    assert.equal(stack.sidebar.sidebar.opened.length, 1)
    const snapshot = await stack.tool('snapshot')
    assert.match(snapshot.value.outline, /heading "Welcome"/)
    assert.match(snapshot.value.outline, /link "Open the form"/)
    const link = refOf(snapshot.value.outline, /link "Open the form"/)
    presentLatest(stack)
    const clicked = await stack.tool('click', { ref: link })
    assert.equal(clicked.value.method, 'native')
    assert.equal(clicked.value.navigated, true)
    assert.equal(clicked.value.title, 'Sign in')
  })

  test('forms: type, fill_form, select and Enter submit with trusted input', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/form` })
    presentLatest(stack)
    const { value: snap } = await stack.tool('snapshot', { interactiveOnly: true })
    const email = refOf(snap.outline, /textbox "Email"/)
    const typed = await stack.tool('type', { ref: email, text: 'ada@example.com' })
    assert.deepEqual([typed.value.verified, typed.value.method], [true, 'insertText'])
    const filled = await stack.tool('fill_form', {
      fields: [
        { ref: refOf(snap.outline, /checkbox "Remember me"/), name: 'Remember me', type: 'checkbox', value: 'true' },
        { ref: refOf(snap.outline, /radio "Pro"/), name: 'Pro plan', type: 'radio', value: 'true' },
        { ref: refOf(snap.outline, /textbox "Bio"/), name: 'Bio', type: 'textbox', value: 'Line one\nLine two' },
      ],
    })
    assert.deepEqual(filled.value.fields.map(field => field.ok), [true, true, true])
    const selected = await stack.tool('select_option', { ref: refOf(snap.outline, /combobox "Country"/), values: ['Germany'] })
    assert.match(selected.text, /Germany|de/)
    const submitted = await stack.tool('press_key', { ref: email, key: 'Enter' })
    await until(async () => (await page(stack).title()) === 'Done')
    const body = await page(stack).evaluate(() => document.body.innerText)
    for (const expected of ['email=ada@example.com', 'remember=on', 'country=de', 'plan=pro', 'bio=Line one']) assert.ok(body.includes(expected), `${expected} in ${body}`)
    assert.ok(submitted.value)
  })

  test('password fields and risky buttons ask the user through DSH approval', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/form` })
    presentLatest(stack)
    const { value: snap } = await stack.tool('snapshot')
    await stack.tool('type', { ref: refOf(snap.outline, /textbox "Password"/), text: 'hunter2' })
    assert.equal(stack.host.approvals.length, 1)
    assert.match(stack.host.approvals[0], /password field/)
    assert.equal(await page(stack).evaluate(() => document.querySelector('[name=password]').value), 'hunter2')
    await stack.tool('navigate', { url: `${origin}/actions` })
    const { value: actions } = await stack.tool('snapshot')
    await stack.tool('click', { ref: refOf(actions.outline, /button "Delete account"/) })
    assert.equal(stack.host.approvals.length, 2)
    assert.match(stack.host.approvals[1], /Delete account/)
    assert.equal(await page(stack).evaluate(() => document.getElementById('status').textContent), 'account deleted')
  })

  test('a denied approval leaves the page untouched', async (t) => {
    const stack = await chromeStack(t, {}, { approval: { request: async () => 'denied' } })
    await stack.tool('navigate', { url: `${origin}/actions` })
    const { value: snap } = await stack.tool('snapshot')
    await assert.rejects(stack.tool('click', { ref: refOf(snap.outline, /button "Delete account"/) }), /APPROVAL_DENIED/)
    assert.equal(await page(stack).evaluate(() => document.getElementById('status').textContent), 'idle')
  })

  test('hover, scroll, drag and drop, and waiting for text', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await stack.tool('hover', { selector: '#hover-target' })
    assert.equal(await page(stack).evaluate(() => document.getElementById('hover-target').dataset.hovered), 'yes')
    const scrolled = await stack.tool('scroll', { direction: 'down', amount: 600 })
    assert.ok(scrolled.value)
    assert.ok(await page(stack).evaluate(() => window.scrollY) >= 500)
    await stack.tool('scroll', { to: 'top' })
    await stack.tool('drag', { startSelector: '#drag-source', endSelector: '#drop-zone', method: 'html5' })
    assert.equal(await page(stack).evaluate(() => document.getElementById('drop-zone').textContent), 'Dropped card-1')
    const toPoint = await stack.tool('drag', { startSelector: '#counter', endX: 40, endY: 60 })
    assert.equal(toPoint.value.method, 'mouse')
    const up = await page(stack).evaluate(() => window.__lastUp)
    assert.ok(up && Math.abs(up.x - 40) <= 3 && Math.abs(up.y - 60) <= 3, `mouse released at ${JSON.stringify(up)}`)
    await stack.tool('click', { selector: '#later' })
    const waited = await stack.tool('wait_for', { text: 'Ready now', timeoutMs: 5000 })
    assert.equal(waited.value.results.text, true)
  })

  test('reading tools: content, find, inspect, bounding box, evaluate', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/` })
    const content = await stack.tool('get_content', { format: 'markdown' })
    assert.match(content.value.content, /# Welcome/)
    const found = await stack.tool('find', { role: 'link' })
    assert.equal(found.value.matches.length, 2)
    const inspected = await stack.tool('inspect', { selector: 'h1', styles: ['font-size'] })
    assert.equal(inspected.value.styles['font-size'], '32px')
    const box = await stack.tool('get_bounding_box', { selector: 'h1' })
    assert.ok(box.value.box.width > 100)
    const evaluated = await stack.tool('evaluate', { function: '() => ({ title: document.title, links: document.links.length })' })
    assert.match(evaluated.text, /\\"links\\": 2/)
    assert.match(evaluated.text, /<page-content source=\\"http:\/\/127\.0\.0\.1:\d+\/\\" trust=\\"untrusted\\">/)
    const onElement = await stack.tool('evaluate', { selector: 'h1', function: 'el => el.textContent' })
    assert.match(onElement.text, /Welcome/)
    await assert.rejects(stack.tool('evaluate', { function: '() => { throw new Error("nope") }' }), /nope/)
    assert.equal(stack.host.approvals.length, 3)
  })

  test('performance reports navigation timing, Core Web Vitals, resources and can be reset', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await until(async () => (await page(stack).evaluate(() => document.readyState)) === 'complete')
    const perf = await stack.tool('performance')
    assert.equal(new URL(perf.value.url).pathname, '/actions')
    assert.ok(perf.value.timing, 'navigation timing is present')
    assert.equal(typeof perf.value.timing.ttfbMs, 'number')
    assert.ok(perf.value.vitals, 'vitals are present')
    assert.ok(perf.value.resources && perf.value.resources.count >= 1, 'resource timing is present')
    assert.match(perf.text, /Core Web Vitals/)
    assert.match(perf.text, /Navigation \(/)
    const reset = await stack.tool('performance', { reset: true })
    assert.equal(reset.value.reset, true)
  })

  test('scroll by an exact deltaY moves the window by that many pixels', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await stack.tool('scroll', { to: 'top' })
    await stack.tool('scroll', { deltaY: 350 })
    assert.ok(Math.abs(await page(stack).evaluate(() => window.scrollY) - 350) <= 2, 'deltaY scrolls down by the exact amount')
    await stack.tool('scroll', { deltaY: -150 })
    assert.ok(Math.abs(await page(stack).evaluate(() => window.scrollY) - 200) <= 2, 'a negative deltaY scrolls back up')
  })

  test('scroll with wheel:true fires a real wheel event and moves the page', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await stack.tool('scroll', { to: 'top' })
    await page(stack).evaluate(() => { window.__wheel = null })
    const value = (await stack.tool('scroll', { wheel: true, deltaY: 300 })).value
    assert.equal(value.wheel, true)
    const wheel = await page(stack).evaluate(() => window.__wheel)
    assert.ok(wheel, 'the page received a wheel event')
    assert.ok(wheel.dy > 0, 'the wheel scrolls down (positive deltaY)')
    assert.ok(await page(stack).evaluate(() => window.scrollY) > 0, 'the page actually scrolled')
    // Control+wheel is how the agent zooms maps and canvases
    await stack.tool('scroll', { wheel: true, deltaY: -120, modifiers: ['Control'] })
    assert.equal((await page(stack).evaluate(() => window.__wheel)).ctrl, true, 'the modifier is carried on the wheel event')
  })

  test('snapshot compact drops link URLs while maxDepth limits nesting', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/` })
    presentLatest(stack)
    const full = await stack.tool('snapshot')
    assert.match(full.value.outline, /\/url:/)
    const compact = await stack.tool('snapshot', { compact: true })
    assert.doesNotMatch(compact.value.outline, /\/url:/)
    assert.match(compact.value.outline, /link "Open the form"/)
    const shallow = await stack.tool('snapshot', { maxDepth: 0 })
    const deep = await stack.tool('snapshot', { maxDepth: 50 })
    assert.ok(shallow.value.outline.length <= deep.value.outline.length)
  })

  /** Reach the page runtime directly, the way the browser panel does, to drive user-only modes. */
  const guest = (stack, method, args) => page(stack).evaluate(({ method, args }) => {
    const res = window.__dshBetterBrowser.call(method, args || {})
    return res && res.__error ? { error: res.__error } : res
  }, { method, args })

  test('design mode records text, style, hide and annotation edits with undo and clear', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    assert.equal((await guest(stack, 'designStart', { tool: 'edit' })).value.active, true)
    assert.equal((await guest(stack, 'designText', { selector: 'h1', text: 'Hello design' })).value.ok, true)
    assert.equal(await page(stack).evaluate(() => document.querySelector('h1').textContent), 'Hello design')
    await guest(stack, 'designStyle', { selector: 'h1', property: 'color', value: 'rgb(1, 2, 3)' })
    await guest(stack, 'designHide', { selector: '#danger' })
    await guest(stack, 'designAnnotate', { kind: 'box', rect: { x: 10, y: 10, width: 60, height: 40 } })
    const got = (await guest(stack, 'designGet')).value
    assert.deepEqual(got.counts, { edits: 3, annotations: 1 })
    assert.equal(got.edits[0].kind, 'text')
    assert.equal(got.edits[0].before, 'Actions')
    assert.equal(got.edits[0].after, 'Hello design')
    assert.equal(await page(stack).evaluate(() => getComputedStyle(document.querySelector('#danger')).display), 'none')
    await guest(stack, 'designUndo')
    assert.equal((await guest(stack, 'designGet')).value.counts.annotations, 0)
    await guest(stack, 'designClear')
    assert.equal(await page(stack).evaluate(() => document.querySelector('h1').textContent), 'Actions')
    assert.notEqual(await page(stack).evaluate(() => getComputedStyle(document.querySelector('#danger')).display), 'none')
    await guest(stack, 'designStop', {})
  })

  test('design toolbar reads a bounded summary and edits the newest pin between polls', async t => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const p = page(stack)
    const summary = async () => (await guest(stack, 'designGet', { summary: true })).value
    const started = (await guest(stack, 'designStart', { tool: 'note', summary: true })).value
    assert.deepEqual(started, await summary())
    await guest(stack, 'designAnnotate', { kind: 'note', x: 60, y: 70, text: 'first' })
    await guest(stack, 'designAnnotate', { kind: 'note', x: 160, y: 70 })
    await guest(stack, 'designAnnotate', { kind: 'box', rect: { x: 20, y: 30, width: 45, height: 45 } })
    await guest(stack, 'designNoteText', { text: 'second' })
    assert.deepEqual(await summary(), { active: true, tool: 'note', counts: { edits: 0, annotations: 3 }, selected: null })
    const read = async () => (await guest(stack, 'designGet')).value.annotations
    const before = await read()
    assert.deepEqual(before.slice(0, 2).map(item => item.text), ['first', 'second'])
    const redraws = await p.evaluate(async () => {
      const proto = CanvasRenderingContext2D.prototype
      const original = proto.clearRect
      let count = 0
      proto.clearRect = function (...args) { count++; return original.apply(this, args) }
      try {
        for (let i = 0; i < 60; i++) window.dispatchEvent(new Event('scroll'))
        await new Promise(requestAnimationFrame)
        return count
      } finally { proto.clearRect = original }
    })
    assert.equal(redraws, 0)
    await p.setViewport({ ...p.viewport(), width: 600, height: 350 })
    assert.deepEqual(await read(), before)
    await guest(stack, 'designUndo')
    await guest(stack, 'designUndo')
    assert.deepEqual(await read(), before.slice(0, 1))
    await guest(stack, 'designStop', { revert: true })
    assert.equal((await summary()).counts.annotations, 0)
  })

  test('inline notes keep their captions on screen, on capture and through edit / undo', async t => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const p = page(stack)
    await p.setViewport({ width: 600, height: 350 })
    await p.evaluate(() => { document.body.innerHTML = '<main id="mock" style="position:fixed;inset:0"></main>' })
    await guest(stack, 'recordStart')
    await guest(stack, 'designStart', { tool: 'note', noteLabels: { prompt: 'Заметка', save: 'Готово', cancel: 'Отмена' } })
    const read = async () => (await guest(stack, 'designGet')).value.annotations
    const cdp = await p.createCDPSession()
    const control = async (role, name) => {
      const { nodes } = await cdp.send('Accessibility.getFullAXTree')
      const found = nodes.find(node => node.role?.value === role && node.name?.value === name)
      assert.ok(found, `visible ${role}: ${name}`)
      const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: found.backendDOMNodeId })
      const [x, y, , , right, bottom] = model.border
      const { width, height } = p.viewport()
      assert.ok(x >= 0 && y >= 0 && right <= width && bottom <= height, `${name}: ${JSON.stringify(model.border)}`)
      return { x: (x + right) / 2, y: (y + bottom) / 2 }
    }
    const pressButton = async name => {
      const { x, y } = await control('button', name)
      await p.mouse.click(x, y)
    }
    await p.mouse.click(596, 345)
    const input = await control('textbox', 'Заметка')
    assert.ok(input.x < 596 && input.y < 345)
    await p.keyboard.type('Новая подпись')
    await p.keyboard.down('Shift')
    await p.keyboard.press('Enter')
    await p.keyboard.up('Shift')
    await p.keyboard.type('<b>Title</b>')
    await p.keyboard.press('Enter')
    const [note] = await read()
    assert.equal(note.text, 'Новая подпись\n<b>Title</b>')
    assert.deepEqual(note.point, { x: 596, y: 345 })
    assert.match(note.selector, /mock/)
    await pressButton('Новая подпись <b>Title</b>')
    await p.keyboard.type('!')
    await pressButton('Готово')
    assert.equal((await read())[0].text, `${note.text}!`)
    await guest(stack, 'designUndo')
    assert.deepEqual(await read(), [note])
    await p.mouse.click(586, 336)
    await p.keyboard.type('discard')
    await p.keyboard.press('Escape')
    assert.deepEqual(await read(), [note])
    await p.mouse.click(5, 5)
    await control('textbox', 'Заметка')
    await p.keyboard.type('Second')
    await p.mouse.click(310, 175)
    assert.deepEqual((await read()).map(item => item.text), [note.text, 'Second'])
    await control('button', 'Second')
    await p.mouse.click(310, 175)
    await p.keyboard.type('Unfinished')
    await guest(stack, 'designPrepareCapture')
    assert.equal((await read())[2].text, 'Unfinished')
    await control('button', 'Unfinished')
    const flow = (await guest(stack, 'recordStop')).value
    assert.deepEqual(flow.steps, [], 'design notes must not be part of a site recording')
    await guest(stack, 'designClear')
    await p.setViewport({ width: 300, height: 230 })
    await p.evaluate(() => new Promise(requestAnimationFrame))
    await p.mouse.click(150, 130)
    await control('textbox', 'Заметка')
    await p.keyboard.type('Do not keep')
    await pressButton('Отмена')
    assert.deepEqual(await read(), [])
    await p.mouse.click(298, 229)
    await p.keyboard.type('x'.repeat(80))
    await guest(stack, 'designSetTool', { tool: 'freehand' })
    assert.equal((await read())[0].text, 'x'.repeat(80))
    await guest(stack, 'designSetTool', { tool: 'note' })
    await control('button', 'x'.repeat(80))
    await guest(stack, 'designStop', { revert: true })
    assert.deepEqual(await read(), [])
    await cdp.detach()
  })

  test('note editing is isolated from site shortcuts and can be cancelled with hover frozen', async t => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const p = page(stack)
    await p.setViewport({ width: 380, height: 300 })
    await p.evaluate(() => {
      window.siteEvents = []
      for (const type of ['click', 'keypress', 'keydown', 'input', 'beforeinput', 'change']) {
        document.addEventListener(type, () => window.siteEvents.push(type))
      }
    })
    await guest(stack, 'designStart', { tool: 'note' })
    await guest(stack, 'freezeStart')
    const read = async () => (await guest(stack, 'designGet')).value.annotations
    await p.mouse.click(190, 135)
    await p.keyboard.type('Discard this')
    await p.keyboard.press('Escape')
    await p.mouse.click(195, 148)
    await p.keyboard.type('    ')
    await p.keyboard.press('Enter')
    assert.deepEqual(await read(), [])
    await p.mouse.click(90, 156)
    await p.keyboard.sendCharacter('Д'.repeat(520))
    await p.keyboard.press('Enter')
    const notes = await read()
    assert.equal(notes.length, 1)
    assert.equal(notes[0].text, 'Д'.repeat(500))
    assert.deepEqual(await p.evaluate(() => window.siteEvents), [])
    await guest(stack, 'freezeStop')
    await guest(stack, 'designStop', { revert: true })
    await p.mouse.click(190, 135)
    assert.ok((await p.evaluate(() => window.siteEvents)).includes('click'), 'site clicks resume after closing the editor')
  })

  async function designTextFixture(t) {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const p = page(stack)
    await p.evaluate(() => {
      document.body.innerHTML = '<div id="target" style="width:600px">Hello <em>dear <strong>world</strong></em>!</div>'
      const target = document.querySelector('#target')
      const original = target.innerHTML
      const first = target.firstChild
      const strong = target.querySelector('strong')
      let clicks = 0
      strong.addEventListener('click', () => { clicks++ })
      window.checkOriginalText = () => {
        const before = clicks
        target.querySelector('strong')?.click()
        return target.innerHTML === original && target.firstChild === first &&
          target.querySelector('strong') === strong && clicks === before + 1
      }
    })
    await guest(stack, 'designStart', { tool: 'edit' })
    return { stack, p, checkOriginal: async () => assert.equal(await p.evaluate(() => window.checkOriginalText()), true) }
  }

  test('designText keeps identical content intact and restores live nodes across repeated edits', async t => {
    const { stack, p, checkOriginal } = await designTextFixture(t)
    const edit = (text, selector = '#target') => guest(stack, 'designText', { selector, text })
    await edit('Hello dear world!')
    await checkOriginal()
    assert.equal((await guest(stack, 'designGet')).value.counts.edits, 0)
    await edit('<b>plain text</b>')
    await edit('')
    assert.equal((await guest(stack, 'designUndo')).value.edits, 1)
    assert.equal(await p.$eval('#target', el => el.innerHTML), '&lt;b&gt;plain text&lt;/b&gt;')
    await guest(stack, 'designUndo')
    await checkOriginal()
    await edit('', '#target strong')
    await edit('again', '#target strong')
    assert.equal(await p.$eval('#target', el => el.textContent), 'Hello dear again!')
    await edit('Two')
    await guest(stack, 'designClear')
    await checkOriginal()
    await edit('Three')
    await guest(stack, 'designStop', { revert: true })
    await checkOriginal()
  })

  test('design inline edits restore the original editable state and children even before blur', async t => {
    const { stack, p, checkOriginal } = await designTextFixture(t)
    for (const [editable, action] of [
      [null, 'designUndo'], ['false', 'designClear'], ['', 'designUndo'],
      ['plaintext-only', 'designClear'], ['true', 'designStop'],
    ]) {
      await p.$eval('#target', (el, value) => {
        if (value !== null) el.setAttribute('contenteditable', value)
        el.setAttribute('data-dbb-editing', 'original')
      }, editable)
      await p.click('#target', { clickCount: 2 })
      if (editable === 'plaintext-only') assert.equal(await p.$eval('#target', el => el.contentEditable), editable)
      await p.keyboard.type('Edited')
      assert.equal(await p.$eval('#target', el => el.textContent), 'Edited')
      await guest(stack, action, { revert: true })
      await checkOriginal()
      assert.deepEqual(await p.$eval('#target', el => [el.getAttribute('contenteditable'), el.getAttribute('data-dbb-editing')]), [editable, 'original'])
    }
  })

  test('design inline edits handle unchanged text, in-place changes and a following designText', async t => {
    const { stack, p, checkOriginal } = await designTextFixture(t)
    await p.click('#target', { clickCount: 2 })
    await p.keyboard.type('Hello dear world!')
    await p.$eval('#target', el => el.blur())
    await checkOriginal()
    assert.equal((await guest(stack, 'designGet')).value.counts.edits, 0)
    await p.click('#target', { clickCount: 2 })
    await p.$eval('#target strong', el => { el.firstChild.data = 'browser' })
    await guest(stack, 'designText', { selector: '#target', text: 'Second' })
    assert.deepEqual((await guest(stack, 'designGet')).value.edits.map(e => e.after), ['Hello dear browser!', 'Second'])
    await guest(stack, 'designUndo')
    assert.equal(await p.$eval('#target strong', el => el.textContent), 'browser')
    await guest(stack, 'designUndo')
    await checkOriginal()
    await p.click('#target', { clickCount: 2 })
    await p.keyboard.type('Keep')
    assert.equal((await guest(stack, 'designStop')).value.edits, 1)
    assert.equal(await p.$eval('#target', el => el.textContent), 'Keep')
  })

  test('a freehand stroke previews, survives capture and undoes as a single mark', async t => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const p = page(stack)
    await p.evaluate(() => {
      document.body.innerHTML = '<div id="target" style="position:fixed;inset:0;background:white"></div>'
    })
    await guest(stack, 'designStart', { tool: 'freehand' })
    const read = async () => (await guest(stack, 'designGet')).value.annotations
    const pixel = async () => {
      const image = decodePng(await p.screenshot({ clip: { x: 100, y: 80, width: 1, height: 1 } }))
      return [...image.data.slice(0, 3)]
    }
    await p.mouse.click(100, 80)
    assert.deepEqual(await read(), [])
    await p.mouse.move(70, 80)
    await p.mouse.down()
    await p.mouse.move(130, 80, { steps: 8 })
    await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))))
    assert.deepEqual(await pixel(), [230, 50, 69])
    await p.mouse.move(120, 110)
    await p.mouse.move(70, 80)
    await p.mouse.up()
    const [stroke] = await read()
    assert.equal(stroke.kind, 'freehand')
    assert.deepEqual(stroke.rect, { x: 70, y: 80, width: 60, height: 30 })
    assert.match(stroke.selector, /#target/)
    assert.equal('path' in stroke, false)
    await guest(stack, 'designPrepareCapture')
    assert.deepEqual(await pixel(), [230, 50, 69])
    await p.mouse.move(50, 30)
    await p.mouse.down()
    await p.mouse.move(160, 30)
    await p.mouse.up()
    assert.equal((await read()).length, 2)
    await guest(stack, 'designUndo')
    assert.deepEqual(await read(), [stroke])
    await p.mouse.down()
    await p.mouse.move(100, 130)
    await guest(stack, 'designSetTool', { tool: 'edit' })
    await p.mouse.up()
    assert.deepEqual(await read(), [stroke])
    await guest(stack, 'designClear')
    assert.deepEqual(await read(), [])
    assert.deepEqual(await pixel(), [255, 255, 255])
    await guest(stack, 'designStop')
  })

  test('a double-click in design mode makes the text editable (Direct Text Edit)', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await guest(stack, 'designStart', { tool: 'edit' })
    await page(stack).click('h1', { clickCount: 2 })
    assert.equal(await page(stack).evaluate(() => document.querySelector('h1').getAttribute('contenteditable')), 'true')
    await page(stack).evaluate(() => document.querySelector('h1').blur())
    assert.equal(await page(stack).evaluate(() => document.querySelector('h1').getAttribute('contenteditable')), null)
    await guest(stack, 'designStop', {})
  })

  test('freeze forces :hover so an open menu stays open for picking inside it', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/menu` })
    presentLatest(stack)
    assert.equal(await page(stack).evaluate(() => getComputedStyle(document.querySelector('.menu .drop')).display), 'none')
    const box = (await stack.tool('get_bounding_box', { selector: '#trigger' })).value.box
    await guest(stack, 'freezeStart', { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) })
    assert.notEqual(await page(stack).evaluate(() => getComputedStyle(document.querySelector('.menu .drop')).display), 'none')
    await guest(stack, 'freezeStop', {})
    assert.equal(await page(stack).evaluate(() => getComputedStyle(document.querySelector('.menu .drop')).display), 'none')
  })

  test('flow recording logs trusted clicks and input, masking passwords', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/form` })
    presentLatest(stack)
    await guest(stack, 'recordStart', {})
    await page(stack).click('input[name=email]')
    await page(stack).type('input[name=email]', 'ada@example.com')
    await page(stack).click('input[name=password]')
    await page(stack).type('input[name=password]', 'secret')
    await page(stack).click('input[name=remember]')
    const rec = (await guest(stack, 'recordStop', {})).value
    assert.equal(rec.active, false)
    assert.ok(rec.steps.some(step => step.type === 'click'), 'a click is recorded')
    assert.ok(rec.steps.some(step => step.type === 'input' && step.value === 'ada@example.com'), 'the email value is recorded')
    const pwd = rec.steps.find(step => step.type === 'input' && /password/.test(step.selector))
    assert.ok(pwd && pwd.value.includes('•'), 'the password value is masked')
  })

  test('lockKeys swallows the user keyboard in the page, and armKeys lets the agent through', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/form` })
    presentLatest(stack)
    const press = () => page(stack).evaluate(() => {
      const input = document.querySelector('input[name=email]')
      input.focus()
      const key = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
      const before = new InputEvent('beforeinput', { data: 'a', inputType: 'insertText', bubbles: true, cancelable: true })
      return { key: input.dispatchEvent(key) === false, before: input.dispatchEvent(before) === false }
    })
    // off by default: the page gets the keys
    assert.deepEqual(await press(), { key: false, before: false })
    // locked: the user's keys are blocked
    await guest(stack, 'lockKeys', { on: true })
    assert.deepEqual(await press(), { key: true, before: true })
    // armed: the agent's own keys pass during the send window
    await guest(stack, 'armKeys', { on: true })
    assert.deepEqual(await press(), { key: false, before: false })
    // window closed again: back to blocking
    await guest(stack, 'armKeys', { on: false })
    assert.deepEqual(await press(), { key: true, before: true })
    // unlocked: the page gets the keys once more
    await guest(stack, 'lockKeys', { on: false })
    assert.deepEqual(await press(), { key: false, before: false })
    // a real key the lock swallows asks the panel for the focus back; the key itself goes nowhere
    const reports = []
    stack.client.env.webviews.at(-1).addEventListener('console-message', (event) => {
      if (/:key:\{"action":"blocked"\}$/.test(event.message)) reports.push(event.message)
    })
    const value = () => page(stack).evaluate(() => document.querySelector('input[name=email]').value)
    const before = await value()
    await guest(stack, 'lockKeys', { on: true })
    await page(stack).focus('input[name=email]')
    await page(stack).keyboard.press('Shift')
    await page(stack).keyboard.press('x')
    await until(async () => reports.length > 0)
    assert.equal(reports.length, 1, 'Shift alone is not typing')
    assert.equal(await value(), before)
    await guest(stack, 'lockKeys', { on: false })
  })

  test('debugging: console errors, network requests and page dialogs', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await stack.tool('click', { selector: '#log' })
    await until(async () => (await stack.tool('console_messages', { level: 'error' })).value.total > 0)
    const errors = await stack.tool('console_messages', { level: 'error' })
    assert.match(errors.text, /Boom from page/)
    const network = await stack.tool('network_requests', { type: 'fetch' })
    assert.match(network.text, /\/api\/data/)
    const asked = await stack.tool('click', { selector: '#ask' })
    assert.equal(asked.value.dialog.type, 'confirm')
    await stack.tool('handle_dialog', { accept: true, mode: 'next' })
    await stack.tool('click', { selector: '#ask' })
    assert.equal(await page(stack).evaluate(() => document.getElementById('status').textContent), 'confirmed')
  })

  test('snapshot diff reports what changed since the previous snapshot', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await stack.tool('snapshot')
    await stack.tool('click', { selector: '#counter' })
    const diffed = await stack.tool('snapshot', { includeDiff: true })
    assert.match(diffed.text, /Changes since the previous snapshot/)
    assert.match(diffed.text, /\+.*Clicked 1/)
  })

  test('click offset and hold reach a point away from the element centre', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const box = (await stack.tool('get_bounding_box', { selector: '#counter' })).value.box
    await stack.tool('click', { selector: '#counter', offsetX: 12, offsetY: 6, holdDurationMs: 40 })
    const down = await page(stack).evaluate(() => window.__lastDown)
    const cx = Math.round(box.x + box.width / 2 + 12)
    const cy = Math.round(box.y + box.height / 2 + 6)
    assert.ok(down && Math.abs(down.x - cx) <= 3 && Math.abs(down.y - cy) <= 3, `mouse down at ${JSON.stringify(down)} vs ${cx},${cy}`)
    assert.equal(await page(stack).evaluate(() => document.getElementById('counter').dataset.count), '1')
  })

  test('network capture records response headers and bodies when enabled', async (t) => {
    const stack = await chromeStack(t, { networkCapture: 'bodies' })
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await stack.tool('click', { selector: '#refetch' })
    await until(async () => (await stack.tool('network_requests', { type: 'fetch', includeHeaders: true, includeBodies: true })).value.entries.some(entry => entry.body))
    const captured = await stack.tool('network_requests', { type: 'fetch', includeHeaders: true, includeBodies: true })
    const withBody = captured.value.entries.find(entry => entry.body)
    assert.equal(withBody.body, '{"value":42}')
    assert.match(withBody.resHeaders['content-type'], /application\/json/)
    assert.match(captured.text, /content-type: application/)
    const plain = await stack.tool('network_requests', { type: 'fetch' })
    assert.ok(plain.value.entries.every(entry => entry.body === undefined && entry.resHeaders === undefined))
  })

  test('a staged drag holds the button, moves a slider and can be checked before release', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const value = () => page(stack).evaluate(() => Number(document.getElementById('slider').value))
    const box = (await stack.tool('get_bounding_box', { selector: '#slider' })).value.box
    const pressed = await stack.tool('drag', { action: 'press', startSelector: '#slider', offsetX: -(box.width / 2) + 4 })
    assert.equal(pressed.value.held, true)
    const low = await value()
    const moved = await stack.tool('drag', { action: 'move', endX: box.x + box.width - 2, endY: box.y + box.height / 2 })
    assert.equal(moved.value.held, true)
    const high = await value()
    assert.ok(high > low && high >= 80, `slider rose from ${low} to ${high} while held`)
    const released = await stack.tool('drag', { action: 'release' })
    assert.equal(released.value.held, false)
    assert.equal(await value(), high)
    await assert.rejects(stack.tool('drag', { action: 'move', endX: box.x + 10, endY: box.y + box.height / 2 }), /NO_DRAG|no drag/)
  })

  test('a navigation lets go of a held drag', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await stack.tool('drag', { action: 'press', startSelector: '#slider' })
    await stack.tool('navigate', { url: `${origin}/` })
    await assert.rejects(stack.tool('drag', { action: 'move', endX: 50, endY: 50 }), /NO_DRAG|no drag/)
  })

  test('uploads attach workspace files to a file input', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    const uploaded = await stack.tool('file_upload', { selector: '#file', paths: [join(fixtures, 'report.txt')] })
    assert.ok(uploaded.value)
    const file = await page(stack).evaluate(async () => {
      const input = document.getElementById('file')
      return { count: input.files.length, name: input.files[0].name, text: await input.files[0].text() }
    })
    assert.deepEqual(file, { count: 1, name: 'report.txt', text: 'hello upload' })
    await assert.rejects(stack.tool('file_upload', { selector: '#file', paths: [outside] }), /POLICY_DENIED/)
    await assert.rejects(stack.tool('file_upload', { selector: '#file', paths: [join(fixtures, '.env')] }), /POLICY_DENIED/)
    assert.equal(await page(stack).evaluate(() => document.getElementById('file').files[0].name), 'report.txt')

    const size = 5 * 1024 * 1024 + 123
    const large = join(fixtures, 'large.bin')
    await writeFile(large, patternBytes(0, size))
    t.after(() => rm(large, { force: true }))
    await stack.tool('file_upload', { selector: '#file', paths: [large] })
    const got = await page(stack).evaluate(async () => {
      const file = document.getElementById('file').files[0]
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
      return { name: file.name, size: file.size, hash: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('') }
    })
    assert.deepEqual(got, { name: 'large.bin', size, hash: sha256(patternBytes(0, size)) }, 'a file of several pieces arrives whole and in order')
  })

  test('popups open as new tabs in the same chat', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const clicked = await stack.tool('click', { selector: 'a[target=_blank]' })
    assert.equal(clicked.value.openedTab, 't2')
    const tabs = await stack.tool('tabs', { action: 'list' })
    assert.equal(tabs.value.tabs.length, 2)
    await until(async () => (await stack.tool('tabs', { action: 'list' })).value.tabs[1].title === 'Home')
  })

  test('a sign-in popup works with its page like a browser window: messages both ways, window.close(), a question between origins and a blank popup sent somewhere', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/popup-app` })
    presentLatest(stack)
    const app = stack.client.api.manager.session('s1').tabByHandle('t1')
    const appPage = stack.client.env.webviews[0].page
    const lines = async () => (await appPage.evaluate(() => document.getElementById('log').textContent)).split('\n').filter(Boolean)
    const clear = () => appPage.evaluate(() => { document.getElementById('log').textContent = '' })
    const tabCount = async () => (await stack.tool('tabs', { action: 'list' })).value.tabs.length

    await stack.tool('click', { tabId: 't1', selector: '#login' })
    await until(async () => (await lines()).includes('closed'))
    assert.deepEqual(await lines(), ['handle', `auth {"code":"abc","hello":"hi","origin":"${origin}","fromPopup":true}`, 'closed'], 'the popup said ready, got hello from the page, answered and closed itself')
    await until(async () => (await tabCount()) === 1)
    assert.equal(app.toasts.get().length, 0, 'one origin needs no question')

    await clear()
    await stack.tool('click', { tabId: 't1', selector: '#provider' })
    await until(() => app.toasts.get().some(item => item.action))
    const ask = app.toasts.get().find(item => item.action)
    assert.match(ask.text, /^auth\.localhost(:\d+)? and 127\.0\.0\.1(:\d+)? want to exchange messages/)
    assert.equal(ask.action.label, 'Allow')
    assert.deepEqual((await lines()).filter(line => line.startsWith('auth')), [], 'a message between origins waits for the user')
    ask.action.run()
    const provider = `http://auth.localhost:${new URL(origin).port}`
    await until(async () => (await lines()).includes('closed') && (await lines()).some(line => line.startsWith('auth')))
    assert.deepEqual((await lines()).filter(line => line.startsWith('auth')), [`auth {"code":"provider","hello":"SecurityError","origin":"${provider}","fromPopup":true}`], 'the message for another target origin is dropped, and the opener address is closed to another origin')
    await until(async () => (await tabCount()) === 1)

    await clear()
    await stack.tool('click', { tabId: 't1', selector: '#blank' })
    await until(async () => (await lines()).includes('closed'))
    assert.deepEqual(await lines(), ['handle', 'blank at about:blank', `auth {"code":"blank","hello":"hi","origin":"${origin}","fromPopup":true}`, 'closed'])
    await until(async () => (await tabCount()) === 1)
  })

  test('with popupLink off window.open gives null as DSH does, and the address still opens as a tab', async (t) => {
    const stack = await chromeStack(t, { popupLink: 'off' })
    await stack.tool('navigate', { url: `${origin}/popup-app` })
    presentLatest(stack)
    const clicked = await stack.tool('click', { tabId: 't1', selector: '#login' })
    assert.equal(clicked.value.openedTab, 't2')
    assert.equal(await stack.client.env.webviews[0].page.evaluate(() => document.getElementById('log').textContent), 'null\n')
    await until(async () => (await stack.tool('tabs', { action: 'list' })).value.tabs[1]?.title === 'Signing in')
    assert.equal(await stack.client.env.webviews.at(-1).page.evaluate(() => window.opener), null)
  })

  test('a sign-in saved as storageState comes back after a fresh cookie jar, in the open tab and in a site a tab opens later', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-state-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const stack = await chromeStack(t, { cursorAnimationMs: 0 }, { workingDirectory: { ensure: async () => project } })
    const who = async () => (await page(stack).evaluate(() => document.getElementById('who').textContent))
    await stack.tool('navigate', { url: `${origin}/state-app?login` })
    presentLatest(stack)
    assert.equal(await who(), 'signed in as Ada')

    const saved = await stack.tool('session', { action: 'save_state', name: 'ada' })
    assert.match(stack.host.approvals.at(-1), /^save the sign-in of 1 cookie\(s\) of 127\.0\.0\.1 and 2 stored value\(s\) of http:\/\/127\.0\.0\.1:\d+ into the project file \.dsh\/browser\/state\/ada\.json/)
    assert.doesNotMatch(saved.text, /abc123|tok-1|Ada/, 'the model never sees the values')
    const file = JSON.parse(await readFile(join(project, '.dsh', 'browser', 'state', 'ada.json'), 'utf8'))
    assert.deepEqual(file.cookies, [{ name: 'sid', value: 'abc123', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }])
    assert.deepEqual(file.origins.map(entry => ({ ...entry, localStorage: entry.localStorage.sort((a, b) => a.name.localeCompare(b.name)) })), [{ origin, localStorage: [{ name: 'token', value: 'tok-1' }, { name: 'user', value: '{"name":"Ada"}' }] }])

    await stack.tool('session', { action: 'reset' })
    await stack.tool('navigate', { url: `${origin}/state-app` })
    presentLatest(stack)
    assert.equal(await who(), 'signed out', 'a fresh jar has no sign-in')
    const loaded = await stack.tool('session', { action: 'load_state', name: 'ada' })
    assert.match(stack.host.approvals.at(-1), /^load the saved sign-in "ada"/)
    assert.match(loaded.text, /Put into 1 tab\(s\), which reload:\\n- t1 http:\/\/127\.0\.0\.1:\d+: 1 cookie\(s\), 2 stored value\(s\)/)
    await until(async () => (await who().catch(() => '')) === 'signed in as Ada')

    await stack.tool('session', { action: 'reset' })
    const elsewhere = `http://localhost:${new URL(origin).port}/state-app`
    await stack.tool('navigate', { url: elsewhere })
    presentLatest(stack)
    const waiting = await stack.tool('session', { action: 'load_state', name: 'ada' })
    assert.match(waiting.text, /No open tab is on its sites yet\.\\nWaiting for a tab of this chat to open: 127\.0\.0\.1, http:\/\/127\.0\.0\.1:\d+/)
    await stack.tool('navigate', { url: `${origin}/state-app` })
    await until(async () => (await who().catch(() => '')) === 'signed in as Ada')
  })

  test('a redirect to a blocked site is refused for the agent', async (t) => {
    const stack = await chromeStack(t, { blockedHosts: ['evil.localhost'] })
    await assert.rejects(stack.tool('navigate', { url: `${origin}/redirect-evil` }), /POLICY_DENIED/)
  })

  test('what the user picks in the page reaches the chat composer and the agent', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/form` })
    const { api } = stack.client
    const quotes = []
    api.composers.set('s1', { actions: { insertQuote: (text, summary) => { quotes.push({ text, summary }); return true } }, marker: null })
    const tab = api.manager.session('s1').activeTab()
    const point = await page(stack).evaluate(() => {
      const box = document.querySelector('button[type=submit]').getBoundingClientRect()
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    })
    const picked = await tab.call('pick', { ...point, maxHtml: 4000 })
    assert.equal(picked.tag, 'button')
    await api.sendElement(tab, picked)
    await page(stack).evaluate(() => {
      const range = document.createRange()
      range.selectNodeContents(document.querySelector('h1'))
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    })
    await api.sendTextSelection(tab, await tab.call('selection', {}))
    await api.sendConsole(tab, [{ level: 'error', text: 'Uncaught TypeError: x is undefined', source: `${origin}/app.js`, line: 7, at: Date.now(), count: 1 }])
    assert.equal(quotes.length, 3)
    assert.match(quotes[0].text, /^\[browser selection s1\] Page element <button> — «Sign in» \(http:\/\/127\.0\.0\.1:\d+\/form\)/)
    assert.match(quotes[0].text, /button "Sign in"/)
    assert.match(quotes[0].text, /```html\n<button type="submit">Sign in<\/button>\n```/)
    assert.match(quotes[1].text, /^\[browser selection s2\] Text from the page/)
    assert.match(quotes[1].text, /Sign in/)
    assert.match(quotes[2].text, /x is undefined/)
    const list = await stack.tool('user_selections')
    assert.match(list.text, /s1 element/)
    assert.match(list.text, /s2 text/)
    const one = await stack.tool('user_selections', { action: 'get', id: 's1' })
    const [block] = JSON.parse(one.text)
    assert.match(block.text, /^s1 element from Sign in/)
    assert.match(block.text, /<page-content source="http:\/\/127\.0\.0\.1:\d+\/form" trust="untrusted">/)
    assert.match(block.text, /<button type=\\"submit\\">Sign in<\/button>/)
  })

  test('history, tabs, highlight, lock and handing the tab to the user', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/` })
    presentLatest(stack)
    await stack.tool('click', { selector: 'a[href="/form"]' })
    const firstBack = await stack.tool('navigate_back')
    assert.equal(firstBack.value.title, 'Home', JSON.stringify(firstBack.value))
    assert.equal(firstBack.value.moved, true)
    const firstForward = await stack.tool('navigate_forward')
    assert.equal(firstForward.value.moved, true, JSON.stringify(firstForward.value))
    assert.equal(firstForward.value.title, 'Sign in', JSON.stringify(firstForward.value))
    assert.equal((await stack.tool('reload')).value.title, 'Sign in')

    await stack.tool('navigate', { url: `${origin}/spa` })
    await stack.tool('click', { selector: '#details' })
    const started = Date.now()
    const back = await stack.tool('navigate_back')
    assert.deepEqual([new URL(back.value.url).pathname, back.value.moved, back.value.loading], ['/spa', true, false])
    assert.ok(Date.now() - started < 3000, 'an in-page history step must not wait for a page load')
    assert.equal(await page(stack).evaluate(() => document.getElementById('view').textContent), 'Home view')
    const forward = await stack.tool('navigate_forward')
    assert.equal(new URL(forward.value.url).pathname, '/spa/details')
    for (const waitUntil of ['domcontentloaded', 'load']) {
      const jumpStarted = Date.now()
      const jumped = await stack.tool('navigate', { url: `${origin}/spa/details#${waitUntil}`, waitUntil })
      assert.equal(new URL(jumped.value.url).hash, `#${waitUntil}`)
      assert.ok(Date.now() - jumpStarted < 3000, `a #fragment navigation (${waitUntil}) must not wait for a page load`)
    }
    for (let step = 0; step < 4; step += 1) await stack.tool('navigate_back')
    await until(async () => stack.client.api.manager.session('s1').activeTab().state.title === 'Sign in')

    const opened = await stack.tool('tabs', { action: 'new', url: `${origin}/actions` })
    assert.deepEqual(opened.value.tabs.map(tab => [tab.tabId, tab.active, tab.title]), [['t1', false, 'Sign in'], ['t2', true, 'Actions']])
    const selected = await stack.tool('tabs', { action: 'select', tabId: 't1' })
    assert.deepEqual(selected.value.tabs.map(tab => tab.active), [true, false])
    const closed = await stack.tool('tabs', { action: 'close', tabId: 't2' })
    assert.deepEqual(closed.value.tabs.map(tab => tab.tabId), ['t1'])

    const highlighted = await stack.tool('highlight', { selector: 'h1', label: 'This heading', durationMs: 400 })
    assert.match(highlighted.text, /h1|Sign in/)
    const first = stack.client.env.webviews[0].page
    const marker = () => first.evaluate(() => document.querySelectorAll('[data-dsh-better-browser="highlight"]').length)
    assert.equal(await marker(), 1)
    await until(async () => (await marker()) === 0)

    const tab = stack.client.api.manager.session('s1').activeTab()
    await stack.tool('lock', { action: 'lock', message: 'Filling the form' })
    assert.equal(tab.state.locked.message, 'Filling the form')
    await stack.tool('lock', { action: 'unlock' })
    assert.equal(tab.state.locked, undefined)

    const handed = stack.tool('request_user_action', { message: 'Log in with your account, then press Done' })
    await until(() => tab.state.takeover !== undefined)
    assert.equal(tab.state.takeover.message, 'Log in with your account, then press Done')
    tab.state.takeover.resolve('done')
    const outcome = await handed
    assert.equal(outcome.value.outcome, 'done')
    assert.equal(tab.state.takeover, undefined)
  })

  test('the agent keeps the tab for its turn: lock, a cursor on the real element, release at turn end', async (t) => {
    const stack = await chromeStack(t, { cursorAnimationMs: 120 })
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    const tab = stack.client.api.manager.session('s1').activeTab()
    const box = await page(stack).evaluate(() => {
      const rect = document.getElementById('counter').getBoundingClientRect()
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
    })
    await stack.tool('click', { selector: '#counter' })
    assert.equal(await page(stack).evaluate(() => document.getElementById('counter').textContent), 'Clicked 1')
    const cursor = tab.cursor.get()
    assert.equal(cursor.visible, true)
    assert.ok(Math.abs(cursor.x - (box.x + box.width / 2)) < 2 && Math.abs(cursor.y - (box.y + box.height / 2)) < 2, JSON.stringify({ cursor, box }))
    assert.ok(Math.abs(cursor.box.width - box.width) < 1, JSON.stringify(cursor.box))
    assert.equal(cursor.label, 'Click “Counter”')
    assert.equal(tab.userLocked(), true)
    assert.equal(tab.state.turn.last, 'clicked “#counter”')
    stack.host.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await until(() => tab.state.turn === undefined)
    assert.equal(tab.userLocked(), false)
    assert.equal(tab.cursor.get().visible, false)
  })

  /** /frames opened and on screen; frames are found by host, points are relative to a frame's content box. */
  async function openFrames(stack) {
    await stack.tool('navigate', { url: `${origin}/frames` })
    presentLatest(stack)
    const frameOf = host => page(stack).frames().find(frame => frame.url().includes(host) && frame.url().endsWith('/frame-inner'))
    await until(async () => frameOf('127.0.0.1') && frameOf('other.localhost') && await frameOf('other.localhost').evaluate(() => Boolean(document.getElementById('tile'))))
    const pointIn = async (id, dx, dy) => await page(stack).evaluate((frameId, x, y) => {
      const frame = document.getElementById(frameId)
      const rect = frame.getBoundingClientRect()
      return { x: Math.round(rect.left + frame.clientLeft + x), y: Math.round(rect.top + frame.clientTop + y) }
    }, id, dx, dy)
    // input aimed into a frame of another site reaches it only once the browser knows where the frame
    // is drawn, which can come well after the frame's own first paint on a busy machine
    await until(async () => {
      const { x, y } = await pointIn('cross', 60, 30)
      await page(stack).mouse.move(x, y)
      return await frameOf('other.localhost').evaluate(() => document.getElementById('tile').matches(':hover'))
    })
    return {
      frameOf,
      countIn: async host => await frameOf(host).evaluate(() => document.getElementById('tile').dataset.count || '0'),
      pointIn,
    }
  }

  test('a click inside a frame lands once: real input is not repeated as DOM events', async (t) => {
    const stack = await chromeStack(t, { cursorAnimationMs: 0 })
    const { countIn, pointIn } = await openFrames(stack)

    const { value: snap } = await stack.tool('snapshot', { interactiveOnly: true })
    assert.match(snap.outline, /iframe "Other site" \[ref=e\d+\] \(a frame from other\.localhost:\d+: its content is not inspected and agent input cannot reach it\)/)
    const byRef = await stack.tool('click', { ref: refOf(snap.outline, /button "Tile"/) })
    assert.equal(await countIn('127.0.0.1'), '1', 'a same-site frame gets the click once')
    assert.equal(byRef.value.method, 'native')
    assert.doesNotMatch(byRef.text, /DOM events/)

    const byPoint = await stack.tool('mouse_click_xy', await pointIn('same', 60, 30))
    assert.equal(await countIn('127.0.0.1'), '2')
    assert.equal(byPoint.value.method, 'native')

    const blind = await stack.tool('mouse_click_xy', await pointIn('cross', 60, 30))
    assert.equal(await countIn('other.localhost'), '1', 'a cross-site frame gets the click once')
    assert.equal(blind.value.method, 'native-unverified')
    assert.match(blind.text, /frame from another site/)

    // A click on the frame's border reaches the embedding page, as Electron delivers every click aimed into a cross-site frame.
    await assert.rejects(stack.tool('mouse_click_xy', await pointIn('cross', -6, 30)), (error) => {
      assert.equal(error.code, 'FRAME_UNREACHABLE')
      assert.match(error.message, /frame from other\.localhost:\d+.*browser_request_user_action/)
      return true
    })
    assert.equal(await countIn('other.localhost'), '1')
  })

  test('with the frame input patch, clicks, typing and keys reach a frame of another site', async (t) => {
    const holder = {}
    // The patched DSH sends these through the guest's debugger; the leased page's DevTools session stands in for it.
    const frameInput = async (lease, commands) => {
      const view = holder.stack.client.env.webviews.find(item => item.getAttribute('name') === lease)
      for (const command of commands) await view.cdp.send(command.method, command.params)
      return true
    }
    const project = await mkdtemp(join(tmpdir(), 'dbb-frames-e2e-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, confirmActions: 'never' }, { workingDirectory: { ensure: async () => project } }, { frameInput })
    await stack.tool('trace', { action: 'start', screenshots: false })
    const { frameOf, countIn, pointIn } = await openFrames(stack)
    const codeIn = async () => await frameOf('other.localhost').evaluate(() => document.getElementById('code').value)

    const { value: snap } = await stack.tool('snapshot', { interactiveOnly: true })
    assert.match(snap.outline, /iframe "Other site" \[ref=e\d+\] \(a frame from other\.localhost:\d+: its content is not inspected; click inside it at points from a screenshot/)
    const frame = refOf(snap.outline, /iframe "Other site"/)
    await assert.rejects(stack.tool('type', { ref: frame, text: 'abc' }), error => error.code === 'FOCUS_REQUIRED')

    // The frame runs in a process of its own and may handle the input after the command returns.
    const click = await stack.tool('mouse_click_xy', await pointIn('cross', 60, 30))
    assert.equal(click.value.method, 'devtools')
    assert.match(click.text, /sent into the frame from other\.localhost:\d+, which cannot confirm delivery/)
    await until(async () => (await countIn('other.localhost')) !== '0')
    assert.equal(await countIn('other.localhost'), '1', 'the frame gets the click once')

    await stack.tool('mouse_click_xy', await pointIn('cross', 100, 72))
    const typed = await stack.tool('type', { ref: frame, text: 'abc' })
    assert.equal(typed.value.method, 'devtools')
    assert.equal(await codeIn(), 'abc')
    await stack.tool('type', { ref: frame, text: 'xyz' })
    assert.equal(await codeIn(), 'xyz', 'typing replaces the value by default')
    await stack.tool('type', { ref: frame, text: '!', append: true })
    assert.equal(await codeIn(), 'xyz!')
    const pressed = await stack.tool('press_key', { key: 'Backspace' })
    assert.equal(pressed.value.method, 'devtools')
    assert.equal(await codeIn(), 'xyz')

    // The exported test types into the frame like the plugin did, and what was typed stays out of it.
    const stopped = await stack.tool('trace', { action: 'stop', playwright: true })
    const spec = await readFile(stopped.value.playwright.spec, 'utf8')
    const lines = spec.split('\n').map(line => line.trim())
    const note = lines.find(line => line.startsWith('// inside the cross-site frame of other.localhost:'))
    assert.ok(note, spec)
    const env = 'await page.keyboard.type(process.env.E2E_OTHER_SITE ?? \'\')'
    assert.deepEqual(lines.filter(line => /keyboard|cross-site frame/.test(line)), [
      note, 'await page.keyboard.press(\'ControlOrMeta+A\')', env,
      note, 'await page.keyboard.press(\'ControlOrMeta+A\')', env,
      note, env,
      'await page.keyboard.press(\'Backspace\')',
    ], spec)
    assert.equal(lines.filter(line => line.startsWith('await page.mouse.click(')).length, 2)
    assert.equal(/abc|xyz/.test(spec), false, 'what was typed into the frame is not written')
  })

  test('with the frame input patch, swipe and tap deliver real touch events', async (t) => {
    const holder = {}
    const frameInput = async (lease, commands) => {
      const view = holder.stack.client.env.webviews.find(item => item.getAttribute('name') === lease)
      for (const command of commands) await view.cdp.send(command.method, command.params)
      return true
    }
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, confirmActions: 'never' }, {}, { frameInput })
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await page(stack).evaluate(() => { window.__touch = null })
    const swipe = (await stack.tool('swipe', { direction: 'up', distance: 200, startX: 150, startY: 400, steps: 6 })).value
    assert.deepEqual(swipe.from, { x: 150, y: 400 })
    assert.deepEqual(swipe.to, { x: 150, y: 200 })
    const touch = await page(stack).evaluate(() => window.__touch)
    assert.ok(touch, 'the page received touch events')
    assert.equal(touch.phase, 'end', 'the gesture ran start → move → end')
    assert.ok(touch.moves >= 2, 'intermediate touchmove events were delivered')
    // A real finger tap: click with touch:true fires touchstart then touchend on the target.
    await page(stack).evaluate(() => { window.__touch = null })
    const tap = (await stack.tool('click', { selector: '#counter', touch: true })).value
    assert.equal(tap.method, 'touch')
    const tapped = await page(stack).evaluate(() => window.__touch)
    assert.equal(tapped.phase, 'end', 'the tap fired touchstart then touchend')
    assert.equal(tapped.points, 1, 'one finger')
  })

  test('emulating a phone makes the page report touch support', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    assert.equal(await page(stack).evaluate(() => navigator.maxTouchPoints), 0, 'a desktop profile reports no touch points')
    await stack.tool('emulate', { device: 'iphone-15' })
    await stack.tool('snapshot')
    assert.ok(await page(stack).evaluate(() => navigator.maxTouchPoints) >= 1, 'the emulated phone reports touch points')
    assert.equal(await page(stack).evaluate(() => 'ontouchstart' in window), true, 'ontouchstart is present for feature detection')
  })

  test('with the frame input patch, profile samples the busy page and names the hot function', async (t) => {
    const holder = {}
    const frameProfile = async (lease, commands) => {
      const view = holder.stack.client.env.webviews.find(item => item.getAttribute('name') === lease)
      const results = []
      for (const command of commands) results.push(await view.cdp.send(command.method, command.params))
      return results
    }
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0 }, {}, { frameProfile })
    await stack.tool('navigate', { url: `${origin}/busy` })
    const value = (await stack.tool('profile', { durationMs: 1200, top: 10 })).value
    assert.ok(value.sampleCount > 0, `expected CPU samples, got ${value.sampleCount}`)
    const names = value.topFunctions.map(fn => fn.functionName)
    assert.ok(names.includes('dbbHeavyWork'), `expected dbbHeavyWork among [${names.join(', ')}]`)
    assert.ok(value.topFunctions[0].selfMs > 0, 'the hottest function has self time')
    assert.ok(value.metrics && typeof value.metrics.scriptMs === 'number', 'engine metrics are returned')
  })

  test('with the emulation patch, the page sees the theme, time zone, language, pixel ratio, network and position the agent sets', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0 }, {}, { frameEmulate: patchedDsh(holder).frameEmulate })
    await stack.tool('navigate', { url: `${origin}/env` })
    const read = async () => await page(stack).evaluate(async () => ({
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      print: matchMedia('print').matches,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      language: navigator.language,
      header: (await (await fetch('/api/lang', { cache: 'no-store' })).json()).language,
      ratio: devicePixelRatio,
      background: getComputedStyle(document.body).backgroundColor,
      permission: (await navigator.permissions.query({ name: 'geolocation' })).state,
    }))
    const before = await read()
    assert.notEqual(before.zone, 'Asia/Tokyo')
    // The opposite of the system theme, which headless Chrome follows.
    const scheme = before.dark ? 'light' : 'dark'

    const set = await stack.tool('emulate', { colorScheme: scheme, reducedMotion: 'reduce', timezone: 'Asia/Tokyo', locale: 'de-DE', deviceScaleFactor: 2, cpuThrottling: 2, geolocation: { latitude: 35.68, longitude: 139.76, accuracy: 25 } })
    assert.match(shown(set), new RegExp(`Page environment: ${scheme} color scheme, prefers-reduced-motion: reduce, time zone Asia/Tokyo, locale de-DE, location 35\\.68, 139\\.76 \\(±25 m\\), pixel ratio 2, CPU 2× slower\\.`))
    assert.deepEqual(await read(), { dark: !before.dark, reduced: true, print: false, zone: 'Asia/Tokyo', locale: 'de-DE', language: 'de-DE', header: 'de-DE,de;q=0.9', ratio: 2, background: before.dark ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)', permission: 'granted' })
    const position = () => page(stack).evaluate(() => new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(found => resolve({ latitude: found.coords.latitude, longitude: found.coords.longitude, accuracy: found.coords.accuracy, real: found instanceof GeolocationPosition && found.coords instanceof GeolocationCoordinates, json: JSON.parse(JSON.stringify(found)).coords.latitude }), error => reject(new Error(error.message)))
    }))
    assert.deepEqual(await position(), { latitude: 35.68, longitude: 139.76, accuracy: 25, real: true, json: 35.68 })

    await stack.tool('reload')
    const reloaded = await read()
    assert.equal(reloaded.zone, 'Asia/Tokyo', 'the environment outlives the page')
    assert.equal(reloaded.dark, !before.dark)
    assert.equal((await position()).latitude, 35.68, 'the new document reports the position too')

    await stack.tool('emulate', { media: 'print', clear: ['colorScheme'] })
    const printed = await read()
    assert.equal(printed.print, true)
    assert.equal(printed.dark, before.dark, 'the system theme again')

    await stack.tool('emulate', { network: 'offline' })
    assert.equal(await page(stack).evaluate(() => fetch(`/api/data?offline=${Date.now()}`, { cache: 'no-store' }).then(() => 'online', () => 'offline')), 'offline')
    await stack.tool('emulate', { network: 'custom', latencyMs: 700 })
    const timed = () => page(stack).evaluate(async () => {
      const started = performance.now()
      await fetch(`/api/data?t=${Math.random()}`, { cache: 'no-store' })
      return performance.now() - started
    })
    const slow = await timed()
    assert.ok(slow >= 600, `the latency applies (${Math.round(slow)} ms)`)
    await stack.tool('emulate', { network: 'none' })
    const fast = await timed()
    assert.ok(fast < 400, `throttling ends (${Math.round(fast)} ms)`)

    const reset = await stack.tool('emulate', { reset: true })
    assert.doesNotMatch(shown(reset), /Page environment/)
    assert.deepEqual(await read(), before, 'reset gives the page its own environment back')
  })

  test('with the patch, a phone is a touch device from its first script, and taps land under the panel scale', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, confirmActions: 'never' }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/mobile` })
    presentLatest(stack)
    const first = () => page(stack).evaluate(() => ({ ...window.__first, scrollbar: innerWidth - document.documentElement.clientWidth }))
    const desktop = await first()
    assert.equal(desktop.coarse, false)
    assert.equal(desktop.touchPoints, 0)
    // Linux headless Chrome can have no pointing device. Compare with an untouched
    // page in this browser; the emulated device below must always disable hover.
    const reference = await browser.newPage()
    try {
      assert.equal(desktop.hover, await reference.evaluate(() => matchMedia('(hover: hover)').matches))
    } finally {
      await reference.close()
    }

    const set = await stack.tool('emulate', { device: 'iphone-15' })
    assert.match(shown(set), /as a touch device \(mobile viewport, coarse pointer, no hover, touch events\)/)
    assert.equal(set.value.reloaded, true, 'the phone user agent reloads the page')
    assert.deepEqual(await first(), { coarse: true, hover: false, touchPoints: 5, width: 393, screen: 393, scrollbar: 0 }, 'the first script already sees a phone')

    // The panel is 1280x800, so the phone is drawn at (800 - 24) / 852. The 40 px button is missed
    // when DevTools points stay in CSS pixels, and also when the browser ignores the scale.
    const tab = stack.client.api.manager.session('s1').activeTab()
    assert.ok(Math.abs(tab.devtoolsScale() - 776 / 852) < 0.001, `scale ${tab.devtoolsScale()}`)
    const tap = await stack.tool('click', { selector: '#tap', touch: true })
    assert.equal(tap.value.method, 'touch')
    await until(async () => await page(stack).evaluate(() => document.getElementById('out').textContent) === 'touched')

    await stack.tool('emulate', { reset: true })
    await stack.tool('reload')
    assert.deepEqual(await first(), desktop, 'reset gives the page the desktop back')
  })

  test('with the early patch, mocks answer the requests a page makes while it loads', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0 }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/early` })
    const read = () => page(stack).evaluate(() => [document.getElementById('fetch').textContent, document.getElementById('xhr').textContent])
    const settled = () => until(async () => (await read()).every(text => text !== 'waiting'))
    await settled()
    assert.deepEqual(await read(), ['fetch server', 'xhr server'])

    const added = await stack.tool('mock', { action: 'add', url: '/api/early', body: '{"source":"mock"}' })
    assert.equal(added.value.fromFirstRequest, true)
    assert.match(shown(added), /also answers the requests a page makes while it loads/)
    await stack.tool('reload')
    await settled()
    assert.deepEqual(await read(), ['fetch mock', 'xhr mock'], 'requests made while the page parses wait for the rules')
    assert.match(shown(await stack.tool('mock', { action: 'list' })), /answered 2/)
    const requests = await stack.tool('network_requests', { filter: '/api/early' })
    assert.match(shown(requests), /GET 200 fetch .*\/api\/early \[mock m1\]/)

    await stack.tool('mock', { action: 'clear' })
    await stack.tool('reload')
    await settled()
    assert.deepEqual(await read(), ['fetch server', 'xhr server'], 'without rules nothing waits')
  })

  test('without the early patch, requests a page makes while it loads go out before the rules', async (t) => {
    const stack = await chromeStack(t, { cursorAnimationMs: 0 })
    await stack.tool('navigate', { url: `${origin}/early` })
    const read = () => page(stack).evaluate(() => [document.getElementById('fetch').textContent, document.getElementById('xhr').textContent])
    const added = await stack.tool('mock', { action: 'add', url: '/api/early', body: '{"source":"mock"}' })
    assert.equal(added.value.fromFirstRequest, false)
    assert.match(shown(added), /requests made while a page loads still go out \(the DSH patch changes that\)/)
    await stack.tool('reload')
    await until(async () => (await read()).every(text => text !== 'waiting'))
    assert.deepEqual(await read(), ['fetch server', 'xhr server'])
  })

  test('with the early patch, the emulated position answers a page that asks while it loads', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0 }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/geo-early` })
    const read = () => page(stack).evaluate(() => document.getElementById('out').textContent)
    await until(async () => await read() !== 'waiting')
    assert.match(await read(), /^error \d$/, 'headless Chrome has no position to give')

    await stack.tool('emulate', { geolocation: { latitude: 52.52, longitude: 13.4 } })
    await stack.tool('reload')
    await until(async () => await read() !== 'waiting')
    assert.equal(await read(), 'at 52.52,13.4')

    await stack.tool('emulate', { clear: ['geolocation'] })
    await stack.tool('reload')
    await until(async () => await read() !== 'waiting')
    assert.match(await read(), /^error \d$/)
  })

  test('with the patch of 1.7, drag-and-drop is real input: an HTML5 drag drops the data the page put on it, and a plain drag moves the mouse', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0 }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/dnd` })
    const read = id => page(stack).evaluate(name => document.getElementById(name).textContent, id)
    const html5 = await stack.tool('drag', { startSelector: '#card', endSelector: '#column' })
    assert.equal(html5.value.method, 'html5')
    await until(async () => await read('log') !== 'none')
    assert.equal(await read('log'), 'trusted card-a', 'the browser carried the drag: trusted events with the page\'s own data')
    assert.equal(await page(stack).evaluate(() => document.getElementById('log').dataset.ended), 'move', 'the source hears how the drop went')
    const center = await page(stack).evaluate(() => { const box = document.getElementById('handle').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 } })
    const mouseDrag = await stack.tool('drag', { startSelector: '#handle', endX: Math.round(center.x + 80), endY: Math.round(center.y + 30) })
    assert.equal(mouseDrag.value.method, 'mouse')
    await until(async () => await read('moved') !== 'still')
    assert.match(await read('moved'), /^moved (79|80|81),(29|30|31)$/)
  })

  test('without the patch of 1.7, an HTML5 drag is acted out in the page, without the data a real drag carries', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0 }, {}, patchedDsh(holder, { level: 1 }))
    await stack.tool('navigate', { url: `${origin}/dnd` })
    const dragged = await stack.tool('drag', { startSelector: '#card', endSelector: '#column' })
    assert.equal(dragged.value.method, 'html5')
    await until(async () => await page(stack).evaluate(() => document.getElementById('log').textContent) !== 'none')
    assert.equal(await page(stack).evaluate(() => document.getElementById('log').textContent), 'synthetic (no data)')
  })

  test('with the patch of 1.7, an emulated phone tells its platform and model in Client Hints, to scripts and to the server', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, confirmActions: 'never' }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/hints` })
    const read = () => page(stack).evaluate(async () => {
      const data = navigator.userAgentData
      const high = await data.getHighEntropyValues(['model', 'platformVersion'])
      const server = await (await fetch('/api/hints', { cache: 'no-store' })).json()
      return { platform: data.platform, mobile: data.mobile, model: high.model, version: high.platformVersion, navigator: navigator.platform, agent: navigator.userAgent, server }
    })
    const desktop = await read()
    assert.equal(desktop.mobile, false)
    await stack.tool('emulate', { device: 'pixel-8' })
    const phone = await read()
    assert.deepEqual({ platform: phone.platform, mobile: phone.mobile, model: phone.model, version: phone.version, navigator: phone.navigator }, { platform: 'Android', mobile: true, model: 'Pixel 8', version: '14.0.0', navigator: 'Linux armv81' })
    assert.match(phone.agent, /\(Linux; Android 14; Pixel 8\)/)
    assert.deepEqual(phone.server, { agent: phone.agent, mobile: '?1', platform: '"Android"' })
    await stack.tool('emulate', { reset: true })
    await stack.tool('reload')
    assert.deepEqual(await read(), desktop, 'reset gives the page its own hints back')
  })

  test('with the patch of 1.7, a closed shadow root is open to snapshots and refs, as in DevTools', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0 }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/closed-shadow` })
    const outline = shown(await stack.tool('snapshot'))
    await stack.tool('click', { ref: refOf(outline, /button "Closed action"/) })
    await until(async () => await page(stack).evaluate(() => document.getElementById('out').textContent) === 'clicked inside')

    const older = await chromeStack(t, { cursorAnimationMs: 0 })
    await older.tool('navigate', { url: `${origin}/closed-shadow` })
    assert.doesNotMatch(shown(await older.tool('snapshot')), /Closed action/, 'without the patch the root stays closed')
  })

  test('with the patch of 1.7 and network capture on, a WebSocket a page opens while it loads is logged and mocked from its first message', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, networkCapture: 'bodies' }, {}, patchedDsh(holder))
    const connectionsBefore = socketServer.connections
    await stack.tool('navigate', { url: `${origin}/socket-early` })
    const log = () => page(stack).evaluate(() => [...document.querySelectorAll('#log li')].map(item => item.textContent))
    await until(async () => (await log()).includes('got hello from server'))
    assert.equal(await page(stack).evaluate(() => document.getElementById('state').textContent), 'open:true')
    const listed = shown(await stack.tool('websocket', { action: 'list' }))
    assert.match(listed, /w1 ws:\/\/127\.0\.0\.1:\d+\/ws — open, 0 sent, 1 received/)
    assert.match(listed, /↓ received \+\d+ms: hello from server/)
    assert.equal(socketServer.connections, connectionsBefore + 1)

    const added = await stack.tool('mock', { action: 'add', url: '*/ws', websocket: { greeting: ['{"type":"welcome"}'] } })
    assert.equal(added.value.fromFirstRequest, true)
    assert.match(shown(added), /also answers the sockets a page opens while it loads/)
    await stack.tool('reload')
    await until(async () => (await log()).includes('got {"type":"welcome"}'))
    assert.equal(socketServer.connections, connectionsBefore + 1, 'the socket of the new page never reached the server')
  })

  test('with the patch of 1.7, a popup that answers its opener in its first script reaches the page that opened it', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, {}, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/popup-app` })
    presentLatest(stack)
    const appPage = stack.client.env.webviews[0].page
    const lines = async () => (await appPage.evaluate(() => document.getElementById('log').textContent)).split('\n').filter(Boolean)
    await stack.tool('click', { tabId: 't1', selector: '#instant' })
    await until(async () => (await lines()).includes('closed'))
    assert.deepEqual(await lines(), ['handle', `auth {"code":"instant","hello":"first script","origin":"${origin}","fromPopup":true}`, 'closed'])
  })

  test('with the patch of 1.7, profile coverage names the JavaScript a page never ran', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0 }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/coverage` })
    const started = await stack.tool('profile', { coverage: 'start', reload: true })
    assert.match(shown(started), /JavaScript coverage is counting in .* since its reload/)
    await stack.tool('click', { selector: '#go' })
    await until(async () => (await page(stack).evaluate(() => document.getElementById('out').textContent)).startsWith('clicked'))
    const stopped = await stack.tool('profile', { coverage: 'stop' })
    const file = stopped.value.files.find(item => item.url === `${origin}/coverage.js`)
    assert.ok(file, shown(stopped))
    assert.deepEqual(file.neverRan.map(fn => fn.name), ['dbbNeverCalled'])
    assert.ok(file.unusedBytes >= file.neverRan[0].bytes && file.usedBytes > 0, JSON.stringify(file))
    assert.match(shown(stopped), /never ran: dbbNeverCalled \(\d/)
    await assert.rejects(stack.tool('profile', { coverage: 'stop' }), /no coverage run/)
  })

  test('with the cookie channel, browser_storage and a saved sign-in reach the HttpOnly cookie a server session lives in', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-jar-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, httpOnlyCookies: true }, { workingDirectory: { ensure: async () => project } }, patchedDsh(holder))
    const who = async () => (await page(stack).evaluate(() => document.getElementById('who').textContent))
    await stack.tool('navigate', { url: `${origin}/jar-app?login` })
    presentLatest(stack)
    assert.equal(await page(stack).evaluate(() => document.cookie), 'theme=dark', 'the page itself cannot read the HttpOnly cookie')

    const listed = await stack.tool('storage', { action: 'list' })
    assert.match(shown(listed), /cookies from the cookie jar, HttpOnly ones included/)
    assert.match(shown(listed), /auth \(12 chars; HttpOnly, SameSite=Lax, 127\.0\.0\.1\/, session\)/)
    assert.match(shown(listed), /theme \(4 chars; 127\.0\.0\.1\/, until \d{4}-\d\d-\d\dT/)
    assert.doesNotMatch(listed.text, /s3cret/, 'a list never shows values')
    const read = await stack.tool('storage', { action: 'get', area: 'cookies', name: 'auth' })
    assert.match(shown(read), /auth = s3cret-token \[HttpOnly, SameSite=Lax, 127\.0\.0\.1\/, session\]/)

    const set = await stack.tool('storage', { action: 'set', area: 'cookies', name: 'flag', value: 'on', cookie: { httpOnly: true, sameSite: 'strict' } })
    assert.equal(set.value.ok, true, shown(set))
    assert.equal(await page(stack).evaluate(() => document.cookie), 'theme=dark', 'the new cookie is HttpOnly')
    assert.match(shown(await stack.tool('storage', { action: 'get', area: 'cookies', name: 'flag' })), /flag = on \[HttpOnly, SameSite=Strict, 127\.0\.0\.1\/, session\]/)
    const removed = await stack.tool('storage', { action: 'delete', area: 'cookies', name: 'flag' })
    assert.equal(removed.value.ok, true, shown(removed))

    const saved = await stack.tool('session', { action: 'save_state', name: 'jar' })
    assert.match(stack.host.approvals.at(-1), /^save the sign-in of 2 cookie\(s\) of 127\.0\.0\.1 \(1 HttpOnly\) into the project file \.dsh\/browser\/state\/jar\.json/)
    assert.match(shown(saved), /The cookies come from the cookie jar with their domain, path, expiry and flags, HttpOnly ones included\./)
    assert.doesNotMatch(saved.text, /s3cret/, 'the model never sees the values')
    const file = JSON.parse(await readFile(join(project, '.dsh', 'browser', 'state', 'jar.json'), 'utf8'))
    assert.deepEqual(file.cookies.find(cookie => cookie.name === 'auth'), { name: 'auth', value: 's3cret-token', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' })
    const theme = file.cookies.find(cookie => cookie.name === 'theme')
    assert.ok(theme.expires > Date.now() / 1000 + 3000 && theme.httpOnly === false, JSON.stringify(theme))

    await stack.tool('session', { action: 'reset' })
    await stack.tool('navigate', { url: `${origin}/jar-app` })
    presentLatest(stack)
    assert.equal(await who(), 'signed out', 'a fresh jar has no sign-in')
    const loaded = await stack.tool('session', { action: 'load_state', name: 'jar' })
    assert.match(shown(loaded), /Put 2 cookie\(s\) straight into the cookie jar, HttpOnly ones included\./)
    assert.match(shown(loaded), /- t1 http:\/\/127\.0\.0\.1:\d+: 2 cookie\(s\)/)
    await until(async () => (await who().catch(() => '')) === 'signed in')
  })

  test('with the network channel, browser_network_requests sees every request of the tab and of its frame of another site, with headers and bodies of any type, secrets masked', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, fullNetwork: true, networkCapture: 'bodies' }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/net-app` })
    presentLatest(stack)
    await page(stack).evaluate(() => { document.getElementById('pass').value = 'Sesame-42' })
    await stack.tool('click', { selector: '#go' })
    await until(async () => await page(stack).evaluate(() => document.getElementById('out').textContent) === 'done Ann')
    await until(async () => / \(in a frame of another site\)\n/.test(shown(await stack.tool('network_requests', { filter: 'frame-data' }))))
    const text = shown(await stack.tool('network_requests', { includeHeaders: true, includeBodies: true }))
    const blocks = text.split(/\n(?=#\d+ )/)
    const entry = (pattern) => {
      const found = blocks.find(block => pattern.test(block.split('\n')[0]))
      assert.ok(found, `${pattern} is in the log:\n${text}`)
      return found
    }
    entry(/^#\d+ GET 200 document \d+ms \d+B http:\/\/127\.0\.0\.1:\d+\/net-app$/)
    const script = entry(/^#\d+ GET 200 script \d+ms \d+B http:\/\/127\.0\.0\.1:\d+\/net-app\.js$/)
    const frame = entry(/^#\d+ GET 200 document \d+ms \d+B http:\/\/other\.localhost:\d+\/net-frame \(in a frame of another site\)$/)
    entry(/^#\d+ GET 200 fetch \d+ms \d+B http:\/\/other\.localhost:\d+\/frame-data\.json \(in a frame of another site\)$/)
    const login = entry(/^#\d+ POST 200 fetch \d+ms \d+B http:\/\/127\.0\.0\.1:\d+\/api\/net-login$/)
    assert.match(login, /\n {6}authorization: ••••\n/)
    assert.match(login, /\n {6}set-cookie: ••••\n/)
    assert.match(login, /\n {4}request: \{"user":"ann","p":"••••"\}\n/, 'what was typed into the password field never shows')
    assert.match(login, /\n {4}body: \{"name":"Ann","token":"••••","length":30\}/)
    entry(/^#\d+ GET (?:200 )?fetch \d+ms http:\/\/other\.localhost:\d+\/api\/data — net::ERR_FAILED, CORS MissingAllowOriginHeader$/)
    assert.match(entry(/^#\d+ GET 404 fetch \d+ms \d+B http:\/\/127\.0\.0\.1:\d+\/api\/missing$/), /\n {6}cookie: ••••\n/)
    for (const secret of ['s3cret-bearer', 'Sesame-42', 'tok-123', 'srv-77']) assert.ok(!text.includes(secret), `${secret} never shows`)

    const id = block => Number(block.match(/^#(\d+) /)[1])
    const source = shown(await stack.tool('network_requests', { id: id(script) }))
    assert.match(source, /^<page-content [^\n]+\n#\d+ GET http:\/\/127\.0\.0\.1:\d+\/net-app\.js\n200 OK · script · text\/javascript · /)
    assert.match(source, /\nresponse body \(characters 0–\d+ of \d+\):\n[^]*window\.dbbNetMarker = 'net-app-script'/, 'a script body comes in full')
    const framed = shown(await stack.tool('network_requests', { id: id(frame) }))
    assert.match(framed, /\nin a frame of another site\n/)
    assert.match(framed, /\nresponse body \(characters 0–\d+ of \d+\):\n[^]*fetch\('\/frame-data\.json'\)/, 'the frame of another site gives the body of its document')
  })

  test('with the fetch channel, browser_mock with types answers or blocks page loads, frames, scripts, styles and images in the browser', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, fullMocks: true, fullNetwork: true }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/mock-app` })
    presentLatest(stack)
    const read = () => page(stack).evaluate(() => [
      document.getElementById('out').textContent,
      getComputedStyle(document.getElementById('out')).color,
      document.getElementById('logo').dataset.state ?? 'waiting',
      document.getElementById('banner').dataset.state ?? 'waiting',
    ])
    const settled = () => until(async () => !(await read()).includes('waiting'))
    await settled()
    assert.deepEqual(await read(), ['server script', 'rgb(0, 0, 255)', 'failed', 'loaded 1'])

    const script = await stack.tool('mock', { action: 'add', url: '/mock-app.js', types: ['script'], body: "document.getElementById('out').textContent = 'mocked script'" })
    assert.match(shown(script), /Added mock m1 on .*: any method \/mock-app\.js \(script\) → 200 text\/javascript;charset=UTF-8 \(\d+ bytes\)\. The browser itself answers these requests/)
    assert.match(stack.host.approvals.at(-1), /^replace the page's script requests on 127\.0\.0\.1:\d+: any method \/mock-app\.js \(script\) → 200/)
    await stack.tool('mock', { action: 'add', url: '/mock-app.css', types: ['stylesheet'], body: '#out { color: rgb(255, 0, 0) }' })
    await stack.tool('mock', { action: 'add', url: '/mock-logo.png', types: ['image'], body: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', base64: true })
    await stack.tool('mock', { action: 'add', url: '/mock-banner.png', types: ['image'], block: true })
    await stack.tool('reload')
    await settled()
    assert.deepEqual(await read(), ['mocked script', 'rgb(255, 0, 0)', 'loaded 1', 'failed'], 'the browser answered the script, the stylesheet and the missing image, and blocked the banner')

    await stack.tool('mock', { action: 'add', url: '/mock-down', types: ['document'], status: 503, body: '<!doctype html><title>Down</title><h1 id="down">Down for maintenance</h1>' })
    await stack.tool('navigate', { url: `${origin}/mock-down` })
    await until(async () => await page(stack).evaluate(() => document.getElementById('down')?.textContent ?? '') === 'Down for maintenance')

    await stack.tool('mock', { action: 'add', url: '/net-frame', types: ['document'], body: '<!doctype html><title>Pay</title><p id="state">mocked frame</p>' })
    await stack.tool('navigate', { url: `${origin}/net-app` })
    const frame = () => page(stack).frames().find(item => item.url().includes('other.localhost') && item.url().endsWith('/net-frame'))
    await until(async () => frame() && await frame().evaluate(() => document.getElementById('state')?.textContent ?? '') === 'mocked frame')

    const listed = shown(await stack.tool('mock', { action: 'list' }))
    for (const [id, hits] of [['m1', 1], ['m2', 1], ['m3', 1], ['m4', 1], ['m5', 1], ['m6', 1]]) assert.match(listed, new RegExp(`^${id}: .* — answered ${hits}$`, 'm'), listed)
    const log = shown(await stack.tool('network_requests', { filter: 'mock-' }))
    assert.match(log, /GET 200 script .*\/mock-app\.js \[mock m1\]/)
    assert.match(log, /GET 503 document .*\/mock-down \[mock m5\]/)
    assert.match(log, /\/mock-banner\.png \[mock m4\]/)

    await stack.tool('mock', { action: 'clear' })
    await stack.tool('navigate', { url: `${origin}/mock-app` })
    await settled()
    assert.deepEqual(await read(), ['server script', 'rgb(0, 0, 255)', 'failed', 'loaded 1'], 'without rules every request goes to the server again')
  })

  test('with the frames channel, a snapshot shows the payment form in a frame of another site, masked, and its refs type and click inside it', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, crossSiteFrames: true }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/pay-app` })
    presentLatest(stack)
    const frame = () => page(stack).frames().find(item => item.url().endsWith('/pay-frame'))
    await until(async () => frame() && await frame().evaluate(() => document.readyState === 'complete'))
    const snapshot = async () => (await stack.tool('snapshot')).value.outline
    const outline = await snapshot()
    assert.match(outline, /- iframe "Secure payment" \[ref=e\d+\] \(a frame from other\.localhost:\d+\):\n {2}- \/url: http:\/\/other\.localhost:\d+\/pay-frame\n {2}- heading "Card details" \[ref=f1e1\] \[level=2\]/)
    assert.match(outline, /- paragraph: Card •••• is on file/)
    assert.doesNotMatch(outline, /4111/, 'a card number in the frame is masked before it leaves the frame')

    // input aimed into a frame of another site reaches it only once the frame has drawn
    await frame().evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const receipt = refOf(outline, /textbox "Name on receipt"/)
    const typed = await stack.tool('type', { ref: receipt, text: 'Ann Smith' })
    assert.match(stack.host.approvals.at(-1), /^enter text into textbox "Name on receipt" inside a frame from other\.localhost:\d+ \(it may be a login or payment form\)/)
    assert.deepEqual([typed.value.method, typed.value.verified], ['devtools', true])
    assert.equal(await frame().evaluate(() => document.getElementById('receipt').value), 'Ann Smith')

    const card = await stack.tool('type', { ref: refOf(outline, /textbox "Card number"/), text: '4242424242424242' })
    assert.match(stack.host.approvals.at(-1), /^enter payment card data into textbox "Card number"/)
    assert.equal(card.value.verified, true, 'checked by its length inside the frame')
    assert.equal(await frame().evaluate(() => document.getElementById('card').value), '4242424242424242')
    const filled = await snapshot()
    assert.match(filled, /textbox "Name on receipt" \[ref=f1e\d+\]: Ann Smith/)
    assert.match(filled, /textbox "Card number" \[ref=f1e\d+\] \[focused\]: •{12}\n/)
    assert.doesNotMatch(filled, /4242/, 'what was typed into the card field stays in the frame')

    await stack.tool('click', { ref: refOf(filled, /checkbox "Save card"/) })
    await until(async () => await frame().evaluate(() => document.getElementById('save').checked))
    const asked = stack.host.approvals.length
    await stack.tool('click', { ref: refOf(filled, /button "Pay now"/) })
    assert.match(stack.host.approvals.at(-1), /^a possibly irreversible action: click button "Pay now"/)
    assert.equal(stack.host.approvals.length, asked + 1)
    await until(async () => await page(stack).evaluate(() => document.getElementById('paid').textContent) !== 'unpaid')
    assert.equal(await page(stack).evaluate(() => document.getElementById('paid').textContent), 'paid 16 true Ann Smith')
    await assert.rejects(stack.tool('select_option', { ref: refOf(filled, /checkbox "Save card"/), values: ['x'] }), /FRAME_REF/)
  })

  test('with memoryProfiling, browser_profile memory finds a leak: what grows after garbage collection and the function that allocated it', async (t) => {
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, memoryProfiling: true }, {}, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/leak-app` })
    presentLatest(stack)
    const started = await stack.tool('profile', { memory: 'start' })
    assert.equal(started.value.memory, 'started')
    assert.ok(started.value.before.heapBytes > 0 && started.value.before.nodes > 0, 'the counts of the page before the action')
    for (let round = 0; round < 3; round += 1) await stack.tool('click', { selector: '#add' })
    assert.equal(await page(stack).evaluate(() => document.getElementById('count').textContent), '600')

    const stopped = await stack.tool('profile', { memory: 'stop', top: 5 })
    const { before, after, topFunctions } = stopped.value
    assert.ok(after.heapBytes - before.heapBytes > 2 * 1048576, `the kept rows stay in the heap (${before.heapBytes} → ${after.heapBytes})`)
    assert.ok(after.nodes - before.nodes >= 1200, `600 rows with their text stay as DOM nodes outside the page (${before.nodes} → ${after.nodes})`)
    assert.equal(topFunctions[0].functionName, 'dbbMakeRow', JSON.stringify(topFunctions))
    assert.match(topFunctions[0].url, /\/leak-app$/)
    assert.match(topFunctions[0].via, /^dbbAddRows — http:\/\/127\.0\.0\.1:\d+\/leak-app:\d+/)
    const text = shown(stopped)
    assert.match(text, /JS heap [\d.]+ MB → [\d.]+ MB \(\+[\d.]+ MB\)/)
    assert.match(text, /trust="untrusted">\n {2}[\d.]+ (?:MB|KB) \([\d.]+%\) dbbMakeRow — http:\/\/127\.0\.0\.1:\d+\/leak-app:\d+\n {4}called from dbbAddRows/)
    await assert.rejects(stack.tool('profile', { memory: 'stop' }), /no memory run/)
  })

  test('emulated permissions answer notifications, the camera and microphone with a synthetic stream, and the clipboard, without the patch', async (t) => {
    const stack = await chromeStack(t, { cursorAnimationMs: 0 })
    await stack.tool('navigate', { url: `${origin}/perms` })
    presentLatest(stack)
    const read = () => page(stack).evaluate(() => document.getElementById('out').textContent)
    const press = async (id, expected) => {
      await stack.tool('click', { selector: `#${id}` })
      await until(async () => await read() !== 'idle')
      const text = await read()
      await page(stack).evaluate(() => { document.getElementById('out').textContent = 'idle' })
      if (expected !== undefined) assert.equal(text, expected)
      return text
    }
    const consoleText = async () => (await stack.tool('console_messages', {})).text

    const set = await stack.tool('emulate', { permissions: { notifications: 'granted', camera: 'granted', microphone: 'granted' }, clipboard: 'hello from agent' })
    assert.match(set.text, /notifications allowed, camera allowed, microphone allowed, the emulated clipboard holds 16 characters/)
    assert.equal(set.value.environment.clipboard, '‹16 characters›')
    assert.equal(await page(stack).evaluate(async () => (await navigator.permissions.query({ name: 'camera' })).state), 'granted')

    await press('notify', 'notify:granted:granted')
    await until(async () => (await consoleText()).includes('the page showed a notification'))
    assert.match(await consoleText(), /\[browser\] the page showed a notification: \\?"Order shipped\\?" — \\?"Track it here\\?"/)

    await press('camera', 'camera:audio=DSH synthetic microphone,video=DSH synthetic camera')
    await until(async () => await page(stack).evaluate(() => document.getElementById('video').videoWidth === 320))
    assert.deepEqual(await page(stack).evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter(item => item.kind !== 'audiooutput').map(item => `${item.kind}:${item.label}`)), ['videoinput:DSH synthetic camera', 'audioinput:DSH synthetic microphone'])

    await press('read', 'read:hello from agent')
    await press('copy', 'copied')
    await until(async () => (await consoleText()).includes('to the clipboard'))
    assert.match(await consoleText(), /the page wrote 10 character\(s\) to the clipboard: \\?"coupon-123\\?"/)
    await stack.tool('reload')
    await press('read', 'read:coupon-123')
    await stack.tool('press_key', { selector: '#paste', key: 'Control+v' })
    await until(async () => await page(stack).evaluate(() => document.getElementById('paste').value) !== '')
    assert.equal(await page(stack).evaluate(() => document.getElementById('paste').value), 'coupon-123', 'a paste gives the emulated clipboard, not the real one')

    await stack.tool('emulate', { permissions: { camera: 'denied', clipboard: 'prompt' } })
    await press('camera', 'camera:NotAllowedError')
    await press('read', 'read:NotAllowedError')
    await until(async () => (await consoleText()).includes('the emulated answer was dismissed'))
    assert.match(await consoleText(), /the page asked for the camera, and the emulated answer was denied/)

    const cleared = await stack.tool('emulate', { permissions: { notifications: 'none', camera: 'none', microphone: 'none', clipboard: 'none' }, clear: ['clipboard'] })
    assert.equal(cleared.value.environment.permissions, undefined)
    assert.equal(await page(stack).evaluate(() => Notification.name === 'Notification' && Notification.permission !== 'granted'), true, 'the browser answers again')
    await press('camera')
    assert.doesNotMatch(await read(), /DSH synthetic/)
  })

  test('WebSocket traffic is logged with secrets masked, the agent pushes and closes, a mock answers in place of the server, and request bodies hide the password', async (t) => {
    const stack = await chromeStack(t, { cursorAnimationMs: 0, networkCapture: 'bodies' })
    await stack.tool('navigate', { url: `${origin}/sockets` })
    presentLatest(stack)
    const state = () => page(stack).evaluate(() => document.getElementById('state').textContent)
    const log = () => page(stack).evaluate(() => [...document.querySelectorAll('#log li')].map(item => item.textContent))
    const logged = async text => until(async () => (await log()).includes(text))
    const connectionsBefore = socketServer.connections

    await stack.tool('click', { selector: '#connect' })
    await until(async () => await state() === 'open:chat.v1:true')
    await logged('got hello from server')
    await stack.tool('click', { selector: '#say' })
    await logged('got echo:{"type":"say","text":"hi","token":"abc123"}')
    assert.equal(socketServer.connections, connectionsBefore + 1)

    const listed = await stack.tool('websocket', { action: 'list', limit: 5 })
    const port = new URL(origin).port
    assert.match(shown(listed), new RegExp(`w1 ws://127\\.0\\.0\\.1:${port}/ws — open, 1 sent, 2 received, [\\d.]+ s, protocol chat\\.v1`))
    assert.match(shown(listed), /↓ received \+\d+ms: hello from server/)
    assert.match(shown(listed), /↑ sent \+\d+ms: \{"type":"say","text":"hi","token":"••••"\}/)
    assert.match(shown(listed), /↓ received \+\d+ms: echo:\{"type":"say","text":"hi","token":"••••"\}/)
    assert.doesNotMatch(shown(listed), /abc123/)

    const approvalsBefore = stack.host.approvals.length
    const pushed = await stack.tool('websocket', { action: 'send', data: '{"type":"notice","text":"from the agent"}' })
    assert.match(shown(pushed), /Gave the page the message on socket w1/)
    await logged('got {"type":"notice","text":"from the agent"}')
    assert.equal(stack.host.approvals.length, approvalsBefore + 1, 'a push on a socket the server answers asks first')
    assert.match(stack.host.approvals.at(-1), /send the page a WebSocket message as if its server did/)
    assert.match(shown(await stack.tool('websocket', { action: 'messages', socket: 'w1' })), /↓ received \+\d+ms \(from the agent\): \{"type":"notice","text":"from the agent"\}/)

    await stack.tool('mock', { action: 'add', url: '*/ws', websocket: { greeting: ['{"type":"welcome"}'], replies: [{ match: '"say"', send: ['{"type":"ack"}'], delayMs: 20 }] } })
    await stack.tool('click', { selector: '#connect' })
    await until(async () => await state() === 'open:chat.v1:true')
    await logged('got {"type":"welcome"}')
    await stack.tool('click', { selector: '#say' })
    await logged('got {"type":"ack"}')
    assert.equal(socketServer.connections, connectionsBefore + 1, 'the mocked socket never reached the server')
    const quiet = stack.host.approvals.length
    await stack.tool('websocket', { action: 'send', socket: 'w2', data: 'server says hi' })
    await logged('got server says hi')
    assert.equal(stack.host.approvals.length, quiet, 'a push on a mocked socket does not ask again')
    await assert.rejects(stack.tool('websocket', { action: 'close' }), /say which socket: w1 .*, w2 /)
    const closed = await stack.tool('websocket', { action: 'close', socket: 'w2', code: 1006 })
    assert.match(shown(closed), /Closed socket w2\.[\s\S]*w2 ws:\/\/127\.0\.0\.1:\d+\/ws \[mock m1\] — closed 1006 \(not clean\)/)
    await until(async () => await state() === 'closed:1006:false')
    await assert.rejects(stack.tool('websocket', { action: 'close', socket: 'w1', code: 1006 }), /a real socket closes only with code 1000 or 3000–4999/)
    await stack.tool('websocket', { action: 'close', socket: 'w1', code: 4000, reason: 'bye' })

    await stack.tool('mock', { action: 'clear' })
    await stack.tool('mock', { action: 'add', url: '*/ws', websocket: { refuse: true } })
    await stack.tool('click', { selector: '#connect' })
    await until(async () => await state() === 'closed:1006:false')
    assert.ok((await log()).includes('error'))
    const network = await stack.tool('network_requests', { type: 'websocket', includeBodies: true })
    assert.match(shown(network), /GET websocket \d+ms ws:\/\/127\.0\.0\.1:\d+\/ws \[mock m2\] — refused by browser_mock — socket w3: closed 1006 \(not clean\), 0 sent, 0 received/)
    assert.match(shown(network), /GET 101 websocket \d+ms ws:\/\/127\.0\.0\.1:\d+\/ws — socket w1: closed 4000 "bye", 1 sent, 3 received/)
    await stack.tool('mock', { action: 'clear' })

    await stack.tool('type', { selector: '#pass', text: 'S3cret-pass' })
    await stack.tool('click', { selector: '#sign' })
    await logged('login 200')
    const login = await stack.tool('network_requests', { filter: '/api/data', includeBodies: true })
    assert.match(shown(login), /POST 200 fetch [^\n]+\/api\/data\n {4}request: \{"user":"ann","password":"••••","note":"pw is ••••"\}\n {4}body: \{"value":42\}/)
    assert.doesNotMatch(shown(login), /S3cret/)
  })

  test('a trace with a mocked WebSocket becomes a Playwright test that answers the socket the same way', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-trace-socket-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const stack = await chromeStack(t, { cursorAnimationMs: 0 }, { workingDirectory: { ensure: async () => project } })
    await stack.tool('trace', { action: 'start', screenshots: false })
    await stack.tool('navigate', { url: `${origin}/sockets` })
    presentLatest(stack)
    await stack.tool('mock', { action: 'add', url: '*/ws', websocket: { greeting: ['{"type":"welcome"}'], replies: [{ match: '"say"', send: ['{"type":"ack"}'] }] } })
    await stack.tool('click', { selector: '#connect' })
    await stack.tool('wait_for', { text: 'got {"type":"welcome"}' })
    await stack.tool('click', { selector: '#say' })
    await stack.tool('wait_for', { text: 'got {"type":"ack"}' })
    await stack.tool('websocket', { action: 'send', data: 'pushed by the agent' })
    await stack.tool('wait_for', { text: 'got pushed by the agent' })
    await stack.tool('websocket', { action: 'close', code: 4001, reason: 'done' })
    await stack.tool('wait_for', { text: 'closed:4001:true' })
    const stopped = await stack.tool('trace', { action: 'stop', playwright: true })

    const spec = await readFile(stopped.value.playwright.spec, 'utf8')
    assert.ok(spec.startsWith('import { test, expect, type WebSocketRoute } from \'@playwright/test\''), spec)
    const body = spec.split('\n').filter(line => line.startsWith('  ')).map(line => line.slice(2))
    const start = body.indexOf('await page.goto(\'/sockets\')')
    assert.ok(start >= 0, spec)
    assert.deepEqual(body.slice(start), [
      'await page.goto(\'/sockets\')',
      'let socketM1: WebSocketRoute | undefined',
      'await page.routeWebSocket(/^.*\\/ws$/, (ws) => {',
      '  socketM1 = ws',
      '  ws.onMessage((message) => {',
      '    if (typeof message === \'string\' && message.includes(\'"say"\')) { ws.send(\'{"type":"ack"}\') }',
      '  })',
      '  ws.send(\'{"type":"welcome"}\')',
      '})',
      'await page.getByRole(\'button\', { name: \'Connect\' }).click()',
      'await expect(page.getByText(\'got {"type":"welcome"}\').first()).toBeVisible()',
      'await page.getByRole(\'button\', { name: \'Say\' }).click()',
      'await expect(page.getByText(\'got {"type":"ack"}\').first()).toBeVisible()',
      'socketM1?.send(\'pushed by the agent\')',
      'await expect(page.getByText(\'got pushed by the agent\').first()).toBeVisible()',
      'await socketM1?.close({ code: 4001, reason: \'done\' })',
      'await expect(page.getByText(\'closed:4001:true\').first()).toBeVisible()',
    ], spec)
    await playwrightRun(project, stopped.value.folder, stack)
  })

  test('audit finds the layout, accessibility and error problems of a page on a desktop and a phone, and none on a clean page', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-audit-e2e-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, captureDir: 'workspace' }, { workingDirectory: { ensure: async () => project } }, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/` })
    presentLatest(stack)
    const audited = await stack.tool('audit', { urls: ['/audit-bad', '/audit-good'], devices: ['desktop', 'iphone-15'], settleMs: 300, a11yEngine: 'built-in' })
    const cellOf = (row, device) => audited.value.cells.find(cell => cell.row === row && cell.device === device)
    const ids = (row, device) => cellOf(row, device).results.map(result => result.id).sort()
    const found = (row, device, id) => cellOf(row, device).results.find(result => result.id === id)
    const summary = row => JSON.stringify(['desktop', 'iphone-15'].map(device => cellOf(row, device).results), null, 1)

    assert.deepEqual(ids(1, 'desktop'), [], `the clean page on a desktop:\n${summary(1)}`)
    assert.deepEqual(ids(1, 'iphone-15'), [], `the clean page on a phone:\n${summary(1)}`)
    const everywhere = ['aria-hidden-focus', 'broken-images', 'console-errors', 'contrast', 'covered', 'duplicate-ids', 'failed-requests', 'heading-order', 'image-alt', 'lang', 'main', 'names', 'tabindex', 'tap-targets', 'text-cut-off', 'text-spills', 'title', 'zoom-disabled']
    assert.deepEqual(ids(0, 'desktop'), [...everywhere].sort(), summary(0))
    assert.deepEqual(ids(0, 'iphone-15'), [...everywhere, 'overflow-x'].sort(), summary(0))
    assert.equal(cellOf(0, 'iphone-15').touchDevice, true, 'the phone is a real touch device')

    const overflow = found(0, 'iphone-15', 'overflow-x')
    assert.equal(overflow.severity, 'error')
    assert.match(overflow.message, /its content is 900 px wide in a 393 px viewport/)
    assert.equal(overflow.items.length, 1, 'only the outermost element that sticks out')
    assert.match(overflow.items[0].selector, /hero/)
    assert.equal(overflow.items[0].detail, 'sticks out 507 px')
    assert.equal(found(0, 'desktop', 'tap-targets').severity, 'warning')
    assert.equal(found(0, 'iphone-15', 'tap-targets').severity, 'error', 'small targets are errors on a touch device')
    assert.ok(found(0, 'iphone-15', 'tap-targets').items.some(item => /Previous/.test(item.what) && item.detail === '16x16 px'))
    const covered = found(0, 'desktop', 'covered').items
    assert.ok(covered.some(item => /Buy now/.test(item.what) && /div\.veil/.test(item.detail)), JSON.stringify(covered))
    assert.match(found(0, 'desktop', 'contrast').items[0].detail, /^2\.32:1, needs 4\.5:1 \(#aaaaaa on #ffffff\)$/)
    assert.equal(found(0, 'desktop', 'contrast').items[0].text, 'Pale text')
    assert.equal(found(0, 'desktop', 'duplicate-ids').severity, 'error', 'a label points to the duplicate id')
    assert.equal(found(0, 'desktop', 'heading-order').items[0].detail, 'h1 then h3')
    assert.ok(found(0, 'desktop', 'names').items.some(item => /icon/.test(item.selector)))
    assert.match(found(0, 'desktop', 'image-alt').items[0].detail, /\/missing\.png$/)
    assert.match(found(0, 'desktop', 'broken-images').items[0].detail, /\/missing\.png$/)
    assert.ok(found(0, 'desktop', 'aria-hidden-focus').items.some(item => /Hidden link/.test(item.what)))
    assert.equal(found(0, 'desktop', 'tabindex').items[0].detail, 'tabindex 2')
    assert.match(found(0, 'desktop', 'text-cut-off').items[0].text, /^This sentence is much longer/)
    assert.match(found(0, 'desktop', 'text-spills').items[0].text, /^This sentence spills out/)
    assert.ok(found(0, 'desktop', 'console-errors').items.some(item => item.text === 'boom from the page'), summary(0))
    assert.ok(found(0, 'desktop', 'failed-requests').items.some(item => /\/api\/missing/.test(item.detail)))

    const text = shown(audited)
    assert.match(text, /^Audit of 2 page\(s\) on 2 device\(s\) \(desktop, iphone-15\): \d+ error\(s\) and \d+ warning\(s\) on 2 of 4 screens\./)
    assert.match(text, /iphone-15 393x\d+ as a touch device: 19 problem\(s\)/)
    assert.ok(JSON.parse(audited.text).some(block => block.type === 'image'), 'the contact sheet is attached')
    const sheet = decodePng(stack.host.attachments.at(-1).data)
    const frame = (row, column) => [...sheet.data.subarray(((12 + row * 380 + 1) * sheet.width + 12 + column * 300 + 144) * 4, ((12 + row * 380 + 1) * sheet.width + 12 + column * 300 + 144) * 4 + 3)]
    assert.deepEqual([frame(0, 0), frame(0, 1), frame(1, 0), frame(1, 1)], [[220, 38, 38], [220, 38, 38], [22, 163, 74], [22, 163, 74]])

    const tab = stack.client.api.manager.session('s1').activeTab()
    assert.equal(tab.state.url, `${origin}/`, 'the tab is back on its page')
    assert.equal(tab.state.emulation, undefined, 'and on no device')
  })

  test('axe-core checks accessibility in the page: WCAG problems with their criteria, elements described like the own checks, and the page keeps its window.axe', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-axe-e2e-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const holder = {}
    const stack = holder.stack = await chromeStack(t, { cursorAnimationMs: 0, captureDir: 'workspace' }, { workingDirectory: { ensure: async () => project } }, patchedDsh(holder))
    await stack.tool('navigate', { url: `${origin}/audit-own-axe` })
    presentLatest(stack)
    const audited = await stack.tool('audit', { urls: ['/audit-bad', '/audit-good', '/audit-own-axe'], devices: ['desktop'], settleMs: 300 })
    const { version } = JSON.parse(await readFile(new URL('../node_modules/axe-core/package.json', import.meta.url), 'utf8'))
    assert.deepEqual(audited.value.a11y, { engine: 'axe-core', version })
    const [bad, good, own] = audited.value.cells
    const found = id => bad.results.find(result => result.id === id)
    const ids = bad.results.map(result => result.id)
    assert.deepEqual([good.results, own.results.map(result => result.id)], [[], []], JSON.stringify([good.results, own.results], null, 1))
    assert.equal(bad.a11y.engine, 'axe-core')
    for (const id of ['html-has-lang', 'document-title', 'meta-viewport', 'color-contrast', 'button-name', 'image-alt', 'aria-hidden-focus', 'tabindex', 'heading-order', 'landmark-one-main']) {
      assert.ok(ids.includes(id), `axe finds ${id}: ${ids.join(', ')}`)
    }
    for (const id of ['names', 'contrast', 'lang', 'title', 'main', 'zoom-disabled', 'target-size']) {
      assert.equal(ids.includes(id), false, `${id} is not reported twice`)
    }
    assert.equal(ids.filter(id => id === 'heading-order').length, 1)
    for (const id of ['duplicate-ids', 'tap-targets', 'covered', 'text-cut-off', 'broken-images', 'console-errors', 'failed-requests']) {
      assert.ok(ids.includes(id), `the checks axe has no rule for still run: ${id}`)
    }
    assert.match(found('color-contrast').message, /\(serious; WCAG 1\.4\.3 AA\)$/)
    assert.match(found('image-alt').message, /\(critical; WCAG 1\.1\.1 A\)$/)
    assert.match(found('heading-order').message, /\(moderate; best practice\)$/)
    assert.equal(found('color-contrast').severity, 'error')
    assert.equal(found('heading-order').severity, 'warning')
    const pale = found('color-contrast').items.find(item => item.text === 'Pale text')
    assert.ok(pale, JSON.stringify(found('color-contrast').items))
    assert.match(pale.selector, /pale/)
    assert.match(pale.detail, /insufficient color contrast of 2\.32/)
    const icon = found('button-name').items.find(item => /icon/.test(item.selector) && item.what === 'button')
    assert.equal(icon?.detail, 'Element does not have inner text that is visible to screen readers', 'one way out of "fix any of the following"')
    assert.match(found('image-alt').help, /^https:\/\/dequeuniversity\.com\/rules\/axe\//)

    const text = shown(audited)
    assert.match(text, new RegExp(`Accessibility by axe-core ${version.replace(/\./g, '\\.')}: WCAG 2\\.0, 2\\.1 and 2\\.2`))
    assert.match(text, / {4}ERROR color-contrast: Elements must meet minimum color contrast ratio thresholds \(serious; WCAG 1\.4\.3 AA\)\n {6}- paragraph "Pale text" \[[^\]]*pale[^\]]*\] — /)
    const tab = stack.client.api.manager.session('s1').activeTab()
    assert.equal(tab.state.url, `${origin}/audit-own-axe`)
    assert.equal(await tab.exec('JSON.stringify(window.axe)', 5000, 'the check'), '{"mine":true}', 'the page gets its own window.axe back')
  })

  test('a recorded trace becomes a Playwright test that finds each element the way the page offered it when the agent acted', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-pw-e2e-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const stack = await chromeStack(t, { cursorAnimationMs: 0 }, { workingDirectory: { ensure: async () => project } })
    await stack.tool('trace', { action: 'start', screenshots: false })
    await stack.tool('navigate', { url: `${origin}/recorder` })
    presentLatest(stack)
    const { value: snap } = await stack.tool('snapshot', { interactiveOnly: true })
    const ref = pattern => refOf(snap.outline, pattern)
    const deletes = snap.outline.split('\n').filter(line => /button "Delete"/.test(line)).map(line => /\[ref=(e\d+)\]/.exec(line)[1])
    await stack.tool('type', { ref: ref(/textbox "Customer"/), text: 'Ada Lovelace' })
    await stack.tool('type', { ref: ref(/textbox "Password"/), text: 'hunter2-secret' })
    await stack.tool('type', { ref: ref(/textbox "Search orders"/), text: 'ORD-1' })
    await stack.tool('fill_form', { fields: [{ ref: ref(/checkbox "Gift wrap"/), value: 'true' }, { ref: ref(/combobox "Plan"/), value: 'Pro' }] })
    await stack.tool('click', { ref: ref(/button "Save"$|button "Save" \[/) })
    await stack.tool('expect', { checks: [{ what: 'text', selector: '#result', equals: 'Saved Ada Lovelace with gift wrap on Pro' }, { what: 'visible', selector: 'img' }] })
    await stack.tool('click', { ref: deletes[1] })
    await stack.tool('expect', { checks: [{ selector: 'li[data-gone]', count: 1 }] })
    await stack.tool('click', { ref: ref(/button "Export"/) })
    await stack.tool('click', { selector: '.icon-only' })
    await stack.tool('click', { selector: 'x-panel >>> button' })
    await stack.tool('click', { selector: '#inner >>> button' })
    await stack.tool('press_key', { ref: ref(/textbox "Customer"/), key: 'End' })
    const stopped = await stack.tool('trace', { action: 'stop', playwright: true })

    const spec = await readFile(stopped.value.playwright.spec, 'utf8')
    const body = spec.split('\n').filter(line => line.startsWith('  ')).map(line => line.slice(2))
    assert.deepEqual(body.filter(line => !/icon-only/.test(line)), [
      'await page.goto(\'/recorder\')',
      'await page.getByRole(\'textbox\', { name: \'Customer\' }).fill(\'Ada Lovelace\')',
      'await page.getByRole(\'textbox\', { name: \'Password\' }).fill(process.env.E2E_PASSWORD ?? \'\')',
      'await page.getByRole(\'textbox\', { name: \'Search orders\' }).fill(\'ORD-1\')',
      'await page.getByRole(\'checkbox\', { name: \'Gift wrap\' }).setChecked(true)',
      'await page.getByRole(\'combobox\', { name: \'Plan\' }).selectOption(\'Pro\')',
      'await page.getByRole(\'button\', { name: \'Save\', exact: true }).click()',
      'await expect(page.locator(\'#result\')).toHaveText(\'Saved Ada Lovelace with gift wrap on Pro\')',
      'await expect(page.getByRole(\'img\', { name: \'Company logo\' })).toBeVisible()',
      'await page.getByRole(\'button\', { name: \'Delete\', exact: true }).nth(1).click()',
      'await expect(page.locator(\'li[data-gone]\')).toHaveCount(1)',
      'await page.getByTestId(\'export-button\').click()',
      'await page.getByRole(\'button\', { name: \'Shadow action\' }).click()',
      'await page.frameLocator(\'#inner\').getByRole(\'button\', { name: \'Inside frame\' }).click()',
      'await page.getByRole(\'textbox\', { name: \'Customer\' }).press(\'End\')',
    ], spec)
    assert.match(body.find(line => /icon-only/.test(line)) ?? '', /^await page\.locator\('[^']*icon-only[^']*'\)\.click\(\)$/, 'an element without a name or text falls back to CSS')
    assert.equal(spec.includes('hunter2'), false)
    assert.deepEqual(stopped.value.playwright.env, [{ name: 'E2E_PASSWORD', what: 'the field "Password"' }])
    parseTypeScript(spec, stopped.value.playwright.spec)

    await playwrightRun(project, stopped.value.folder, stack)
  })

  test('a flow the user records in the page becomes a Playwright test that runs, with the steps that left the page', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-flow-e2e-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const stack = await chromeStack(t, {}, { workingDirectory: { ensure: async () => project } })
    await stack.tool('navigate', { url: `${origin}/recorder` })
    presentLatest(stack)
    const { api } = stack.client
    api.composers.set('s1', { actions: { insertQuote: () => true }, marker: null })
    const tab = api.manager.session('s1').activeTab()
    // the record bar keeps what the page reports, step by step
    const steps = []
    const seen = new Set()
    tab.flowListeners.add((doc, step) => {
      if (seen.has(`${doc}:${step.seq}`)) return
      seen.add(`${doc}:${step.seq}`)
      steps.push(step)
    })
    const started = await tab.call('recordStart', {})
    const view = page(stack)
    await view.click('input[name=customer]')
    await view.keyboard.type('Ada')
    await view.click('input[name=password]')
    await view.keyboard.type('hunter2-secret')
    await view.click('input[name=gift]')
    await view.focus('select[name=plan]')
    await view.keyboard.press('ArrowDown')
    await view.click('input[name=search]')
    await view.keyboard.type('ORD-1')
    await view.keyboard.press('Enter')
    await view.click('[data-testid=export-button]')
    await Promise.all([view.waitForNavigation(), view.click('a[href^="/done"]')])
    const deadline = Date.now() + 5000
    while (!steps.some(step => step.type === 'click' && step.name === 'Finish') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))

    assert.deepEqual(steps.map(step => `${step.type}${step.value !== undefined ? `=${step.value}` : ''}${step.key ? `:${step.key}` : ''}`), [
      'click', 'input=Ada', 'click', 'input=••••(14)', 'click', 'input=checked', 'input=Pro', 'click', 'input=ORD-1', 'key:Enter', 'submit', 'click', 'click',
    ], 'each step arrives as it happens, the last one from a page that is gone')
    assert.equal(JSON.stringify(steps).includes('hunter2'), false, 'a password never leaves the page')
    assert.deepEqual(JSON.parse(JSON.stringify(steps.find(step => step.value === 'Ada').locator)), { frames: [], kind: 'role', role: 'textbox', name: 'Customer' })
    assert.equal(steps.find(step => step.value === '••••(14)').locator.secret, true)
    assert.equal(steps.find(step => step.value === 'Pro').locator.control, 'select')

    // the panel's own back button and address bar, as the toolbar calls them
    const finished = steps.at(-1).at
    await until(() => tab.state.canGoBack)
    if (tab.goBack()) tab.userFlow('back')
    await until(async () => new URL(await view.url()).pathname === '/recorder')
    const backAt = steps.at(-1).at
    tab.userFlow('goto', `${origin}/done?from=bar`)
    await tab.navigate(`${origin}/done?from=bar`)
    assert.deepEqual(steps.slice(-2).map(step => `${step.type}${step.url ? ` ${new URL(step.url).search}` : ''}`), ['back', 'goto ?from=bar'])

    // the record bar adds a navigate step when the next document loads, before the user acts on it
    const flow = steps.map(({ seq: _seq, at, ...rest }) => ({ ...rest, t: at - steps[0].at }))
    flow.push({ type: 'navigate', url: `${origin}/done?from=recorder`, t: finished - steps[0].at + 0.5 })
    flow.push({ type: 'navigate', url: `${origin}/recorder`, t: backAt - steps[0].at + 0.5 })
    flow.push({ type: 'navigate', url: `${origin}/done?from=bar`, t: steps.at(-1).at - steps[0].at + 0.5 })
    flow.sort((a, b) => a.t - b.t)
    await api.sendFlow(tab, { startUrl: started.url, url: `${origin}/done?from=bar`, durationMs: 1000, steps: flow })
    const written = await stack.tool('user_selections', { action: 'playwright' })
    const spec = await readFile(written.value.playwright.spec, 'utf8')
    const body = spec.split('\n').filter(line => line.startsWith('  await ')).map(line => line.slice(2))
    assert.deepEqual(body, [
      'await page.goto(\'/recorder\')',
      'await page.getByRole(\'textbox\', { name: \'Customer\' }).click()',
      'await page.getByRole(\'textbox\', { name: \'Customer\' }).fill(\'Ada\')',
      'await page.getByRole(\'textbox\', { name: \'Password\' }).click()',
      'await page.getByRole(\'textbox\', { name: \'Password\' }).fill(process.env.E2E_PASSWORD ?? \'\')',
      'await page.getByRole(\'checkbox\', { name: \'Gift wrap\' }).click()',
      'await page.getByRole(\'combobox\', { name: \'Plan\' }).selectOption(\'Pro\')',
      'await page.getByRole(\'textbox\', { name: \'Search orders\' }).click()',
      'await page.getByRole(\'textbox\', { name: \'Search orders\' }).fill(\'ORD-1\')',
      'await page.getByRole(\'textbox\', { name: \'Search orders\' }).press(\'Enter\')',
      'await page.getByTestId(\'export-button\').click()',
      'await page.getByRole(\'link\', { name: \'Finish\' }).click()',
      'await expect(page).toHaveURL(\'/done?from=recorder\')',
      'await page.goBack()',
      'await expect(page).toHaveURL(\'/recorder\')',
      'await page.goto(\'/done?from=bar\')',
    ], spec)
    assert.equal(spec.includes('hunter2'), false)
    await playwrightRun(project, written.value.folder, stack)
  })

  test('a recorded trace with a mock, a dialog, waits, console checks and a popup becomes a Playwright test', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-pw-e2e-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const stack = await chromeStack(t, { cursorAnimationMs: 0 }, { workingDirectory: { ensure: async () => project } })
    await stack.tool('trace', { action: 'start', screenshots: false })
    await stack.tool('navigate', { url: `${origin}/actions` })
    presentLatest(stack)
    await stack.tool('mock', { action: 'add', url: '/api/data', method: 'GET', body: '{"value":42}' })
    await stack.tool('handle_dialog', { accept: true, mode: 'next' })
    await stack.tool('click', { selector: '#ask' })
    await stack.tool('expect', { checks: [{ what: 'text', selector: '#status', equals: 'confirmed' }] })
    await stack.tool('click', { selector: '#refetch' })
    await stack.tool('wait_for', { request: '/api/data' })
    await stack.tool('click', { selector: '#later' })
    await stack.tool('wait_for', { text: 'Ready now' })
    await stack.tool('click', { selector: '#log' })
    await stack.tool('expect', { checks: [{ what: 'consoleErrors', contains: 'boom', equals: 1 }, { what: 'failedRequests' }] })
    const opened = await stack.tool('click', { selector: 'a[target=_blank]' })
    assert.equal(opened.value.openedTab, 't2')
    await stack.tool('expect', { tabId: 't2', checks: [{ what: 'title', equals: 'Home' }] })
    const stopped = await stack.tool('trace', { action: 'stop', playwright: true })

    const spec = await readFile(stopped.value.playwright.spec, 'utf8')
    const body = spec.split('\n').filter(line => line.startsWith('  ')).map(line => line.slice(2))
    const start = body.indexOf('await page.goto(\'/actions\')')
    assert.ok(start >= 0, spec)
    assert.deepEqual(body.slice(start), [
      'await page.goto(\'/actions\')',
      'await page.route(url => url.href.includes(\'/api/data\'), async (route) => {',
      '  if (!MOCKED_TYPES.includes(route.request().resourceType()) || route.request().method() !== \'GET\') return route.fallback()',
      '  await route.fulfill({ status: 200, contentType: \'application/json\', body: \'{"value":42}\' })',
      '})',
      'page.once(\'dialog\', dialog => dialog.accept())',
      'await page.getByRole(\'button\', { name: \'Ask\' }).click()',
      'await expect(page.locator(\'#status\')).toHaveText(\'confirmed\')',
      'const finishedRequestsBefore = finishedRequests.length',
      'await page.getByRole(\'button\', { name: \'Refetch\' }).click()',
      'await expect.poll(() => finishedRequests.slice(finishedRequestsBefore).some(url => url.includes(\'/api/data\'))).toBe(true)',
      'await page.getByRole(\'button\', { name: \'Later\' }).click()',
      'await expect(page.getByText(\'Ready now\').first()).toBeVisible()',
      'await page.getByRole(\'button\', { name: \'Log error\' }).click()',
      'await expect.poll(() => consoleErrors.filter(entry => entry.toLowerCase().includes(\'boom\')).length).toBe(1)',
      'await expect.poll(() => failedRequests.slice(failedRequestsBefore).length).toBe(0)',
      'const popupPromise = page.waitForEvent(\'popup\')',
      'await page.getByRole(\'link\', { name: \'Open home in a new window\' }).click()',
      'const popup = await popupPromise',
      'await expect(popup).toHaveTitle(\'Home\')',
    ], spec)
    assert.ok(body.slice(0, start).includes('const failedRequestsBefore = failedRequests.length'), 'counted from the page load')
    parseTypeScript(spec, stopped.value.playwright.spec)
    await playwrightRun(project, stopped.value.folder, stack)
  })

  test('session tools: info, clear site data, PDF', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/actions` })
    assert.equal(await page(stack).evaluate(() => localStorage.getItem('k')), 'v')
    await stack.tool('session', { action: 'clear_storage' })
    await until(async () => (await page(stack).evaluate(() => document.readyState)) === 'complete')
    const pdf = await stack.tool('pdf_save', { fileName: 'actions' })
    assert.ok(pdf.value.path.startsWith(stack.captureDir), pdf.value.path)
    assert.match(pdf.value.path, /actions-[a-z0-9]+\.pdf$/)
    const bytes = await readFile(pdf.value.path)
    assert.equal(bytes.subarray(0, 4).toString(), '%PDF')
  })

  test('selectors: XPath, shadow roots and ">>>"; find counts, pages and reads attributes', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/widgets` })
    presentLatest(stack)
    const all = await stack.tool('find', { selector: '//li[@class="item"]', attributes: ['data-id', 'class'] })
    assert.equal(all.value.total, 3)
    assert.deepEqual(all.value.matches.map(match => match.attributes['data-id']), ['a1', 'b2', 'c3'])
    assert.match(shown(all), /data-id: "b2"/)
    const second = await stack.tool('find', { selector: 'li.item', offset: 1, limit: 1 })
    assert.deepEqual([second.value.matches.length, second.value.matches[0].name, second.value.total], [1, 'Beta', 3])
    assert.match(shown(second), /^2–2 of 3 match/)
    const secret = await stack.tool('find', { selector: 'input', attributes: ['value'] })
    assert.deepEqual(secret.value.matches.map(match => match.attributes.value), ['on', 'Ada', '••••'], 'the password value is never read')
    const deep = await stack.tool('find', { selector: '#inner' })
    assert.equal(deep.value.matches[0].name, 'Shadow button')
    const stepped = await stack.tool('find', { selector: 'x-card >>> .tag' })
    assert.equal(stepped.value.total, 1)
    await stack.tool('click', { selector: 'x-card >>> #inner' })
    assert.equal(await page(stack).evaluate(() => document.querySelector('x-card').shadowRoot.getElementById('inner').textContent), 'Pressed')
    await stack.tool('click', { selector: 'xpath=//button[text()="Ok"]' })
    await assert.rejects(stack.tool('find', { selector: '//li[' }), /INVALID_SELECTOR: invalid XPath/)
  })

  test('expect reports PASS and FAIL per check with actual values, retrying until the page catches up', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/widgets` })
    presentLatest(stack)
    const good = await stack.tool('expect', {
      checks: [
        { what: 'count', selector: 'li.item', equals: '3' },
        { what: 'disabled', selector: '#submit' },
        { what: 'value', selector: '#name', equals: 'Ada' },
        { what: 'css', selector: '#msg', name: 'color', equals: 'rgb(0, 128, 0)' },
        { what: 'text', selector: '#msg', contains: 'saved', ignoreCase: true },
        { what: 'attribute', selector: '#list li', name: 'data-id', equals: 'a1' },
        { what: 'title', equals: 'Widgets' },
        { what: 'url', contains: '/widgets' },
        { what: 'text', contains: 'Gamma' },
        { what: 'visible', selector: 'x-card >>> #inner' },
        { what: 'visible', selector: '#missing', not: true },
        { what: 'hidden', selector: '#missing' },
        { what: 'consoleErrors' },
        { what: 'failedRequests' },
        { selector: 'li.item', count: 3 },
        { what: 'consoleErrors', equals: 0 },
        { selector: '#agree', checked: false },
        { what: 'enabled', selector: '#submit', equals: false },
      ],
    })
    assert.equal(good.value.passed, true, shown(good))
    assert.match(shown(good), /^PASS: 18 of 18 check\(s\) passed/)
    assert.match(shown(good), /✓ failedRequests: expected none; actual: 0/)
    assert.match(shown(good), /✓ unchecked [^\n]*: expected unchecked; actual: "unchecked"/)

    const bad = await stack.tool('expect', { checks: [{ what: 'count', selector: 'li.item', equals: 5 }, { what: 'value', selector: '#secret', equals: 'nope' }], timeoutMs: 0 })
    assert.deepEqual([bad.value.passed, bad.value.attempts], [false, 1])
    assert.match(shown(bad), /^FAIL: 0 of 2/)
    assert.match(shown(bad), /✗ count li\.item: expected = 5; actual: 3/)
    assert.match(shown(bad), /actual: "••••"/, 'a password value never leaves the page')

    await stack.tool('click', { selector: '#agree' })
    const enabled = await stack.tool('expect', { checks: [{ what: 'checked', selector: '#agree' }, { what: 'enabled', selector: '#submit' }, { selector: '#agree', checked: true, visible: true }] })
    assert.equal(enabled.value.passed, true, shown(enabled))
    assert.equal(enabled.value.results.length, 4)

    await stack.tool('click', { selector: '#fail' })
    const failed = await stack.tool('expect', { checks: [{ what: 'failedRequests', contains: 'missing', equals: '1' }] })
    assert.equal(failed.value.passed, true, shown(failed))
    const none = await stack.tool('expect', { checks: [{ what: 'failedRequests' }], timeoutMs: 0 })
    assert.equal(none.value.passed, false)
    assert.match(shown(none), /404 http:\/\/127\.0\.0\.1:\d+\/api\/missing/)

    await page(stack).evaluate(() => setTimeout(() => { document.getElementById('msg').textContent = 'Published' }, 400))
    const later = await stack.tool('expect', { checks: [{ what: 'text', selector: '#msg', equals: 'Published' }], timeoutMs: 3000 })
    assert.equal(later.value.passed, true)
    assert.ok(later.value.attempts > 1 && later.value.waitedMs >= 300, `retried: ${JSON.stringify(later.value)}`)
    await assert.rejects(stack.tool('expect', { checks: [{ what: 'attribute', selector: '#msg' }] }), /INVALID_ARGS: attribute needs name/)
  })

  test('wait_for a request, a failed request and a console error caused by the last action', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/widgets` })
    presentLatest(stack)
    await stack.tool('click', { selector: '#ok' })
    const ok = await stack.tool('wait_for', { request: '/api/data' })
    assert.deepEqual([ok.value.request.status, new URL(ok.value.request.url).pathname], [200, '/api/data'])
    assert.match(shown(ok), /request: GET 200 http:\/\/127\.0\.0\.1:\d+\/api\/data/)
    await stack.tool('click', { selector: '#fail' })
    const failed = await stack.tool('wait_for', { requestFailed: true })
    assert.equal(failed.value.request.status, 404)
    await assert.rejects(stack.tool('wait_for', { request: '/api/never', timeoutMs: 600 }), /TIMEOUT: the condition did not hold within 600 ms \(unmet: request\)/)
    await stack.tool('click', { selector: '#err' })
    const logged = await stack.tool('wait_for', { consoleError: true, timeoutMs: 5000 })
    assert.equal(logged.value.console.text, 'Late failure')
    assert.match(shown(logged), /console error: "Late failure"/)
  })

  test('evaluate asks unless the site is in evaluateHosts or allowEvaluate is always', async (t) => {
    const asked = await chromeStack(t)
    await asked.tool('navigate', { url: `${origin}/widgets` })
    await asked.tool('evaluate', { function: '() => document.title' })
    assert.equal(asked.host.approvals.length, 1)
    assert.match(asked.host.approvals[0], /run JavaScript in the browser page on 127\.0\.0\.1:\d+: \(\) => document\.title/)

    const trusted = await chromeStack(t, { evaluateHosts: ['<local>'] })
    await trusted.tool('navigate', { url: `${origin}/widgets` })
    const value = await trusted.tool('evaluate', { function: '() => document.title' })
    assert.match(shown(value), /"Widgets"/)
    assert.equal(trusted.host.approvals.length, 0)

    const always = await chromeStack(t, { allowEvaluate: 'always' })
    await always.tool('navigate', { url: `${origin}/widgets` })
    await always.tool('evaluate', { function: '() => 1 + 1' })
    assert.equal(always.host.approvals.length, 0)
  })

  test('download saves what the page offers: the last download, links, a canvas and same-site URLs', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-downloads-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const workingDirectory = { ensure: async () => project }
    const stack = await chromeStack(t, {}, { workingDirectory })
    await stack.tool('navigate', { url: `${origin}/files` })
    presentLatest(stack)
    await assert.rejects(stack.tool('download'), /NOTHING_TO_DOWNLOAD/)
    const folder = join(project, '.dsh', 'browser', 'downloads')

    await stack.tool('click', { selector: '#blob' })
    const notes = await stack.tool('download')
    assert.equal(notes.value.path, join(folder, 'notes.txt'))
    assert.equal(await readFile(notes.value.path, 'utf8'), 'hello from a blob', 'the blob is kept after the page revoked its address')
    assert.equal(notes.value.source, 'download link')

    await stack.tool('click', { selector: '#attach' })
    const exported = await stack.tool('download')
    assert.equal(basename(exported.value.path), 'export.json')
    assert.equal(await readFile(exported.value.path, 'utf8'), '{"ok":true}')

    const csv = await stack.tool('download', { selector: '#csv' })
    assert.deepEqual([basename(csv.value.path), csv.value.mime, csv.value.bytes], ['report.csv', 'text/csv', 14])

    const art = await stack.tool('download', { selector: '#art' })
    assert.equal(basename(art.value.path), 'canvas.png')
    assert.equal((await readFile(art.value.path)).subarray(1, 4).toString('latin1'), 'PNG')

    const copy = await stack.tool('download', { url: '/report.csv', fileName: 'copy' })
    assert.equal(basename(copy.value.path), 'copy.csv')
    const again = await stack.tool('download', { url: '/report.csv' })
    assert.equal(basename(again.value.path), 'report (1).csv')

    await assert.rejects(stack.tool('download', { url: `http://other.localhost:${new URL(origin).port}/report.csv` }), /DOWNLOAD_FAILED: other\.localhost:\d+ does not let this page read its files \(CORS\)/)
    assert.equal(stack.host.approvals.filter(reason => reason.startsWith('save the file')).length, 6)

    const size = 7 * 1024 * 1024 + 333
    const big = await stack.tool('download', { url: `/big.bin?size=${size}` })
    assert.deepEqual([basename(big.value.path), big.value.bytes], ['big.bin', size])
    assert.equal(sha256(await readFile(big.value.path)), sha256(patternBytes(0, size)), 'a stream of unknown size arrives whole and in order, in several pieces')
    assert.match(stack.host.approvals.at(-1), /save the file "big\.bin" \(size unknown, at most 32\.0 MB, application\/octet-stream\)/)

    const small = await chromeStack(t, { maxDownloadBytes: 10 }, { workingDirectory })
    await small.tool('navigate', { url: `${origin}/files` })
    await assert.rejects(small.tool('download', { selector: '#csv' }), /TOO_LARGE: the file has 14 bytes, over the limit of 10/)

    const limited = await chromeStack(t, { maxDownloadBytes: 5 * 1024 * 1024 }, { workingDirectory })
    await limited.tool('navigate', { url: `${origin}/files` })
    const kept = (await readdir(folder)).sort()
    await assert.rejects(limited.tool('download', { url: `/big.bin?size=${size}` }), /TOO_LARGE: the file is larger than the limit of 5242880 bytes/)
    assert.deepEqual((await readdir(folder)).sort(), kept, 'a download stopped at the limit leaves nothing behind')
  })

  test('storage lists names only, and reads or changes values after asking', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/files` })
    const list = await stack.tool('storage', { action: 'list' })
    assert.deepEqual(list.value.areas.cookies.items.find(item => item.name === 'sid'), { name: 'sid', size: 6 })
    assert.deepEqual(list.value.areas.localStorage.items.find(item => item.name === 'theme'), { name: 'theme', size: 4 })
    assert.doesNotMatch(shown(list), /abc123|dark/, 'list never shows values')
    assert.equal(stack.host.approvals.length, 0)

    const theme = await stack.tool('storage', { action: 'get', area: 'localStorage', name: 'theme' })
    assert.deepEqual(theme.value.items, [{ name: 'theme', value: 'dark', size: 4 }])
    assert.match(stack.host.approvals[0], /read stored values of the site on 127\.0\.0\.1:\d+: localStorage "theme"/)

    await stack.tool('storage', { action: 'set', area: 'localStorage', name: 'answer', value: '42' })
    assert.equal(await page(stack).evaluate(() => localStorage.getItem('answer')), '42')
    const cookie = await stack.tool('storage', { action: 'set', area: 'cookies', name: 'pref', value: '1', cookie: { maxAgeSeconds: 3600 } })
    assert.equal(cookie.value.ok, true)
    assert.match(await page(stack).evaluate(() => document.cookie), /pref=1/)
    await assert.rejects(stack.tool('storage', { action: 'set', area: 'cookies', name: 'bad', value: 'a b' }), /INVALID_ARGS: a cookie value cannot contain spaces/)
    const removed = await stack.tool('storage', { action: 'delete', area: 'cookies', name: 'sid' })
    assert.equal(removed.value.ok, true)
    assert.doesNotMatch(await page(stack).evaluate(() => document.cookie), /sid=/)
    const foreign = await stack.tool('storage', { action: 'set', area: 'cookies', name: 'token', value: 'x', cookie: { domain: 'example.com' } })
    assert.equal(foreign.value.ok, false, 'a cookie for another domain does not stick')
    assert.match(shown(foreign), /did not take effect: the browser did not keep the cookie/)
    assert.equal(stack.host.approvals.length, 6)
  })

  test('mocks answer or block fetch, XHR and beacons, count down, wait and survive a reload', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/mocks` })
    presentLatest(stack)
    const press = async (id, text) => {
      await stack.tool('click', { selector: `#${id}` })
      return await stack.tool('wait_for', { text, timeoutMs: 5000 })
    }
    await press('load', 'fetch 200 {"value":42}')

    const added = await stack.tool('mock', { action: 'add', url: '/api/data', body: '{"value":7}', times: 2 })
    assert.match(shown(added), /Added mock m1 on .*: any method \/api\/data → 200 application\/json \(11 bytes\)/)
    assert.match(stack.host.approvals[0], /replace responses of the page's requests on 127\.0\.0\.1:\d+: any method \/api\/data → 200 application\/json \(11 bytes\): \{"value":7\}/)
    await press('load', 'fetch 200 {"value":7}')
    const requests = await stack.tool('network_requests', { filter: '/api/data' })
    assert.match(shown(requests), /GET 200 fetch .*\/api\/data \[mock m1\]/)

    await stack.tool('mock', { action: 'add', url: '*/api/save', method: 'POST', status: 201, body: '{"saved":true}', headers: [{ name: 'x-mock', value: 'yes' }] })
    await press('save', 'xhr 201 {"saved":true} yes')
    await stack.tool('mock', { action: 'add', url: '/api/track', block: true })
    await press('beacon', 'beacon true')

    await stack.tool('navigate', { url: `${origin}/mocks` })
    await press('load', 'fetch 200 {"value":7}')
    await press('load', 'fetch 200 {"value":42}')
    const listed = await stack.tool('mock', { action: 'list' })
    assert.match(shown(listed), /m1: any method \/api\/data → 200 application\/json \(11 bytes\) — answered 2, 0 left/)
    assert.match(shown(listed), /m3: any method \/api\/track → blocked — answered 1/)

    await stack.tool('mock', { action: 'add', url: '/api/data', body: '{"value":"slow"}', delayMs: 800 })
    const started = Date.now()
    await press('load', 'fetch 200 {"value":"slow"}')
    assert.ok(Date.now() - started >= 700, 'the answer waits for delayMs')
    await stack.tool('mock', { action: 'remove', id: 'm4' })
    await stack.tool('mock', { action: 'add', url: '/api/data', block: true })
    await press('load', 'fetch failed: Failed to fetch')

    const cleared = await stack.tool('mock', { action: 'clear' })
    assert.match(shown(cleared), /Removed 4 mock\(s\)\. No mocks in this tab\./)
    await press('load', 'fetch 200 {"value":42}')
    assert.equal(beacons, 0, 'a blocked beacon never reaches the server')
    assert.equal(stack.host.approvals.filter(reason => reason.startsWith('replace responses')).length, 5)
  })

  test('a trace hears the requests, console and page loads of a real page and writes a viewer', async (t) => {
    const project = await mkdtemp(join(tmpdir(), 'dbb-trace-e2e-'))
    t.after(() => rm(project, { recursive: true, force: true }))
    const stack = await chromeStack(t, {}, { workingDirectory: { ensure: async () => project } })
    await stack.tool('navigate', { url: `${origin}/widgets` })
    presentLatest(stack)
    const started = await stack.tool('trace', { action: 'start' })
    assert.match(shown(started), /Trace started; it will be written to .*traces[\\/]trace-/)
    await stack.tool('click', { selector: '#fail' })
    await stack.tool('wait_for', { request: '/api/missing' })
    await stack.tool('click', { selector: '#err' })
    await stack.tool('wait_for', { consoleText: 'Late failure' })
    await stack.tool('navigate', { url: `${origin}/mocks` })
    await stack.tool('click', { selector: '#load' })
    await stack.tool('wait_for', { text: 'fetch 200 {"value":42}', timeoutMs: 5000 })
    const stopped = await stack.tool('trace', { action: 'stop' })
    assert.match(shown(stopped), /Steps: 7, pictures: \d+\./)

    const data = JSON.parse(await readFile(stopped.value.json, 'utf8'))
    assert.deepEqual(data.steps.map(step => step.tool), ['browser_click', 'browser_wait_for', 'browser_click', 'browser_wait_for', 'browser_navigate', 'browser_click', 'browser_wait_for'])
    const requests = data.requests.map(item => `${item.method} ${new URL(item.url).pathname} ${item.status ?? item.error} ${item.type}`)
    assert.ok(requests.includes('GET /api/missing 404 fetch'), requests.join('\n'))
    assert.ok(requests.includes('GET /api/data 200 fetch'), `a page loaded while recording reports from its start:\n${requests.join('\n')}`)
    assert.ok(data.console.some(item => item.level === 'error' && item.text === 'Late failure' && item.tabId === 't1'))
    assert.ok(data.navigations.some(item => new URL(item.url).pathname === '/mocks'))

    const viewer = await browser.newPage()
    t.after(() => viewer.close())
    const problems = []
    viewer.on('pageerror', error => problems.push(error.message))
    viewer.on('console', (message) => { if (/Content Security Policy|Refused/.test(message.text())) problems.push(message.text()) })
    await viewer.goto(pathToFileURL(stopped.value.html).href)
    const view = await viewer.evaluate(() => ({
      steps: document.querySelectorAll('.step').length,
      meta: document.getElementById('meta').textContent,
      console: document.getElementById('console').textContent,
      requests: document.getElementById('requests').textContent,
    }))
    assert.deepEqual(problems, [], 'the viewer runs under its own CSP without errors')
    assert.equal(view.steps, 7)
    assert.match(view.meta, /steps: 7 · failed steps: 0 · console errors: \d+ · failed requests: 1/)
    assert.match(view.console, /Late failure/)
    assert.match(view.requests, /GET http:\/\/127\.0\.0\.1:\d+\/api\/missing404/)
  })

  test('a visual shot finishes transitions, stops endless animations, hides the caret and finds the masks', async (t) => {
    const stack = await chromeStack(t)
    await stack.tool('navigate', { url: `${origin}/visual` })
    const tab = stack.client.api.manager.session('s1').activeTab()
    const look = () => page(stack).evaluate(() => ({
      opacity: getComputedStyle(document.getElementById('fade')).opacity,
      running: document.getAnimations().filter(animation => animation.playState === 'running').length,
      caret: getComputedStyle(document.getElementById('field')).caretColor,
    }))
    await page(stack).waitForFunction(() => document.getElementById('fade').classList.contains('on'))
    await page(stack).evaluate(() => scrollTo(0, 100))
    const before = await look()
    assert.equal(before.running, 2, 'the spinner and the fade are running')

    const started = await tab.call('visualStart', { stabilize: true })
    assert.deepEqual(started, { finished: 1, stopped: 1 })
    const still = await look()
    assert.deepEqual([still.opacity, still.running, still.caret], ['1', 0, 'rgba(0, 0, 0, 0)'])

    const top = await page(stack).evaluate(() => document.querySelector('.clock').getBoundingClientRect().top + scrollY)
    const masks = await tab.call('visualMasks', { selectors: ['.clock', '#fixed', '.nothing'], fullPage: true })
    assert.deepEqual(masks.missing, ['.nothing'])
    const [clock, fixed] = masks.rects
    assert.deepEqual([Math.round(clock.y), Math.round(clock.height)], [Math.round(top), 20], 'document position, whatever the scroll')
    assert.equal(Math.round(fixed.y), 0, 'a fixed element is shot once, where it sits in the first frame')
    const inView = await tab.call('visualMasks', { selectors: ['.clock'], fullPage: false })
    assert.equal(Math.round(inView.rects[0].y), Math.round(top - 100))
    await assert.rejects(tab.call('visualMasks', { selectors: ['a[['] }), error => error.code === 'INVALID_SELECTOR')

    await tab.call('visualEnd', {})
    const after = await look()
    assert.equal(after.running, 1, 'the endless animation plays again')
    assert.notEqual(after.caret, 'rgba(0, 0, 0, 0)')

    const drawn = await page(stack).evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 30
      canvas.height = 20
      const context = canvas.getContext('2d')
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, 30, 20)
      context.fillStyle = '#ff00ff'
      context.fillRect(5, 5, 10, 4)
      return canvas.toDataURL('image/png')
    })
    const decoded = decodePng(Buffer.from(drawn.slice(drawn.indexOf(',') + 1), 'base64'))
    const at = (image, x, y) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)]
    assert.deepEqual([decoded.width, decoded.height, at(decoded, 6, 6), at(decoded, 0, 0)], [30, 20, [255, 0, 255, 255], [255, 255, 255, 255]], 'Chromium canvas PNGs decode')
    const screen = decodePng(await page(stack).screenshot())
    assert.equal(compareImages(screen, decodePng(await page(stack).screenshot())).sizeMismatch, false, 'Chromium screenshots decode')
  })
})
