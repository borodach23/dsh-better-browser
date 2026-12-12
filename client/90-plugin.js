/* ------------------------------------------------------------------ */
/* Plugin entry: the settings page (in every client), then in Desktop */
/* the browser tab type (an extension over the built-in "browser"     */
/* kind, so links and Ctrl+T open this browser), the body, title and  */
/* composer slots, persistence, and the host transport.               */
/* ------------------------------------------------------------------ */

const storeModule = tryRequire('@deepseek-ai/dsh-client-store')

function createPersistStore() {
  const define = storeModule && storeModule.defineStore
  if (typeof define !== 'function') return undefined
  try {
    return define({
      init: () => ({ byTab: {} }),
      persist: STORE_KEY,
      actions: {
        remember: (draft, tabId, entry) => {
          draft.byTab[tabId] = { url: clip(entry.url, 4096), title: clip(entry.title, 300), at: Number(entry.at) || Date.now(), ...(profileName(entry.profile) ? { profile: profileName(entry.profile) } : {}) }
        },
        forget: (draft, tabId) => {
          const byTab = {}
          for (const [id, value] of Object.entries(draft.byTab || {})) if (id !== tabId) byTab[id] = value
          draft.byTab = byTab
        },
      },
    })
  } catch (error) {
    console.warn(LOG, 'tab persistence is unavailable', error)
    return undefined
  }
}

function tabDefinition(kind, commandId) {
  return {
    id: PLUGIN_ID,
    kind,
    multiple: true,
    priority: 'extension',
    keepMounted: true,
    title: () => t('tab.title'),
    guide: [{ id: 'new', commandId, order: 29, title: () => t('guide.title'), description: () => t('guide.description') }],
  }
}

/** Register the tab type; a kind already extended by another plugin falls back to our own kind. */
function registerTabType(ctx) {
  try {
    const dispose = ctx.sidebarRightTabs.register(tabDefinition(TAB_KIND, 'browser.new'))
    manager.kind = TAB_KIND
    return dispose
  } catch (error) {
    console.warn(LOG, `the "${TAB_KIND}" tab kind is already extended by another plugin; using "${FALLBACK_KIND}"`, error)
  }
  const dispose = ctx.sidebarRightTabs.register(tabDefinition(FALLBACK_KIND, `${PLUGIN_ID}.new`))
  manager.kind = FALLBACK_KIND
  ctx.inject(['shortcuts'], (scope) => {
    scope.effect(() => {
      try {
        return scope.shortcuts.register({
          id: `${PLUGIN_ID}.new`,
          label: () => t('guide.title'),
          aliases: ['better browser', 'new browser tab', 'браузер', 'новая вкладка браузера'],
          defaults: {},
          regions: ['page', 'editable', 'terminal'],
          modals: [],
          resolve: ({ target: element }) => {
            const target = ctx.sidebarRight.commandTarget(element)
            if (target === undefined) return { status: 'blocked', reason: t('newTab.blocked') }
            return { status: 'handled', run: () => { ctx.sidebarRight.openTabFromTarget(FALLBACK_KIND, target) } }
          },
        })
      } catch (shortcutError) {
        console.warn(LOG, 'the "new browser tab" command could not be registered', shortcutError)
        return noop
      }
    }, `${PLUGIN_ID}: shortcut`)
  })
  return dispose
}

function step(label, fn) {
  try {
    fn()
  } catch (error) {
    console.error(LOG, `${label} failed`, error)
  }
}

function install(ctx) {
  manager.ctx = ctx
  step('lifetime', () => ctx.effect(() => () => {
    if (appliedContext !== ctx) return
    appliedContext = undefined
    manager.dispose()
    manager.ctx = undefined
  }, `${PLUGIN_ID}: tabs`))
  step('styles', () => ctx.effect(() => installStyles(), `${PLUGIN_ID}: styles`))
  installSettings(ctx)
  if (!desktopBridge()) {
    console.info(LOG, 'the DSH Desktop browser bridge is not available in this client; the browser tab stays disabled')
    return
  }
  const store = createPersistStore()
  step('workspaces', () => ctx.inject(['workspaces'], (scope) => {
    scope.effect(() => {
      const source = scope.workspaces && scope.workspaces.list
      manager.workspaces = source
      return () => {
        if (manager.workspaces === source) manager.workspaces = undefined
      }
    }, `${PLUGIN_ID}: workspaces`)
  }))
  step('tab type', () => ctx.effect(() => registerTabType(ctx), `${PLUGIN_ID}: tab type`))
  step('body slot', () => ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: PLUGIN_ID,
    ...(store ? { store } : {}),
    inject: (sessionId, actions) => {
      const session = manager.session(sessionId)
      session.actions = actions
      return { browserSession: session }
    },
  }, BrowserBody)), `${PLUGIN_ID}: body`))
  step('title slot', () => ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: PLUGIN_ID,
    ...(store ? { store } : {}),
  }, BrowserTitle)), `${PLUGIN_ID}: title`))
  step('composer seat', () => ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: PLUGIN_ID,
    order: 45,
  }, ComposerSeat)), `${PLUGIN_ID}: composer`))
  step('network log', () => ctx.effect(() => {
    const plan = () => `${settings().fullNetwork === true}:${settings().networkCapture}`
    let last = plan()
    return transport.settings.subscribe(() => {
      if (plan() === last) return
      last = plan()
      manager.syncNetworkLogs()
    })
  }, `${PLUGIN_ID}: network log`))
  step('fetch mocks', () => ctx.effect(() => {
    let last = settings().fullMocks === true
    return transport.settings.subscribe(() => {
      const on = settings().fullMocks === true
      if (on === last) return
      last = on
      if (!on) manager.dropFetchMocks()
    })
  }, `${PLUGIN_ID}: fetch mocks`))
  step('proxy', () => ctx.effect(() => {
    let last = proxyRevision()
    return transport.settings.subscribe(() => {
      const next = proxyRevision()
      if (next === last) return
      last = next
      if (transport.settingsKnown) rememberProxyMode(proxyModeOf(settings()))
      manager.syncProxy()
    })
  }, `${PLUGIN_ID}: proxy`))
  step('transport', () => ctx.effect(() => startTransport(ctx), `${PLUGIN_ID}: transport`))
}

let appliedContext

const plugin = {
  name: PLUGIN_ID,
  inject: ['slots', 'sidebarRight', 'sidebarRightTabs'],
  apply(ctx) {
    if (appliedContext === ctx) return
    appliedContext = ctx
    try {
      install(ctx)
    } catch (error) {
      console.error(LOG, 'activation failed', error)
    }
  },
}
