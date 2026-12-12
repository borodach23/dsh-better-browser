/** axe-core, the accessibility rules engine browser_audit runs in the page, read from the installed package. */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

let loaded

/**
 * The script of axe-core and its version, read once; undefined when the package is not installed.
 * @returns {Promise<{version: string, bytes: Uint8Array} | undefined>}
 */
export function axeScript() {
  loaded ??= (async () => {
    try {
      const require = createRequire(import.meta.url)
      const { version } = JSON.parse(await readFile(require.resolve('axe-core/package.json'), 'utf8'))
      const bytes = new Uint8Array(await readFile(require.resolve('axe-core/axe.min.js')))
      return typeof version === 'string' && bytes.byteLength > 0 ? { version, bytes } : undefined
    } catch {
      return undefined
    }
  })()
  return loaded
}
