# Browser extension: developer notes

To install and use the extension, follow the [root README](../README.md). This page holds only notes for people changing the extension's code.

## Build

`node extension/build.mjs` copies the shared converter and playbook code from `src/core/` into `extension/core/`. Run it after every change to `src/core/`, then reload the extension in `chrome://extensions`.

## Files

- `background.js`: service worker. Owns recording state, the replay runner, Meet listening and the credential hand-off. Every message checks its sender (side panel, tab main frame, or the MeetStream dashboard origin).
- `content.js`: injected into the recorded tab. Turns user events into steps with `lib/recorder.js`.
- `panel.html`, `panel.js`: the side panel. `options.html`, `options.js`: the API key page.
- `prefill.js`: injected into the agent's Logins tab to fill the password after the user confirms.
- `lib/`: recorder, runner, Meet listener, save and backup logic, and helpers.

## Recorder

- It tracks one tab and its main frame. Hover and drag are not recorded.
- It uses CSS selectors for ambiguous clicks, adds waits for click targets that appear late, and keeps click-driven History API navigation in the click step.
- Fields the classifier recognises as secret (by type, name, id, placeholder, label or autocomplete) are recorded as blank `aria/Password` (sign-in password) or `aria/Secret` (one-time code, PIN or card) steps. A field seen once as a password stays secret after a show-password toggle. Unrecognised fields keep their typed values.

## How passwords work

- The public API accepts only login metadata (name, kind, start URL, allowed domains), never usernames or passwords.
- While recording, the sign-in password and the username typed before it go to the background worker over a port and stay in `chrome.storage.session` for at most 10 minutes, for the Logins-tab fill. The password never enters the recording, local storage, logs or API requests. A normal username field is recorded as an ordinary typing step, like any other field.
- They are cleared on Stop (unless a complete username and password pair was captured), after the Logins-tab fill, on **Discard recording**, when a new recording starts, when a playbook without a login step is saved, and on expiry.
- `prefill.js` clicks **Save password** only when exactly one eligible button is bound to the filled fields. Otherwise it asks the user to click it.

## Google Meet listening

The extension watches new chat text in the one open Meet tab for an exact `run <playbook-name>` match and passes only the matched name to the runner. A Meet display name cannot prove who sent a command. If the agent's saved playbook list changes, run agent setup again before listening.

## Tests

Run `node extension/build.mjs`, then `npm test` from the repository root. Browser tests use local fixtures and find Chrome in `PUPPETEER_EXECUTABLE_PATH`, Puppeteer's download cache, then the normal install paths. A missing Chrome skips them locally and fails them in CI.
