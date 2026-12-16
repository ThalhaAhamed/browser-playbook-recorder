# Browser Playbook Recorder for MeetStream MIA

A browser extension that records a walkthrough in your browser once and saves it as a playbook that MIA, the MeetStream AI meeting agent, can show in a Google Meet call.

[![CI](https://github.com/ThalhaAhamed/browser-playbook-recorder/actions/workflows/ci.yml/badge.svg)](https://github.com/ThalhaAhamed/browser-playbook-recorder/actions/workflows/ci.yml) ![Node.js 22.12+](https://img.shields.io/badge/Node.js-22.12%2B-339933) [![MIT license](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![MeetStream](https://img.shields.io/badge/MeetStream-API-5755d9)](https://meetstream.ai)

## Quick start: install the extension

You need Git, Node.js 22.12 or newer, Chrome 116 or newer, and a MeetStream API key.

1. **Clone the repository.**

   ```sh
   git clone https://github.com/ThalhaAhamed/browser-playbook-recorder.git
   cd browser-playbook-recorder
   ```

2. **Install and build.**

   macOS or Linux:

   ```sh
   npm ci
   node extension/build.mjs
   ```

   Windows PowerShell:

   ```powershell
   npm.cmd ci
   node extension/build.mjs
   ```

   `npm ci` also downloads a copy of Chrome for the tests and the CLI. The extension does not need it.

3. **Load the extension.** Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose the `extension` folder inside the clone.
4. **Pin it and open the side panel.** Click the puzzle icon in the Chrome toolbar and pin **Browser Playbook Recorder**. Click its icon to open the side panel.
5. **Add your API key.** In the side panel, click **Options**. Paste your MeetStream API key, click **Save key**, then click **Test key**. You should see "Connected. N agents found."

Don't have a key? Sign up at [meetstream.ai](https://meetstream.ai) and copy the API key from your MeetStream dashboard. See the [MeetStream docs](https://docs.meetstream.ai/) for details.

## Use it

Use the **Run a playbook** and **Record a playbook** tabs to switch workflows. Your current selections and recording draft stay in place when you switch.

### Record a walkthrough

1. Open the web page where the walkthrough starts.
2. In the side panel, select **Record a playbook**, then click **Record**.
3. Do the walkthrough in that tab: click, type, scroll and move between pages.
   - **One tab only:** MIA's browser has one tab, so only the tab where you clicked **Record** is recorded. A link that opens a new tab is saved as opening its page in the same tab. While another tab is in front, the panel says "Only the recorded tab is captured. Go back to it to keep recording."
4. Click **Stop**. To throw the recording away instead, click **Discard recording**.
5. Review **Playbook steps**. You can edit, delete or reorder steps.
6. Click **Preview** to replay the unsaved steps in this browser, in a new tab. Progress shows under the button, and **Stop preview** ends it. If it pauses at a sign-in page, sign in yourself and click **Continue**. Nothing is saved or sent to MeetStream, so you can fix a step and preview again.
   To watch each step, set **Preview pause between steps (seconds)** (0 to 10, default 0) before you click Preview. It slows down Preview only.

Video player steps replay too: a click on the timeline (recorded as a time such as "0:39") jumps the video to that time. Chrome does not let a replayed click start playback with sound or enter fullscreen, so **Pause** with nothing playing and **Exit fullscreen** outside fullscreen count as done.

### Save it to an agent

1. Under **Save a playbook**, enter a **Playbook name**. Use lowercase letters, digits, `-` and `_`, up to 40 characters, starting with a letter or digit. Mia starts a walkthrough by typing `run <name>` in the meeting chat, so the name must be short and easy to type.
2. Check the **Description**. Mia reads it to decide when to show the playbook. Click **Redraft** for a fresh draft.
3. Choose a **Save destination**:
   - **Save as NEW agent** (the default) copies the settings of a template agent you choose and creates a new agent with this playbook.
   - **Add to existing agent** adds the playbook to an agent you choose. The extension backs the agent up first. **Restore last backup** puts that backup back.
4. Confirm the dialog. One agent holds up to 20 playbooks, and each playbook holds 1–50 steps.

**Save destination** is shown from the start, so you can pick it before you record.

If a page script opened a new tab and its page is unknown, the click is kept with the warning "This link opened a new tab. MIA's browser has one tab; re-record it so it opens in the same tab."

**Slowing down Mia:** the panel has no setting for this; live testing showed that neither a prompt-based pause nor a wait step works in her browser. The panel no longer adds Say steps, and saved playbooks that already have them keep working.

**Updating a saved playbook:** save under the same name to the same agent and the button reads **Replace playbook on agent**. The confirmation says which playbook it replaces, and **Restore last backup** undoes it.

If the confirm dialog lists tools, those tools are copied without their saved credentials. Re-enter the credentials for each listed tool in the MeetStream dashboard.

### Save a sign-in password

If you signed in while recording, the panel shows a **Sign-in detected** card naming the site and picks the Login for you: an existing login on the agent whose allowed domains include that site, otherwise **New login…** with a name taken from the site. The dropdown stays, so you can choose another login or **No login**.

Save the playbook once. When the captured password is still held and the save creates a new login, the confirmation says the extension will open the MeetStream dashboard to store the password. After a successful save it opens the agent's Logins tab and fills the password in, with no second dialog. The panel shows **Playbook saved** and then one of these results:

| Message | What it means |
| --- | --- |
| Password saved to the agent. | Done. |
| Filled in. Click Save password on the Logins tab. | The fields are filled. Click **Save password** yourself. |
| Filled in, but the save could not be confirmed. Check the Logins tab. | Check that the login card shows the password as saved. If not, click **Save password**. |
| Type the password on the Logins tab. | The extension could not fill the fields. Type the password and click **Save password**. |

If no password can be handed over, nothing opens on its own. That happens when the recorded password expired after 10 minutes or was never captured, and when you chose a login that already exists on the agent, whose stored password is never overwritten unasked. The panel then shows one button, **Open Logins tab to save password for <name>**, with a line saying why. Click it to open the agent's Logins tab and type the password.

### Run it with Mia in Google Meet

Mia runs saved playbooks in her own cloud browser and shares it in the call. MeetStream's screen tool supports only Google Meet, so a Zoom or Teams link shows "MIA's browser joins Google Meet only." [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)

Click **Run a playbook**. The tab guides you through five steps. Only the current step is open; finished steps collapse to one line with **Change**, and later steps unlock in order.

1. **Agent:** choose the agent. **Refresh agents** reloads the list and keeps your choices when they still exist. If an older version of this extension set the agent up to run walkthroughs in your own browser, click **Set up agent for MIA's browser** and confirm. That removes the old instructions from the agent's system prompt.
2. **Playbook:** choose a saved playbook. The line under it shows "Starts at" and the page it opens first. To change that page, click **Edit**, change **Start website**, and click **Save website**. Only the first page changes, and it is saved to the agent after a confirmation.
3. **Meeting:** the open Google Meet tab is picked up on its own, or paste the meeting link. If several meetings are open, paste the link for yours.
4. **Bring Mia in:** click **Send Mia to the meeting** and confirm the agent and meeting link, then admit her from the lobby. The panel checks every few seconds until she is in; **Refresh status** checks right away. The request disables saved meeting audio and video. If Mia is already in the call, click **Mia is already here**.
5. **Ask Mia:** the panel shows what to say for the playbook you chose. Ask her in the call to show it.

Saving a playbook or setting up the agent for MIA's browser also removes the old instructions for your own browser from the agent's system prompt. It removes the old pacing and recovery lines that earlier versions added, too; everything else in the prompt stays the same, and the confirmation says so.

## What it records and what it saves blank

- **Records:** clicks, typing, page navigation, scrolling and a few keys (Enter, Tab, Escape and shortcuts), in the tab where you clicked **Record** only.
- **Menus opened by hover:** a playbook cannot hover. A click on a link that can only be found by its position (for example inside a dropdown menu) is saved as **Open page** with that link's address.
- **Saves blank:** passwords, one-time codes, PINs and card codes, when the recorder recognises the field from its type, name, label or autocomplete hint. Other fields keep typed values, so review a recording for secrets before saving.
- **Sign-in password:** held in Chrome's memory for at most 10 minutes for the Logins tab. It never enters the recording.
- **Works only inside web pages** (HTTP and HTTPS), not on the desktop or in other apps.

## How it works

```mermaid
flowchart LR
  subgraph EXT["Chrome extension (Manifest V3)"]
    CS["Content script<br/>captures clicks, typing,<br/>scrolls and keys"]
    BG["Service worker<br/>tracks the recorded tab,<br/>records steps, replays previews"]
    SP["Side panel<br/>review, preview,<br/>save and send Mia"]
  end
  CORE["src/core<br/>convert and validate<br/>(shared code)"]
  CLI["Node.js CLI<br/>convert, check,<br/>save, restore"]
  API[("MeetStream API<br/>agents and bots")]
  MIA["MIA in Google Meet"]

  CS -- "recorded steps" --> BG
  BG <--> SP
  SP --> CORE
  CLI --> CORE
  SP -- "GET, POST, PUT /api/v1/mia" --> API
  CLI -- "save, restore" --> API
  API -- "agent with playbooks" --> MIA
```

| Layer | Built with |
| --- | --- |
| Extension | Chrome Manifest V3: side panel, service worker, content scripts, `scripting`, `webNavigation` |
| UI | Plain HTML, CSS and JavaScript modules. No framework or bundler. Geist font |
| Shared logic | `src/core/`: recording-to-playbook conversion and validation, copied into the extension by `extension/build.mjs` |
| CLI | Node.js 22.12+, with Puppeteer for headed or headless replay checks |
| Tests | `node:test`, with Puppeteer driving a real Chrome against local pages and mocked API responses |
| Platform | MeetStream MIA API (agents, playbooks, bots) and Google Meet |
| CI | GitHub Actions |

The extension records one tab, converts the steps with the same code as the CLI (`src/core/`), and saves a one-tab playbook through the MeetStream API:

- **Test key**, the agent lists and save checks read agents. [`GET /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#get-apiv1mia)
- **Save as NEW agent** creates an agent. [`POST /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#post-apiv1mia)
- **Add to existing agent**, **Restore last backup**, **Save website** and agent setup update an agent. [`PUT /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#put-apiv1mia)

Developer notes for the extension are in [extension/README.md](extension/README.md).

## CLI

The CLI converts a Chrome DevTools Recorder export into a playbook. Export a recording from DevTools (**More tools → Recorder → Export → JSON file**). [Chrome Recorder documentation](https://developer.chrome.com/docs/devtools/recorder/reference/#export-a-user-flow)

| Command | What it does |
| --- | --- |
| `node src/cli.js convert recording.json --name onboarding --description "Customer onboarding" --out onboarding.json` | Convert and write a per-step report. |
| `node src/cli.js check onboarding.json --headed` | Replay the playbook in Chrome. |
| `node src/cli.js save onboarding.json --agent YOUR_AGENT_CONFIG_ID` | Back up the agent, add the playbook, and verify it. |
| `node src/cli.js restore backups/YOUR_AGENT_CONFIG_ID-TIMESTAMP.json` | Restore a backup. |

Try it on the sample: `node src/cli.js convert examples/recorder.json --name demo --description "demo flow"`. `convert` never overwrites a file. Pick a new `--out` name to convert again. The Recorder export can contain raw passwords, so treat it as sensitive.

## Configuration

- **Extension:** the API key is set in **Options** and stored only in Chrome's local extension storage.
- **Orange highlight:** on by default. The **Options** > **Appearance** > **Orange highlight** switch turns the orange focus ring on the extension's own buttons and fields on or off.
- **CLI:** set `MEETSTREAM_API_KEY` in `.env` (copy [.env.example](.env.example)) or in the shell before `save` or `restore`.
- **Updating from an older version** deletes the stored data of removed features once: presenting settings, remembered passwords and their encrypted store, AI fallback settings and keys, meeting listening state, and Send Mia records for Zoom and Teams meetings. Stored My Browser playbooks stay until you download them from the Record tab notice and remove them, or delete them without downloading.
- **CLI sign-ins:** create a login on the agent's Logins tab and pass its name with `--login example-login`. For `check`, set `PLAYBOOK_LOGIN_EXAMPLE_LOGIN_USERNAME` and `PLAYBOOK_LOGIN_EXAMPLE_LOGIN_PASSWORD`.

## Permissions

| Permission | Why |
| --- | --- |
| `storage` | The API key, settings, agent backups, the recording draft and Preview state. |
| `scripting` | Injects the recorder into the recorded tab, runs Preview steps, and fills the password on the agent's Logins tab. |
| `webNavigation` | Follows page loads and frames while recording and during Preview. |
| `sidePanel` | Shows the side panel. |
| `alarms` | Clears a captured sign-in password after 10 minutes, even if the service worker was stopped. |
| Host access to all sites | Record and preview on any website, read tab addresses to find the Google Meet tab and keep Preview out of meeting tabs, and reach the MeetStream API. |

## Running tests

macOS or Linux:

```sh
node extension/build.mjs
npm test
```

Windows PowerShell:

```powershell
node extension/build.mjs
npm.cmd test
```

The tests are offline. They use mocked API responses and a local page for Chrome replay.

## Project structure

- `extension/`: the browser extension. `node extension/build.mjs` copies `src/core/` into it.
- `src/core/`: shared conversion, validation and playbook merge code.
- `src/`: the Node.js CLI, Chrome replay and MeetStream API client.
- `tests/` and `extension/tests/`: offline tests. `fixtures/` and `examples/`: sample recordings.

## Not built yet

- Asking Mia by voice is untested.
- Replay does not pause for one-time codes. Those steps are skipped, so enter the code yourself.
- `#code=` values in a URL fragment are not removed from recorded URLs.
- Controls inside closed shadow roots, menu items that appear only on hover (other than links), content that loads only on scroll, and CAPTCHA pages cannot be replayed. These steps fail with a message that says why.
- A replayed click cannot start a video with sound or enter fullscreen, because Chrome requires a real click for both.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| "MeetStream POST failed (HTTP 4xx): <reason>" | The reason is MeetStream's own message. For 401 or 403, check the key in **Options** and click **Test key**. For 400, fix what the reason names, or try another template agent. |
| **Test key** shows "Connected. 0 agents found." | The key works, but the account has no agents. Create an agent in the MeetStream dashboard first. **Save as NEW agent** needs one to copy. |
| Stop shows "could not attach" | The page was still loading, or Chrome blocks extensions there (for example `chrome://` pages and the Chrome Web Store). Wait for the page to load, reload it, and record again. |
| "Open an HTTP or HTTPS page to start recording." | The tab next to the panel is a page Chrome blocks extensions on, such as `chrome://extensions`, the New Tab page or the Chrome Web Store. Switch to a website tab and click **Record**. |
| "Could not find … on this page" | The target is not on the page any more. Edit the step's **Target by** to visible text or a stable selector, or record it again. Use **Preview** to check before saving. |
| "Found …, but it stayed hidden" | The target only appears after a hover, an open menu or more scrolling. Add a click that opens the menu first, or record the step again. |
| "Found …, but it stayed disabled" | The page needs something done first, such as filling a required field. |
| A second tab was not recorded | Recording follows only the tab where you clicked **Record**. Do the walkthrough in that tab; a link that opens a new tab is saved as opening its page there. |
| A site ignores clicks during Preview | Some sites ignore clicks that a script makes. Edit or delete that step, or try it with Mia in her browser. |
| The playbook name is rejected | Use 1–40 lowercase letters, digits, `-` or `_`, starting with a letter or digit, for example `billing-demo`. |
| "Filled in, but the save could not be confirmed" | Open the agent's Logins tab. If the login does not show a saved password, click **Save password**. |
| Preview is refused in a meeting tab | Switch to a website tab. Preview never runs inside a Google Meet, Zoom, or Teams meeting tab. |
| The Record tab says playbooks from an earlier version can't run in MIA's browser | Click **Download playbooks (JSON)** to save them as a file, then **Remove**. They stay in the extension until you click **Remove** or confirm **Delete without downloading**. Old API keys and passwords are deleted on update and never exported. |
| Something broke after you updated the code | Run `node extension/build.mjs`, click the reload icon on the extension in `chrome://extensions`, and reload your open tabs. |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). The bundled Geist font uses the SIL Open Font License 1.1 ([license](extension/fonts/LICENSE)).

## About MeetStream

MeetStream provides APIs for building meeting bots and AI meeting agents. [MeetStream API documentation](https://docs.meetstream.ai/)
