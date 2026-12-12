![The agent clicks Explore the route. A border, cursor and controls show where it is working](browser.en.png)

## Share a tab with the agent

Open **Browser** in the right sidebar of DSH Desktop. You and the agent in this chat see the
same page. While the agent has control, the browser menu and tab switching are locked.

- **Take control** pauses the agent's actions. It can still read the page. Choose
  **Give back to the agent** to resume.
- **Work together** lets you both use the tab until the turn ends.

## Show what needs fixing

- **Ctrl+Shift+C** — click an element to add its selector, text and available component details
  to chat. Hold **Shift** to pick several elements.
- **Ctrl+Shift+S** — drag to capture a region with the text and elements inside it.
- Record a flow to share the steps, failed requests and console errors. You can turn the
  recording into a Playwright test.

## Add notes and preview edits

In design mode, circle a button with the pencil. Choose **Add a note** and click beside the
button. Start typing in the editor that opens next to the pin.

![The note editor beside the circled button suggests changing its label to View map](note.en.png)

Press **Enter** or choose **Done**. The caption stays beside the pin and appears in the screenshot.
**Shift+Enter** starts a new line and **Esc** cancels the edit. With the note tool selected,
click the caption or pin to edit it again.

![The saved caption with the proposed View map label is visible beside pin 1](design.en.png)

To preview the new label on the button itself, choose **T** and double-click the text.
Choose **Send to chat** to add the annotated screenshot and the list of edits to your draft
before leaving design mode. Exiting restores the original page.

## Explore the More menu

- **Device** — check the layout on a phone or tablet.
- **Capture & export** — save a screenshot or PDF.
- **Tools** — open the console.
- **Site data** — clear storage for the current site.

Use the arrow keys to navigate. **Esc** goes back one level or closes the menu.

![The More menu in dark mode with zoom controls, device presets and export options](menu.en.png)

## Permissions and privacy

Complete sign-in, two-factor authentication and CAPTCHA yourself on the site. Choose **Done**
or **Cancel** when prompted. Never post passwords or verification codes in chat.

In **Browser settings**, keep **Default** for approval prompts on risky actions, JavaScript and file
transfers. **Full access** removes those prompts and enables additional data collection. Review
site permissions before sharing a page: text, screenshots and logs may reach the model.

Cookies and storage are separate by chat by default. Quitting DSH clears in-memory sessions,
not exported files. Restore DSH from the tray if screenshots fail. Some diagnostics and touch
features require an optional patch that changes DSH itself. Disabling the plugin normally
restores the built-in browser.

Screenshots show the Atlas Notes demo. The interface follows your DSH theme and language (English or Russian).

[Browser controls, permissions and limitations](https://github.com/borodach23/dsh-better-browser/blob/HEAD/docs/REFERENCE.md)
