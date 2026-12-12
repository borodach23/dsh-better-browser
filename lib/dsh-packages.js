/**
 * Packages the running DSH provides to plugins (`@deepseek-ai/schemastery`, `@deepseek-ai/dsh-error`).
 * An installed plugin resolves them from the profile like any dependency. A checkout installed with
 * `link:` resolves from its own folder, where they are absent, so they are then looked up beside the
 * paths DSH started its Host with: its own entry script first, so the copy is the one DSH uses.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Export conditions an ESM `import` matches in Node; the first matching key of a target wins. */
const CONDITIONS = new Set(['import', 'node', 'default'])

/**
 * @param {unknown} target - a package `exports` target.
 * @returns {string | undefined} the package-relative file an ESM import of it loads.
 */
function exportTarget(target) {
  if (typeof target === 'string') return target.startsWith('./') ? target : undefined
  if (Array.isArray(target)) {
    for (const item of target) {
      const found = exportTarget(item)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (target === null || typeof target !== 'object') return undefined
  for (const [condition, value] of Object.entries(target)) {
    if (!CONDITIONS.has(condition)) continue
    const found = exportTarget(value)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * @param {Record<string, any>} manifest - a parsed package.json.
 * @returns {string | undefined} the root entry an ESM import of the package loads, relative to its folder.
 */
export function packageEntry(manifest) {
  const { exports } = manifest
  if (exports === undefined) return typeof manifest.main === 'string' && manifest.main !== '' ? manifest.main : 'index.js'
  const bySubpath = exports !== null && typeof exports === 'object' && !Array.isArray(exports) && Object.keys(exports).some(key => key.startsWith('.'))
  return exportTarget(bySubpath ? exports['.'] : exports)
}

/**
 * Find a package the way Node looks it up from a file: in every `node_modules` above it.
 * @param {string} specifier - a package name such as `@deepseek-ai/schemastery`.
 * @param {string} base - an absolute file or folder path to look up from.
 * @returns {string | undefined} the file URL of the package's ESM entry, symlinks resolved as Node does.
 */
export function locatePackage(specifier, base) {
  let from
  try {
    from = statSync(base).isDirectory() ? join(base, 'index.js') : base
  } catch {
    return undefined
  }
  for (const folder of createRequire(from).resolve.paths(specifier) ?? []) {
    const root = join(folder, ...specifier.split('/'))
    const manifest = join(root, 'package.json')
    if (!existsSync(manifest)) continue
    let entry
    try {
      entry = packageEntry(JSON.parse(readFileSync(manifest, 'utf8')))
    } catch {
      return undefined
    }
    if (entry === undefined) return undefined
    const file = join(root, entry)
    try {
      return pathToFileURL(realpathSync(file)).href
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Import a package DSH provides: through the plugin's own resolution, else from beside each
 * absolute path among the process arguments.
 * @param {string} specifier - a package name.
 * @param {{argv?: readonly string[], load?: (specifier: string) => Promise<any>}} [options] - seams for tests.
 * @returns {Promise<any>} the module namespace.
 * @throws {unknown} the plugin's own resolution error when no other copy loads either.
 */
export async function importDshPackage(specifier, { argv = process.argv, load = name => import(name) } = {}) {
  try {
    return await load(specifier)
  } catch (error) {
    for (const base of argv.slice(1)) {
      if (typeof base !== 'string' || !isAbsolute(base)) continue
      const url = locatePackage(specifier, base)
      if (url === undefined) continue
      try {
        return await load(url)
      } catch {
        // Another argument may lead to a copy that loads.
      }
    }
    throw error
  }
}
