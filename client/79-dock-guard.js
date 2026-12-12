/* DSH owns tab selection and close. Guard user gestures on this pane's strip
 * only; host commands, tool calls and other panes must remain independent. */
function guardDock(root, tab) {
  const pane = root?.closest?.('[data-dockkit-pane], [data-dockkit-float]')
  if (!pane) return
  const win = pane.ownerDocument.defaultView
  const strip = '[data-dockkit-strip], [data-dockkit-float-grip]'
  const controls = '[data-dockkit-tab], [data-dockkit-add-tab], [data-dockkit-split-button], [data-dockkit-float-grip]'
  const selected = () => pane.querySelector('[data-dockkit-tab][aria-selected="true"]')?.dataset.dockkitTab
  const stop = event => {
    if (!tab.userLocked() || tab.disposed) return
    const target = event.target
    if (!target?.closest || !pane.contains(target)) return
    const chip = target.closest('[data-dockkit-tab]')
    const ownChip = chip?.dataset.dockkitTab === tab.id
    const active = selected()
    const here = active === undefined ? tab.visible : active === tab.id
    // An inactive locked tab must still be reachable to take back control.
    if (!here && !ownChip) return
    if (event.type === 'keydown') {
      const command = (event.ctrlKey || event.metaKey) && !event.altKey &&
        /^(Key[WRT]|Tab|PageUp|PageDown|Digit[1-9])$/.test(event.code)
      const stripKey = target.closest(controls) && ['Delete', 'Enter', 'Space', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'ContextMenu'].includes(event.code)
      if (!command && !(stripKey && (here || target.closest('[data-dockkit-tab-close]'))) && !(ownChip && event.code === 'Delete')) return
    } else {
      if (!target.closest(strip) || !target.closest(controls)) return
      if (!here && !target.closest('[data-dockkit-tab-close]') && event.button === 0 && event.type !== 'contextmenu') return
    }
    event.preventDefault()
    event.stopPropagation()
  }
  const types = ['pointerdown', 'mousedown', 'click', 'auxclick', 'dblclick', 'contextmenu', 'dragstart']
  for (const type of types) pane.addEventListener(type, stop, true)
  win.addEventListener('keydown', stop, true)
  return () => {
    for (const type of types) pane.removeEventListener(type, stop, true)
    win.removeEventListener('keydown', stop, true)
  }
}
