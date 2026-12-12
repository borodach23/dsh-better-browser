/** Registers the bundled agent skill that teaches the browser workflow. */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Parse the flat YAML frontmatter of SKILL.md.
 * @param {string} raw
 * @returns {{name: string, description: string, whenToUse?: string, body: string} | undefined}
 */
export function parseSkill(raw) {
  const source = String(raw).replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  if (!source.startsWith('---\n')) return undefined
  const end = source.indexOf('\n---\n', 4)
  if (end < 0) return undefined
  const data = {}
  for (const line of source.slice(4, end).split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    let value = line.slice(colon + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    if (key !== '' && value !== '') data[key] = value
  }
  if (typeof data.name !== 'string' || typeof data.description !== 'string') return undefined
  return {
    name: data.name,
    description: data.description,
    ...(typeof data.whenToUse === 'string' ? { whenToUse: data.whenToUse } : {}),
    body: source.slice(end + 5).trim(),
  }
}

/**
 * Register `skills/better-browser/SKILL.md` when the skills service exists. Never throws: the
 * tools work without the skill.
 * @param {any} ctx
 * @param {string} toolPrefix - substituted for `browser_` when the prefix was changed.
 */
export function registerSkill(ctx, toolPrefix) {
  let skills
  try {
    skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
  } catch {
    skills = undefined
  }
  if (skills === undefined || skills === null || typeof skills.register !== 'function') return undefined
  try {
    const skillDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'better-browser')
    const file = join(skillDir, 'SKILL.md')
    const parsed = parseSkill(readFileSync(file, 'utf8'))
    if (parsed === undefined) {
      ctx.logger?.warn?.('dsh-better-browser: SKILL.md frontmatter is incomplete; skill not registered')
      return undefined
    }
    // Discovery metadata and the workflow must name the same tools, including the wildcard.
    const withPrefix = text => text.replace(/\bbrowser_(?=[a-z*])/g, toolPrefix)
    return skills.register({
      name: parsed.name,
      description: withPrefix(parsed.description),
      ...(parsed.whenToUse === undefined ? {} : { whenToUse: withPrefix(parsed.whenToUse) }),
      content: withPrefix(parsed.body),
      source: 'bundled',
      path: file,
      resourceBase: { kind: 'directory', path: skillDir },
      invocation: { modelInvocable: true, userInvocable: true },
    })
  } catch (error) {
    ctx.logger?.warn?.(`dsh-better-browser: skill not registered: ${String(error?.message ?? error)}`)
    return undefined
  }
}

/**
 * Keep the skill registered under the current tool prefix for the plugin's lifetime.
 * @param {any} ctx
 * @param {() => string} prefixOf - reads the live toolPrefix setting.
 * @returns {{sync: () => boolean}} `sync` registers the skill again when the prefix changed.
 */
export function liveSkill(ctx, prefixOf) {
  let prefix = prefixOf()
  let dispose = registerSkill(ctx, prefix)
  if (typeof ctx.effect === 'function') ctx.effect(() => () => { if (typeof dispose === 'function') dispose() }, 'dsh-better-browser: skill')
  return {
    sync() {
      const next = prefixOf()
      if (next === prefix) return false
      if (typeof dispose === 'function') dispose()
      prefix = next
      dispose = registerSkill(ctx, next)
      return true
    },
  }
}
