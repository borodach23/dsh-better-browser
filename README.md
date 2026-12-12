# <img src="docs/icon.png" width="40" height="40" alt=""> dsh-better-browser

English · [Русский](README.ru.md) · [Screenshots](#screenshots) · [Reference](docs/REFERENCE.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)

A browser in the right sidebar of **DeepSeek Harness Desktop**. You and the agent see the same
page. Pick the exact control that looks wrong, send it to chat, then watch the agent reproduce
the issue and verify a fix.

![Browser in DSH Desktop with the agent's cursor and controls](docs/browser.en.png)

## Install from GitHub

Requires DSH Desktop **0.2.2-rc.5 or newer** and the `dsh` command. Run in a terminal:

```sh
dsh plugin --profile desktop add github:borodach23/dsh-better-browser
```

Reload the DSH window and open **Browser** in the right sidebar. The plugin follows the DSH
interface language (English or Russian). The command installs the repository's default branch.

If you used the preview build under its previous name, disable it first. Both builds
register the same `browser_*` tools. Settings and proxy credentials do not migrate automatically.

## Try it

Open your app, press **Ctrl+Shift+C** and click a button. The chat gets a card with its selector,
text and, when available, the source component. Try asking:

> Check whether this button is still visible on a phone. Show me the screenshot and explain any clipping.

- **Show the problem.** Drag a region with **Ctrl+Shift+S**, annotate a design change or record
  steps to reproduce a bug with console errors and failed requests.
- **Check the fix.** Ask the agent to compare screenshots, check accessibility or export a
  [Playwright test](docs/REFERENCE.md#playwright-export).
- **Follow the agent.** A border, status bar and high-contrast cursor show where it acts.
  While the agent has exclusive control, menus are locked and the pane's tab strip is
  protected against accidental clicks.
  Choose **Take control** to pause actions or **Work together** for shared input.

## Screenshots

### Pin a note beside a button

In design mode, circle the button with the pencil. Choose **Add a note**, click beside
the circle and type a suggestion such as “Button label: ‘View map’”.

![The note editor opens beside the circled Explore the route button](docs/note.en.png)

Press **Enter**, choose **Done** or click outside to keep the caption beside the pin.
**Shift+Enter** inserts a line break and **Esc** cancels the edit.

### Share the annotated page

The caption stays visible on the page and appears in the screenshot. With the note tool
selected, click the caption or the pin to edit it again.

![A circled button with a note suggesting a new label](docs/design.en.png)

To preview the new label on the button itself, choose **T** and double-click the text.
**Send to chat** adds the change list and screenshot to your draft. Leaving design mode
removes the annotations and restores the original page.

### Explore the More menu

Choose **Device** to check a phone layout or **Capture & export** to save a PDF.
Open the console under **Tools** or clear the current site's storage under **Site data**.

![The More menu in dark mode with zoom controls and four sections](docs/menu.en.png)

Screenshots show the plugin components rendering a local Atlas Notes demo. The sidebar
uses your DSH theme.

## Security and limits

Cookies and site storage are separate per chat by default. Page content and screenshots sent to
chat can reach the model. Taking control pauses actions, **not reading**. Always handle sign-in,
two-factor authentication and CAPTCHA yourself, directly on the site.

Keep the **Default** template for prompts on risky actions, scripts and file transfers.
**Full access** removes those prompts and enables additional data collection. Review
[permissions](docs/REFERENCE.md#settings) and [data handling](docs/REFERENCE.md#security) first.

The browser requires Desktop, not the web profile. Some embedded pages, touch gestures and
profiling features have [limitations](docs/REFERENCE.md#limitations). The optional
[DSH patch](docs/REFERENCE.md#the-dsh-patch) modifies the installed application and is not part
of the GitHub install.

## FAQ

**Where is the built-in browser?** The plugin normally replaces its tab. Disable the plugin to
restore it. If DSH does not allow replacement, look for a separate tab.

**Will I stay signed in?** Sessions live in memory until DSH quits. Explicitly saved
[session files](docs/REFERENCE.md#session-and-proxy-behaviour) can contain sensitive account data.

**Why did a screenshot fail?** Restore DSH from the system tray. A hidden window may stop
rendering even when the agent can still read the page.

[All browser tools](docs/REFERENCE.md#agent-tools) · [Controls](docs/REFERENCE.md#browser-controls) · [Development](docs/REFERENCE.md#development)
