/** One deterministic source graph for the shipping bundle, VM tests and Chromium preview.
 * The guest must remain a single self-contained function: Electron serializes it by value. */
import { readdirSync, readFileSync } from 'node:fs'

const client = new URL('../client/', import.meta.url)
const marker = '  // @guest-modules'

function fragments(folder) {
  const names = readdirSync(folder).filter(name => /^\d{2}-[a-z0-9-]+\.js$/.test(name)).sort()
  if (!names.length) throw new Error(`No client fragments in ${folder.pathname}`)
  return names.map(name => ({
    name,
    source: readFileSync(new URL(name, folder), 'utf8').replace(/\r\n/g, '\n').trimEnd(),
  }))
}

const modules = fragments(client)
const guest = fragments(new URL('guest/', client))
const runtime = modules.find(item => item.name === '30-guest.js')
if (runtime?.source.split(marker).length !== 2) throw new Error('Expected one guest module slot in 30-guest.js')
const guestBody = guest.map(({ name, source }) => `  // ---- client/guest/${name} ----\n${source}`).join('\n\n')
runtime.source = runtime.source.replace(marker, () => guestBody)

export const fragmentCount = modules.length + guest.length
const source = modules.map(({ name, source }) => `// ---- client/${name} ----\n${source}`).join('\n\n')
export function fragmentSource() { return source }
