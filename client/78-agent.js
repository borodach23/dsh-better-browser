/* Page coordinates belong to the viewport. The shared status row is a sibling,
 * never a floating target competing with the user's tools. */
const AGENT_CURSOR_PATH = 'M2 2 L3 21 L8.4 16.8 L12 24 L16.4 21.8 L12.7 14.8 L20 14 Z'
const SCROLL_ARROWS = { up: '↑', down: '↓', left: '←', right: '→' }

function AgentCursor({ tab }) {
  const cursor = useStore(tab.cursor)
  if (!cursor?.visible) return null
  const { box, x, y, key, label, direction } = cursor
  const width = tab.contentRoot?.clientWidth || 0
  const height = tab.contentRoot?.clientHeight || 0
  const flip = x > width / 2
  const above = y > height - 65
  const motion = `${Math.max(0, Number(cursor.duration) || 0)}ms`
  return h(Fragment, null,
    box ? h('div', {
      className: 'dbb-agent-target', 'aria-hidden': true,
      style: { transitionDuration: motion, transform: `translate(${box.x}px, ${box.y}px)`, width: box.width, height: box.height },
    }) : null,
    h('div', {
      className: cx('dbb-agent-cursor', cursor.pressed && 'dbb-pressed'),
      style: { transitionDuration: motion, transform: `translate(${x}px, ${y}px)` },
      'data-kind': cursor.kind, 'aria-hidden': true,
    },
    h('span', { key: cursor.seq, className: cx('dbb-agent-arrow', cursor.seq > 0 && 'dbb-clicked') },
      h('svg', { viewBox: '0 0 24 26', width: 28, height: 30 }, h('path', { d: AGENT_CURSOR_PATH }))),
    h('span', {
      className: 'dbb-agent-tags', 'data-left': flip, 'data-above': above,
      style: { maxWidth: Math.max(0, Math.min(280, (flip ? x : width - x) - 28)) },
    },
    h('span', { className: 'dbb-agent-label' }, direction ? `${SCROLL_ARROWS[direction] || '↕'} ` : '', label || t('agent.pointer')),
    key ? h('kbd', { className: 'dbb-agent-key' }, key) : null)))
}

function ExclusiveControl({ tab, state }) {
  const cursor = useStore(tab.cursor)
  const height = tab.contentRoot?.clientHeight || 0
  const nearFoot = cursor?.visible && height > 260 && cursor.y > height - 144
  useEffect(() => {
    tab.guardPageKeys(true)
    return () => { tab.guardPageKeys(false) }
  }, [tab, state.url])
  return h(Fragment, null,
    h('div', {
      className: 'dbb-lock', 'aria-hidden': true,
      onMouseDown: event => event.preventDefault(), onContextMenu: event => event.preventDefault(),
    }),
    h(AgentPanel, { tab, state, locked: true, nearFoot }))
}

function AgentPanel({ tab, state, locked = false, nearFoot = false }) {
  const detail = state.locked?.message || (state.activity?.label
    ? state.activity.label
    : state.turn?.last ? t('agent.after', { action: state.turn.last }) : t('agent.thinking'))
  const status = detail.charAt(0).toUpperCase() + detail.slice(1)
  return h('div', { className: 'dbb-agent-panel', 'data-locked': locked, 'data-top': nearFoot },
      h('div', { className: 'dbb-agent-badge' }, h(Icon, { name: 'bot' })),
      h('div', { className: 'dbb-agent-status', role: 'status', 'aria-atomic': true },
        h('strong', null, t(locked ? 'lock.title' : 'agent.shared')),
        h('span', { title: status, dir: 'auto' }, status)),
      h('div', { className: 'dbb-agent-actions' },
        locked ? h('button', {
          type: 'button', className: 'dbb-btn', title: t('lock.shareTitle'), onClick: () => tab.shareControl(),
        }, t('lock.share')) : null,
        h('button', {
          type: 'button', className: 'dbb-btn dbb-primary', title: t('agent.pause'), onClick: () => tab.takeControl(),
        }, t('lock.take'))))
}

function TabNotices({ tab, state, locked }) {
  const { takeover, paused, mocks, mockHits, environment, proxyChoice } = state
  if (!takeover && !paused && !mocks && !environment && !proxyChoice) return null
  const button = (label, onClick, primary) => h('button', {
    type: 'button', className: cx('dbb-btn', primary && 'dbb-primary'), disabled: locked, onClick,
  }, t(label))
  const notice = (icon, text, action, attrs = {}) =>
    h('div', { className: 'dbb-banner', role: 'status', ...attrs }, h(Icon, { name: icon }), h('span', null, text), action)
  return h('div', { className: 'dbb-notices' },
    takeover ? notice('bot',
      h(Fragment, null, h('strong', null, `${t('takeover.title')}: `), takeover.message),
      h('div', { className: 'dbb-banner-actions' },
        button('takeover.done', () => takeover.resolve('done'), true),
        button('takeover.cancel', () => takeover.resolve('cancelled'))),
      { className: 'dbb-banner dbb-agent', role: 'alert' })
      : paused ? notice('pause', t('paused.banner'), button('paused.resume', () => tab.resumeAgent())) : null,
    mocks ? notice('tools', t('mocks.banner', { rules: mocks, hits: mockHits }), button('mocks.clear', () => tab.clearMocks())) : null,
    environment ? notice('device', t('env.banner', { items: environmentText(environment) }), button('env.clear', () => tab.clearEnvironment())) : null,
    proxyChoice ? notice('globe', t('proxy.agent.banner', { proxy: proxyChoiceLabel(proxyChoice) }),
      button('proxy.agent.restore', () => tab.restoreProxy()), { 'data-proxy-choice': proxyChoice.mode }) : null)
}
