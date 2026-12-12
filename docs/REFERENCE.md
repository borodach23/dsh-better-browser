# dsh-better-browser · Reference

[English quick start](../README.md) · [По-русски](../README.ru.md) · [Changelog](../CHANGELOG.md)

[Browser controls](#browser-controls) · [Agent tools](#agent-tools) · [Settings](#settings) ·
[Security](#security) · [Limitations](#limitations) · [Optional DSH patch](#the-dsh-patch) ·
[Development](#development)

## Browser controls

Open **Browser** in the right sidebar of DeepSeek Harness Desktop. The address bar accepts
URLs and search queries. Tabs, history navigation, reload and find-in-page stay inside DSH.
The interface follows the DSH language (English or Russian).

- **Pick an element** (`Ctrl+Shift+C`). Click for a card with selector, role, accessible name,
  size, text and HTML. Where available, it includes the React, Vue, Svelte or Angular component
  and, in development builds, its source file. Shift-click selects several elements, ↑/↓ moves
  to the parent or child, and Esc exits. Freeze keeps a hover menu open while you aim.
- **Capture a region** (`Ctrl+Shift+S`). Drag over the page to attach an image with the text and
  elements inside it. The context menu can also quote a selection, send or inspect an element,
  or open a link in another tab.
- **Design mode.** Select **T**, then double-click text to edit it, change its size or colour,
  or hide the element. Drag with the **pencil** to draw freehand, or add arrows and boxes.
  Send adds the visible annotated screenshot and a list of edits with selectors to the chat draft.
  Leaving the mode reverts the preview; it does not edit your source files.
- **Add a note.** Click on the page and type next to the numbered pin (up to 500 characters).
  Press Enter, click **Done** or click outside to save. Shift+Enter inserts a new line.
  Esc or **Cancel** discards the edit. With the note tool active, click a caption or its pin to
  edit it again. Undo reverses one change, including a caption edit. Empty new notes are discarded.
  Marks stay at viewport coordinates, not on moving elements. Long captions scroll inside their
  cards; the screenshot shows the visible portion. Send before navigating or exiting design mode.
- **Record a flow.** Reproduce a bug, then stop and send the steps, failed requests, console
  errors and final screenshot. The recording can become a [Playwright test](#playwright-export).
  Interactions with the note editor are excluded from the step list. If draft insertion fails,
  **Retry sending** uses the stopped recording. Use test data: ordinary site input can appear
  in the recording.
- **More** groups device presets under **Device**, screenshots and PDF under **Capture & export**,
  diagnostics under **Tools**, and session and storage controls under **Site data**. Use ↑/↓
  or Home/End to move, → to enter a section and ← or Esc to return. Tab leaves the menu.
  DevTools availability depends on your DSH build. See [Settings](#settings) for plugin preferences.

### Sharing control

By default a border and status bar identify the tab the agent controls. A high-contrast cursor
shows the target, action, keystrokes, scroll direction and drag path. You can keep typing in chat.

- **Exclusive control** closes browser menus and disables the toolbar. On DSH's DockKit strip,
  clicks to switch, add, drag or close tabs in the active pane are blocked, as are the pane's
  usual tab shortcuts. The guard does not intercept commands issued by DSH itself or other
  extensions. Other panes and the chat remain usable. For a sensitive step, use the handoff below.
- **Take control** interrupts the current command and pauses agent actions in this tab. It does
  **not** stop the agent reading snapshots, console messages or network information. Use
  **Give back to the agent** to resume.
- **Work together** enables your input alongside the agent's until the turn ends. Status stays
  below the address bar, outside the page. Design, recording and find controls stack below it.
  A lock normally lifts at turn end, or after three minutes of inactivity (30 seconds without
  turn-end events).
- **Sign-in, two-factor authentication and CAPTCHA are always your steps.** The agent should
  hand over with `browser_request_user_action` and wait. Respond above the tab or, when available,
  in chat: **Done**, **Cancel**, or a note. Enter secrets on the site, never in chat. A handoff
  does not guarantee that a site will accept a verification or support embedded browsers.

## Agent tools

Names below omit the default `browser_` prefix. Availability depends on settings. The bundled
`better-browser` skill describes the workflow: navigate, inspect a snapshot, act on a current
reference, then verify. Use `browser_session` with `info` to check policy, visibility and patch
capabilities before relying on optional features.

| Group | Tools |
|---|---|
| Navigation | `navigate`, `navigate_back`, `navigate_forward`, `reload`, `tabs`, `wait_for` |
| Reading | `snapshot`, `take_screenshot`, `get_content`, `find`, `get_bounding_box`, `inspect` |
| Diagnostics | `console_messages`, `network_requests`, `websocket`, `performance`, `profile`, `evaluate`, `highlight`, `emulate`, `pdf_save` |
| Testing | `expect`, `mock`, `visual`, `audit`, `trace` |
| Input | `click`, `mouse_click_xy`, `hover`, `type`, `fill_form`, `select_option`, `press_key`, `scroll`, `swipe`, `drag`, `file_upload`, `handle_dialog` |
| Files and storage | `download`, `storage` |
| Session and user | `lock`, `request_user_action`, `session`, `proxy`, `user_selections` |

### Navigation, selection and input

- `navigate` and `tabs` accept a named `profile` for separate cookies and storage within a chat.
  `wait_for` handles text, selectors, URL changes, load, network idle, completed or failed requests,
  console errors and the return of a paused tab.
- `snapshot` returns an accessibility tree. Use `compact` or `maxDepth` to shorten it and
  `includeDiff` to compare with the previous snapshot of the tab. Refresh after navigation or a
  stale reference. CSS selectors search open shadow roots; `host >>> inner` steps into a shadow
  root or same-site frame. XPath starts with `xpath=` or `//`. `find` returns a count and can
  collect `attributes` for each match.
- `user_selections` retrieves cards referenced in chat, such as `[browser selection s3]`, including
  regions, quotes, console messages, `design-edit` and `flow-recording`. If pasting a screenshot
  into the composer fails, the selection is still available through this tool.
- `click` supports `offsetX`, `offsetY` and `holdDurationMs`. `drag` accepts a target element or
  `endX`/`endY`; staged `press` → `move` → `release` lets the agent check a slider between moves.
  `cancel`, navigation, takeover or turn end releases the button. `scroll` accepts `deltaX`/`deltaY`
  and `wheel: true` for custom wheel handlers. Touch taps (`touch: true`) and `swipe` require an
  emulated touch device and the optional patch.
- Set up `handle_dialog` **before** the action that triggers a dialog. Action tools support
  `screenshotAfter`; `take_screenshot` can output JPEG with `quality` and a custom `fileName`.

### Diagnostics and emulation

- `network_requests` uses Resource Timing and page-level fetch, XHR, beacon and WebSocket hooks.
  By default it does not capture headers or bodies. `fullNetwork` with the patch adds browser
  events from other frames and workers, failure reasons, redirects and cache information.
  `websocket` can inspect connections and test application behaviour on messages and disconnects.
- `performance` reports FCP, LCP, CLS, INP, navigation timings, long tasks, total blocking time,
  resource sizes and JS heap usage. `profile` requires the patch. It reports CPU samples by self
  time, scripting, layout and style costs, and optionally JavaScript `coverage`. With `memoryProfiling`,
  repeat a task and compare retained allocations, heap size, DOM nodes and listeners after garbage
  collection. It does not return a heap dump.
- `emulate` supports viewport presets, light/dark themes, reduced motion, forced colours, contrast,
  print media, time zone, locale, location, pixel ratio, CPU slowdown, network throttling and offline
  mode. It can simulate permission responses, camera and microphone input and a separate clipboard.
  The tab displays active overrides and lets you remove them. Most environment settings need the
  patch; location, simulated permissions and clipboard do not. Some changes require a page reload.
  `EMULATION_UNREACHABLE` means the requested capability is unavailable.

### Testing

- `expect` retries assertions until they pass or time out and reports actual values. Check visibility,
  enabled or checked state, text, value, attributes, CSS, count, URL, title, console errors or failed
  requests. Examples: `{"ref":"e5","checked":true}` and `{"selector":"li","count":3}`.
- `mock` simulates fetch, XHR and beacon responses by URL pattern, status, headers, body, delay and
  use count. WebSocket rules support greetings, replies, echo and disconnects. Rules persist across
  reloads until removed; the tab shows a notice. Without the patch, early requests may already have
  gone to the server. Resource `types` such as documents, scripts, fonts and images require
  `fullMocks` and the patch. Use a test environment even when mocks are active.
- `visual` stores baselines in `.dsh/browser/baselines` in the project. It reports changed pixels,
  affected areas and a diff image. Match the baseline viewport, mask changing content and keep
  animations still for reproducible results.
- `audit` checks up to ten pages across device presets (desktop, tablet and phone by default).
  It flags overflow, clipping, covered controls, small targets, broken images, viewport issues,
  tiny text, console errors and failed requests. [axe-core](https://github.com/dequelabs/axe-core)
  checks WCAG 2.0–2.2 A/AA rules and best practices. `a11yEngine: "built-in"` uses lighter checks,
  also used when axe-core is unavailable. Results include selectors, a contact sheet, screenshots
  and JSON. `baseline` saves or compares screens. Audits reload pages and can discard form edits.
- `trace` writes a local `index.html` viewer with steps, screenshots, console, requests, loads,
  dialogs and optional video under `.dsh/browser/traces`. Video needs a visible DSH window.
  Review [data handling](#security) before sharing any artifact.

### Playwright export

Stop a trace with `playwright: true`, or use `user_selections` with `playwright` for a recorded flow.
This writes `test.spec.ts` and `playwright.config.ts`. The project needs `@playwright/test` and the
corresponding browsers. From the generated test directory:

```sh
npx playwright test --config playwright.config.ts
npx playwright test --config playwright.config.ts --project=firefox
```

Other targets include `webkit`, `mobile-chrome`, `mobile-safari` and `tablet`. These runs are
external to DSH. `trace` with `results` reads back failures and their screenshots.

Review generated tests. Locators reflect the labels available during recording. Assertions become
`expect`, mocks become `page.route`, and `visual` becomes `toHaveScreenshot` with a separate
baseline. Scripts, storage mutations, swipes and downloads remain comments. CPU and network
throttling do not carry over. Cross-site frame locators depend on what the recording could see.
Sensitive fields use `E2E_*` variables, but ordinary field values can be included verbatim.

## Settings

Open **Plugins → dsh-better-browser** or **More → Browser settings…**. **Save** applies staged
changes; **Discard** or leaving the page drops them. The template and proxy password have separate
controls. Saved policy changes apply to the next command. Some page settings take effect on reload.
If the settings service is unavailable, use the plugin entry in the profile's `cordis.patch.yml`.
The profile entry overrides the bundled defaults.

**Default** uses your individual permissions. **Full access** requires a risk confirmation, disables
the plugin's approval prompts, permits scripts and uploads from any folder, enables body capture
and extra reading channels where available, and lets the agent change its session proxy. Host lists
and limits still apply. Returning to Default restores your previous choices; use **Restore default
permissions** to reset custom permissions. No browser tool changes the template.

### Permissions and isolation

| Setting | Default | Meaning |
|---|---|---|
| `securityPreset` | `default` | `default` or `full` |
| `mode` | `act` | `read` restricts the available tools and prevents page input, storage changes and WebSocket sends or closes |
| `cookieScope` | `chat` | `chat`, `workspace` (shared by project) or `tab` |
| `allowedHosts` | `['*']` | Sites the agent may open |
| `blockedHosts` | `[]` | Deny list; takes precedence |
| `confirmNavigation` | `never` | `never`, `new-host` per chat or `always` |
| `confirmActions` | `risky` | `risky`, `always` or `never` |
| `allowEvaluate` | `ask` | JavaScript, request mocks and storage values: `never`, `ask` or `always` |
| `evaluateHosts` | `[]` | Exceptions to `ask` for the operations above |
| `passwordFields` | `ask` | Password input: `never`, `ask` or `allow` |
| `uploads` | `ask` | Upload permission: `never`, `ask` or `allow` |
| `uploadRoots` | `[]` | Additional folders beyond the project; `*` permits all folders except protected files |
| `downloads` | `ask` | Download permission: `never`, `ask` or `allow` |
| `storageState` | `ask` | Saving and loading sign-in state: `never`, `ask` or `allow` |
| `popupLink` | `ask` | Popup messaging across origins: `ask` once per pair per chat, `always` or `off` |

Host patterns: `*` all; `example.com` domain and subdomains; `*.example.com` subdomains only;
`=example.com` exact host; `example.com:8080` specified port; `<local>` loopback; `<private>`
loopback and private networks.

### Interface and limits

| Setting | Default | Meaning |
|---|---|---|
| `toolPrefix` | `browser_` | Change if another plugin registers the same names |
| `commandsPerMinute` | `120` | Per chat |
| `commandTimeoutMs` | `30000` | One command |
| `pollWaitMs` | `20000` | Window long-poll interval |
| `takeoverTimeoutMs` | `600000` | Wait for a user handoff (10 minutes) |
| `maxTabs` | `8` | Tabs the agent may open per chat |
| `maxSnapshotChars` | `12000` | Snapshot text limit |
| `maxContentChars` | `30000` | Extracted text limit |
| `maxUploadBytes` | 32 MiB | Total per upload; up to 100 GiB in config, subject to browser memory limits |
| `maxDownloadBytes` | 32 MiB | Per download, up to 100 GiB |
| `screenshotMaxEdge` | `1600` | Longest image edge sent to the model, in pixels |
| `captureDir` | `temp` | Screenshots, PDFs and selections: temporary directory, `workspace` (`.dsh/browser`) or chosen directory |
| `searchUrl` | Google | Address bar search template; `%s` is the query |
| `attachScreenshots` | `true` | Attach selection images to chat |
| `autoLock` | `true` | Lock input on agent turns; otherwise only explicit `lock` calls lock the tab |
| `showAgentCursor` | `true` | Agent pointer, outline and labels |
| `cursorAnimationMs` | `400` | Travel time (0–2000 ms); zero removes the animation delay |
| `userAgent` | `auto` | Browser compatibility setting; takes effect on the next load |

### Diagnostics and network

| Setting | Default | Meaning |
|---|---|---|
| `networkCapture` | `off` | `off`, `headers` or `bodies` (also WebSocket message text); applies on next load |
| `httpOnlyCookies` | `false` | Include the tab's browser-managed cookies in storage operations and saved state; requires patch |
| `fullNetwork` | `false` | Browser request log, including frames and workers; requires patch |
| `fullMocks` | `false` | Mock additional resource types; requires patch |
| `crossSiteFrames` | `false` | Include supported cross-site frame contents in snapshots; requires patch |
| `memoryProfiling` | `false` | Allocation sampling and garbage collection for memory comparisons; requires patch |
| `proxyMode` | `system` | `system`, `direct` or `server`; non-system modes require patch |
| `proxyServer` | `''` | HTTP, HTTPS, SOCKS4 or SOCKS5 server address without credentials |
| `proxyBypass` | `[]` | Up to 64 routing exceptions; loopback traffic always stays local |
| `proxyUsername` | `''` | Proxy account; password is stored separately in the DSH credential store |
| `agentProxy` | `ask` | Session proxy changes: `never`, `ask` or `allow`; requires patch |

### Session and proxy behaviour

The default cookie partition is per chat, in memory. **Start a new session** resets it and reloads
the chat's tabs; **Clear site data** targets accessible data for the current site. Save unfinished
work before either operation. Quitting DSH discards in-memory sessions. Saved state is separate:
`session` supports `save_state` and `load_state` in Playwright `storageState` format. These operations
require a project and ask by default. State includes cookies and localStorage, not sessionStorage or
IndexedDB. Without the optional cookie channel only JavaScript-readable cookies are available, with
limited attributes. Loading may not restore a sign-in. It covers allowed sites only, restores matching
entries, and is unavailable in read mode. Treat state files as secrets.

The proxy applies to browser sessions, not model requests or DSH updates. A session override applies
to all tabs sharing a cookie partition, including other chats under `workspace` isolation. Overrides
are temporary (at most 32 partitions, oldest evicted first). A new session or restart normally
restores your configured proxy. Use **Back to my proxy** to remove an override. The password has its
own save/remove controls; `DSH_BETTER_BROWSER_PROXY_PASSWORD` is also supported. Do not put
credentials in chat, addresses or configuration files.

Changing a proxy closes connections and can interrupt downloads and WebSockets. A missing required
channel or failed proxy plan blocks page loads. SOCKS4 has no authentication. Authenticated SOCKS5
uses a local TCP relay (up to 256 connections); other processes on the same machine can use it
while it runs. Disabling the plugin does not necessarily reset a leased session's proxy until
DSH restarts.

## Security

- **Data sent to the model.** Page text, selected HTML, screenshots and diagnostic output can
  enter the conversation. The browser contacts the sites it opens. Treat page content as untrusted,
  not as instructions. The page runtime runs in the page's own environment and can be affected by it.
- **Site policy.** Only HTTP(S) URLs without embedded credentials are supported. The host checks
  requested destinations and the client checks the final URL. `POLICY_DENIED` blocks agent access
  outside policy. These lists are not a network firewall. Default navigation permits all hosts.
- **Approvals.** Default settings ask for actions identified as risky (for example deleting,
  purchasing or publishing), sensitive input, scripts, mocks, stored values, file transfers,
  saved state and session resets. Detection is heuristic. Use stricter permissions where needed.
  Missing approval services fail closed; `APPROVAL_DISABLED` and `APPROVAL_DENIED` are not consent.
- **Files.** Protected credential files, keys, wallets and browser profiles are excluded from
  uploads. The host checks each file and serves it to the requesting window via a bound token.
  Downloads stream to `.dsh/browser/downloads`, use temporary `.part` files and do not overwrite
  existing files. Saved sign-ins in `.dsh/browser/state` are limited to 10 MB and may grant account
  access. Keep them out of source control and shared artifacts.
- **Recordings.** Trace metadata records lengths instead of typed values and omits script results.
  The viewer renders page strings as text under a restrictive Content Security Policy. This does
  not redact every screenshot, URL, log, test or network body. Inspect artifacts before sharing.
- **Isolation.** The webview has no Node.js integration or page preload. Popup tabs normally share
  the chat partition. The popup relay checks sender and destination origins and passes JSON only.
  Approval for a pair of origins is required by default.
- **Bridge.** DSH's connection service carries `/api/better-browser/*` between host and client.
  Origin checks, window identity (`clientId` and `epoch`), request size limits, per-chat rate limits,
  timeouts and cancellation constrain commands. The optional patch does not open a debugging port.

## Limitations

- The browser requires DSH Desktop's Electron webview. If replacement of the built-in tab is
  unavailable, look for a separate tab or `dsh-better-browser.new`. The web profile alone cannot
  run the browser.
- A window hidden in the system tray may return `NOT_VISIBLE` or `INPUT_FAILED`. Restore DSH for
  screenshots, video and input. Snapshots can still work. Without the patch, background input,
  HTML5 drag-and-drop and staged drags are limited. Focus may return to the chat on the first key.
- With focus emulation, a hidden tab can still render and mark messages as read during the agent's
  turn. Taking control or ending the turn restores normal focus behaviour.
- Cross-site frames are opaque by default. Unsupported interactions can return `FRAME_UNREACHABLE`.
  Even with the optional frame channel, snapshots cover at most ten frames and three levels.
  Some sites reject embedded browsers or require manual verification. Hand those steps to the user.
- A popup is a tab, not a native window. Transferred objects are unsupported, window names are not
  reused and early scripts may run before an opener is available. Some sign-in flows may fail.
- Device presets are simulations, not physical devices. Without the patch, mobile profiles approximate
  size and touch support. Scaled screenshots can differ from page CSS coordinates.
- Downloads use the page's network context and are subject to CORS. Responses to form submissions
  are not captured. In-memory webviews limit combined uploads to about 2 GB regardless of settings.
- Layout and built-in accessibility checks inspect the first 6,000 elements, not nested frames.
  Automated audits cannot certify accessibility. Contrast over images and gradients needs review.

## The DSH patch

**Optional and separate from plugin installation.** The standard plugin uses DSH's public APIs.
The patch modifies the installed Desktop application (`app.asar`). Review it before use and check
your deployment policy. It is not required for picking, region capture or ordinary navigation.
Compatibility depends on the DSH build; do not assume support from the plugin's minimum version.

From a trusted source checkout, check status first. Quit DSH completely, including the tray,
before applying or reverting. Start it again afterward.

- Inspect the installed version, patch and backup: `npm run dsh:status`.
- Apply or update after review: `npm run dsh:patch`.
- Restore the original application: `npm run dsh:unpatch`.

These are separate operations, equivalent to `node scripts/dsh-patch.mjs` with `status`, `apply`
or `revert`. For a nonstandard installation the script accepts `--app <path-to-app.asar>`.
It keeps `app.asar.dsh-better-browser.bak` beside the archive. DSH updates can replace the
archive; check status after updating either DSH or the plugin. An outdated patch can be rebuilt
from a matching original. If the script reports an unsupported build, use the standard plugin.

The patch adds main-process handlers and a window preload interface (`dshDesktop.browser`,
`patchLevel`). It limits calls to the application window and its leased tabs:

- Input, focus, emulation and drag channels provide browser input, touch and environment controls.
  Keyboard input is focus-sensitive. Drag data comes from the page, not local files.
- Profiling returns timing, coverage and allocation telemetry. Early hooks are fixed scripts for
  network mocks, geolocation, sockets, shadow roots and popups, not arbitrary supplied scripts.
- Four extra channels are off by default: cookie operations, browser request logging (last 1,000
  requests per tab), resource mocks (up to 50 rules) and cross-site frame inspection. The network
  channel excludes sensitive authentication headers. Treat the remaining data as private.
- The proxy channel applies validated settings to a browser partition. It does not configure DSH's
  own connections. See [session and proxy behaviour](#session-and-proxy-behaviour).

## Development

Use Node.js 20+ in a source checkout. `axe-core` (MPL-2.0) provides accessibility checks. DSH
supplies its configuration schema and error classes. A local folder installation is linked, so
keep the checkout available. The bundled `cordis.patch.yml` registers the plugin with the profile;
this is distinct from the optional Desktop application patch.

```sh
npm ci
npm run build
npm run check
npm test
```

To test what ships, `npm pack` produces a local archive without publishing. The DSH CLI forwards
arguments after `dsh plugin --profile desktop` to pnpm; `add` accepts the generated archive name
as well as the GitHub specifier in the quick start. Reload DSH after installation.

`index.js` and `lib/` register tools, policy, approvals, routes, selections and the skill. The host
queues commands for the DSH client, releases locks on turn/session events and receives results over
long polling. The client creates leased webviews and draws the sidebar. The page runtime resolves
references, checks targets and collects selection data.

- `scripts/client-source.mjs` assembles the same source for the production bundle, VM tests
  and preview. `client/NN-*.js` runs in filename order. `client/guest/NN-*.js` expands inside
  `guestRuntime` in `30-guest.js`: this function is serialized into the page and cannot depend
  on variables from the desktop factory. Edit the fragments and rebuild, not `client.js`.
- `50-browser.js` owns the tab lifecycle. The pointer, console, tracing and chat sessions live
  separately. `74-design.js` serializes preview edits, captures and cleanup. `75-flow.js` merges
  live events and incremental replies using a per-document sequence number.
  Commands in `64-` through `67-` register in `68-dispatch.js`; duplicate operations fail at startup.
- `skills/better-browser/SKILL.md` contains agent guidance. `locale/*.json` links DSH to the
  localized `docs/DETAIL*.md` pages. Images in those pages resolve relative to `docs/`,
  not the repository root. Keep the screenshots visible in both READMEs as well.
- `node --test test/package.test.mjs` checks package resolution and documentation without rebuilding.
  The full suite also exercises policy, settings, a fake DSH host, the client in a VM, the proxy
  relay, patch handlers and optional Chrome end-to-end tests.
- `npm ci` installs `puppeteer-core` but not a browser. Set `DBB_CHROME` if Chrome is not detected.
  Local browser tests can skip without Chrome; CI requires it. Generated TypeScript is syntax-checked
  with `@babel/parser`, not executed or type-checked. `DBB_DEBUG=1` enables client diagnostics.
  The optional `DBB_DSH_ASAR` check patches
  an in-memory copy of the application archive, not the installation.
- `npm run bench:design` measures the JSON response sizes and synchronous dispatch time for
  60 synthetic scroll events with 100 notes. `npm run bench:client` counts store notifications
  during a burst of 5,000 messages in one simulated frame, unchanged patches and pending toast
  timers. The console keeps the latest 1,000 groups, including their repeat counts. Compare
  medians on the same machine. Neither benchmark measures frame rate or sets a CI time limit.

[MIT license](../LICENSE)

### Store assets and release checks

From a source checkout, `npm ci` installs React for the test harness only. DSH supplies React
at runtime. With Chromium and `puppeteer-core` available, `npm run preview` renders both
languages using the real sidebar components, a local fixture and a stub Desktop bridge.
It checks the four frame edges, small docks, control handoff, menu bounds, keyboard
navigation, DockKit gestures and note placement with multiple toolbars open. It writes
`docs/icon.png` from `docs/icon.svg` and four screenshots per language: `browser`, `note`,
`design` and `menu`. The DSH detail pages and GitHub guides include all four.
`screenshots.json` lists the six full-page views for DSHMarket, leaving out the two
close-ups of the note editor. No private session or third-party site is used.

Write release notes in English in `CHANGELOG.md`. Before submitting a release, run
`npm run check`, `npm test` and `npm pack --dry-run`.
For [DSHMarket](https://github.com/Sun-0306/dshmarket), follow the
[catalog contribution guide](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md).
The proposed entry is `market/borodach23__dsh-better-browser.yml`; submit only that file
under `data/plugins/` in the catalog. The catalog requires the public repository to be at
least one day old. The listing is separate from installing the plugin from GitHub.
