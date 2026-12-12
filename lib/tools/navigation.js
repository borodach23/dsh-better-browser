/** Navigation tools: open pages, move through history, manage tabs, wait for conditions. */
import { assertHostAllowed, normalizeUrl, truncate } from '../policy.js'
import { fail } from '../errors.js'
import { bool, int, obj, oneOf, str } from '../schema.js'
import { pageLine, untrusted } from '../render.js'
import { P, sessionCandidates } from './kit.js'

const PROFILE = str('Case-insensitive profile for a new tab. Separates site data from other profiles; sharing depends on cookieScope.', { pattern: '^[A-Za-z0-9_-]{1,32}$', maxLength: 32 })

/** Describe the existing navigation gate for tools that submit URLs. */
export function navigationNote(config) {
  if (config.confirmNavigation === 'always') return 'Each web address requires approval.'
  if (config.confirmNavigation === 'new-host') return 'Each host (including port) requires approval once per chat.'
  return 'Site restrictions apply; no navigation prompt.'
}

/** Explain the load outcome a navigation command reports. */
function loadNote(value) {
  if (value?.loading === true) return ' The page is still loading; wait for readiness or take a fresh snapshot.'
  if (value?.blocked === true) return ' The final address is outside the allowed sites, so the page is inert for the agent.'
  return ''
}

/** @param {ReturnType<typeof import('./kit.js').createKit>} kit */
export function navigationTools(kit) {
  const { config, gate } = kit

  /** Validate an agent-supplied address against scheme and host policy, asking when configured. */
  async function admit(exec, url) {
    const href = normalizeUrl(url)
    assertHostAllowed(href, config)
    await gate.confirmNavigation(exec, sessionCandidates(exec)[0], href)
    return href
  }

  return [
    {
      suffix: 'navigate',
      description: `Open a page in DSH and report the tab, URL, title and load state. Creates a tab if needed; newTab or profile requests a new one. ${navigationNote(config)}`,
      parameters: obj({
        url: str('HTTP(S) URL or host such as "localhost:5173". No embedded credentials.'),
        tabId: P.tabId,
        newTab: bool('Open in a new tab instead of the active one.'),
        profile: PROFILE,
        waitUntil: oneOf(['load', 'domcontentloaded', 'commit'], 'When to return: after load (default), DOMContentLoaded, or as soon as navigation commits.'),
        screenshotAfter: P.screenshotAfter,
      }, ['url']),
      async execute(args, exec) {
        const href = await admit(exec, args.url)
        return await kit.afterShot(exec, args, await kit.run(exec, 'open', { url: href, tabId: args.tabId, newTab: args.newTab === true || args.profile !== undefined, ...(args.profile === undefined ? {} : { profile: args.profile }), waitUntil: args.waitUntil ?? 'load' }))
      },
      render: (args, value) => kit.withShot(`Opened ${pageLine(value)}.${value.newTab ? ` (new tab${args.profile ? ` in profile "${args.profile.toLowerCase()}"` : ''})` : ''}${loadNote(value)}`, value),
    },
    {
      suffix: 'navigate_back',
      description: 'Go back one history entry in the tab, or report that there is no previous page.',
      parameters: obj({ tabId: P.tabId, screenshotAfter: P.screenshotAfter }),
      async execute(args, exec) {
        return await kit.afterShot(exec, args, await kit.run(exec, 'history', { tabId: args.tabId, direction: 'back' }))
      },
      render: (_args, value) => kit.withShot(value.moved === false ? 'There is no previous page in this tab.' : `Now at ${pageLine(value)}.${loadNote(value)}`, value),
    },
    {
      suffix: 'navigate_forward',
      description: 'Go forward one history entry in the tab, or report that there is no next page.',
      parameters: obj({ tabId: P.tabId, screenshotAfter: P.screenshotAfter }),
      async execute(args, exec) {
        return await kit.afterShot(exec, args, await kit.run(exec, 'history', { tabId: args.tabId, direction: 'forward' }))
      },
      render: (_args, value) => kit.withShot(value.moved === false ? 'There is no next page in this tab.' : `Now at ${pageLine(value)}.${loadNote(value)}`, value),
    },
    {
      suffix: 'reload',
      description: 'Reload the current page. Unsaved form input may be lost.',
      parameters: obj({ tabId: P.tabId, ignoreCache: bool('Request a hard reload without the HTTP cache.'), screenshotAfter: P.screenshotAfter }),
      async execute(args, exec) {
        return await kit.afterShot(exec, args, await kit.run(exec, 'reload', { tabId: args.tabId, ignoreCache: args.ignoreCache === true }))
      },
      render: (_args, value) => kit.withShot(`Reloaded ${pageLine(value)}.${loadNote(value)}`, value),
    },
    {
      suffix: 'tabs',
      description: `List or manage this chat's tabs, including popups. Returns tab IDs and marks the active tab. ${navigationNote(config)}`,
      parameters: obj({
        action: oneOf(['list', 'new', 'select', 'close'], 'list shows tabs; new opens one with optional url and profile; select activates a tab; close removes it.'),
        tabId: str('Required for select and close.'),
        url: str('Optional web address for new.'),
        profile: PROFILE,
      }, ['action']),
      concurrent: false,
      async execute(args, exec) {
        if ((args.action === 'select' || args.action === 'close') && (args.tabId === undefined || args.tabId === '')) {
          throw fail('INVALID_ARGS', `tabId is required for action "${args.action}"`)
        }
        if (args.profile !== undefined && args.action !== 'new') throw fail('INVALID_ARGS', 'profile applies to action "new" only')
        const url = args.action === 'new' && args.url !== undefined ? await admit(exec, args.url) : undefined
        return await kit.run(exec, 'tabs', { action: args.action, tabId: args.tabId, ...(url === undefined ? {} : { url }), ...(args.profile === undefined ? {} : { profile: args.profile }) }, { checkUrl: false })
      },
      render: (args, value) => {
        const tabs = Array.isArray(value.tabs) ? value.tabs : []
        const lines = tabs.map(tab => `${tab.active ? '*' : ' '} ${tab.tabId}${tab.profile ? ` [profile ${tab.profile}]` : ''}${tab.openedBy ? ` [popup of ${tab.openedBy}]` : ''}${tab.proxy ? ` [proxy ${truncate(String(tab.proxy), 160)}]` : ''}  ${truncate(tab.title || '(untitled)', 80)} — ${truncate(tab.url || 'about:blank', 200)}${tab.loading ? ' (loading)' : ''}${tab.visible ? '' : ' (hidden)'}`)
        const head = args.action === 'list' ? `${tabs.length} tab(s) in this chat:` : `Done (${args.action}). ${tabs.length} tab(s) now:`
        return tabs.length === 0 ? `This chat has no browser tabs. Use ${kit.name('navigate')} to open one.` : `${head}\n${lines.join('\n')}`
      },
    },
    {
      suffix: 'wait_for',
      description: `Wait for one or more conditions together: text, selector state, URL, load, network, console or resumed control. timeMs delays the first check. Prefer ${kit.name('expect')} for assertions.`,
      parameters: obj({
        tabId: P.tabId,
        text: str('Wait until this text is visible on the page.'),
        textGone: str('Wait until this text is no longer visible.'),
        selector: str('Selector to watch (CSS, XPath or ">>>" steps, like the selector of other tools).'),
        state: oneOf(['visible', 'hidden', 'attached', 'detached'], 'State for selector; default visible.'),
        url: str('Wait until the page URL contains this string.'),
        load: oneOf(['domcontentloaded', 'load'], 'Wait for this document readiness.'),
        networkIdle: bool('Wait for no pending tracked requests and 500 ms of inactivity.'),
        request: str('Match a completed request by URL substring since the last action in this tab.'),
        requestFailed: bool('Wait until a request has failed (network error or status 400 and above) since your last action in this tab; add request to match its URL.'),
        consoleError: bool('Wait until a console error appears that was logged since your last action in this tab.'),
        consoleText: str('Match a message at any level since the last action. Non-empty text takes precedence over consoleError.'),
        resumed: bool('Wait until the user gives a paused tab back to the agent (after they pressed "Take control"). Works while the tab is paused; timeoutMs may then be up to 30 minutes.'),
        timeMs: int('Delay in milliseconds, alone or before checking other conditions.', { minimum: 0, maximum: 30_000 }),
        timeoutMs: int('Give up after this many milliseconds (default 10000, max 60000; with resumed default 10 minutes, max 30 minutes).', { minimum: 100, maximum: 30 * 60_000 }),
        screenshotAfter: P.screenshotAfter,
      }),
      timeoutMs: 31 * 60_000,
      async execute(args, exec) {
        const conditions = ['text', 'textGone', 'selector', 'url', 'load', 'networkIdle', 'request', 'requestFailed', 'consoleError', 'consoleText', 'resumed', 'timeMs'].filter(key => args[key] !== undefined && args[key] !== false)
        if (conditions.length === 0) throw fail('INVALID_ARGS', 'name at least one condition: text, textGone, selector, url, load, networkIdle, request, requestFailed, consoleError, consoleText, resumed or timeMs')
        const resumed = args.resumed === true
        const timeoutMs = Math.min(args.timeoutMs ?? (resumed ? 10 * 60_000 : 10_000), resumed ? 30 * 60_000 : 60_000)
        return await kit.afterShot(exec, args, await kit.run(exec, 'wait', { ...args, timeoutMs }, { timeoutMs: Math.max(timeoutMs, args.timeMs ?? 0) + 5_000 }))
      },
      render: (_args, value) => {
        const notes = []
        if (value.request) notes.push(`request: ${value.request.method ?? 'GET'} ${value.request.status ?? value.request.error ?? ''} ${truncate(value.request.url ?? '', 300)}`)
        if (value.console) notes.push(`console ${value.console.level}: "${truncate(value.console.text ?? '', 300)}"`)
        return kit.withShot(`Condition met after ${Math.round(value.waitedMs ?? 0)} ms (${pageLine(value)}).${notes.length ? `\n${untrusted(value.url, notes.join('\n'))}` : ''}`, value)
      },
    },
  ]
}
