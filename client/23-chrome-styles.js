/* Chrome floats over arbitrary web content. Use opaque surfaces and a
 * contrasting edge on both light and dark sites, independent of DSH's theme. */
const CHROME_STYLES = `
.dbb-root :is(button, input):focus-visible, .dbb-settings button:focus-visible {
  outline: 2px solid var(--dbb-accent);
  outline-offset: -2px;
}
.dbb-center { justify-content: safe center; color: var(--dbb-fg2); gap: 12px; }
.dbb-center h3 { max-width: min(100%, 440px); overflow-wrap: anywhere; font-size: 16px; line-height: 1.4; }
.dbb-center p { max-width: min(100%, 420px); }
.dbb-center .dbb-btn, .dbb-banner .dbb-btn { min-height: 28px; font: var(--dbb-font); font-weight: 600; border-radius: 8px; }
.dbb-start-icon { display: grid; place-items: center; width: 54px; min-height: 54px; background: color-mix(in srgb, var(--dbb-accent) 11%, var(--dbb-bg)); color: var(--dbb-accent); border-radius: 16px; }
.dbb-start-icon svg { width: 30px; height: 30px; }
.dbb-hints { gap: 10px 14px; color: var(--dbb-fg2); }
.dbb-kbd { padding: 2px 5px; background: var(--dbb-bg1); border-bottom-width: 2px; }

/* Keep all four edges inside the content box, even with fractional DPI
 * and a webview on a separate compositor layer. Never fade the border out. */
.dbb-agent-frame {
  position: absolute;
  inset: 1px;
  box-sizing: border-box;
  z-index: 18;
  pointer-events: none;
  border: 3px solid var(--dbb-edge);
  border-radius: 9px;
  box-shadow: 0 0 0 1px #2d42ab, inset 0 0 0 1px #ffffff94, inset 0 0 16px #526bff2e;
}
.dbb-lock { position: absolute; inset: 0; z-index: 15; cursor: not-allowed; }
.dbb-title[data-locked="true"] .dbb-title-icon { color: var(--dsw-alias-state-business-primary, #5773ff); }
[data-dockkit-strip]:has([aria-selected="true"] .dbb-title[data-locked="true"]) :is([data-dockkit-tab], [data-dockkit-tab-close], [data-dockkit-add-tab], [data-dockkit-split-button]),
.dbb-root[data-locked="true"] .dbb-toolbar :disabled { cursor: not-allowed; }
.dbb-root[data-locked="true"] :is(.dbb-designbar, .dbb-recordbar) { display: none; }
.dbb-root[data-locked="true"] .dbb-center :is(button, input) { visibility: hidden; }
.dbb-agent-panel {
  position: absolute;
  z-index: 19;
  left: 50%;
  bottom: 18px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 12px;
  box-sizing: border-box;
  width: max-content;
  max-width: calc(100% - 28px);
  padding: 10px 11px 10px 14px;
  color: #fff;
  background: var(--dbb-ink);
  border: 1px solid #6376b0;
  box-shadow: 0 0 0 3px #536dfe21, 0 8px 28px #0b163345;
  border-radius: 16px;
  font: var(--dbb-font);
}
.dbb-agent-badge {
  position: relative;
  flex: none;
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  background: #31428b;
  color: #f0f4ff;
  border-radius: 11px;
}
.dbb-agent-badge svg { width: 23px; height: 23px; }
.dbb-agent-badge::after {
  content: '';
  position: absolute;
  width: 8px;
  height: 8px;
  bottom: -2px;
  right: -2px;
  border: 2px solid var(--dbb-ink);
  border-radius: 50%;
  background: #56ebc0;
  animation: dbb-live 1.8s ease-in-out infinite;
}
@keyframes dbb-live { 50% { box-shadow: 0 0 0 4px #56ebc026; } }
.dbb-agent-status { min-width: 0; flex: 1; max-width: 300px; line-height: 18px; }
.dbb-agent-status strong, .dbb-agent-status span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dbb-agent-status strong { font-size: 13px; font-weight: 650; }
.dbb-agent-status span { color: #c2cff5; }
.dbb-agent-actions { display: flex; gap: 6px; }
.dbb-agent-actions .dbb-btn { height: 32px; background: #283450; color: #fff; border: 1px solid #465372; border-radius: 9px; font: inherit; font-weight: 550; white-space: nowrap; }
.dbb-agent-actions .dbb-primary { background: #e5ecff; color: #182863; border-color: transparent; }
.dbb-agent-actions .dbb-btn:hover { filter: brightness(1.16); }
.dbb-agent-actions .dbb-btn:focus-visible { outline-color: #83a6ff; }
.dbb-agent-panel[data-locked="false"] {
  position: static;
  transform: none;
  z-index: auto;
  flex: none;
  flex-wrap: nowrap;
  width: 100%;
  max-width: none;
  gap: 10px;
  padding: 5px 10px;
  background: var(--dbb-ink);
  border: 0;
  border-bottom: 1px solid #425383;
  border-radius: 0;
  box-shadow: none;
}
.dbb-agent-panel[data-locked="false"] .dbb-agent-badge { background: #116357; width: 26px; height: 26px; border-radius: 8px; }
.dbb-agent-panel[data-locked="false"] .dbb-agent-badge svg { width: 18px; height: 18px; }
.dbb-agent-panel[data-locked="false"] .dbb-agent-status { max-width: none; line-height: 16px; }
.dbb-agent-panel[data-locked="false"] .dbb-btn { height: 28px; }
@container dbb (min-width: 580px) {
  .dbb-agent-panel[data-locked="false"] .dbb-agent-status { display: flex; align-items: center; gap: 12px; }
  .dbb-agent-panel[data-locked="false"] strong { flex: none; }
  .dbb-agent-panel[data-locked="false"] .dbb-agent-status span { border-left: 1px solid #49577f; padding-left: 12px; }
}
.dbb-agent-panel[data-top="true"] { top: 14px; bottom: auto; }
.dbb-root[data-locked="true"] .dbb-toasts { bottom: 92px; }
.dbb-agent-arrow {
  position: absolute;
  left: -2px;
  top: -2px;
  display: block;
  transform-origin: 2px 2px;
  transition: transform .12s ease-out;
}
.dbb-agent-arrow svg { display: block; overflow: visible; filter: drop-shadow(0 1px 1px #081032ab) drop-shadow(0 3px 5px #2c48ff61); }
.dbb-agent-arrow path { fill: #3957ee; stroke: #fff; stroke-width: 2px; stroke-linejoin: round; }
.dbb-agent-cursor.dbb-pressed .dbb-agent-arrow { transform: scale(.84); }
.dbb-agent-arrow.dbb-clicked { animation: dbb-agent-click .3s ease-out; }
@keyframes dbb-agent-click { 40% { transform: scale(.72); } }
.dbb-agent-tags { position: absolute; left: 20px; top: 24px; display: flex; gap: 4px; align-items: center; width: max-content; white-space: nowrap; }
.dbb-agent-tags[data-left="true"] { left: auto; right: 10px; }
.dbb-agent-tags[data-above="true"] { top: auto; bottom: 12px; }
.dbb-agent-label {
  min-width: 0;
  padding: 4px 9px;
  overflow: hidden;
  font: 600 12px/16px system-ui, sans-serif;
  color: #fff;
  text-overflow: ellipsis;
  background: #344ace;
  border: 1px solid #ffffffdb;
  border-radius: 8px;
  box-shadow: 0 2px 8px #121a3140;
}
.dbb-agent-key { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.dbb-agent-target { border-color: var(--dbb-edge); border-radius: 7px; box-shadow: 0 0 0 1px white, 0 0 0 5px #5773ff36; }

.dbb-menu {
  position: absolute;
  z-index: 40;
  width: min(294px, calc(100% - 10px));
  max-height: calc(100% - 50px);
  box-sizing: border-box;
  padding: 6px;
  overflow: auto;
  overscroll-behavior: contain;
  color: var(--dbb-fg);
  font: var(--dbb-font-body);
  background: var(--dbb-bg);
  border: 1px solid var(--dbb-line2);
  border-radius: 14px;
  box-shadow: var(--dbb-surface-shadow);
}
.dbb-menu-item, .dbb-menu-back, .dbb-menu-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 34px;
  box-sizing: border-box;
  padding: 6px 10px;
  font: inherit;
  color: inherit;
  text-align: left;
  border: 0;
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
}
.dbb-menu-item > span, .dbb-menu-row > span:first-child { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.dbb-menu-item > small { max-width: 40%; overflow: hidden; text-overflow: ellipsis; color: var(--dbb-fg2); font: var(--dbb-font-small); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dbb-menu-item > i, .dbb-menu-item svg, .dbb-menu-back svg { width: 17px; height: 17px; flex: none; color: var(--dbb-fg2); }
.dbb-menu-item[data-next] svg:last-child { width: 14px; }
.dbb-menu-item:hover:not(:disabled), .dbb-menu-back:hover, .dbb-zoom:hover:enabled { background: var(--dbb-hover); }
.dbb-menu-item.dbb-active { color: var(--dbb-accent); background: color-mix(in srgb, var(--dbb-accent) 10%, transparent); }
.dbb-menu-item:disabled { opacity: .5; cursor: default; }
.dbb-menu-item.dbb-danger, .dbb-menu-item.dbb-danger svg { color: var(--dbb-error); }
.dbb-menu-sep { height: 1px; margin: 5px 8px; background: var(--dbb-line); }
.dbb-menu-back { margin-bottom: 5px; font-weight: 600; }
.dbb-menu-row { margin-bottom: 3px; padding: 4px 6px 4px 10px; gap: 2px; cursor: default; background: var(--dbb-bg1); }
.dbb-zoom { width: 50px; height: 28px; font: var(--dbb-font); font-variant-numeric: tabular-nums; font-weight: 600; color: var(--dbb-fg); background: transparent; border: 0; border-radius: 6px; }
.dbb-zoom:enabled { cursor: pointer; }
.dbb-menu-note { padding: 8px 10px; margin: 0 0 5px; background: var(--dbb-bg1); color: var(--dbb-fg2); font: var(--dbb-font); overflow-wrap: anywhere; border-radius: 8px; }
.dbb-find, .dbb-designbar, .dbb-recordbar, .dbb-toast, .dbb-hint, .dbb-freeze-chip {
  max-width: calc(100% - 24px);
  box-sizing: border-box;
  box-shadow: var(--dbb-surface-shadow);
  border-radius: 11px;
}
.dbb-find input { min-width: 0; flex: 1 1 auto; }
.dbb-find output { color: var(--dbb-fg2); }
.dbb-designbar, .dbb-recordbar { flex-wrap: wrap; justify-content: center; width: max-content; padding: 7px; }
.dbb-dgroup { max-width: 100%; flex-wrap: wrap; }
.dbb-freeze-chip { top: auto; bottom: 12px; left: 12px; }
.dbb-hint, .dbb-toast:not(.dbb-error) { background: var(--dbb-ink); font: var(--dbb-font); padding: 8px 12px; }
.dbb-hint { width: max-content; top: 12px; }
.dbb-console { max-height: 42%; }
.dbb-console-head { min-height: 34px; overflow-x: auto; }
.dbb-console-head > * { flex-shrink: 0; }
.dbb-settings .dbb-presets { grid-template-columns: repeat(auto-fit,minmax(min(100%, 240px),1fr)); }
.dbb-settings .dbb-settings-footer { flex-wrap: wrap; }
@container dbb (max-width: 550px) {
  .dbb-toolbar > :is([data-tool="freeze"],[data-tool="record"],[data-tool="edit"],[data-tool="console"]) { display: none; }
  .dbb-agent-panel { flex-wrap: wrap; gap: 8px; padding: 10px; bottom: 12px; }
  .dbb-agent-panel[data-locked="true"] .dbb-agent-actions { width: 100%; flex-wrap: wrap; }
  .dbb-agent-actions .dbb-btn { flex: 1; padding: 0 7px; }
  .dbb-root[data-locked="true"] .dbb-toasts { bottom: 122px; }
}
@container dbb (max-width: 390px) {
  .dbb-toolbar > :is([data-tool="region"],[data-tool="pick"]) { display: none; }
  .dbb-toolbar { gap: 0; padding-inline: 3px; }
  .dbb-agent-panel[data-locked="false"] { padding-inline: 8px; gap: 6px; }
  .dbb-agent-panel[data-locked="false"] .dbb-agent-badge { display: none; }
  .dbb-agent-panel[data-locked="false"] strong { font-size: 11px; }
  .dbb-agent-panel { width: calc(100% - 24px); }
  .dbb-agent-actions .dbb-btn { font-size: 11px; }
}
@media (prefers-reduced-motion: reduce) {
  .dbb-root *, .dbb-root *::before, .dbb-root *::after, .dbb-title-dot {
    animation-duration: .01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0ms !important;
  }
}
`
