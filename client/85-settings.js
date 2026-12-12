/* ------------------------------------------------------------------ */
/* Settings page: the plugin's own page in Plugins → dsh-better-browser */
/* through the plugin manager's configuration slots. The security     */
/* template switches at once (full access only after the risk         */
/* confirmation); the other fields are staged and written by Save     */
/* through the host's configuration form of the better-browser entry. */
/* ------------------------------------------------------------------ */

const ENTRY_ID = 'better-browser'
const ROW_CONFIG_KEY = `${PLUGIN_ID}#${ENTRY_ID}`

/** Every setting with its default, as lib/config.js declares them. */
const SETTING_DEFAULTS = Object.freeze({
  securityPreset: 'default',
  mode: 'act',
  cookieScope: 'chat',
  allowedHosts: Object.freeze(['*']),
  blockedHosts: Object.freeze([]),
  confirmNavigation: 'never',
  confirmActions: 'risky',
  allowEvaluate: 'ask',
  evaluateHosts: Object.freeze([]),
  passwordFields: 'ask',
  uploads: 'ask',
  uploadRoots: Object.freeze([]),
  maxUploadBytes: 32 * 1024 * 1024,
  downloads: 'ask',
  maxDownloadBytes: 32 * 1024 * 1024,
  storageState: 'ask',
  toolPrefix: 'browser_',
  commandsPerMinute: 120,
  commandTimeoutMs: 30_000,
  pollWaitMs: 20_000,
  maxTabs: 8,
  maxSnapshotChars: 12_000,
  maxContentChars: 30_000,
  screenshotMaxEdge: 1600,
  captureDir: 'temp',
  takeoverTimeoutMs: 10 * 60_000,
  searchUrl: 'https://www.google.com/search?q=%s',
  attachScreenshots: true,
  autoLock: true,
  showAgentCursor: true,
  cursorAnimationMs: 400,
  userAgent: 'auto',
  networkCapture: 'off',
  popupLink: 'ask',
  httpOnlyCookies: false,
  fullNetwork: false,
  fullMocks: false,
  crossSiteFrames: false,
  memoryProfiling: false,
  proxyMode: 'system',
  proxyServer: '',
  proxyBypass: Object.freeze([]),
  proxyUsername: '',
  agentProxy: 'ask',
})

/** The permission fields under the full-access template (FULL_ACCESS of lib/config.js). */
const FULL_ACCESS_VALUES = Object.freeze({
  mode: 'act',
  confirmNavigation: 'never',
  confirmActions: 'never',
  allowEvaluate: 'always',
  passwordFields: 'allow',
  uploads: 'allow',
  uploadRoots: Object.freeze(['*']),
  downloads: 'allow',
  storageState: 'allow',
  networkCapture: 'bodies',
  popupLink: 'always',
  httpOnlyCookies: true,
  fullNetwork: true,
  fullMocks: true,
  crossSiteFrames: true,
  memoryProfiling: true,
  agentProxy: 'allow',
})

/** Values of the choice settings (ENUMS of lib/config.js). */
const SETTING_CHOICES = Object.freeze({
  securityPreset: ['default', 'full'],
  mode: ['act', 'read'],
  cookieScope: ['chat', 'workspace', 'tab'],
  confirmNavigation: ['never', 'new-host', 'always'],
  confirmActions: ['never', 'risky', 'always'],
  allowEvaluate: ['never', 'ask', 'always'],
  passwordFields: ['never', 'ask', 'allow'],
  uploads: ['never', 'ask', 'allow'],
  downloads: ['never', 'ask', 'allow'],
  storageState: ['never', 'ask', 'allow'],
  networkCapture: ['off', 'headers', 'bodies'],
  popupLink: ['ask', 'always', 'off'],
  proxyMode: ['system', 'direct', 'server'],
  agentProxy: ['never', 'ask', 'allow'],
})

/** Inclusive [min, max] of the integer settings (LIMITS of lib/config.js). */
const SETTING_LIMITS = Object.freeze({
  maxUploadBytes: [1, 100 * 1024 ** 3],
  maxDownloadBytes: [1, 100 * 1024 ** 3],
  commandsPerMinute: [1, 10_000],
  commandTimeoutMs: [1_000, 300_000],
  pollWaitMs: [1_000, 60_000],
  maxTabs: [1, 32],
  maxSnapshotChars: [1_000, 200_000],
  maxContentChars: [1_000, 500_000],
  screenshotMaxEdge: [320, 4096],
  takeoverTimeoutMs: [10_000, 60 * 60_000],
  cursorAnimationMs: [0, 2000],
})

/** The page's field groups; the security template has a section of its own. */
const SETTING_GROUPS = Object.freeze([
  { id: 'access', open: true, fields: ['mode', 'confirmActions', 'confirmNavigation', 'allowEvaluate', 'passwordFields', 'uploads', 'uploadRoots', 'downloads', 'storageState', 'popupLink', 'networkCapture'] },
  { id: 'channels', open: true, fields: ['httpOnlyCookies', 'fullNetwork', 'fullMocks', 'crossSiteFrames', 'memoryProfiling'] },
  { id: 'sites', open: true, fields: ['allowedHosts', 'blockedHosts', 'evaluateHosts'] },
  { id: 'proxy', open: false, fields: ['proxyMode', 'proxyServer', 'proxyBypass', 'proxyUsername', 'agentProxy'] },
  { id: 'tabs', open: false, fields: ['cookieScope', 'maxTabs', 'autoLock', 'searchUrl', 'userAgent', 'toolPrefix'] },
  { id: 'view', open: false, fields: ['showAgentCursor', 'cursorAnimationMs', 'attachScreenshots', 'screenshotMaxEdge', 'captureDir'] },
  { id: 'limits', open: false, fields: ['commandsPerMinute', 'commandTimeoutMs', 'pollWaitMs', 'maxSnapshotChars', 'maxContentChars', 'takeoverTimeoutMs', 'maxUploadBytes', 'maxDownloadBytes'] },
])

const HOST_LIST_SETTINGS = ['allowedHosts', 'blockedHosts', 'evaluateHosts', 'proxyBypass']
/** scheme://host:port of proxyServer, as lib/proxy.js reads it; the port may be left out. */
const PROXY_SERVER_PATTERN = /^(?:socks5|socks4|https?):\/\/(?:\[[0-9a-f:.]{2,45}\]|[^\s/?#@:[\]]{1,253})(?::(\d{1,5}))?\/?$/i
const PROXY_BYPASS_PATTERN = /^[A-Za-z0-9_.*:/[\]<>-]{1,253}$/
const primitives = tryRequire('@deepseek-ai/dsh-client-ui-primitives')

/** The configuration forms of DSH (configForms of ui-settings) while it provides them. */
const settingsPage = createStore({ forms: undefined })

function hasSetting(object, key) {
  return Boolean(object) && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key)
}

function sameSetting(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function cloneSetting(value) {
  return Array.isArray(value) ? [...value] : value
}

/** @returns {'choice' | 'flag' | 'number' | 'list' | 'text'} */
function settingKind(key) {
  if (hasSetting(SETTING_CHOICES, key)) return 'choice'
  if (hasSetting(SETTING_LIMITS, key)) return 'number'
  const fallback = SETTING_DEFAULTS[key]
  if (typeof fallback === 'boolean') return 'flag'
  if (Array.isArray(fallback)) return 'list'
  return 'text'
}

/** The text an input shows for a stored value. */
function settingText(value) {
  if (Array.isArray(value)) return value.join('\n')
  return value === undefined || value === null ? '' : String(value)
}

/**
 * Check an edited field the way the host plugin does.
 * @returns {{value: unknown} | {error: string}}
 */
function parseSetting(key, input) {
  const kind = settingKind(key)
  if (kind === 'choice') return SETTING_CHOICES[key].includes(input) ? { value: input } : { error: t('settings.error.blank') }
  if (kind === 'flag') return typeof input === 'boolean' ? { value: input } : { error: t('settings.error.blank') }
  if (kind === 'number') {
    const text = settingText(input).trim()
    const number = Number(text)
    const [min, max] = SETTING_LIMITS[key]
    if (text === '' || !Number.isInteger(number) || number < min || number > max) return { error: t('settings.error.range', { min, max }) }
    return { value: number }
  }
  if (kind === 'list') {
    const items = Array.isArray(input) ? input.map(String) : settingText(input).split(HOST_LIST_SETTINGS.includes(key) ? /[\s,]+/ : /\r?\n/)
    const list = items.map(item => item.trim()).filter(item => item !== '')
    if (key === 'allowedHosts' && list.length === 0) return { error: t('settings.error.allowedHosts') }
    if (key === 'proxyBypass' && (list.length > 64 || list.some(rule => rule.startsWith('<-') || !PROXY_BYPASS_PATTERN.test(rule)))) return { error: t('settings.error.proxyBypass') }
    return { value: list }
  }
  const text = settingText(input)
  if (key === 'proxyServer') {
    const value = text.trim()
    const match = PROXY_SERVER_PATTERN.exec(value)
    if (value !== '' && (!match || (match[1] !== undefined && (Number(match[1]) < 1 || Number(match[1]) > 65535)))) return { error: t('settings.error.proxyServer') }
    return { value }
  }
  if (key === 'proxyUsername') {
    const value = text.trim()
    // eslint-disable-next-line no-control-regex
    return value.length > 255 || /[\u0000-\u001f\u007f]/.test(value) ? { error: t('settings.error.proxyUsername') } : { value }
  }
  if (key === 'toolPrefix') return /^[a-z][a-z0-9_]{0,23}$/.test(text.trim()) ? { value: text.trim() } : { error: t('settings.error.toolPrefix') }
  if (key === 'searchUrl') return /^https?:\/\/.*%s/i.test(text.trim()) ? { value: text.trim() } : { error: t('settings.error.searchUrl') }
  if (text.trim() === '') return { error: t('settings.error.blank') }
  if (key === 'userAgent' && text.length > 512) return { error: t('settings.error.long') }
  return { value: key === 'captureDir' ? text.trim() : text }
}

/** A size or a duration in the unit a person reads. */
function amountNote(key, input) {
  const number = Number(settingText(input).trim())
  if (!Number.isFinite(number) || number <= 0) return ''
  const round = value => String(Math.round(value * 10) / 10).replace('.', currentLocale() === 'ru' ? ',' : '.')
  if (/Bytes$/.test(key)) {
    if (number < 1024) return ''
    if (number >= 1024 ** 3) return `${round(number / 1024 ** 3)} ${t('settings.unit.gb')}`
    return number >= 1024 * 1024 ? `${round(number / 1048576)} ${t('settings.unit.mb')}` : `${round(number / 1024)} ${t('settings.unit.kb')}`
  }
  if (/Ms$/.test(key) && number >= 100) return number >= 60_000 ? `${round(number / 60_000)} ${t('settings.unit.min')}` : `${round(number / 1000)} ${t('settings.unit.s')}`
  return ''
}

/** The id of this plugin's entry among the namespaces DSH serves forms for. */
function browserNamespace(namespaces) {
  const list = Array.isArray(namespaces) ? namespaces : []
  const ours = (view) => {
    if (!view || typeof view !== 'object') return false
    const dict = view.schema && view.schema.dict
    return ['securityPreset', 'toolPrefix', 'cookieScope', 'allowEvaluate'].every(key => hasSetting(view.value, key) || hasSetting(dict, key))
  }
  const found = list.find(view => ours(view) && view.ns === ENTRY_ID) || list.find(ours)
  return found ? found.ns : undefined
}

/** A setting as the profile holds it, before the template applies: the form value or its default. */
function ownSetting(state, key) {
  const value = hasSetting(state && state.value, key) ? state.value[key] : undefined
  return value === undefined || value === null ? SETTING_DEFAULTS[key] : value
}

/** What the plugin applies: under full access the template decides the permission fields. */
function effectiveSetting(state, key) {
  if (ownSetting(state, 'securityPreset') === 'full' && hasSetting(FULL_ACCESS_VALUES, key)) return FULL_ACCESS_VALUES[key]
  return ownSetting(state, key)
}

/** Permission fields whose own value differs from the default template. */
function customizedPermissions(state) {
  return Object.keys(FULL_ACCESS_VALUES).filter(key => !sameSetting(ownSetting(state, key), SETTING_DEFAULTS[key]))
}

/**
 * The edit that gives a field its default. DSH turns an unset into the value of the layer under
 * the profile (the plugin's own patch), so a field that layer sets otherwise gets the default written.
 */
function resetOperation(state, key) {
  const base = hasSetting(state && state.base, key) ? state.base[key] : undefined
  if (base === undefined || sameSetting(base, SETTING_DEFAULTS[key])) return { op: 'unset', path: [key] }
  return { op: 'set', path: [key], value: cloneSetting(SETTING_DEFAULTS[key]) }
}

/** The edit that stores a value; the default value resets the field. */
function settingOperation(state, key, value) {
  return sameSetting(value, SETTING_DEFAULTS[key]) ? resetOperation(state, key) : { op: 'set', path: [key], value: cloneSetting(value) }
}

/**
 * Turn the staged edits into form operations. Unchanged values are left out, and so are the
 * permission fields while the full-access template decides them.
 * @returns {{ops: object[], errors: Record<string, string>}}
 */
function draftOperations(state, draft) {
  const ops = []
  const errors = {}
  const full = ownSetting(state, 'securityPreset') === 'full'
  for (const key of Object.keys(draft || {})) {
    if (!hasSetting(SETTING_DEFAULTS, key) || key === 'securityPreset') continue
    if (full && hasSetting(FULL_ACCESS_VALUES, key)) continue
    const parsed = parseSetting(key, draft[key])
    if (parsed.error !== undefined) {
      errors[key] = parsed.error
      continue
    }
    if (!sameSetting(parsed.value, ownSetting(state, key))) ops.push(settingOperation(state, key, parsed.value))
  }
  if (hasSetting(draft, 'proxyMode') || hasSetting(draft, 'proxyServer')) {
    const after = key => (hasSetting(draft, key) ? parseSetting(key, draft[key]).value : ownSetting(state, key))
    if (after('proxyMode') === 'server' && after('proxyServer') === '' && errors.proxyServer === undefined) errors.proxyServer = t('settings.error.proxyServerNeeded')
  }
  return { ops, errors }
}

const NO_SOURCE = Object.freeze({ subscribe: () => noop, getSnapshot: () => undefined })

/** Subscribe to a DSH store (getSnapshot and subscribe), or to nothing while there is none. */
function useSource(source) {
  const target = source && typeof source.subscribe === 'function' && typeof source.getSnapshot === 'function' ? source : NO_SOURCE
  const subscribe = useMemo(() => listener => target.subscribe(listener), [target])
  const read = useMemo(() => () => target.getSnapshot(), [target])
  return useSyncExternalStore(subscribe, read, read)
}

/** Renders the plugin's fallback instead of a DSH control that fails. */
const PrimitiveBoundary = typeof React.Component === 'function'
  ? class PrimitiveBoundary extends React.Component {
    constructor(props) {
      super(props)
      this.state = { failed: false }
    }

    static getDerivedStateFromError() {
      return { failed: true }
    }

    componentDidCatch(error) {
      console.warn(LOG, 'a DSH control failed on the settings page; using the plugin\'s own', error)
    }

    render() {
      return this.state.failed ? this.props.fallback : this.props.children
    }
  }
  : undefined

/** A control of DSH's design system when this DSH has it, the plugin's own otherwise. */
function withPrimitive(name, props, fallback) {
  const Component = primitives && primitives[name]
  if (!Component || (typeof Component !== 'function' && typeof Component !== 'object')) return fallback
  const element = h(Component, props)
  return PrimitiveBoundary ? h(PrimitiveBoundary, { fallback }, element) : element
}

/** Open this plugin's page in Plugins; false when this DSH offers no plugin navigation. */
function openBrowserSettings() {
  let navigation
  try {
    navigation = manager.ctx && typeof manager.ctx.get === 'function' ? manager.ctx.get('pluginNavigation') : undefined
  } catch (_) {
    navigation = undefined
  }
  if (!navigation || typeof navigation.openBundle !== 'function') return false
  try {
    navigation.openBundle(PLUGIN_ID)
    return true
  } catch (error) {
    console.warn(LOG, 'the plugin page could not be opened', error)
    return false
  }
}

/** Presets write immediately, so moving focus there must not activate a preset. */
function moveSettingFocus(event, select) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const key = event.key
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
  const buttons = [...event.currentTarget.querySelectorAll('[role="radio"]:not(:disabled)')]
  const index = buttons.indexOf(event.target)
  if (index < 0) return
  event.preventDefault()
  const delta = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1
  const next = key === 'Home' ? 0 : key === 'End' ? buttons.length - 1 : (index + delta + buttons.length) % buttons.length
  buttons[next].focus()
  if (select) buttons[next].click()
}

function ChoiceControl(props) {
  const { id, label, value, options, disabled, onChange } = props
  const active = options.find(option => option.value === value) || options[0]
  return h('div', {
    id, className: 'dbb-segmented', role: 'radiogroup', 'aria-label': label,
    'aria-describedby': props['aria-describedby'],
    onKeyDown: event => moveSettingFocus(event, true),
  },
    options.map(option => h('button', {
      key: option.value,
      type: 'button',
      role: 'radio',
      tabIndex: option === active ? 0 : -1,
      'aria-checked': option.value === value ? 'true' : 'false',
      className: cx('dbb-segment', option.value === value && 'dbb-active'),
      disabled: Boolean(disabled),
      onClick: () => { if (option.value !== value) onChange(option.value) },
    }, option.label)))
}

function SwitchControl(props) {
  const { id, label, checked, disabled, onChange } = props
  return h('button', {
    id,
    type: 'button',
    role: 'switch',
    'aria-checked': checked ? 'true' : 'false',
    'aria-label': label,
    'aria-describedby': props['aria-describedby'],
    className: cx('dbb-switch', checked && 'dbb-on'),
    disabled: Boolean(disabled),
    onClick: () => onChange(!checked),
  }, h('span', { className: 'dbb-switch-knob' }))
}

/** The risk confirmation of full access: DSH's own dialog, or an inline one on an older DSH. */
function FullAccessConfirm(props) {
  const { acknowledged, disabled, onAcknowledgedChange, onCancel, onConfirm } = props
  const descriptionId = 'dbb-setting-fullAccess-description'
  const texts = {
    title: t('settings.confirm.title'),
    description: t('settings.confirm.description'),
    acknowledgeLabel: t('settings.confirm.acknowledge'),
    cancelLabel: t('settings.confirm.cancel'),
    closeLabel: t('close'),
    confirmLabel: t('settings.confirm.enable'),
  }
  const own = h('div', {
    className: 'dbb-risk', role: 'alertdialog', 'aria-label': texts.title, 'aria-describedby': descriptionId,
    onKeyDown: (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    },
  },
    h('div', { className: 'dbb-risk-head' }, h(Icon, { name: 'warn' }), h('strong', null, texts.title)),
    h('p', { id: descriptionId }, texts.description),
    h('label', { className: 'dbb-risk-ack' },
      h('input', {
        type: 'checkbox',
        autoFocus: true,
        checked: Boolean(acknowledged),
        disabled: Boolean(disabled),
        onChange: event => onAcknowledgedChange(Boolean(event.currentTarget.checked)),
      }),
      h('span', null, texts.acknowledgeLabel)),
    h('div', { className: 'dbb-risk-actions' },
      h('button', { type: 'button', className: 'dbb-btn', onClick: onCancel }, texts.cancelLabel),
      h('button', { type: 'button', className: 'dbb-btn dbb-danger-btn', 'data-confirm': 'full', disabled: !acknowledged || Boolean(disabled), onClick: onConfirm }, texts.confirmLabel)))
  return withPrimitive('RiskConfirmation', {
    open: true,
    ...texts,
    acknowledged: Boolean(acknowledged),
    disabled: Boolean(disabled),
    onAcknowledgedChange,
    onCancel,
    onConfirm,
  }, own)
}

function PresetSection(props) {
  const { form, state } = props
  const [confirming, setConfirming] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(null)
  const fullButton = useRef(null)
  const preset = ownSetting(state, 'securityPreset')
  const full = preset === 'full'
  const writable = state.writable !== false
  const customized = customizedPermissions(state)
  const write = (ops, done) => {
    if (!writable || busy || ops.length === 0) return
    setBusy(true)
    setNotice(null)
    Promise.resolve()
      .then(() => form.mutate(ops))
      .then(ok => setNotice(ok ? done || null : { error: true, text: t('settings.preset.failed') }),
        error => setNotice({ error: true, text: `${t('settings.preset.failed')} ${errorMessage(error)}` }))
      .finally(() => setBusy(false))
  }
  const chooseDefault = () => {
    if (full) write([resetOperation(state, 'securityPreset')])
  }
  const askFull = () => {
    if (full || !writable || busy) return
    setAcknowledged(false)
    setConfirming(true)
  }
  const cancel = () => {
    setAcknowledged(false)
    setConfirming(false)
    fullButton.current?.focus()
  }
  const confirm = () => {
    if (!confirming || !acknowledged || full || !writable || busy) return
    setAcknowledged(false)
    setConfirming(false)
    write([{ op: 'set', path: ['securityPreset'], value: 'full' }])
  }
  const restore = () => write(customized.map(key => resetOperation(state, key)), { text: t('settings.preset.restored') })
  const card = (id, icon, extra) => h('button', {
    ref: id === 'full' ? fullButton : undefined,
    type: 'button',
    role: 'radio',
    'aria-checked': preset === id ? 'true' : 'false',
    className: cx('dbb-preset', id === 'full' && 'dbb-preset-full', preset === id && 'dbb-active'),
    'data-preset': id,
    disabled: !writable || busy,
    onClick: id === 'full' ? askFull : chooseDefault,
  },
  h('span', { className: 'dbb-preset-icon' }, h(Icon, { name: icon })),
  h('span', { className: 'dbb-preset-text' },
    h('strong', null, t(`settings.preset.${id}`)),
    h('span', null, t(`settings.preset.${id}Hint`)),
    extra))
  return h('section', { className: 'dbb-settings-section', 'data-settings-section': 'preset' },
    h('h5', { className: 'dbb-settings-section-title' }, t('settings.preset.title')),
    h('div', { className: 'dbb-presets', role: 'radiogroup', 'aria-label': t('settings.preset.title'), onKeyDown: event => moveSettingFocus(event, false) },
      card('default', 'shieldCheck', !full && customized.length > 0 ? h('small', null, t('settings.preset.customized', { count: customized.length })) : null),
      card('full', 'unlock', null)),
    full ? h('div', { className: 'dbb-settings-warning', role: 'status' }, h(Icon, { name: 'warn' }), h('span', null, t('settings.preset.fullOn'))) : null,
    !full && customized.length > 0 ? h('div', { className: 'dbb-settings-line' },
      h('span', null, customized.map(key => t(`settings.field.${key}`)).join(', ')),
      h('button', { type: 'button', className: 'dbb-btn', 'data-action': 'restore', disabled: !writable || busy, onClick: restore }, t('settings.preset.restore'))) : null,
    notice ? h('p', { className: cx('dbb-settings-line', notice.error && 'dbb-error'), role: notice.error ? 'alert' : 'status' }, notice.text) : null,
    confirming ? h(FullAccessConfirm, { acknowledged, disabled: !writable || busy, onAcknowledgedChange: setAcknowledged, onCancel: cancel, onConfirm: confirm }) : null)
}

function SettingRow(props) {
  const { name, state, draft, errors, full, disabled, onEdit, onReset } = props
  const kind = settingKind(name)
  const label = t(`settings.field.${name}`)
  const locked = full && hasSetting(FULL_ACCESS_VALUES, name)
  const own = ownSetting(state, name)
  const edited = !locked && hasSetting(draft, name)
  const raw = locked ? FULL_ACCESS_VALUES[name] : edited ? draft[name] : own
  const after = edited ? parseSetting(name, raw).value : own
  const differs = !locked && !sameSetting(after, SETTING_DEFAULTS[name])
  const error = errors[name]
  const off = disabled || locked
  const id = `dbb-setting-${name}`
  const describedBy = [`${id}-hint`, locked && props.lockHint, error && `${id}-error`].filter(Boolean).join(' ')
  const inputProps = {
    id,
    disabled: off,
    'aria-describedby': describedBy,
    'aria-invalid': error ? 'true' : undefined,
    onChange: event => onEdit(name, event.currentTarget.value),
  }
  let control
  if (kind === 'choice') {
    control = h(ChoiceControl, {
      id,
      label,
      'aria-describedby': describedBy,
      value: raw,
      options: SETTING_CHOICES[name].map(value => ({ value, label: t(`settings.choice.${name}.${value}`) })),
      disabled: off,
      onChange: value => onEdit(name, value),
    })
  } else if (kind === 'flag') {
    control = h(SwitchControl, { id, label, 'aria-describedby': describedBy, checked: raw === true, disabled: off, onChange: on => onEdit(name, on) })
  } else if (kind === 'list') {
    const text = settingText(raw)
    control = h('textarea', {
      ...inputProps,
      className: 'dbb-setting-input dbb-setting-list',
      rows: Math.min(6, Math.max(2, text.split('\n').length + 1)),
      value: text,
      placeholder: t('settings.listHint'),
      spellCheck: false,
    })
  } else {
    control = h('input', {
      ...inputProps,
      className: 'dbb-setting-input',
      type: kind === 'number' ? 'number' : 'text',
      ...(kind === 'number' ? { min: SETTING_LIMITS[name][0], max: SETTING_LIMITS[name][1], step: 1, inputMode: 'numeric' } : {}),
      value: settingText(raw),
      spellCheck: false,
      autoComplete: 'off',
      onKeyDown: (event) => { if (event.key === 'Enter') event.preventDefault() },
    })
  }
  const note = kind === 'number' ? amountNote(name, raw) : ''
  return h('div', { className: cx('dbb-setting', edited && 'dbb-edited', locked && 'dbb-locked'), 'data-setting': name },
    h('div', { className: 'dbb-setting-text' },
      h(kind === 'choice' ? 'span' : 'label', { className: 'dbb-setting-label', htmlFor: kind === 'choice' ? undefined : id }, label, differs ? h('span', { className: 'dbb-setting-dot', title: t('settings.changed') }) : null),
      h('p', { className: 'dbb-setting-hint', id: `${id}-hint` }, t(`settings.hint.${name}`)),
      error ? h('p', { className: 'dbb-setting-error', id: `${id}-error`, role: 'alert' }, error) : null),
    h('div', { className: 'dbb-setting-control' },
      note ? h('span', { className: 'dbb-setting-unit' }, note) : null,
      control,
      differs ? h('button', { type: 'button', className: 'dbb-tool', title: t('settings.reset'), 'aria-label': `${t('settings.reset')}: ${label}`, 'data-reset': name, disabled: off, onClick: () => onReset(name) }, h(Icon, { name: 'reset' })) : null))
}

/** Where the credential store found the proxy password, in the words of the page. */
function passwordSource(source) {
  const key = `settings.proxyPassword.source.${source}`
  const text = t(key)
  return text === key ? String(source) : text
}

/**
 * The proxy password: the host keeps it in the DSH credential store, and the page never gets it
 * back. Saving or clearing it closes the tabs' connections through the old login.
 */
function ProxyPassword(props) {
  const { disabled } = props
  const id = 'dbb-setting-proxyPassword'
  const connected = useStore(transport.connected)
  const [info, setInfo] = useState(undefined)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(null)
  const failed = error => setNotice({ error: true, text: t('settings.proxyPassword.failed', { message: errorMessage(error) }) })
  useEffect(() => {
    setInfo(undefined)
    setNotice(null)
    if (!connected) return undefined
    let live = true
    proxyPassword('status').then((next) => { if (live) setInfo(next) }, (error) => {
      if (live) setNotice({ error: true, text: t('settings.proxyPassword.statusFailed', { message: errorMessage(error) }) })
    })
    return () => { live = false }
  }, [connected])
  const run = (action, secret) => {
    if (!usable) return
    setBusy(true)
    setNotice(null)
    Promise.resolve()
      .then(() => proxyPassword(action, secret))
      .then((next) => {
        setInfo(next)
        setValue('')
        setNotice({ text: t(action === 'set' ? 'settings.proxyPassword.saved' : 'settings.proxyPassword.cleared') })
      }, failed)
      .finally(() => setBusy(false))
  }
  let status
  if (!connected) status = t('settings.proxyPassword.offline')
  else if (!info) status = notice?.error ? '' : t('settings.loading')
  else if (!info.available) status = t('settings.proxyPassword.unavailable')
  else if (info.configured) status = t('settings.proxyPassword.stored', { source: passwordSource(info.source) })
  else status = t('settings.proxyPassword.none')
  const usable = connected && Boolean(info) && info.available && info.writable !== false && !disabled && !busy
  const save = () => { if (value !== '') run('set', value) }
  return h('div', { className: 'dbb-setting', 'data-setting': 'proxyPassword' },
    h('div', { className: 'dbb-setting-text' },
      h('label', { className: 'dbb-setting-label', htmlFor: id }, t('settings.field.proxyPassword')),
      status ? h('p', { id: `${id}-status`, className: 'dbb-setting-hint' }, status) : null,
      notice ? h('p', { id: `${id}-notice`, className: notice.error ? 'dbb-setting-error' : 'dbb-setting-hint', role: notice.error ? 'alert' : 'status' }, notice.text) : null),
    h('div', { className: 'dbb-setting-control dbb-proxy-password' },
      h('input', {
        id,
        'aria-describedby': [status && `${id}-status`, notice && `${id}-notice`].filter(Boolean).join(' '),
        className: 'dbb-setting-input',
        type: 'password',
        value,
        placeholder: info && info.configured ? '••••••••' : t('settings.proxyPassword.placeholder'),
        autoComplete: 'new-password',
        spellCheck: false,
        disabled: !usable,
        onChange: event => setValue(event.currentTarget.value),
        onKeyDown: (event) => {
          if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return
          event.preventDefault()
          save()
        },
      }),
      h('button', { type: 'button', className: 'dbb-btn', 'data-action': 'proxy-password-save', disabled: !usable || value === '', onClick: save }, t('settings.proxyPassword.save')),
      info && info.configured ? h('button', { type: 'button', className: 'dbb-btn', 'data-action': 'proxy-password-clear', disabled: !usable, onClick: () => run('clear') }, t('settings.proxyPassword.clear')) : null))
}

/**
 * What the proxy group says beside its fields: the patch it needs, the local relay, the last proxy
 * problem, and the chats whose tabs the agent put behind another proxy, with the way back.
 */
function ProxyStatus(props) {
  const { state, draft } = props
  const live = useStore(transport.settings)
  const [restoring, setRestoring] = useState(false)
  const [failure, setFailure] = useState('')
  const after = key => (hasSetting(draft, key) ? parseSetting(key, draft[key]).value : ownSetting(state, key))
  const mode = after('proxyMode')
  const server = String(after('proxyServer') || '')
  const bridge = desktopBridge()
  const lines = []
  if (mode !== 'system' && !(bridge && typeof bridge.proxy === 'function')) lines.push({ warn: true, text: t('settings.proxy.needsPatch') })
  if (mode === 'server' && /^socks5:/i.test(server) && String(after('proxyUsername') || '') !== '') lines.push({ text: t('settings.proxy.relay') })
  if (live.proxyProblem) lines.push({ warn: true, text: t('settings.proxy.problem', { problem: live.proxyProblem }) })
  const choices = Number(live.proxyChoices) || 0
  const restoreAll = () => {
    setRestoring(true)
    setFailure('')
    Promise.resolve()
      .then(() => forgetProxyChoice())
      .catch(error => setFailure(t('proxy.agent.restoreFailed', { reason: errorMessage(error) })))
      .finally(() => setRestoring(false))
  }
  if (lines.length === 0 && choices === 0 && !failure) return null
  return h('div', { className: 'dbb-proxy-status' },
    lines.map((line, index) => (line.warn
      ? h('div', { key: index, className: 'dbb-settings-warning', role: 'status' }, h(Icon, { name: 'warn' }), h('span', null, line.text))
      : h('p', { key: index, className: 'dbb-settings-line' }, line.text))),
    choices > 0 ? h('div', { className: 'dbb-settings-line dbb-proxy-choices', role: 'status' },
      h('span', null, t('settings.proxy.choices', { count: choices })),
      h('button', { type: 'button', className: 'dbb-btn', 'data-action': 'proxy-restore-all', disabled: restoring, onClick: restoreAll }, t('settings.proxy.restoreAll'))) : null,
    failure ? h('p', { className: 'dbb-setting-error', role: 'alert' }, failure) : null)
}

function SettingsGroup(props) {
  const { group, state, validation } = props
  const [open, setOpen] = useState(group.open)
  const rows = useRef(null)
  const focused = useRef(null)
  const id = `dbb-group-${group.id}`
  const locked = props.full ? group.fields.filter(key => hasSetting(FULL_ACCESS_VALUES, key)) : []
  const changed = group.fields.filter(key => !locked.includes(key) && !sameSetting(ownSetting(state, key), SETTING_DEFAULTS[key])).length
  useEffect(() => {
    if (validation && group.fields.some(key => validation.errors[key])) setOpen(true)
  }, [group, validation])
  useEffect(() => {
    if (!open || !validation || focused.current === validation || !group.fields.includes(validation.first)) return
    focused.current = validation
    rows.current?.querySelector('[aria-invalid="true"]')?.focus()
  }, [group, open, validation])
  return h('section', { className: 'dbb-settings-group', 'data-settings-group': group.id },
    h('button', { type: 'button', className: 'dbb-settings-group-head', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': open ? id : undefined, onClick: () => setOpen(value => !value) },
      h(Icon, { name: open ? 'down' : 'forward' }),
      h('span', null, t(`settings.group.${group.id}`)),
      changed > 0 ? h('span', { className: 'dbb-settings-count' }, t('settings.groupChanged', { count: changed })) : null),
    h('p', { className: 'dbb-settings-group-hint' }, t(`settings.group.${group.id}Hint`)),
    open && group.id === 'proxy' ? h(ProxyStatus, { state, draft: props.draft }) : null,
    open && locked.length > 0 ? h('p', { className: 'dbb-setting-locked', id: `${id}-lock` },
      locked.length === group.fields.length ? null : `${locked.map(key => t(`settings.field.${key}`)).join(', ')}: `, t('settings.preset.locked')) : null,
    open ? h('div', { className: 'dbb-settings-rows', id, ref: rows },
      group.fields.map(name => h(SettingRow, { ...props, key: name, name, lockHint: `${id}-lock` })),
      group.id === 'proxy' ? h(ProxyPassword, { key: 'proxyPassword', disabled: props.disabled }) : null) : null)
}

function SettingsForm(props) {
  const { form, state } = props
  const [draft, setDraft] = useState({})
  const [validation, setValidation] = useState(null)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState(null)
  const writable = state.writable !== false
  const full = ownSetting(state, 'securityPreset') === 'full'
  const plan = draftOperations(state, draft)
  const invalid = Object.keys(plan.errors).length
  const pending = plan.ops.length + invalid
  const edit = (name, value) => {
    setDraft(previous => ({ ...previous, [name]: value }))
    setNotice(null)
  }
  const reset = (name) => {
    const kind = settingKind(name)
    edit(name, kind === 'choice' || kind === 'flag' ? SETTING_DEFAULTS[name] : settingText(SETTING_DEFAULTS[name]))
  }
  const discard = () => {
    setDraft({})
    setValidation(null)
    setNotice(null)
  }
  const save = () => {
    if (saving || !writable) return
    if (invalid) {
      const first = SETTING_GROUPS.flatMap(group => group.fields).find(key => plan.errors[key])
      setValidation({ first, errors: plan.errors })
      setNotice(null)
      return
    }
    if (plan.ops.length === 0) {
      discard()
      return
    }
    setSaving(true)
    Promise.resolve()
      .then(() => form.mutate(plan.ops, state.revision))
      .then((ok) => {
        if (!ok) {
          setNotice({ error: true, text: t('settings.saveFailed') })
          return
        }
        setDraft({})
        setValidation(null)
        setNotice({ text: t('settings.saved') })
      }, error => setNotice({ error: true, text: `${t('settings.saveFailed')} ${errorMessage(error)}` }))
      .finally(() => setSaving(false))
  }
  const rowProps = { state, draft, validation, errors: validation ? plan.errors : {}, full, disabled: !writable || saving, onEdit: edit, onReset: reset }
  const status = validation && invalid ? { error: true, text: t('settings.invalid') } : notice
  return h('div', { className: 'dbb-settings-section', 'data-settings-section': 'fields' },
    SETTING_GROUPS.map(group => h(SettingsGroup, { ...rowProps, key: group.id, group })),
    pending > 0 || status ? h('div', { className: 'dbb-settings-footer' },
      h('span', { className: cx('dbb-settings-status', status?.error && 'dbb-error'), role: status?.error ? 'alert' : 'status' }, status ? status.text : t('settings.pending', { count: pending })),
      pending > 0 ? h('button', { type: 'button', className: 'dbb-btn', 'data-action': 'discard', disabled: saving, onClick: discard }, t('settings.discard')) : null,
      pending > 0 ? h('button', { type: 'button', className: 'dbb-btn dbb-primary', 'data-action': 'save', disabled: saving || !writable, onClick: save }, saving ? t('settings.saving') : t('settings.save')) : null) : null)
}

function SettingsNotice(props) {
  return h('div', { className: cx('dbb-settings-notice', props.error && 'dbb-error'), role: props.error ? 'alert' : 'status' },
    h('span', null, props.text),
    props.onRetry ? h('button', { type: 'button', className: 'dbb-btn', onClick: props.onRetry }, t('settings.retry')) : null)
}

function SettingsPage() {
  const { forms } = useStore(settingsPage)
  const mirror = useMemo(() => (forms && typeof forms.describe === 'function' ? forms.describe() : undefined), [forms])
  const described = useSource(mirror)
  const ensure = () => {
    if (mirror && typeof mirror.ensure === 'function') Promise.resolve(mirror.ensure()).catch(noop)
  }
  useEffect(ensure, [mirror])
  const ns = browserNamespace(described && described.view ? described.view.namespaces : undefined)
  const form = useMemo(() => (forms && ns && typeof forms.get === 'function' ? forms.get(ns) : undefined), [forms, ns])
  const state = useSource(form)
  let body
  if (!forms) body = h(SettingsNotice, { text: t('settings.noService') })
  else if (!described || !described.view) {
    body = described && described.error
      ? h(SettingsNotice, { error: true, text: t('settings.loadError', { message: described.error }), onRetry: ensure })
      : h(SettingsNotice, { text: t('settings.loading') })
  } else if (!ns || (state && state.status === 'unavailable')) body = h(SettingsNotice, { text: t('settings.unavailable') })
  else if (!state || state.status !== 'ready') body = h(SettingsNotice, { text: t('settings.loading') })
  else {
    body = h(Fragment, null,
      state.writable === false ? h(SettingsNotice, { text: t('settings.readOnly') }) : null,
      h(PresetSection, { form, state }),
      h(SettingsForm, { form, state }))
  }
  return h('div', { className: 'dbb-settings', 'data-dsh-better-browser': 'settings' },
    h('div', { className: 'dbb-settings-head' },
      h('h4', { className: 'dbb-settings-title' }, t('settings.title')),
      h('p', { className: 'dbb-settings-intro' }, t('settings.intro'))),
    body)
}

/** The plugin manager's configuration slots: a one-line summary or the whole page. */
function SettingsSlot(props) {
  if (props && props.view === 'summary') return t('settings.summary')
  return h(SettingsPage, null)
}

/** Register the settings page; it works in any DSH client, not only in Desktop. */
function installSettings(ctx) {
  step('settings forms', () => ctx.inject(['configForms'], (scope) => {
    scope.effect(() => {
      const forms = scope.configForms
      settingsPage.set({ forms })
      return () => {
        if (settingsPage.get().forms === forms) settingsPage.set({ forms: undefined })
      }
    }, `${PLUGIN_ID}: settings forms`)
  }))
  step('settings page', () => ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: PLUGIN_ID,
  }, SettingsSlot)), `${PLUGIN_ID}: settings page`))
  step('settings row', () => ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
    name: 'plugins.row.config',
    key: ROW_CONFIG_KEY,
  }, SettingsSlot)), `${PLUGIN_ID}: settings row`))
}
