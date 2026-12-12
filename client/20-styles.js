/* ------------------------------------------------------------------ */
/* Styles. Installed once as a constructable stylesheet (not subject  */
/* to style-src), with a <style> element as the fallback. DSH design  */
/* tokens are used with neutral fallbacks.                            */
/* ------------------------------------------------------------------ */

const BASE_STYLES = `
.dbb-root, .dbb-settings {
  --dbb-fg: var(--dsw-alias-label-primary, #1f2328);
  --dbb-fg2: var(--dsw-alias-label-secondary, #57606a);
  --dbb-fg3: var(--dsw-alias-label-tertiary, #8c959f);
  --dbb-fg4: var(--dsw-alias-label-quaternary, #afb8c1);
  --dbb-bg: var(--dsw-alias-bg-base, #ffffff);
  --dbb-bg1: var(--dsw-alias-bg-layer-1, #f6f8fa);
  --dbb-bg2: var(--dsw-alias-bg-layer-2, #eef1f4);
  --dbb-line: var(--dsw-alias-border-l3, rgba(127,127,127,.22));
  --dbb-line2: var(--dsw-alias-border-l2, rgba(127,127,127,.32));
  --dbb-hover: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12));
  --dbb-accent: var(--dsw-alias-state-business-primary, #3b82f6);
  --dbb-error: var(--dsw-alias-state-error-primary, #d1242f);
  --dbb-warn: var(--dsw-alias-state-warn-primary, #b7791f);
  --dbb-warn-bg: var(--dsw-alias-state-warn-tertiary, rgba(234,179,8,.16));
  --dbb-radius: var(--dsw-radius-sm, 6px);
  --dbb-font: var(--dsw-font-xxs-12, 12px/1.4 system-ui, sans-serif);
  --dbb-font-small: var(--dsw-font-xxxs-11, 11px/1.4 system-ui, sans-serif);
  --dbb-font-body: var(--dsw-font-xs-13, 13px/1.45 system-ui, sans-serif);
}
.dbb-root {
  --dbb-ink: #121a31;
  --dbb-edge: #5773ff;
  --dbb-surface-shadow: 0 2px 5px #090e1d14, 0 12px 32px #090e1d29;
  container: dbb / inline-size;
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
  overflow: hidden;
  isolation: isolate;
  position: relative;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-width: 0;
  color: var(--dbb-fg);
  background: var(--dbb-bg);
  font: var(--dbb-font);
}
.dbb-toolbar {
  position: relative;
  display: flex;
  flex: 0 0 auto;
  gap: 3px;
  align-items: center;
  box-sizing: border-box;
  height: 42px;
  padding: 6px;
  border-bottom: 0.5px solid var(--dbb-line);
}
.dbb-tool {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  color: var(--dbb-fg2);
  background: transparent;
  border: 0;
  border-radius: var(--dbb-radius);
  cursor: pointer;
}
.dbb-tool:hover:not(:disabled) { color: var(--dbb-fg); background: var(--dbb-hover); }
.dbb-tool:disabled { color: var(--dbb-fg4); cursor: default; }
.dbb-tool[aria-pressed="true"] { color: var(--dbb-accent); background: color-mix(in srgb, var(--dbb-accent) 14%, transparent); }
.dbb-tool svg { width: 16px; height: 16px; }
.dbb-badge-count {
  position: absolute;
  top: 2px;
  right: 2px;
  min-width: 12px;
  height: 12px;
  padding: 0 3px;
  box-sizing: border-box;
  color: #fff;
  font: 600 9px/12px system-ui, sans-serif;
  text-align: center;
  background: var(--dbb-error);
  border-radius: 6px;
}
.dbb-tool-wrap { position: relative; display: inline-flex; }
.dbb-toolbar .dbb-tool { border-radius: 8px; }
.dbb-address-box { position: relative; flex: 1 1 auto; min-width: 0; margin-inline: 4px; }
.dbb-address {
  width: 100%;
  height: 30px;
  box-sizing: border-box;
  padding: 0 9px 0 26px;
  color: var(--dbb-fg);
  font: var(--dbb-font);
  background: var(--dbb-bg1);
  border: 0.5px solid var(--dbb-line2);
  border-radius: 9px;
  outline: none;
}
.dbb-address:focus { background: var(--dbb-bg); outline: 1px solid var(--dbb-accent); outline-offset: -1px; }
.dbb-address-icon {
  position: absolute;
  top: 7px;
  left: 7px;
  display: flex;
  width: 16px;
  height: 16px;
  color: var(--dbb-fg3);
  pointer-events: auto;
}
.dbb-address-icon svg { width: 14px; height: 14px; margin: 1px; }
.dbb-address-icon.dbb-warn { color: var(--dbb-error); }
.dbb-address-error {
  position: absolute;
  top: 32px;
  left: 0;
  right: 0;
  z-index: 30;
  padding: 6px 9px;
  color: var(--dbb-error);
  font: var(--dbb-font-small);
  background: var(--dbb-bg);
  border: 0.5px solid var(--dbb-line2);
  border-radius: var(--dbb-radius);
  box-shadow: 0 6px 18px rgba(0,0,0,.12);
}
.dbb-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  overflow: hidden;
  pointer-events: none;
}
.dbb-progress::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  width: 40%;
  background: var(--dbb-accent);
  animation: dbb-progress 1.1s ease-in-out infinite;
}
@keyframes dbb-progress { from { left: -40%; } to { left: 100%; } }
.dbb-notices { flex: 0 1 auto; max-height: 42%; overflow: auto; }
.dbb-banner {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  padding: 9px 12px;
  color: var(--dbb-fg);
  font: var(--dbb-font);
  background: var(--dbb-warn-bg);
  border-bottom: 0.5px solid var(--dbb-line);
}
.dbb-banner > span { flex: 1 1 min(160px, 60%); min-width: 0; overflow-wrap: anywhere; }
.dbb-banner-actions { display: flex; gap: 6px; margin-left: auto; }
.dbb-banner.dbb-agent > svg { color: var(--dbb-accent); }
.dbb-banner svg { flex: 0 0 auto; width: 16px; height: 16px; }
.dbb-banner.dbb-agent { color: var(--dbb-fg); background: color-mix(in srgb, var(--dbb-accent) 12%, var(--dbb-bg)); }
.dbb-banner.dbb-error { color: var(--dbb-error); background: color-mix(in srgb, var(--dbb-error) 8%, transparent); }
.dbb-btn {
  flex: 0 0 auto;
  height: 24px;
  padding: 0 10px;
  color: var(--dbb-fg);
  font: var(--dbb-font-small);
  font-weight: 500;
  background: var(--dbb-bg);
  border: 0.5px solid var(--dbb-line2);
  border-radius: var(--dbb-radius);
  cursor: pointer;
}
.dbb-btn:hover { background: var(--dbb-hover); }
.dbb-btn.dbb-primary { color: #fff; background: var(--dbb-accent); border-color: transparent; }
.dbb-btn.dbb-primary:hover { filter: brightness(1.08); }
.dbb-content { position: relative; display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; overflow: hidden; isolation: isolate; }
.dbb-viewport { display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; overflow: clip; }
.dbb-viewport.dbb-emulated {
  align-items: flex-start;
  justify-content: center;
  overflow: hidden;
  background-color: var(--dbb-bg2);
  background-image: radial-gradient(var(--dbb-line2) 1px, transparent 1px);
  background-size: 14px 14px;
}
.dbb-webview {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  width: 100%;
  height: 100%;
  border: 0;
  background: #fff;
  -webkit-app-region: no-drag;
}
.dbb-viewport.dbb-emulated .dbb-webview {
  flex: 0 0 auto;
  box-shadow: 0 0 0 0.5px var(--dbb-line2), 0 8px 28px rgba(0,0,0,.18);
  transform-origin: top center;
}
.dbb-viewport.dbb-hidden .dbb-webview { visibility: hidden; }
html:has([data-dockkit-pointer]) .dbb-webview { pointer-events: none; }
.dbb-ripple {
  position: absolute;
  z-index: 6;
  width: 24px;
  height: 24px;
  margin: -12px 0 0 -12px;
  pointer-events: none;
  border: 2px solid var(--dbb-accent);
  border-radius: 50%;
  animation: dbb-ripple .6s ease-out forwards;
}
@keyframes dbb-ripple { from { transform: scale(.4); opacity: 1; } to { transform: scale(1.8); opacity: 0; } }
.dbb-agent-cursor {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 17;
  pointer-events: none;
  transition-property: transform;
  transition-timing-function: cubic-bezier(.22, .8, .26, 1);
  will-change: transform;
}
.dbb-agent-key {
  padding: 1px 6px;
  color: var(--dbb-fg);
  font: 600 11px/16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: var(--dbb-bg);
  border: 0.5px solid var(--dbb-line2);
  border-bottom-width: 2px;
  border-radius: 4px;
  box-shadow: 0 2px 8px rgba(0,0,0,.18);
}
.dbb-agent-target {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 16;
  box-sizing: border-box;
  pointer-events: none;
  background: color-mix(in srgb, var(--dbb-accent) 10%, transparent);
  border: 2px solid var(--dbb-accent);
  border-radius: 4px;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dbb-accent) 22%, transparent);
  transition-property: transform, width, height;
  transition-timing-function: cubic-bezier(.22, .8, .26, 1);
  animation: dbb-target-in .18s ease-out;
}
@keyframes dbb-target-in { from { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .dbb-agent-cursor, .dbb-agent-target { transition-duration: 0ms !important; }
  .dbb-agent-frame, .dbb-agent-arrow.dbb-clicked { animation: none; }
}
.dbb-overlay { position: absolute; inset: 0; z-index: 10; outline: none; }
.dbb-overlay.dbb-picking { cursor: crosshair; }
.dbb-overlay.dbb-regioning { cursor: crosshair; background: rgba(0,0,0,.08); }
.dbb-box {
  position: absolute;
  box-sizing: border-box;
  pointer-events: none;
  border: 1.5px solid var(--dbb-accent);
  background: color-mix(in srgb, var(--dbb-accent) 14%, transparent);
  border-radius: 2px;
}
.dbb-box.dbb-picked { border-style: dashed; background: color-mix(in srgb, var(--dbb-accent) 8%, transparent); }
.dbb-box.dbb-region { border-style: dashed; background: rgba(255,255,255,.08); box-shadow: 0 0 0 9999px rgba(0,0,0,.25); }
.dbb-box-label {
  position: absolute;
  max-width: 70%;
  padding: 2px 6px;
  overflow: hidden;
  color: #fff;
  font: 600 11px/16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: nowrap;
  text-overflow: ellipsis;
  pointer-events: none;
  background: var(--dbb-accent);
  border-radius: 3px;
}
.dbb-box-label em { font-style: normal; font-weight: 400; opacity: .85; }
.dbb-hint {
  position: absolute;
  top: 8px;
  left: 50%;
  z-index: 12;
  max-width: calc(100% - 24px);
  padding: 5px 10px;
  color: #fff;
  font: var(--dbb-font-small);
  text-align: center;
  pointer-events: none;
  background: rgba(20,20,24,.82);
  border-radius: 12px;
  transform: translateX(-50%);
}
@keyframes dbb-blink { 50% { opacity: .35; } }
.dbb-center {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-items: center;
  justify-content: center;
  padding: 24px;
  overflow: auto;
  color: var(--dbb-fg3);
  font: var(--dbb-font-body);
  text-align: center;
  background: var(--dbb-bg);
}
.dbb-center.dbb-transparent { background: transparent; pointer-events: none; }
.dbb-center h3 { margin: 0; color: var(--dbb-fg); font: var(--dbb-font-body); font-weight: 600; }
.dbb-center p { max-width: 420px; margin: 0; overflow-wrap: anywhere; }
.dbb-center .dbb-url { color: var(--dbb-fg2); font: var(--dbb-font); }
.dbb-center-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
.dbb-start-icon { width: 36px; height: 36px; color: var(--dbb-fg4); }
.dbb-start-icon svg { width: 36px; height: 36px; }
.dbb-hints { display: grid; grid-template-columns: auto auto; gap: 6px 10px; align-items: center; margin-top: 6px; font: var(--dbb-font); text-align: left; }
.dbb-hints svg { width: 14px; height: 14px; color: var(--dbb-fg2); }
.dbb-hints .dbb-hint-key { display: flex; gap: 4px; align-items: center; justify-content: flex-end; }
.dbb-kbd { padding: 0 4px; color: var(--dbb-fg2); font: var(--dbb-font-small); border: 0.5px solid var(--dbb-line2); border-radius: 4px; }
.dbb-scope { margin-top: 8px; color: var(--dbb-fg3); font: var(--dbb-font-small); }
.dbb-find {
  position: absolute;
  top: 6px;
  right: 8px;
  z-index: 20;
  display: flex;
  gap: 2px;
  align-items: center;
  padding: 3px 4px 3px 8px;
  background: var(--dbb-bg);
  border: 0.5px solid var(--dbb-line2);
  border-radius: 8px;
  box-shadow: 0 6px 20px rgba(0,0,0,.14);
}
.dbb-find input { width: 160px; height: 24px; color: var(--dbb-fg); font: var(--dbb-font); background: transparent; border: 0; outline: none; }
.dbb-find output { min-width: 56px; padding: 0 4px; color: var(--dbb-fg3); font: var(--dbb-font-small); text-align: right; white-space: nowrap; }
.dbb-find .dbb-tool { width: 24px; height: 24px; }
.dbb-console {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  height: 200px;
  min-height: 80px;
  border-top: 0.5px solid var(--dbb-line);
  background: var(--dbb-bg);
}
.dbb-console-head { display: flex; gap: 4px; align-items: center; height: 30px; padding: 0 6px 0 10px; border-bottom: 0.5px solid var(--dbb-line); }
.dbb-console-head > strong { margin-right: 8px; font-weight: 600; }
.dbb-console-head .dbb-spacer { flex: 1 1 auto; }
.dbb-chip {
  height: 22px;
  padding: 0 8px;
  color: var(--dbb-fg2);
  font: var(--dbb-font-small);
  background: transparent;
  border: 0.5px solid transparent;
  border-radius: 11px;
  cursor: pointer;
}
.dbb-chip:hover { background: var(--dbb-hover); }
.dbb-chip[aria-pressed="true"] { color: var(--dbb-fg); background: var(--dbb-bg2); border-color: var(--dbb-line2); }
.dbb-console-list { flex: 1 1 auto; overflow: auto; font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.dbb-console-entry { display: flex; gap: 8px; padding: 3px 10px; border-bottom: 0.5px solid var(--dbb-line); white-space: pre-wrap; overflow-wrap: anywhere; }
.dbb-console-entry > span { flex: 1 1 auto; min-width: 0; }
.dbb-console-entry > small { flex: 0 0 auto; max-width: 40%; overflow: hidden; color: var(--dbb-fg3); text-overflow: ellipsis; white-space: nowrap; }
.dbb-console-entry.dbb-level-error { color: var(--dbb-error); background: color-mix(in srgb, var(--dbb-error) 6%, transparent); }
.dbb-console-entry.dbb-level-warning { background: var(--dbb-warn-bg); }
.dbb-console-entry.dbb-level-debug { color: var(--dbb-fg3); }
.dbb-console-count { flex: 0 0 auto; min-width: 16px; padding: 0 4px; color: var(--dbb-fg2); text-align: center; background: var(--dbb-bg2); border-radius: 8px; }
.dbb-console-empty { padding: 12px; color: var(--dbb-fg3); text-align: center; }
.dbb-toasts {
  position: absolute;
  left: 50%;
  bottom: 12px;
  z-index: 50;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
  width: calc(100% - 24px);
  pointer-events: none;
  transform: translateX(-50%);
}
.dbb-toast {
  display: flex;
  gap: 10px;
  align-items: center;
  max-width: 100%;
  padding: 7px 8px 7px 12px;
  color: #fff;
  font: var(--dbb-font);
  background: rgba(20,20,24,.9);
  border-radius: 8px;
  box-shadow: 0 6px 24px rgba(0,0,0,.25);
  pointer-events: auto;
  animation: dbb-toast-in .16s ease-out;
}
.dbb-toast.dbb-error { background: color-mix(in srgb, var(--dbb-error) 88%, #000); }
.dbb-toast > span { min-width: 0; overflow-wrap: anywhere; }
.dbb-toast button { flex: 0 0 auto; height: 22px; padding: 0 8px; color: #fff; font: var(--dbb-font-small); font-weight: 600; background: rgba(255,255,255,.14); border: 0; border-radius: 5px; cursor: pointer; }
.dbb-toast button:hover { background: rgba(255,255,255,.24); }
@keyframes dbb-toast-in { from { opacity: 0; transform: translateY(6px); } }
.dbb-link-status {
  position: absolute;
  left: 0;
  bottom: 0;
  z-index: 8;
  max-width: 70%;
  padding: 2px 8px;
  overflow: hidden;
  color: var(--dbb-fg2);
  font: var(--dbb-font-small);
  white-space: nowrap;
  text-overflow: ellipsis;
  pointer-events: none;
  background: var(--dbb-bg1);
  border: 0.5px solid var(--dbb-line2);
  border-bottom: 0;
  border-left: 0;
  border-top-right-radius: 6px;
}
.dbb-emulation-chip {
  position: absolute;
  right: 8px;
  bottom: 8px;
  z-index: 8;
  padding: 2px 8px;
  color: var(--dbb-fg2);
  font: var(--dbb-font-small);
  pointer-events: none;
  background: var(--dbb-bg);
  border: 0.5px solid var(--dbb-line2);
  border-radius: 10px;
}
.dbb-backdrop { position: absolute; inset: 0; z-index: 39; }
.dbb-console-count { font-weight: 400; }
.dbb-title { display: inline-flex; align-items: center; min-width: 0; }
.dbb-title-icon { flex: 0 0 auto; width: 14px; height: 14px; margin-right: 4px; }
.dbb-title-icon svg { width: 14px; height: 14px; }
.dbb-title-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dbb-title-profile { flex: 0 1 auto; max-width: 72px; margin-right: 4px; padding: 0 4px; overflow: hidden; font-size: 10px; line-height: 14px; text-overflow: ellipsis; white-space: nowrap; color: var(--dbb-accent, #3b82f6); background: color-mix(in srgb, var(--dbb-accent, #3b82f6) 14%, transparent); border-radius: 3px; }
.dbb-title-dot { flex: 0 0 auto; width: 6px; height: 6px; margin-left: 5px; background: var(--dbb-accent, #3b82f6); border-radius: 50%; animation: dbb-blink 1.2s ease-in-out infinite; }
.dbb-designbar {
  position: absolute;
  top: 8px;
  left: 50%;
  z-index: 12;
  display: flex;
  gap: 8px;
  align-items: center;
  max-width: calc(100% - 24px);
  padding: 5px 8px;
  color: var(--dbb-fg);
  font: var(--dbb-font-small);
  background: var(--dbb-bg);
  border: 0.5px solid var(--dbb-line2);
  border-radius: 10px;
  box-shadow: 0 6px 20px rgba(0,0,0,.35);
  transform: translateX(-50%);
}
.dbb-dgroup { display: inline-flex; gap: 2px; align-items: center; }
.dbb-dtool {
  display: inline-flex;
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  align-items: center;
  justify-content: center;
  color: var(--dbb-fg2);
  font: var(--dbb-font-small);
  font-weight: 600;
  background: transparent;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
}
.dbb-dtool:hover { color: var(--dbb-fg); background: var(--dbb-hover); }
.dbb-dtool.dbb-on { color: var(--dbb-accent); background: color-mix(in srgb, var(--dbb-accent) 14%, transparent); }
.dbb-dtool.dbb-dsend { color: var(--dbb-accent); }
.dbb-dtool svg { width: 16px; height: 16px; }
.dbb-dsel { max-width: 200px; overflow: hidden; color: var(--dbb-fg2); white-space: nowrap; text-overflow: ellipsis; }
.dbb-dcount { color: var(--dbb-fg3); white-space: nowrap; }
.dbb-dnote { width: 170px; height: 24px; padding: 0 8px; color: var(--dbb-fg); background: var(--dbb-bg1); border: 0.5px solid var(--dbb-line2); border-radius: 6px; }
.dbb-dcolor { display: inline-flex; width: 26px; height: 26px; padding: 0; overflow: hidden; border-radius: 6px; cursor: pointer; }
.dbb-dcolor input { width: 40px; height: 40px; margin: -7px; border: 0; background: transparent; cursor: pointer; }
.dbb-freeze-chip {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 12;
  display: inline-flex;
  gap: 6px;
  align-items: center;
  padding: 3px 6px 3px 8px;
  color: #fff;
  font: var(--dbb-font-small);
  background: color-mix(in srgb, #0ea5e9 88%, #000);
  border-radius: 10px;
}
.dbb-freeze-chip svg { width: 14px; height: 14px; }
.dbb-chip-x { display: inline-flex; width: 18px; height: 18px; align-items: center; justify-content: center; color: #fff; background: rgba(255,255,255,.14); border: 0; border-radius: 5px; cursor: pointer; }
.dbb-chip-x:hover { background: rgba(255,255,255,.28); }
.dbb-chip-x svg { width: 12px; height: 12px; }
.dbb-recordbar {
  position: absolute;
  top: 8px;
  left: 50%;
  z-index: 13;
  display: inline-flex;
  gap: 8px;
  align-items: center;
  padding: 4px 6px 4px 10px;
  color: #fff;
  font: var(--dbb-font-small);
  background: color-mix(in srgb, var(--dbb-error) 88%, #000);
  border-radius: 10px;
  box-shadow: 0 6px 20px rgba(0,0,0,.35);
  transform: translateX(-50%);
}
.dbb-rec-dot { width: 9px; height: 9px; background: #fff; border-radius: 50%; animation: dbb-blink 1.2s ease-in-out infinite; }
.dbb-recordbar .dbb-btn { height: 22px; padding: 0 8px; color: #fff; background: rgba(255,255,255,.14); border-color: transparent; }
.dbb-recordbar .dbb-btn.dbb-primary { background: #fff; color: var(--dbb-error); }
.dbb-btn:disabled { cursor: default; opacity: .55; }
.dbb-btn.dbb-danger-btn { color: #fff; background: var(--dbb-error); border-color: transparent; }
.dbb-tool.dbb-tool-warn { color: var(--dbb-warn); }
.dbb-tool.dbb-tool-warn:hover:not(:disabled) { color: var(--dbb-warn); background: var(--dbb-warn-bg); }
`
