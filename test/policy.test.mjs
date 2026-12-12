import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assertResultUrl,
  describeLoadFailure,
  hostDecision,
  insideRoots,
  isPrivateHostname,
  isSensitivePath,
  matchHostPattern,
  normalizeUrl,
  riskOf,
} from '../lib/policy.js'

const policy = (allowedHosts = ['*'], blockedHosts = []) => ({ allowedHosts, blockedHosts })

test('normalizeUrl adds a scheme: http for local and private hosts, https otherwise', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/')
  assert.equal(normalizeUrl('localhost:3000/app'), 'http://localhost:3000/app')
  assert.equal(normalizeUrl('192.168.1.5:8080'), 'http://192.168.1.5:8080/')
  assert.equal(normalizeUrl('  https://example.com/a?b=1  '), 'https://example.com/a?b=1')
  assert.equal(normalizeUrl('about:blank'), 'about:blank')
})

test('normalizeUrl refuses non-web schemes, credentials and junk', () => {
  for (const input of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'chrome://settings', 'dsh-app://app']) {
    assert.throws(() => normalizeUrl(input), error => error.code === 'POLICY_DENIED', input)
  }
  assert.throws(() => normalizeUrl('https://user:secret@example.com'), error => error.code === 'POLICY_DENIED')
  assert.throws(() => normalizeUrl(''), error => error.code === 'INVALID_URL')
  assert.throws(() => normalizeUrl(42), error => error.code === 'INVALID_URL')
  assert.throws(() => normalizeUrl(`https://example.com/${'a'.repeat(9000)}`), error => error.code === 'INVALID_URL')
})

test('host patterns: subdomains, wildcards, exact hosts, ports and network classes', () => {
  const url = href => new URL(href)
  assert.equal(matchHostPattern('example.com', url('https://example.com')), true)
  assert.equal(matchHostPattern('example.com', url('https://a.b.example.com')), true)
  assert.equal(matchHostPattern('example.com', url('https://notexample.com')), false)
  assert.equal(matchHostPattern('*.example.com', url('https://example.com')), false)
  assert.equal(matchHostPattern('*.example.com', url('https://www.example.com')), true)
  assert.equal(matchHostPattern('=example.com', url('https://www.example.com')), false)
  assert.equal(matchHostPattern('localhost:3000', url('http://localhost:3000/x')), true)
  assert.equal(matchHostPattern('localhost:3000', url('http://localhost:4000/x')), false)
  assert.equal(matchHostPattern('example.com:443', url('https://example.com/')), true)
  assert.equal(matchHostPattern('<local>', url('http://127.0.0.1:5173')), true)
  assert.equal(matchHostPattern('<private>', url('http://10.1.2.3')), true)
  assert.equal(matchHostPattern('<private>', url('https://8.8.8.8')), false)
  assert.equal(isPrivateHostname('printer.local'), true)
})

test('blockedHosts wins over allowedHosts, and allowedHosts is a whitelist', () => {
  assert.deepEqual(hostDecision('https://example.com', policy()), { allowed: true })
  assert.equal(hostDecision('https://bank.example.com', policy(['*'], ['bank.example.com'])).allowed, false)
  assert.equal(hostDecision('https://github.com', policy(['<local>'])).allowed, false)
  assert.equal(hostDecision('http://localhost:3000', policy(['<local>'])).allowed, true)
  assert.equal(hostDecision('file:///c:/x', policy()).allowed, false)
  assert.throws(() => assertResultUrl('https://evil.test/', policy(['example.com'])), error => error.code === 'POLICY_DENIED')
  assert.doesNotThrow(() => assertResultUrl('chrome-error://chromewebdata/', policy(['example.com'])))
})

test('credential stores are never uploadable, and roots are enforced', () => {
  for (const path of ['C:\\Users\\u\\.ssh\\id_ed25519', '/home/u/.aws/credentials', '/repo/.env', '/repo/.env.local', 'C:\\keys\\server.pem', '/u/.git-credentials']) {
    assert.equal(isSensitivePath(path), true, path)
  }
  assert.equal(isSensitivePath('/repo/src/index.ts'), false)
  assert.equal(insideRoots('C:\\Work\\Repo\\img\\a.png', ['c:\\work\\repo'], true), true)
  assert.equal(insideRoots('C:\\Work\\Other\\a.png', ['c:\\work\\repo'], true), false)
  assert.equal(insideRoots('/work/repo/../secret', ['/work/repo'], false), false)
  assert.equal(insideRoots('/work/repo', ['/work/repo'], false), true)
})

test('risky actions are recognised in English, Russian and Chinese', () => {
  const risky = { confirmActions: 'risky', passwordFields: 'ask' }
  assert.match(riskOf({ role: 'button', name: 'Delete repository' }, risky, 'click'), /irreversible/)
  assert.match(riskOf({ role: 'button', name: 'Удалить аккаунт' }, risky, 'click'), /irreversible/)
  assert.match(riskOf({ role: 'button', name: '立即支付' }, risky, 'click'), /irreversible/)
  assert.equal(riskOf({ role: 'button', name: 'Save draft' }, risky, 'click'), undefined)
  assert.match(riskOf({ role: 'textbox', password: true }, risky, 'type'), /password/)
  assert.equal(riskOf({ role: 'textbox', password: true }, { ...risky, passwordFields: 'allow' }, 'type'), undefined)
  assert.match(riskOf({ role: 'presentation', tag: 'iframe', foreignFrame: 'js.stripe.com' }, risky, 'type'), /frame of another site/)
  assert.equal(riskOf({ role: 'presentation', tag: 'iframe', foreignFrame: 'js.stripe.com' }, { ...risky, confirmActions: 'never' }, 'type'), undefined)
  assert.equal(riskOf({ role: 'presentation', tag: 'iframe', foreignFrame: 'js.stripe.com' }, risky, 'click'), undefined)
  assert.match(riskOf({ role: 'link', name: 'Docs' }, { confirmActions: 'always', passwordFields: 'ask' }, 'click'), /click on link "Docs"/)
})

test('load failures are explained with their Chromium code', () => {
  assert.equal(describeLoadFailure(-102, '', 'http://localhost:1'), 'the connection was refused (is the server running?) (-102) while opening http://localhost:1')
  assert.equal(describeLoadFailure(-999, 'ERR_SOMETHING'), 'ERR_SOMETHING (-999)')
})
