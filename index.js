/**
 * dsh-better-browser — host half.
 *
 * Registers the `browser_*` agent tools and the `/api/better-browser/*` bridge routes. The Desktop
 * half (`client.js`) owns the browser tab in the right sidebar and executes the commands the tools
 * queue here. Optional services are read lazily: approval (risky actions), attachments (images for
 * the model), skills (the bundled workflow skill) and workingDirectory (uploads and captures).
 * Session events tell the Desktop half when an agent turn ends, so the tab it locked is released.
 */
import { readFileSync } from 'node:fs'
import { BridgeCore } from './lib/bridge.js'
import { CaptureStore, captureRoot } from './lib/captures.js'
import { clientSettings, createConfigSchema, resolveConfig } from './lib/config.js'
import { PLUGIN_NAME } from './lib/constants.js'
import { importDshPackage } from './lib/dsh-packages.js'
import { preloadHarnessError } from './lib/errors.js'
import { createGate } from './lib/approval.js'
import { PROXY_PASSWORD_REF, ProxyService } from './lib/proxy.js'
import { registerRoutes } from './lib/routes.js'
import { liveSkill } from './lib/skill.js'
import { registerTools } from './lib/tools/index.js'
import { Transfers } from './lib/transfers.js'
import { watchTurns } from './lib/turns.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = PLUGIN_NAME

/**
 * Services the plugin cannot work without. `connection` is injected around the routes only (see
 * apply), not here: the DSH window being minimized can drop and restore that service, and a hard
 * dependency would reload the whole plugin, dispose the bridge and reopen every tab at its start URL.
 */
export const inject = ['tools']

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

let schemastery
try {
  schemastery = (await importDshPackage('@deepseek-ai/schemastery')).default
} catch {
  // The plugin still loads and resolveConfig validates the raw row, but DSH can neither check edits
  // nor serve the settings to the plugin's page.
  schemastery = undefined
}

/** Settings schema DSH validates edits with and serves to the plugin's page (when schemastery is available). */
export const Config = schemastery === undefined ? undefined : createConfigSchema(schemastery)

await preloadHarnessError()

/** @returns {string[]} top-level settings named by the paths of a `loader/volatile-update`. */
function changedKeys(paths) {
  return [...new Set((Array.isArray(paths) ? paths : []).map(path => (Array.isArray(path) ? path[0] : path)).filter(key => typeof key === 'string'))]
}

function announcePreset(ctx, preset) {
  if (preset === 'full') ctx.logger?.warn?.('dsh-better-browser: full access is on: the agent acts, runs scripts, reads stored values, types passwords, uploads and downloads files and saves sign-ins without asking')
  else ctx.logger?.info?.('dsh-better-browser: the default security template is on')
}

/**
 * @param {any} ctx - host Cordis context.
 * @param {Record<string, unknown>} rawConfig - plugin row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig, { warn: message => ctx.logger?.warn?.(message) })
  const proxy = new ProxyService({ ctx, config, onChange: () => core.pushSettings(), log: { warn: message => ctx.logger?.warn?.(message) } })
  const core = new BridgeCore({ config, settings: () => ({ ...clientSettings(config), ...proxy.clientState() }) })
  const fileRoot = () => captureRoot(config.captureDir, undefined)
  const captures = new CaptureStore({ root: fileRoot })
  const transfers = new Transfers()
  const gate = createGate(ctx, config)

  // The bridge core (command queues, in-flight waiters) and the browser tabs the window tracks must
  // survive a flap of the connection service. So the core lives for the plugin's whole lifetime,
  // while only the routes are bound to connection and rebind when it returns; a reconnect no longer
  // disposes the core or reopens tabs.
  ctx.effect(() => () => {
    core.dispose()
    transfers.dispose()
    proxy.dispose()
  }, 'dsh-better-browser: bridge')
  // A password changed in the credential store itself (another DSH page, the file) must reach the
  // tabs too: connections through the old login are closed and sign in again.
  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return () => {}
    const dispose = ctx.on('credentials/reference-updated', (ref) => {
      if (ref === PROXY_PASSWORD_REF) proxy.passwordChanged()
    })
    return typeof dispose === 'function' ? dispose : () => {}
  }, 'dsh-better-browser: proxy password')
  // The plugin ships its own settings page (client.js), so DSH must not generate one for it.
  ctx.inject(['settings'], (scope) => {
    const settings = scope.settings
    if (typeof settings?.configure !== 'function' || ctx.fiber === undefined) return
    scope.effect(() => settings.configure({ auto: false }, ctx.fiber), 'dsh-better-browser: settings page')
  })
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => registerRoutes(scope, { core, captures, transfers, fileRoot, version: VERSION, proxy }), 'dsh-better-browser: routes')
  })
  ctx.effect(() => watchTurns(ctx, core), 'dsh-better-browser: turns')
  const tools = registerTools({ ctx, config, core, gate, captures, transfers, proxy })
  const skill = liveSkill(ctx, () => config.toolPrefix)

  // Every field is volatile, so an edit never reloads the plugin: Loader commits the new values and
  // names them here. Tools whose description or schema changed are registered again, the skill
  // follows the prefix, and the windows get the settings at once.
  let preset = config.securityPreset
  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return () => {}
    const dispose = ctx.on('loader/volatile-update', (paths) => {
      try {
        const touched = tools.sync()
        skill.sync()
        proxy.sync()
        core.pushSettings()
        ctx.logger?.info?.(`dsh-better-browser: settings changed (${changedKeys(paths).join(', ') || 'unknown'})${touched.length > 0 ? `; tools registered again: ${touched.join(', ')}` : ''}`)
        if (config.securityPreset !== preset) {
          preset = config.securityPreset
          announcePreset(ctx, preset)
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-better-browser: applying a settings edit failed: ${error?.message ?? error}`)
      }
    })
    return typeof dispose === 'function' ? dispose : () => {}
  }, 'dsh-better-browser: live settings')
  ctx.logger?.info?.(`dsh-better-browser ${VERSION}: ${tools.names().length} tools, mode ${config.mode}, cookies per ${config.cookieScope}, security template ${config.securityPreset}, proxy ${config.proxyMode}`)
  if (Config === undefined) ctx.logger?.warn?.('dsh-better-browser: @deepseek-ai/schemastery could not be loaded, so the plugin\'s page in DSH cannot show or save its settings; they come from cordis.patch.yml only')
  if (preset === 'full') announcePreset(ctx, preset)
}
