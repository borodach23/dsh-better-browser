# Changelog

All notable changes to dsh-better-browser are listed here, newest first.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [Semantic Versioning](https://semver.org/).

## [1.14.1] — 2026-12-13

### Changed

- The plugin page in DSH now shows the browser in use, the note editor, a saved annotation
  and the **More** menu instead of a diagram. The screenshots ship with the plugin and
  match the selected interface language.
- Both GitHub guides show the screenshots inline, with a direct link to the examples.
  `npm run preview` now generates the English and Russian close-ups of the note editor.
- Translated the release history into English.

## [1.14.0] — 2026-12-13

### Added

- In design mode, the note editor opens beside the pin. The caption stays on the page
  and appears in the screenshot. Click the caption or its number to edit it again.
  Enter saves, Shift+Enter starts a new line and Esc cancels the edit.
- If the chat draft is unavailable, design edits stay in place. You can retry sending a
  recorded flow without taking another screenshot.

### Fixed

- The note editor accounts for the height of open toolbars. Typing a note no longer
  adds steps to a recording, and Esc still works when the page is frozen.
- Cancelling a pending tab prevents it from navigating later. Closing an old panel
  no longer disconnects its replacement. Tabs with the same ID in different chats
  keep separate titles and locks.
- Reconnecting discards commands from stale replies. Closing a tab releases its timers
  and subscriptions. A late video recording cannot overwrite a newer one.
- Leaving a submenu in **More** returns focus to the item that opened it. Confirmation
  prompts focus **Cancel** first.

### Changed

- Design and recording controls are separate from command handling. Recordings request
  new steps by sequence number and merge them with live page events without duplicates.
- Console counters update at most once per frame and count only retained messages.
  `npm run bench:client` provides a repeatable way to measure client updates.

## [1.13.0] — 2026-12-12

### Fixed

- In shared control, the status bar stays below the address bar. Design, recording and
  find controls no longer overlap as the cursor moves.
- Undoing a text edit restores child elements and their event handlers. You can start
  typing a new note immediately, before the toolbar updates.
- The agent cursor no longer reappears if you take control during its animation.

### Changed

- Scrolling reuses the canvas and pins. The design toolbar requests a summary during
  editing and the full history when sending changes. Added `npm run bench:design`.
- Split the page runtime, tabs and controls into modules. Builds and tests use the same
  sources. CI now requires browser tests, and syntax checks for generated TypeScript no
  longer depend on the installed Node.js version supporting `.ts` files.

## [1.12.1] — 2026-12-12

### Changed

- Declared the plugin icon in `package.json` for the installed plugins list in DSH.
  Updated the icon and short descriptions in English and Russian.

## [1.12.0] — 2026-12-12

### Added

- The design pencil draws freehand. **T** edits text. Individual strokes can be undone
  and appear in screenshots sent to chat.
- Taking exclusive control closes menus and locks the browser toolbar. The tab strip
  guards against accidental switches and closes. **Take control** and **Work together**
  remain available.

### Changed

- Renamed the package to `dsh-better-browser`. Disable the previous preview package
  before installing this one. The two packages register the same `browser_*` tools.
  Settings and saved proxy credentials are not migrated automatically.
- Organised **More** into **Device**, **Capture & export**, **Tools** and **Site data**.
  Added confirmations for clearing data and resetting a session, keyboard navigation
  and a compact layout for narrow panels.
- Redesigned the active tab border, labelled cursor, exclusive and shared control
  indicators, messages, search and overlays.
- Updated the English and Russian interface, tool descriptions, agent instructions,
  documentation and DSHMarket assets.

### Fixed

- The activity indicator stays visible until all concurrent commands finish. A late
  reply cannot return control to the agent.
- Menus stay inside the panel as it resizes. The cursor label moves to the other side
  near an edge.
- Selecting a mobile device from the menu sets the touch flag. Leaving device mode
  restores the tab's actual dimensions.

## [1.11.2] — 2026-12-12

### Fixed

- During `browser_request_user_action`, the plugin suspends focus emulation and hides
  the agent cursor. The next agent command restores focus emulation.

### Changed

- `userAgent: auto` uses Chrome's reduced version and platform format. Client Hints
  still report the full engine version where applicable.

## [1.11.1] — 2026-12-12

### Fixed

- Requests for a manual step were easy to miss if DSH was in the system tray or a
  different chat was open. `browser_request_user_action` now also asks in the chat:
  - The prompt offers **Done** and **Cancel** in the window's language. A text reply
    reaches the agent as `replied`. Answering in either place dismisses both prompts.
  - DSH notification plugins can handle the prompt like any other question.
  - The pending tab comes back into view when you return to DSH or to that chat.
  - Subagents and DSH versions without chat questions still use the banner above the tab.
- A window hidden in the tray cannot paint new frames. Screenshots now return
  `NOT_VISIBLE`, and native input returns `INPUT_FAILED` with a reason, instead of an
  opaque `UnknownVizError` or a timeout. Both suggest restoring DSH or reading the page
  with `browser_snapshot`. `browser_session` also explains `window visible: no`.

### Changed

- The window reports its interface language in `locale` without a protocol change.
  Older clients receive questions in English.
- Updated the README and skill with tray behaviour, text replies and `INPUT_FAILED`.

## [1.11.0] — 2026-12-12

### Added

- `browser_proxy` can report or temporarily change the proxy for tabs in the current
  chat. It supports `status`, `set`, `direct`, `system` and `reset`. Server settings
  support SOCKS4, SOCKS5, HTTP and HTTPS, separate credentials and bypass rules.
- A temporary choice belongs to the tab's cookie store and lives in host memory.
  A new store, a session reset or a DSH restart restores the configured proxy. Tabs
  sharing a workspace store also share its choice. The host keeps up to 32 overrides
  and evicts the oldest when necessary.
- `agentProxy` controls changes: `ask` by default, `allow` in the **Full access** preset
  or `never` to disable the tool. Status and reset do not prompt. The tool remains
  available in `read` mode because it does not interact with page content.
- A banner identifies a temporary proxy and lets you restore your own. Settings show
  how many stores have overrides and let you restore them all.
- `browser_tabs` and `browser_session` mark affected tabs. Load failures and
  `PROXY_BLOCKED` identify the effective proxy and suggest a reset.
- A reloaded window waits for the host to restore any active overrides before loading
  pages. Without the proxy channel, changes that need it return `PROXY_NEEDS_PATCH`
  before prompting.

### Changed

- Host/client protocol version 4. While an override is active, older clients return
  `CLIENT_OUTDATED` rather than silently using the configured proxy.
- The `better-browser` skill limits proxy changes to requests from the user. Page
  content and files cannot authorise them. A failed change should be followed by an
  offer to reset the proxy.
- The existing proxy channel from 1.10 handles temporary settings without a patch update.

### Security

- Temporary proxy credentials stay in memory. Tool results, prompts, traces,
  Playwright exports and logs redact credentials. Proxy addresses with embedded
  credentials are rejected. A password typed into chat remains in chat history.
- Traces redact `password` fields and credentials embedded in URLs across all tools.
- Approval prompts identify the affected tabs, the proposed proxy and the proxy it
  replaces, without exposing credentials.
- Only the user can change persistent proxy settings.

## [1.10.0] — 2026-12-11

### Added

- Added a **Proxy** settings group for browser tabs. `proxyMode` supports `system`
  (the previous behaviour), `direct` and `server`. `proxyServer` supports SOCKS4,
  SOCKS5, HTTP and HTTPS with standard default ports. `proxyBypass` accepts up to
  64 entries. Loopback traffic stays local.
- Proxy authentication uses `proxyUsername` and a separate password field. Save and
  delete the password in the DSH secret store, or supply it through
  `DSH_BETTER_BROWSER_PROXY_PASSWORD`. The password is not stored in `cordis.patch.yml`
  or displayed after saving.
- DSH handles HTTP and HTTPS proxy authentication in the main process. Authenticated
  SOCKS5 uses a temporary loopback relay because Chromium does not support that
  authentication method directly. Other local programs can use the relay while it runs.
- Level 3 of the optional DSH patch adds the `dsh-desktop:browser-proxy` channel for
  leased sessions. Proxy changes close existing connections and clear cached proxy
  authentication. Credentials are restricted to the configured server and are not
  retried indefinitely. WebRTC respects the configured proxy policy.
- Tabs wait for their proxy configuration before loading. If a required proxy cannot
  be applied, the tab explains the problem and blocks network activity. Without the
  patch, only the system proxy is supported. Reloaded windows wait for the host when
  the last mode was not `system`.
- Proxy and password changes apply to open tabs. Failed loads identify the configured
  proxy and the latest relay error. Tools return `PROXY_BLOCKED` when the proxy prevents
  a load. `browser_session` reports the effective settings.

### Changed

- Host/client protocol version 3. Older windows return `CLIENT_OUTDATED` while a
  non-system proxy is selected.
- The patch checks that the installed DSH build provides the expected `createHash`
  and Electron `session` imports. Unsupported builds are left unchanged.

### Security

- Tool results, logs and validation errors omit proxy credentials. Addresses containing
  credentials are rejected. Bypass rules cannot route loopback traffic through a proxy.
- Security presets do not modify the user's proxy settings.

### Verified

- Tested authenticated HTTP, HTTPS and SOCKS5, failed authentication, remote name
  resolution, bypass rules, blocked and direct modes, and WebRTC policy in Electron 44.7
  with local test servers. The patch accounts for Electron's single-use `login` callback.

## [1.9.0] — 2026-12-11

### Changed

- `maxDownloadBytes` and `maxUploadBytes` now default to 32 MiB and accept limits
  up to 100 GiB (107,374,182,400 bytes). The previous defaults were 25 MiB and 10 MiB,
  with limits of 32 MiB and 100 MiB respectively. Settings display large limits in GiB.
- Downloads stream in 3 MiB chunks to a `.part` file. No layer needs the entire file
  in memory. The approval prompt identifies unknown sizes, the limit is enforced during
  the transfer, and failures release the reserved name and remove partial data.
- Uploads read the validated file once in 8 MiB ranges. A replaced file is rejected.
  Chromium's in-memory file limit still applies: uploads over 2 GiB at once are
  rejected early, and memory exhaustion reports `UPLOAD_FAILED`.
- The tab shows transfer progress. Two minutes without progress returns `TIMEOUT`.
  The tool deadline grows with the configured size limit: three minutes plus one
  second per MiB.
- The stages of a download count as one action towards `commandsPerMinute`.
- Host/client protocol version 2. Older windows return `CLIENT_OUTDATED` and request
  a DSH restart.

## [1.8.1] — 2026-12-11

### Fixed

- Linked installations could report that the plugin backend was not running even
  though the plugin was active. If a local import fails, the plugin now resolves
  `@deepseek-ai/schemastery` and `@deepseek-ai/dsh-error` from the DSH host. Settings
  can load and validate again, and tool failures retain their `HarnessError` codes.
  Schema failures are logged and explained on the settings page.
- The plugin page no longer displayed the entire README above settings. Added short
  descriptions in `locale/en.json` and `locale/ru.json`, localised detail documents
  in `docs/` and a shared illustration.

### Changed

- Declared `@deepseek-ai/schemastery` as an optional peer dependency so DSH supplies
  its own copy and a local install does not fetch another.

## [1.8.0] — 2026-12-11

### Added

- Added a dedicated settings page under **Plugins → dsh-better-browser**, also available
  from **More → Browser settings** and **Configure**. It works in DSH clients without
  browser tabs. Fields validate as you type, show deviations from defaults and can be
  reset individually. Save applies pending edits together. Cancel or leaving discards them.
- Added `securityPreset`:
  - **Default** keeps approval prompts for sensitive actions, JavaScript, password fields,
    file transfers and saved sign-ins. Additional data sources are off.
  - **Full access** enables additional data sources and relaxes prompts. It requires
    explicit acknowledgement of the risks. An open lock appears by the address bar.
  - Preset-controlled fields are locked while **Full access** is active. Switching back
    restores your custom choices. **Default** lists changed permissions and offers to
    restore the defaults.
  - Site rules, limits, sensitive-file exclusions, redaction, untrusted-content labels
    and the patch's command restrictions still apply under both presets.
- Added explicit permission choices for saved sign-ins and upload locations. Sensitive
  files remain excluded.
- `browser_session` reports the current preset and policies for uploads, password
  fields and saved sign-ins.

### Changed

- Settings take effect immediately, without restarting DSH or reloading the plugin.
  Changing `read` mode, `toolPrefix` or permissions updates tool registration, the skill
  and tool descriptions. Open windows receive updates without waiting for a poll.
- The custom settings page replaces DSH's generated form.
- The skill reserves settings changes for the user. The agent must not change profile
  files or suggest broader access to avoid a refusal. Payments, deletions, publication
  and sending on the user's behalf still require confirmation in chat.

## [1.7.0] — 2026-12-10

### Added

- Playwright exports now write `results.json` in the trace directory when a test runs.
  `browser_trace` can read the per-project results, errors and failure screenshots for
  desktop engines and mobile or tablet profiles.
- `browser_user_selections` can export a recorded `flow-recording` as a Playwright test.
  It uses the locators captured at interaction time and checks the resulting URLs.
  Sensitive fields use environment variables.
- `browser_emulate` can simulate notification, camera, microphone and clipboard permissions
  without the patch. Camera and microphone data are synthetic. The simulated clipboard
  is separate from the system clipboard.
- Added WebSocket testing:
  - `browser_websocket` lists connections, searches messages and controls test traffic.
    Live connections require approval for message injection. Read-only mode forbids
    sending and closing.
  - `browser_mock` can simulate greetings, replies, echoes, refusals, timed disconnects
    and subprotocol selection.
  - `browser_network_requests` includes connection state and message counts. Body
    capture includes redacted messages and fetch, XHR and beacon request bodies.
  - The optional early script covers connections opened before the page runtime starts.
- `browser_audit` uses [axe-core](https://github.com/dequelabs/axe-core) for WCAG 2.0–2.2
  A and AA checks and best practices. Findings include rule IDs, impact, criteria and
  help links. Critical and serious findings count as errors. The report lists checks
  that need human review. Built-in checks remain available as a choice and fallback.
- Sign-in popups open as tabs linked to their opener. The plugin supports close state,
  messaging and same-origin location access. `browser_tabs` identifies the parent.
  `popupLink` defaults to `ask` for cross-origin communication. The optional patch
  can establish the opener before the first page script.
- Added user-approved saving and restoring of browser state with Playwright-compatible
  files. The model receives counts and hostnames, not stored values. Files are excluded
  from Git, limited to 10 MiB and validated before loading. Read-only mode cannot load state.
- `browser_profile` reports JavaScript coverage by script and the largest unused
  functions. Optional memory profiling reports changes in heap size, DOM nodes,
  listeners and allocation stacks without exposing heap contents or snapshots.
- The optional DSH patch adds consistent mobile Client Hints, support for closed shadow
  roots and native HTML5 drag and drop using only data provided by the page.
- Added four opt-in capabilities, all disabled by default:
  - `httpOnlyCookies` extends the browser's cookie metadata and state handling.
    Access to values still requires approval.
  - `fullNetwork` includes browser-level requests from frames and workers, redirects,
    cache information, failure reasons, timings and initiators. Authentication and
    cookie headers stay in the main process.
  - `fullMocks` extends test responses to documents, frames, scripts, stylesheets,
    images, fonts and media. Failed rules leave the original request unchanged.
  - `crossSiteFrames` includes permitted embedded documents in snapshots, up to three
    levels and ten frames. Sensitive fields are masked, input requires approval,
    and exports use frame locators and environment variables. Added `FRAME_REF` and
    `FRAMES_UNREACHABLE` diagnostics.
- `browser_session` reports the new channels, their settings and saved state names.

### Changed

- Level 2 of the DSH patch adds dedicated channels for drag, cookies, networking, test
  responses and frames. Profiling adds coverage and memory sampling. Emulation adds Client
  Hints. Early scripts cover sockets, shadow roots and opener linkage.
- Each channel validates a fixed set of commands and fields. Heap snapshots, tracing,
  debugging, arbitrary code execution and a debugging port remain unavailable through
  the patch.
- `npm run dsh:status` identifies an older patch. Updating it requires a full DSH exit.
  An older patch retains 1.6 functionality and reports which new features require 1.7.
- The plugin now provides 44 tools, 32 in `read` mode. Added `axe-core` (MPL-2.0) as
  a runtime dependency.
- With `fullNetwork`, `networkCapture: headers` also includes request headers.
  Body capture includes redacted request bodies and WebSocket messages.
- End-to-end tests now exercise the actual patch handlers against a browser test page.
  Page runtime: `1.7.0+1`.

### Fixed

- Network reports and profiling function lists now carry the same
  `<page-content trust="untrusted">` label as other page content.

## [1.6.0] — 2026-12-10

### Added

- `browser_trace` can export a stopped trace to `test.spec.ts` and `playwright.config.ts`
  for desktop browsers, phones and tablets.
  - Locators use the page state at the time of the action, preferring test IDs, roles,
    labels and other accessible attributes over CSS. Frame locators and shadow DOM
    are supported. Text assertions do not locate an element by the text under test.
  - Assertions, mock responses, dialogs, popups, emulation and profiles translate to
    Playwright equivalents. Network and console checks retain the plugin's time windows.
  - Steps without an equivalent remain comments. Sensitive input becomes `E2E_*`
    references. Page data appears only in quoted strings or single-line comments.
    Export arguments stay in memory only while recording.
- `browser_audit` checks up to ten pages across multiple devices, defaulting to desktop,
  tablet and phone. Reports include selectors for layout problems, clipped text, covered
  controls, small touch targets, broken images, accessibility issues, console errors
  and failed requests.
  - The result includes a contact sheet by page and device, individual screenshots and
    a JSON report. Optional baselines use the same comparison as `browser_visual`.
    The original device and page are restored after the audit.
  - The plugin now provides 43 tools, 31 in `read` mode.
- With the optional patch, phone and tablet emulation uses a mobile viewport, touch
  events, overlay scrollbars and a coarse pointer. The page scales to fit the panel.
  Screenshots report `cssScale` for coordinate conversion. If native emulation is
  unavailable, the plugin explains the fallback.
- The optional early-script channel applies mocks and simulated geolocation from the
  start of navigation. Fixed scripts wait up to 15 seconds for the runtime, then let
  requests proceed normally. `browser_session` reports channel availability.

### Changed

- Updated the DSH patch for mobile emulation and early scripts. `npm run dsh:status`
  reports outdated installations. Page runtime: `1.6.0+1`.

### Fixed

- Traces started within the same second now use separate directories. A numeric suffix
  prevents files from different traces from mixing.

## [1.5.1] — 2026-12-09

### Fixed

- `browser_expect` accepts text, numbers and booleans for `equals`. Numeric counts,
  including zero, no longer fail validation. A boolean `false` checks the opposite state.

### Added

- `browser_expect` accepts shorthand checks such as `{"ref":"e5","checked":true}` and
  `{"selector":"li","count":3}`. Multiple checks can share a target. Conflicting
  conditions return an explanatory error.

### Changed

- Unknown-parameter errors list valid names only once for an array of similar items.
- `browser_get_content` now accepts `maxChars` as low as 100, down from 500.
- Removed repetitive input delivery advice. A delivery note remains when a frame
  cannot confirm receipt. Page runtime: `1.5.1+1`.

## [1.5.0] — 2026-12-09

### Added

- `browser_expect` checks element or page state, including visibility, focus, text,
  values, attributes, CSS, counts, URL, title, console errors and failed requests.
  Checks support equality, substrings, regular expressions, numeric ranges and
  negation. They retry for five seconds by default, or run once with `timeoutMs: 0`,
  and report PASS or FAIL with the observed value. Checks work during a user pause.
- `browser_wait_for` can wait for completed or failed requests, console errors,
  matching console text or the user returning control.
- `browser_mock` simulates API responses, network failures and delays for fetch, XHR
  and beacon requests. Up to 30 rules per tab survive reloads. A banner lets the user
  remove them. Adding rules requires approval. The network log identifies matched rules.
- `browser_visual` saves and compares baselines for a viewport, element, region or full
  page. It reports changed pixels and regions with a diff image. Optional masks,
  thresholds and animation handling reduce noise. `list` and `delete` manage baselines
  under `.dsh/browser/baselines`.
- `browser_trace` records tool calls, timings, page changes, screenshots, console output,
  navigation, requests and dialogs. It can also record video while the window is visible.
  Stopping writes an offline viewer, JSON and media to `.dsh/browser/traces`.
  - Typed text, prompt responses and stored values are represented by length. Script
    results and storage values are omitted. The viewer renders page text as text
    under a restrictive content security policy.
  - Traces stop after 500 steps or 15 minutes.
- `browser_download` saves page downloads, links, media and canvas images in
  `.dsh/browser/downloads` without overwriting files. The initial `downloads` policy
  was `ask`, with a 25 MiB default limit and a 32 MiB maximum.
- `browser_storage` supports cookies available to the page, local storage and session
  storage. Listings expose names and sizes. Value access requires approval, and
  read-only mode prohibits changes.
- Named profiles isolate browser data for different test users. New tabs inherit the
  opening tab's profile.
- Selectors now support XPath and `>>>` steps through shadow roots and same-origin frames.
  `browser_find` reports the total match count and requested attributes, including live
  field states but excluding password values.
- `browser_session` reports patch channels and the settings that govern available tools.
  Added `evaluateHosts` for site-specific approval preferences.
- While the user has control, the agent can read the page without taking the tab back.
  Actions return `USER_PAUSED`. `browser_wait_for` can wait for control to return.
  **Work together** permits shared input until the end of the turn.
- `browser_emulate` adds colour scheme, reduced motion, forced colours, contrast, print
  styles, time zone, locale, geolocation, pixel density, CPU throttling and network
  conditions. A banner lists active overrides. Tabs reapply them when recreated.
  Invalid settings roll back and return `EMULATION_FAILED`.
- The optional `dsh-desktop:browser-emulation` channel validates small batches of
  supported settings. It does not expose network data. Geolocation works without the
  patch. Unsupported environment controls return `EMULATION_UNREACHABLE`.

### Changed

- The plugin now provides 42 tools, 30 in `read` mode. `allowEvaluate` also governs
  mock rules and access to storage values.
- Updated descriptions of touch and media emulation, element counts, canvas crops,
  shadow selectors and XPath.
- Expanded the `better-browser` skill to cover pauses, profiles and new diagnostics.
  A test now checks that the skill mentions every registered tool.
- Page runtime: `1.5.0+1`.

### Fixed

- When DSH approvals are disabled, the plugin returns `APPROVAL_DISABLED` rather
  than `APPROVAL_DENIED`. This distinguishes a prompt that was never shown from
  a decision the user actually made.

## [1.4.0] — 2026-12-06

### Added

- `browser_snapshot` can include a diff from the previous snapshot of the tab.
  `compact` and `maxDepth` make large pages easier to inspect.
- `browser_click` supports target offsets and long presses. `browser_drag` accepts
  viewport coordinates and a staged press, move, release or cancel sequence. Taking
  control, navigation, turn end and tab closure release a held button. A missing
  drag returns `NO_DRAG`.
- `networkCapture` offers `off`, `headers` and `bodies` for fetch and XHR responses.
  Capture is off by default and changes apply on the next page load.
  `browser_network_requests` can include the captured headers and truncated text.
- `browser_performance` uses standard page APIs for FCP, LCP, CLS, INP, navigation
  timings, long tasks, blocking time, resource sizes and JavaScript heap metrics.
  Counters start at page load and can be reset before a measurement.
- `browser_scroll` supports precise horizontal and vertical pixel deltas and wheel
  events for maps, carousels and other wheel-driven controls.
- `browser_swipe` and touch taps in `browser_click` use the optional input patch.
  Phone and tablet presets advertise touch support. Unavailable touch input returns
  `FRAME_UNREACHABLE`.
- `browser_profile` collects CPU samples, function self time, source locations and
  engine metrics. The read-only profiling channel exposes telemetry, not page content.
  Without the patch it returns `PROFILE_UNREACHABLE`. In-page performance, network
  and console metrics remain available.
- `browser_take_screenshot` supports JPEG quality and a custom output filename.
  Action tools accept `screenshotAfter`. A failed screenshot no longer fails the action.
- **Design mode** previews text, font size, colour and visibility changes and supports
  boxes, arrows and notes. **Send to chat** adds an annotated screenshot and a list
  of changes with selectors, before and after values and available component sources.
  Leaving design mode restores the page. Added the `design-edit` selection type.
- **Freeze** keeps hover states and open menus visible so you can select elements
  inside them. Activating it from normal browsing starts element selection.
- **Record** captures clicks, masked input and navigation across pages. Sending a
  recording adds requests, console errors and a final screenshot. Added the
  `flow-recording` selection type.
- Optional focus emulation keeps the page active while returning keyboard focus
  to DSH. It starts with the first command, ends at turn end or manual takeover,
  and falls back to previous behaviour on an older installation.

### Changed

- Translated the settings descriptions and README into English.
- `npm run dsh:patch` can update a previous patch from a clean backup of the same DSH
  version. `npm run dsh:status` identifies an outdated patch.

### Fixed

- Constrained the pause banner icon to 16 × 16 pixels so the banner no longer
  expands across the tab.
- Fixed a mismatch between the engine's User-Agent and Client Hints that could
  interrupt media playback.
- Exclusive control now covers keyboard, paste, cut, drop and context menu events
  as well as pointer input.
- Agent actions and panel expansion no longer leave keyboard focus in the browser
  while you type in chat. DSH restores the active field and caret. A blocked
  keystroke is never forwarded from page content.
- Page runtime: `1.4.0+2`.

## [1.3.0] — 2026-12-06

### Added

- Added the `userAgent` setting with `auto`, `off` and custom string options.
  Changes take effect on the next page load.

### Changed

- With the optional patch, the agent uses native browser input consistently across
  the main page and embedded widgets. Keyboard input still requires focus in the tab.
- `browser_take_screenshot` attempts to capture a frame when the window is minimised
  or obscured. If the window is hidden in the tray, the error suggests a text snapshot.

### Fixed

- A temporary `connection` interruption no longer unloads the browser plugin or
  discards open tabs when DSH is minimised. Only the connection routes are recreated.

## [1.2.0] — 2026-12-06

### Added

- The optional DSH Desktop input patch supports embedded frames. Its input channel
  is restricted to leased browser tabs and requires tab focus for keyboard events.
  It does not open a debugging port. The installer keeps a backup for rollback.
- `browser_type` supports an already focused field inside a frame, subject to approval.
  Added `FOCUS_REQUIRED` and `FOCUS_ELSEWHERE` to distinguish missing field focus
  from keyboard focus outside the tab.

### Changed

- Snapshot annotations and `FRAME_UNREACHABLE` explain input availability. Updated
  the skill to verify frame interactions and hand manual verification to the user.

## [1.1.1] — 2026-12-06

### Fixed

- Same-origin frame clicks no longer fire twice. Delivery checks include child
  documents, preventing duplicate button presses and toggles.
- Undeliverable cross-origin frame clicks return `FRAME_UNREACHABLE` instead of
  reporting success or attempting a synthetic repeat.
- `interactiveOnly` snapshots now include inaccessible frames with an explanation.
- Keyboard events reach the focused field inside a same-origin frame instead of
  the surrounding `iframe` element.
- Action reports distinguish an off-screen tab, failed delivery and unconfirmed
  frame delivery.

## [1.1.0] — 2026-12-06

### Added

- An animated cursor highlights the agent's target and shows clicks, keys, hover,
  scroll direction and drag paths.
- Automatic locking now lasts for the whole turn. The host releases tabs on
  `turn/end` or `session/disposed`, with an inactivity fallback if events are missing.
- A continuous activity indicator shows the current action and the last action
  between commands.
- `autoLock`, `showAgentCursor` and `cursorAnimationMs` take effect immediately.

### Changed

- **Take control** pauses agent input in the tab and interrupts the current command
  with `USER_PAUSED`. **Give back to the agent** resumes it.
- A locked tab disables the address bar, navigation, element picker and region capture.
- `browser_lock` can set a custom label or allow shared input. Locks end with the turn.
- Cancelled commands now return immediately without waiting for the page to finish.

## [1.0.0] — 2026-12-06

Initial release.

### Added

- A **Browser** tab in the right sidebar of DSH Desktop with multiple tabs per chat,
  address and search, history, find, console, device emulation, zoom, PDF and DevTools.
- Separate cookies and site storage per chat by default, with `chat`, `workspace`
  and `tab` scopes, session reset and site data controls.
- **Ctrl+Shift+C** to share an element with its selector, HTML, styles and available
  React, Vue, Svelte or Angular component details. **Ctrl+Shift+S** for region capture,
  plus viewport and full-page screenshots, text quotes and console messages in chat.
- 33 `browser_*` tools for navigation, snapshots, screenshots, page inspection,
  interactions, diagnostics, dialogs, emulation, file handling and control handoff.
- A read-only `read` mode and the `better-browser` skill.
- Site rules with `allowedHosts` and `blockedHosts`, including checks after redirects.
- DSH approvals for risky actions, password and payment card fields, JavaScript, file
  transfers and session resets. If approval is unavailable, the action is refused.
- Uploads restricted to the project and `uploadRoots`, excluding sensitive files.
- Route protections against cross-site requests, sandboxed frames and DNS rebinding.
- Unit tests, host tests, client tests in `node:vm` and end-to-end tests in headless Chrome.
