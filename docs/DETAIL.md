![The Browser tab in the right sidebar of DSH: an element picked on the page goes to the chat as a card](preview.svg)

## Show the agent what you see

Open **Browser** in the right sidebar of DSH Desktop. You and the agent share the page in this
chat. The interface follows the DSH language (English or Russian).

- **Ctrl+Shift+C** — click an element to send its selector, text and available component details
  to chat. Shift-click to pick several. Press Esc to finish.
- **Ctrl+Shift+S** — drag to capture a region with the text and elements inside it.
- Record a flow to share the steps, failed requests and console errors.
- In design mode, circle an area with the pencil. Choose **Add a note**, click on the page
  and type beside the pin. Press **Enter** to keep the caption in the screenshot or **Esc** to cancel.
- To change the text on the page itself, choose **T** and double-click the text.
  Send the marked screenshot and the edits to your chat draft before leaving design mode.

Open **More** for **Device**, **Capture & export**, **Tools** and **Site data**. Try a phone
layout, export a PDF, inspect the console or clear the current site's data. Use the arrow
keys to navigate. **Esc** goes back one level or closes the menu.

## Control the tab

A border, status bar and high-contrast cursor show the agent's actions. **Take control** pauses
actions but still allows the agent to read the page. **Give back to the agent** resumes them.
**Work together** lets you both interact until the turn ends.

Always complete sign-in, two-factor authentication and CAPTCHA yourself on the site. The agent
should hand these steps to you and wait. Choose **Done** or **Cancel** when prompted. Never post
passwords or verification codes in chat.

## Permissions and privacy

In **Browser settings**, keep **Default** for approval prompts on risky actions, JavaScript and file
transfers. **Full access** removes those prompts and enables additional data collection. Review
site permissions before sharing a page: text, screenshots and logs may reach the model.

Cookies and storage are separate by chat by default. Quitting DSH clears in-memory sessions,
not exported files. Restore DSH from the tray if screenshots fail. Some diagnostics and touch
features require an optional patch that changes DSH itself. Disabling the plugin normally
restores the built-in browser.

[Browser controls, permissions and limitations](https://github.com/borodach23/dsh-better-browser/blob/HEAD/docs/REFERENCE.md)
