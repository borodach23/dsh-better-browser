const SETTINGS_STYLES = `
/* ---------------- settings page (Plugins → dsh-better-browser) ---------------- */
.dbb-settings {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  color: var(--dbb-fg);
  font: var(--dbb-font-body);
}
.dbb-settings p { margin: 0; }
.dbb-settings-head { display: flex; flex-direction: column; gap: 4px; }
.dbb-settings-title { margin: 0; font-size: 15px; font-weight: 600; line-height: 22px; }
.dbb-settings-intro, .dbb-settings-group-hint, .dbb-setting-hint { color: var(--dbb-fg3); font: var(--dbb-font); }
.dbb-settings-notice { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 10px 12px; color: var(--dbb-fg2); background: var(--dbb-bg1); border-radius: var(--dbb-radius); }
.dbb-settings-notice.dbb-error { color: var(--dbb-error); background: color-mix(in srgb, var(--dbb-error) 8%, transparent); }
.dbb-settings-section { display: flex; flex-direction: column; gap: 10px; }
.dbb-settings-section-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 22px; }
.dbb-presets { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px; }
.dbb-preset {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 12px;
  color: var(--dbb-fg);
  font: inherit;
  text-align: left;
  background: var(--dbb-bg);
  border: 1px solid var(--dbb-line2);
  border-radius: 10px;
  cursor: pointer;
}
.dbb-preset:hover:not(:disabled) { background: var(--dbb-hover); }
.dbb-preset:disabled { cursor: default; }
.dbb-preset.dbb-active { border-color: var(--dbb-accent); box-shadow: inset 0 0 0 1px var(--dbb-accent); }
.dbb-preset.dbb-preset-full.dbb-active { background: var(--dbb-warn-bg); border-color: var(--dbb-warn); box-shadow: inset 0 0 0 1px var(--dbb-warn); }
.dbb-preset-icon { flex: 0 0 auto; color: var(--dbb-fg2); }
.dbb-preset.dbb-active .dbb-preset-icon { color: var(--dbb-accent); }
.dbb-preset.dbb-preset-full.dbb-active .dbb-preset-icon { color: var(--dbb-warn); }
.dbb-preset-icon svg { display: block; width: 18px; height: 18px; }
.dbb-preset-text { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dbb-preset-text strong { font-weight: 600; }
.dbb-preset-text > span { color: var(--dbb-fg3); font: var(--dbb-font); }
.dbb-preset-text small { color: var(--dbb-accent); font: var(--dbb-font-small); }
.dbb-settings-warning { display: flex; gap: 8px; align-items: flex-start; padding: 10px 12px; color: var(--dbb-fg); background: var(--dbb-warn-bg); border-radius: var(--dbb-radius); }
.dbb-settings-warning svg { flex: 0 0 auto; width: 16px; height: 16px; color: var(--dbb-warn); }
.dbb-settings-line { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; color: var(--dbb-fg2); font: var(--dbb-font); }
.dbb-settings-line.dbb-error { color: var(--dbb-error); }
.dbb-proxy-status { display: flex; flex-direction: column; gap: 6px; padding: 10px 0 2px; }
.dbb-proxy-password { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; justify-content: flex-end; }
.dbb-risk {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  background: color-mix(in srgb, var(--dbb-error) 6%, var(--dbb-bg));
  border: 1px solid color-mix(in srgb, var(--dbb-error) 40%, transparent);
  border-radius: 10px;
}
.dbb-risk-head { display: flex; gap: 8px; align-items: center; color: var(--dbb-error); }
.dbb-risk-head svg { width: 16px; height: 16px; }
.dbb-risk p { color: var(--dbb-fg2); }
.dbb-risk-ack { display: flex; gap: 8px; align-items: center; cursor: pointer; }
.dbb-risk-actions { display: flex; gap: 8px; justify-content: flex-end; }
.dbb-settings-group { display: flex; flex-direction: column; gap: 2px; padding-top: 8px; border-top: 0.5px solid var(--dbb-line2); }
.dbb-settings-group-head {
  display: flex;
  gap: 6px;
  align-items: center;
  width: 100%;
  padding: 4px 0;
  color: var(--dbb-fg);
  font: inherit;
  font-weight: 600;
  text-align: left;
  background: transparent;
  border: 0;
  cursor: pointer;
}
.dbb-settings-group-head svg { width: 14px; height: 14px; color: var(--dbb-fg3); }
.dbb-settings-count { margin-left: auto; color: var(--dbb-accent); font: var(--dbb-font-small); font-weight: 400; }
.dbb-settings-rows { display: flex; flex-direction: column; }
.dbb-setting { display: flex; gap: 12px; align-items: center; padding: 12px 0; border-bottom: 0.5px solid var(--dbb-line); }
.dbb-setting:last-child { border-bottom: 0; }
.dbb-setting.dbb-edited .dbb-setting-label { color: var(--dbb-accent); }
.dbb-setting.dbb-locked .dbb-setting-control { opacity: .6; }
.dbb-setting-text { display: flex; flex: 1 1 auto; flex-direction: column; gap: 2px; min-width: 0; }
.dbb-setting-label { display: inline-flex; gap: 6px; align-items: center; color: var(--dbb-fg); font-size: 14px; line-height: 22px; }
.dbb-setting-dot { flex: 0 0 auto; width: 6px; height: 6px; background: var(--dbb-accent); border-radius: 50%; }
.dbb-setting-locked { color: var(--dbb-warn); font: var(--dbb-font-small); }
.dbb-setting-error { color: var(--dbb-error); font: var(--dbb-font-small); }
.dbb-setting-control { display: flex; flex: 0 1 auto; gap: 4px; align-items: center; justify-content: flex-end; min-width: 0; max-width: 62%; }
.dbb-setting-input {
  box-sizing: border-box;
  width: 220px;
  max-width: 100%;
  height: 28px;
  padding: 0 8px;
  color: var(--dbb-fg);
  font: var(--dbb-font-body);
  background: var(--dbb-bg);
  border: 0.5px solid var(--dbb-line2);
  border-radius: var(--dbb-radius);
  outline: none;
}
.dbb-setting-input:focus { border-color: var(--dbb-accent); }
.dbb-setting-input[aria-invalid="true"] { border-color: var(--dbb-error); }
.dbb-setting-input:disabled { color: var(--dbb-fg3); background: var(--dbb-bg1); }
textarea.dbb-setting-list { height: auto; min-height: 52px; padding: 6px 8px; font-family: var(--dsw-font-family-mono, ui-monospace, monospace); resize: vertical; }
.dbb-setting-unit { color: var(--dbb-fg3); font: var(--dbb-font-small); white-space: nowrap; }
.dbb-segmented { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; background: var(--dbb-bg2); border-radius: 8px; }
.dbb-segment { height: 24px; padding: 0 10px; color: var(--dbb-fg2); font: var(--dbb-font); white-space: nowrap; background: transparent; border: 0; border-radius: 6px; cursor: pointer; }
.dbb-segment:hover:not(:disabled) { color: var(--dbb-fg); }
.dbb-segment.dbb-active { color: var(--dbb-fg); background: var(--dbb-bg); box-shadow: 0 1px 2px rgba(0,0,0,.12); }
.dbb-segment:disabled { cursor: default; }
.dbb-switch { position: relative; flex: 0 0 auto; width: 32px; height: 18px; padding: 0; background: var(--dbb-fg4); border: 0; border-radius: 9px; cursor: pointer; transition: background .15s; }
.dbb-switch.dbb-on { background: var(--dbb-accent); }
.dbb-switch:disabled { cursor: default; opacity: .6; }
.dbb-switch-knob { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; background: #fff; border-radius: 50%; box-shadow: 0 1px 2px rgba(0,0,0,.25); transition: transform .15s; }
.dbb-switch.dbb-on .dbb-switch-knob { transform: translateX(14px); }
.dbb-settings-footer {
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 10px 12px;
  background: var(--dbb-bg1);
  border: 0.5px solid var(--dbb-line2);
  border-radius: 10px;
  box-shadow: 0 4px 16px rgba(0,0,0,.08);
}
.dbb-settings-status { flex: 1 1 auto; min-width: 0; color: var(--dbb-fg2); }
.dbb-settings-status.dbb-error { color: var(--dbb-error); }
`
