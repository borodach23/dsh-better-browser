/**
 * The whole plugin in one process: the host half applied to a fake DSH host context, the
 * Desktop half loaded in a VM with a simulated right sidebar, and the client's fetch routed to
 * the host's real HTTP handlers. Tools are executed exactly as the agent runtime would.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as hostPlugin from '../../index.js'
import { createSidebar, loadClient } from './client-env.mjs'

export function createHost(config = {}, services = {}) {
  const tools = new Map()
  const routes = new Map()
  const disposers = []
  const approvals = []
  const attachments = []
  const defaults = {
    approval: { request: async (input) => { approvals.push(input.reason); return 'allowed-once' } },
    attachments: {
      saveImage: async (input) => {
        attachments.push(input)
        return { attachmentId: `att-${attachments.length}`, mediaType: input.mediaType, bytes: input.data.byteLength }
      },
    },
  }
  const all = { ...defaults, ...services }
  const listeners = []
  const ctx = {
    on: (name, callback) => {
      const entry = { name, callback }
      listeners.push(entry)
      return () => {
        const index = listeners.indexOf(entry)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path) } } },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    inject: (_names, fn) => fn(ctx),
    get: name => all[name],
    logger: { info() {}, warn() {} },
  }
  hostPlugin.apply(ctx, config)
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'http://127.0.0.1:41000')
    const route = routes.get(url.pathname)
    if (!route) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no route' } }), { status: 404 })
    const request = new Request(url.href, { method: init.method || 'GET', headers: init.headers, body: init.body, signal: init.signal })
    return await route.fetch(request)
  }
  return {
    tools,
    routes,
    approvals,
    attachments,
    fetch,
    /** Emit a host event, e.g. `session/event` with a `turn/end` record. */
    emit: (name, ...args) => { for (const entry of listeners.filter(item => item.name === name)) entry.callback(...args) },
    dispose: () => { for (const fn of disposers.splice(0).reverse()) fn() },
  }
}

/** Client-side DSH services the plugin entry injects. */
export function clientContext(sidebar, disposers = []) {
  return {
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    inject: (names, fn) => {
      if (names.includes('workspaces')) fn({ effect: f => f(), workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: [] }), subscribe: () => () => {} } } })
    },
    slots: { inject: (_name, fn) => fn(), register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: sidebar,
  }
}

/**
 * @param {object} options
 * @param {object} [options.config] - host plugin config.
 * @param {object} [options.services] - host services overriding the defaults.
 * @param {(env: object) => object} [options.createWebview]
 * @param {(lease: string, commands: object[]) => Promise<unknown>} [options.frameInput] - see loadClient.
 * @param {(lease: string, commands: object[]) => Promise<unknown[]>} [options.frameProfile] - see loadClient.
 * @param {(lease: string, commands: object[]) => Promise<unknown>} [options.frameEmulate] - see loadClient.
 * @param {(lease: string, features: string[]) => Promise<unknown>} [options.frameEarly] - see loadClient.
 * @param {(lease: string, plan: object) => Promise<{html5: boolean}>} [options.frameDrag] - see loadClient.
 * @param {(lease: string, request: object) => Promise<object>} [options.frameCookies] - see loadClient.
 * @param {(lease: string, request: object) => Promise<object>} [options.frameNetwork] - see loadClient.
 * @param {(lease: string, request: object) => Promise<object>} [options.frameFetch] - see loadClient.
 * @param {(lease: string, request: object) => Promise<object>} [options.frameFrames] - see loadClient.
 * @param {number} [options.patchLevel] - see loadClient.
 */
export async function createStack({ config = {}, services = {}, createWebview, frameInput, frameProfile, frameEmulate, frameEarly, frameDrag, frameCookies, frameNetwork, frameFetch, frameFrames, patchLevel } = {}) {
  const captureDir = mkdtempSync(join(tmpdir(), 'dbb-stack-'))
  const host = createHost({ captureDir, ...config }, services)
  const client = loadClient({ fetch: host.fetch, createWebview, frameInput, frameProfile, frameEmulate, frameEarly, frameDrag, frameCookies, frameNetwork, frameFetch, frameFrames, patchLevel })
  const sidebar = createSidebar(client)
  const clientDisposers = []
  client.api.plugin.apply(clientContext(sidebar.sidebar, clientDisposers))
  const deadline = Date.now() + 5000
  while (client.api.transport.epoch === 0) {
    if (Date.now() > deadline) throw new Error('the client did not connect to the host')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const controller = new AbortController()
  const exec = name => ({ agent: { session: { id: 's1' } }, signal: controller.signal, name: `browser_${name}`, callId: `call-${name}` })
  const tool = async (name, args = {}) => {
    const def = host.tools.get(`browser_${name}`)
    if (!def) throw new Error(`no tool browser_${name}`)
    const value = await def.execute(args, exec(name))
    return { value, text: JSON.stringify(def.output.render(args, value)) }
  }
  const stop = () => {
    controller.abort()
    for (const dispose of clientDisposers.splice(0).reverse()) dispose()
    host.dispose()
    rmSync(captureDir, { recursive: true, force: true })
  }
  return { host, client, sidebar, tool, stop, captureDir }
}
