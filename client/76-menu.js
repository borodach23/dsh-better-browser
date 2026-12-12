/* One surface for the page context menu and the toolbar's drill-down menu.
 * Keep subpages inside the dock: a fly-out would be clipped by narrow sidebars. */
function Popup({ x, y, alignRight, onClose, label, children, panel, onBack, trigger }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const node = ref.current
    const parent = node?.offsetParent
    if (!parent) return
    node.scrollTop = 0
    node.querySelector('button:enabled')?.focus({ preventScroll: true })
    // Anchor to the dock with CSS; resizing should never strand the menu
    // outside of the pane for a frame while ResizeObserver catches up.
    if (alignRight) return
    const position = () => {
      node.style.left = `${Math.max(4, Math.min(x, parent.clientWidth - node.offsetWidth - 4))}px`
      node.style.top = `${Math.max(4, Math.min(y, parent.clientHeight - node.offsetHeight - 4))}px`
    }
    position()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(position)
    observer.observe(parent)
    observer.observe(node)
    return () => observer.disconnect()
  }, [x, y, alignRight, panel])

  useEffect(() => {
    const onDown = event => {
      if (!ref.current?.contains(event.target) && !trigger?.current?.contains(event.target)) onClose()
    }
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose, trigger])

  const onKeyDown = event => {
    const { key, currentTarget: node } = event
    const items = [...node.querySelectorAll('button:enabled')]
    const index = items.indexOf(document.activeElement)
    if (key === 'Escape' || key === 'Tab' || (key === 'ArrowLeft' && onBack)) {
      if (onBack && key !== 'Tab') onBack()
      else {
        onClose()
        trigger?.current?.querySelector('button')?.focus({ preventScroll: true })
      }
    } else if (key === 'ArrowRight' && items[index]?.hasAttribute('data-next')) {
      items[index].click()
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
      const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1 : index + (key === 'ArrowDown' ? 1 : -1)
      items[(next + items.length) % items.length]?.focus()
    } else return
    if (key !== 'Tab') event.preventDefault()
    event.stopPropagation()
  }
  return h(Fragment, null,
    h('div', { className: 'dbb-backdrop', onContextMenu: event => { event.preventDefault(); onClose() } }),
    h('div', { ref, className: 'dbb-menu', style: alignRight ? { right: 5, top: y } : undefined, role: 'menu', 'aria-label': label, tabIndex: -1, onKeyDown, 'data-panel': panel },
      onBack ? h('button', { type: 'button', role: 'menuitem', className: 'dbb-menu-back', onClick: onBack, title: t('back') },
        h(Icon, { name: 'back' }), label) : null,
      children))
}

function MenuItem({ icon, label, hint, onSelect, disabled, danger, active, onClose, next }) {
  return h('button', {
    type: 'button', role: 'menuitem', disabled: Boolean(disabled),
    className: cx('dbb-menu-item', danger && 'dbb-danger', active && 'dbb-active'),
    'data-next': next || undefined, 'aria-current': active || undefined,
    onClick: () => { onClose?.(); onSelect() },
  }, icon ? h(Icon, { name: icon }) : h('i'), h('span', null, label),
  hint ? h('small', null, hint) : null, next ? h(Icon, { name: 'forward' }) : null)
}

function MenuSeparator() {
  return h('div', { className: 'dbb-menu-sep', role: 'separator' })
}

function deviceLabel(device) {
  if (!device) return t('device.none')
  const key = device.device
  return ['desktop', 'laptop', 'tablet'].includes(key) ? t(`device.${key}`) : device.label || t('responsive')
}

function ZoomControls({ tab, disabled }) {
  const { zoom, fit, emulation } = tab.state
  const fixed = disabled || Boolean(emulation)
  return h('div', { className: 'dbb-menu-row', role: 'group', 'aria-label': t('zoom') },
    h('span', null, t('zoom')),
    h(ToolButton, { icon: 'zoomOut', label: t('zoom.out'), disabled: fixed, onClick: () => tab.setZoom(zoom - 0.1) }),
    h('button', { type: 'button', className: 'dbb-zoom', disabled: fixed || zoom === 1, title: t('zoom.reset'), onClick: () => tab.setZoom(1) },
      `${Math.round((emulation ? fit : zoom) * 100)}%`),
    h(ToolButton, { icon: 'zoomIn', label: t('zoom.in'), disabled: fixed, onClick: () => tab.setZoom(zoom + 0.1) }))
}

function MoreMenu({ tab, position, trigger, onClose, page, actions }) {
  const [panel, setPanel] = useState('main')
  const state = tab.state
  const locked = tab.userLocked()
  const hasUrl = isWebUrl(state.url)
  const back = panel === 'clear' || panel === 'reset' ? 'data' : 'main'
  const section = (icon, name, hint, disabled) => h(MenuItem, {
    icon, label: t(`menu.${name}`), next: name, hint, disabled, onSelect: () => setPanel(name),
  })
  const item = (icon, label, onSelect, disabled = false, options = {}) =>
    h(MenuItem, { icon, label: t(label), onSelect, onClose, disabled, ...options })
  const title = panel === 'main' ? t('more') : t(`menu.${panel}`)

  function contents() {
    switch (panel) {
      case 'devices':
        return h(Fragment, null,
          item(state.emulation ? 'globe' : 'check', 'device.none', () => actions.device(), locked, { active: !state.emulation }),
          h(MenuSeparator),
          ...Object.entries(DEVICES).map(([key, preset]) => {
            const active = state.emulation?.device === key
            return h(MenuItem, {
              key, active, disabled: locked, icon: active ? 'check' : preset.touch ? 'device' : 'monitor',
              label: deviceLabel({ ...preset, device: key }), hint: `${preset.width} × ${preset.height}`,
              onClose, onSelect: () => actions.device(key),
            })
          }))
      case 'capture':
        return h(Fragment, null,
          item('pick', 'menu.pick', actions.pick, !page || locked),
          item('quote', 'quote', actions.quote, !page || locked),
          h(MenuSeparator),
          item('region', 'menu.region', actions.region, !page || locked),
          item('camera', 'shot.visible', actions.visible, !page),
          item('page', 'shot.full', actions.full, !page),
          h(MenuSeparator),
          item('pdf', 'pdf', actions.pdf, !page))
      case 'tools':
        return h(Fragment, null,
          item('edit', 'menu.design', actions.design, !page || locked, { active: state.mode === 'design' }),
          item('freeze', 'menu.freeze', actions.freeze, !page || locked, { active: state.frozen }),
          item('record', 'menu.record', actions.record, !page || locked, { active: state.recording }),
          h(MenuSeparator),
          item('console', 'console', actions.console, false, { active: state.consoleOpen, hint: state.consoleErrors || undefined }),
          item('tools', 'devtools', () => tab.openDevTools(), !tab.element))
      case 'data':
        return h(Fragment, null,
          h('div', { className: 'dbb-menu-note' }, t(`scope.${settings().cookieScope}`)),
          section('trash', 'clear', null, !page || locked),
          section('reset', 'reset', null, locked))
      case 'clear':
      case 'reset': {
        const clear = panel === 'clear'
        return h(Fragment, null,
          h('div', { className: 'dbb-menu-note' }, t(`menu.${panel}Hint`, { host: hostOf(state.url) })),
          item('back', 'takeover.cancel', () => setPanel('data'), false, { onClose: undefined }),
          item(clear ? 'trash' : 'reset', `menu.${panel}`, actions[panel], locked || (clear && !page), { danger: true }))
      }
      default:
        return h(Fragment, null,
          item('find', 'find', actions.find, !page, { hint: `${primaryKey()}+F` }),
          item('copy', 'copyUrl', actions.copy, !hasUrl),
          item('external', 'external', actions.external, !hasUrl),
          h(MenuSeparator),
          h(ZoomControls, { tab, disabled: locked }),
          section('device', 'devices', state.emulation && deviceLabel(state.emulation), locked),
          section('camera', 'capture', null, !page),
          section('tools', 'tools', state.consoleErrors || undefined),
          h(MenuSeparator),
          item(state.paused ? 'play' : 'pause', state.paused ? 'agent.resume' : 'agent.pause',
            () => state.paused ? tab.resumeAgent() : tab.takeControl(), Boolean(state.takeover)),
          section('storage', 'data'),
          item('settings', 'menu.settings', actions.settings))
    }
  }
  return h(Popup, {
    ...position, trigger, alignRight: true, panel, onClose, label: title,
    onBack: panel === 'main' ? undefined : () => setPanel(back),
  }, contents())
}
