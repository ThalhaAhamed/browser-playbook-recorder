# Browser Playbook Recorder for MeetStream MIA

Record a workflow in Chrome, review it, and save it as a playbook on your MIA agent.

[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933)](https://nodejs.org/) [![License MIT](https://img.shields.io/badge/License-MIT-blue.svg)](../LICENSE) [![MeetStream](https://img.shields.io/badge/MeetStream-API-5755d9)](https://meetstream.ai)

## Installation

1. From the repository root, run `node extension/build.mjs`. This copies the shared converter and playbook helpers into the extension.
2. In Chrome 116 or later, open `chrome://extensions`, turn on **Developer mode**, and select **Load unpacked**. Choose the `extension` folder.
3. Open the extension's side panel from the toolbar, select **Options**, and enter your MeetStream API key. Save it and choose **Test key** to check how many agents the key can access. The key is masked and stored only in Chrome's local extension storage.

## How it works

1. Open the starting page, choose **Record**, and perform the workflow in that tab. Choose **Stop** when finished, or **Discard recording** to drop it.
2. Name the playbook and add a description. Review the converter report and edit, delete, or reorder steps as needed. Use **Add Say step** for something MIA should say in the meeting.
3. **Save as NEW agent** is selected by default. Choose a template agent by name and short ID. The new agent's name defaults to the playbook name and can be edited. Confirm to copy the template settings, enable the `screen` tool, and create a new agent with the reviewed playbook. Template playbooks stay on the template agent. Logins the playbook uses are copied as metadata (name, kind, start URL, allowed domains) and checked on the new agent after saving.
4. To append to an agent, select **Add to existing agent** and choose the destination. Confirm the before-and-after count. The recorder backs up the full agent configuration, checks for changes made during confirmation, appends the playbook, and verifies that the existing playbooks are still there. If verification fails, it attempts to restore the backup.
5. **Restore last backup** is available when adding to an existing agent. It replaces the selected agent's full `Agent` section with the latest local backup after confirmation. The extension retains the five latest backups for each agent.

The Save card shows its fields once a recording exists. When Save is disabled, the hint under it explains what you need to do next.

The panel warns when the selected template or existing agent reports a model outside the known image-capable families. You can still save the playbook.

- **Test key**, the agent picker, and save verification read the agent list. [MeetStream `GET /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#get-apiv1mia)
- **Save as NEW agent** creates a configuration and verifies the playbook on the returned ID. [MeetStream `POST /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#post-apiv1mia)
- **Add to existing agent** and **Restore last backup** write the full `Agent` section by config ID. [MeetStream `PUT /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#put-apiv1mia)

### Run a saved playbook in your browser

1. Open the HTTP or HTTPS tab where you want to run the playbook.
2. In **Run a playbook**, choose an agent and one of its saved playbooks.
3. Leave **Where to run** set to **My browser** and select **Run**. The extension keeps using that tab across page loads and shows a progress bar, step status, and Say steps in the side panel.
4. If a login step finds a visible password field, sign in yourself and choose **Continue**. Choose **Stop** to end the run.

**Slow down for presenting** is on by default in **My browser**. It highlights click and typing targets, types one character at a time, and pauses for 1.5 seconds between steps by default. Set the pause from 0 to 5 seconds in half-second increments, or turn pacing off for immediate replay. The setting applies to runs you start from the panel and from Meet chat.

Local replay covers browser pages. Some sites ignore synthetic input, and desktop apps are outside its scope.

### Start a walkthrough from Google Meet chat

1. Keep exactly one Google Meet meeting tab open in the same browser as the extension. Select an agent with saved playbooks, leave **Where to run** set to **My browser**, and choose **Set up agent for my browser**.
2. Review and confirm the changes. Setup adds a system prompt block, enables chat input, and adds screen tools if needed to send chat messages. The extension backs up and verifies the saved Model and Agent sections. [MeetStream agent update API](https://docs.meetstream.ai/guides/mia/mia-api-guide#put-apiv1mia)
3. Switch to the demo tab and choose **Listen for Mia in Google Meet**. Check the displayed tab title and share that tab yourself. Ask Mia to show a walkthrough so it posts the exact command `run <playbook-name>`.
4. Choose **Stop** to end a run or **Stop listening** to disarm chat commands. If the saved playbook list changes, run agent setup again before listening.

On December 12, 2026, a typed request in a live Google Meet call in Chrome prompted Mia to post the command, and the extension ran the public Grafana walkthrough in the shared tab.

Meet display names cannot verify who sent a command. While listening is on, any participant who sends a matching command can start a saved playbook from the selected agent in the pinned demo tab. The extension matches new command text in the Meet page and passes only the matched playbook name to the runner.

### Run in MIA's browser

Choose **MIA's browser (in a meeting)**. If the agent has local replay instructions, choose **Set up agent for MIA's browser** and confirm to remove them while keeping chat input enabled. Then ask Mia to show the playbook in Google Meet. [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)

### How passwords work

Save each site's password **once** in the MeetStream dashboard. Saved passwords are account-wide and matched by login name, so every agent with a login of that name reuses it. The public API accepts only login metadata, never usernames or passwords.

1. Record the username, password, and submit action. The converter replaces them with a single `login` step, and the password never appears in steps, the report, or the description.
2. In the **Login** picker, choose a login on the template or existing agent, or **New login…**. A new login is named after the site (for example `app-example-com`, editable) and saved on the agent with the sign-in page as its start URL and that host as its allowed domain. On an existing agent, the guarded append keeps all other logins.
3. After saving the playbook, choose **Save password to agent** and confirm with **Save**. When one recorded sign-in matches the playbook's login and its username and password fields belong together, the extension fills the fields on the agent's Logins tab. It clicks **Save password** only when there is one eligible control bound to those fields. It confirms the save when the card shows a new acknowledgment. If the extension only fills the fields, click **Save password** when prompted. If it can't fill them, complete the fields and click **Save password** yourself.

While recording, the extension reads the sign-in's username and password for the confirmed dashboard save. It keeps them only in Chrome's memory for at most 10 minutes and never writes them to disk, includes them in recordings or logs, or sends them through the public API. Stop clears them unless a username and password pair was captured. The fill consumes the captured pair. If the Logins tab reports that manual entry is needed, the extension clears the capture from that recording. Expiry, **Discard recording**, a new recording, or saving a playbook without a login step also clears it.

## Running tests

Run `node extension/build.mjs`, then run `node --test` from the repository root. Browser tests use local fixtures and look for Chrome in `PUPPETEER_EXECUTABLE_PATH`, Puppeteer's download cache, and the normal Chrome installation paths, in that order. A missing Chrome skips the tests locally and fails them in CI.

## Not tested yet

- Asking by voice in this mode.

## Limits

- The browser extension records and runs playbooks in your own browser. MIA can also replay playbooks in a Google Meet call. [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)
- MIA's cloud browser may not reach internal sites. The converter report marks private URLs it recognizes.
- The recorder tracks one tab and its main frame. It records clicks, field changes, navigation, scrolling, and supported keys. Hover and drag are outside its scope.
- The recorder uses CSS selectors for ambiguous clicks, adds waits for late-arriving click targets, and keeps click-driven History API navigation in the click step.
- Playbooks can have up to 50 steps, and agents can have up to 20 playbooks.
