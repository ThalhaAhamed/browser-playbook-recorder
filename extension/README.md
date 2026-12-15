# Browser extension

For installation and agent setup, see the [root README](../README.md).

## Record a multi-tab walkthrough

1. Open the starting page and select **Record a playbook**. Start recording with that page active.
2. Follow an ordinary link that opens a new tab in the same window. You can use a link with `target="_blank"`, Ctrl-click (Command-click on macOS), or middle-click. Wait for the linked page to load before interacting, then switch among walkthrough tabs as needed.
3. Select **Stop**, review the steps, give it a name, and save it to an agent.

MIA's browser runs a playbook in one tab, so the steps are saved as one tab: a link that opened a new tab opens in the same tab, and switching back reopens the last page that tab showed. Tabs you open separately are ignored. In the Agent step of the Run tab, **Refresh agents** reloads the agent list and keeps the selected agent and playbook when they are still available.

## Build

`node extension/build.mjs` copies the shared converter and playbook code from `src/core/` into `extension/core/`. Run it after every change to `src/core/`, then reload the extension in `chrome://extensions`.

## Files

- `background.js`: service worker. Owns recording state, the Preview runner and the credential hand-off, and deletes stored data of removed features on update (`lib/retired-data.js`). Every message checks its sender (side panel, tab main frame, or the MeetStream dashboard origin).
- `content.js`: injected into the recorded tab. Turns user events into steps with `lib/recorder.js`.
- `panel.html`, `panel.js`: the side panel. `options.html`, `options.js`: the API key page.
- `prefill.js`: injected into the agent's Logins tab to fill the password after the user confirms.
- `lib/`: recorder, runner, save and backup logic, Google Meet launch, and helpers.

## Recorder

- It tracks the starting tab and links that open walkthrough tabs in the same window. Recording covers each tracked tab's main frame. Hover and drag are not recorded.
- It uses CSS selectors for ambiguous clicks, adds waits for click targets that appear late, and keeps click-driven History API navigation in the click step.
- Fields the classifier recognises as secret (by type, name, id, placeholder, label or autocomplete) are recorded as blank `aria/Password` (sign-in password) or `aria/Secret` (one-time code, PIN or card) steps. A field seen once as a password stays secret after a show-password toggle. Unrecognised fields keep their typed values.

## How passwords work

- The public API accepts only login metadata (name, kind, start URL, allowed domains), never usernames or passwords.
- While recording, the sign-in password and the username typed before it go to the background worker over a port and stay in `chrome.storage.session` for at most 10 minutes, for the Logins-tab fill. The password never enters the recording, local storage, logs or API requests. A normal username field is recorded as an ordinary typing step, like any other field.
- They are cleared on Stop (unless a complete username and password pair was captured), after the Logins-tab fill, on **Discard recording**, when a new recording starts, when a playbook without a login step is saved, and on expiry.
- `prefill.js` clicks **Save password** only when exactly one eligible button is bound to the filled fields. Otherwise it asks the user to click it.

## Tests

Run `npm test` from the repository root. It runs `node extension/build.mjs` first. Browser tests use local fixtures and find Chrome in `PUPPETEER_EXECUTABLE_PATH`, Puppeteer's download cache, then the normal install paths. A missing Chrome skips them locally and fails them in CI.
