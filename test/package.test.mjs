import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { importDshPackage, locatePackage, packageEntry } from '../lib/dsh-packages.js'
import { DEFAULTS } from '../lib/config.js'
import { loadClient } from './support/client-env.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const urlOf = file => pathToFileURL(realpathSync(file)).href

/** A stand-in for schemastery that keeps each node's type, meta and children. */
const SCHEMASTERY_STUB = `
const node = (type, extra = {}) => {
  const self = { type, ...extra, meta: {} }
  for (const name of ['default', 'description', 'min', 'max', 'pattern']) self[name] = value => { self.meta[name] = value; return self }
  self.volatile = () => { self.meta.volatile = true; return self }
  return self
}
export default {
  object: dict => ({ ...node('object', { dict }), copy: 'provided' }),
  union: list => node('union', { list }),
  const: value => node('const', { value }),
  natural: () => node('natural'),
  boolean: () => node('boolean'),
  string: () => node('string'),
  array: inner => node('array', { inner }),
}
`

const HARNESS_ERROR_STUB = `
export class HarnessError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'HarnessError'
    this.code = code
  }
}
`

async function writePackage(folder, name, files, exports) {
  const dir = join(folder, 'node_modules', ...name.split('/'))
  await mkdir(join(dir, 'lib'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, type: 'module', exports }))
  for (const [file, text] of Object.entries(files)) await writeFile(join(dir, file), text)
  return dir
}

describe('packages DSH provides', () => {
  let tmp
  let entry

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'dbb-packages-'))
    entry = join(tmp, 'dsh', 'host', 'lib', 'index.js')
    await mkdir(dirname(entry), { recursive: true })
    await writeFile(entry, '')
    await writePackage(join(tmp, 'dsh'), '@dbb-test/provided', { 'lib/index.mjs': 'export default { copy: "dsh" }\n', 'lib/index.cjs': 'module.exports = { copy: "cjs" }\n' }, {
      '.': { types: './lib/index.d.ts', import: './lib/index.mjs', require: './lib/index.cjs' },
      './package.json': './package.json',
    })
    await writePackage(join(tmp, 'broken'), '@dbb-test/provided', { 'lib/index.mjs': 'throw new Error("broken copy")\n' }, { '.': { import: './lib/index.mjs' } })
    await writeFile(join(tmp, 'broken', 'entry.js'), '')
  })

  after(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  test('the entry an ESM import loads follows the export conditions', () => {
    assert.equal(packageEntry({ exports: { '.': { types: './lib/index.d.ts', import: './lib/index.mjs', require: './lib/index.cjs' } } }), './lib/index.mjs')
    assert.equal(packageEntry({ exports: { '.': { types: './lib/index.d.ts', default: './lib/index.js' }, './package.json': './package.json' } }), './lib/index.js')
    assert.equal(packageEntry({ exports: './main.js' }), './main.js')
    assert.equal(packageEntry({ exports: { import: './a.mjs', require: './a.cjs' } }), './a.mjs', 'conditions without subpaths name the root')
    assert.equal(packageEntry({ exports: { '.': { node: { import: './node.mjs' }, default: './any.js' } } }), './node.mjs')
    assert.equal(packageEntry({ exports: { '.': [{ worker: './w.js' }, './fallback.js'] } }), './fallback.js')
    assert.equal(packageEntry({ exports: { '.': { require: './only.cjs' } } }), undefined, 'a package an ESM import cannot load')
    assert.equal(packageEntry({ exports: { '.': 'lib/no-dot.js' } }), undefined, 'targets must start with ./')
    assert.equal(packageEntry({ main: 'lib/main.js' }), 'lib/main.js')
    assert.equal(packageEntry({}), 'index.js')
  })

  test('a package is found in the node_modules above a file or a folder', () => {
    const expected = urlOf(join(tmp, 'dsh', 'node_modules', '@dbb-test', 'provided', 'lib', 'index.mjs'))
    assert.equal(locatePackage('@dbb-test/provided', entry), expected)
    assert.equal(locatePackage('@dbb-test/provided', join(tmp, 'dsh')), expected)
    assert.equal(locatePackage('@dbb-test/absent', entry), undefined)
    assert.equal(locatePackage('@dbb-test/provided', join(tmp, 'missing', 'file.js')), undefined)
  })

  test('a linked package resolves to its real folder, the module Node already loaded from there', async (t) => {
    const link = join(tmp, 'profile', 'node_modules', '@dbb-test', 'provided')
    await mkdir(dirname(link), { recursive: true })
    try {
      await symlink(join(tmp, 'dsh', 'node_modules', '@dbb-test', 'provided'), link, 'junction')
    } catch (error) {
      t.skip(`cannot create a link here: ${error.code}`)
      return
    }
    assert.equal(locatePackage('@dbb-test/provided', join(tmp, 'profile')), urlOf(join(tmp, 'dsh', 'node_modules', '@dbb-test', 'provided', 'lib', 'index.mjs')))
  })

  test('the plugin\'s own resolution comes first', async () => {
    const calls = []
    const module = await importDshPackage('@dbb-test/provided', { argv: [process.execPath, entry], load: async (specifier) => { calls.push(specifier); return { own: true } } })
    assert.deepEqual(module, { own: true })
    assert.deepEqual(calls, ['@dbb-test/provided'])
  })

  test('a linked checkout takes the copy beside the paths DSH was started with', async () => {
    const module = await importDshPackage('@dbb-test/provided', { argv: [process.execPath, 'relative/is-ignored', join(tmp, 'nowhere', 'x.js'), entry] })
    assert.equal(module.default.copy, 'dsh')
  })

  test('a copy that fails to load is passed over for the next one', async () => {
    const module = await importDshPackage('@dbb-test/provided', { argv: [process.execPath, join(tmp, 'broken', 'entry.js'), entry] })
    assert.equal(module.default.copy, 'dsh')
  })

  test('without any copy the plugin\'s own resolution error comes back', async () => {
    await assert.rejects(importDshPackage('@dbb-test/absent', { argv: [process.execPath, entry] }), error => error.code === 'ERR_MODULE_NOT_FOUND')
  })

  test('a linked checkout gets its settings schema and error type from DSH', async (t) => {
    if (existsSync(join(root, 'node_modules', '@deepseek-ai', 'schemastery'))) {
      t.skip('this checkout has its own @deepseek-ai/schemastery')
      return
    }
    const dsh = join(tmp, 'linked')
    const hostEntry = join(dsh, 'host', 'lib', 'index.js')
    await mkdir(dirname(hostEntry), { recursive: true })
    await writeFile(hostEntry, '')
    await writePackage(dsh, '@deepseek-ai/schemastery', { 'lib/index.mjs': SCHEMASTERY_STUB }, { '.': { import: './lib/index.mjs' } })
    await writePackage(dsh, '@deepseek-ai/dsh-error', { 'lib/index.js': HARNESS_ERROR_STUB }, { '.': { default: './lib/index.js' } })
    const code = `
      const plugin = await import(${JSON.stringify(pathToFileURL(join(root, 'index.js')).href)})
      const errors = await import(${JSON.stringify(pathToFileURL(join(root, 'lib', 'errors.js')).href)})
      const failure = errors.toToolError(Object.assign(new Error('boom'), { code: 'STALE_REF' }))
      const dict = plugin.Config?.dict ?? {}
      console.log(JSON.stringify({ copy: plugin.Config?.copy, fields: Object.keys(dict).length, volatile: Object.values(dict).every(field => field.meta.volatile === true), error: failure.name, code: failure.code }))
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code, hostEntry], { cwd: tmp, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout.trim().split('\n').pop())
    assert.deepEqual(report, { copy: 'provided', fields: Object.keys(DEFAULTS).length, volatile: true, error: 'HarnessError', code: 'STALE_REF' })
  })
})

describe('the plugin\'s page in DSH', () => {
  const localeDir = join(root, 'locale')
  const locales = Object.fromEntries(readdirSync(localeDir).filter(name => name.endsWith('.json')).map(name => [name.slice(0, -5), JSON.parse(readFileSync(join(localeDir, name), 'utf8'))]))
  const detailPaths = { en: 'docs/DETAIL.md', ru: 'docs/DETAIL.ru.md' }

  test('the manifest exports the locale files and packs them with the documents', () => {
    assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
    assert.ok(manifest.files.includes('locale/*.json'))
    assert.ok(manifest.files.includes('docs'))
    assert.equal(manifest.icon, 'docs/icon.svg')
    assert.match(readFileSync(join(root, manifest.icon), 'utf8'), /^<svg\b/)
    assert.equal(manifest.description, locales.en.meta.description)
  })

  test('every locale file is named by a language and declares its description and document', () => {
    assert.deepEqual(Object.keys(locales).sort(), ['en', 'ru'])
    for (const [language, file] of Object.entries(locales)) {
      assert.match(language, /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
      assert.equal(typeof file.meta, 'object')
      assert.equal(file.meta.title, undefined, 'the title stays the package name the instructions use')
      assert.equal(typeof file.meta.description, 'string')
      assert.match(file.meta.description, /^\S[^\r\n]{0,88}\S$/u, `${language}: one short summary`)
      assert.equal(file.meta.detail, detailPaths[language])
      assert.ok(existsSync(join(root, file.meta.detail)), `${language}: ${file.meta.detail} exists`)
    }
  })

  test('localized guides use the actual menu, handoff and security labels', () => {
    const { api } = loadClient()
    for (const [language, path] of Object.entries(detailPaths)) {
      const labels = api.STRINGS[language]
      const guide = readFileSync(join(root, path), 'utf8')
      assert.ok(locales[language].meta.description.includes(labels['tab.title']), `${language}: tab name`)
      for (const key of [
        'tab.title', 'more', 'menu.devices', 'menu.capture', 'menu.tools', 'menu.data', 'design.tool.note',
        'lock.take', 'lock.share', 'paused.resume', 'takeover.done', 'takeover.cancel',
        'settings.title', 'settings.preset.default', 'settings.preset.full',
      ]) {
        assert.ok(labels[key] && guide.includes(labels[key]), `${path}: ${key} (${labels[key]})`)
      }
      for (const term of ['Ctrl+Shift+C', 'Ctrl+Shift+S', 'Enter', 'Esc', 'CAPTCHA', 'docs/REFERENCE.md']) {
        assert.ok(guide.includes(term), `${path}: ${term}`)
      }
    }
  })

  test('each DSH guide embeds the bundled preview with alternative text', () => {
    for (const path of Object.values(detailPaths)) {
      const guide = readFileSync(join(root, path), 'utf8')
      const images = [...guide.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)]
      assert.deepEqual(images.map(match => match[2]), ['preview.svg'], `${path}: offline preview`)
      assert.ok(images[0][1].trim(), `${path}: alternative text`)
      assert.ok(statSync(join(root, dirname(path), 'preview.svg')).isFile())
    }
  })

  test('the preview is a self-contained, text-free SVG of the DSH size', () => {
    const file = join(root, 'docs', 'preview.svg')
    const svg = readFileSync(file, 'utf8')
    assert.ok(statSync(file).size < 1024 * 1024)
    const rootTag = svg.match(/^<svg\b[^>]*>/)?.[0] ?? ''
    assert.match(rootTag, /\bwidth="640"/)
    assert.match(rootTag, /\bheight="300"/)
    assert.match(rootTag, /\bviewBox="0 0 640 300"/)
    assert.doesNotMatch(svg, /<(?:text|script|style|foreignObject|image|animate\w*|set)\b/i)
    assert.doesNotMatch(svg, /\son[a-z]+\s*=/i, 'no event handlers')
    assert.doesNotMatch(svg, /href\s*=|url\(|@import/i, 'no external resources')
  })
})

describe('GitHub documentation', () => {
  test('market graphics and installation metadata are consistent with the bundle', () => {
    const { api } = loadClient()
    assert.equal(manifest.name, 'dsh-better-browser')
    assert.equal(api.PLUGIN_ID, manifest.name)
    assert.equal(api.CLIENT_VERSION, manifest.version)
    const patch = readFileSync(join(root, manifest.dsh.bundle.patch), 'utf8')
    assert.match(patch, /id: better-browser\b/)
    assert.ok(patch.includes(`name: ${manifest.name}`))
    const repo = `${manifest.author}/${manifest.name}`
    assert.ok(manifest.repository.url.endsWith(`${repo}.git`))
    const entry = readFileSync(join(root, 'market', `${repo.replace('/', '__')}.yml`), 'utf8')
    assert.equal(entry.split(/\r?\n/, 1)[0], `url: https://github.com/${repo}`)
    assert.match(entry, /^category: browser$/m)
    assert.ok(entry.includes(`https://raw.githubusercontent.com/${repo}/main/docs/icon.png`))
    const images = JSON.parse(readFileSync(join(root, 'screenshots.json'), 'utf8'))
    assert.ok(images.length >= 1 && images.length <= 8)
    assert.equal(new Set(images).size, images.length)
    for (const file of ['docs/icon.png', ...images]) {
      assert.match(file, /^docs\/[a-z.]+\.png$/)
      const data = readFileSync(join(root, file))
      assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', file)
      const size = [data.readUInt32BE(16), data.readUInt32BE(20)]
      if (file === 'docs/icon.png') assert.deepEqual(size, [512, 512])
      else assert.ok(size[0] >= 900 && size[1] >= 600, file)
    }
  })

  test('quick starts link to each other, the localized screenshot and the shared reference', () => {
    const pages = { en: 'README.md', ru: 'README.ru.md' }
    for (const [language, path] of Object.entries(pages)) {
      const page = readFileSync(join(root, path), 'utf8')
      assert.ok(manifest.files.includes(path), `${path} is packaged`)
      assert.match(page, /^dsh plugin --profile desktop add github:borodach23\/dsh-better-browser$/m)
      assert.ok(page.includes(`](${pages[language === 'en' ? 'ru' : 'en']})`), `${path}: language switch`)
      assert.ok(page.includes(`](docs/browser.${language}.png)`), `${path}: screenshot`)
      assert.ok(page.includes(`](docs/design.${language}.png)`), `${path}: annotated screenshot`)
      assert.ok(page.includes('Shift+Enter'), `${path}: multiline notes`)
      assert.ok(page.includes('](docs/REFERENCE.md)'), `${path}: reference`)
    }
  })

  test('the reference lists every current setting exactly once', () => {
    const reference = readFileSync(join(root, 'docs', 'REFERENCE.md'), 'utf8')
    const keys = [...reference.matchAll(/^\|\s*`(\w+)`\s*\|/gm)].map(match => match[1])
    assert.deepEqual(keys.sort(), Object.keys(DEFAULTS).sort())
  })
})
