# Browser Playbook Recorder for MeetStream MIA

A browser extension that records a walkthrough in your browser once and saves it as a playbook that MIA, the MeetStream AI meeting agent, can show in a Google Meet call.

[![CI](https://github.com/ThalhaAhamed/browser-playbook-recorder/actions/workflows/ci.yml/badge.svg)](https://github.com/ThalhaAhamed/browser-playbook-recorder/actions/workflows/ci.yml) ![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933) [![MIT license](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![MeetStream](https://img.shields.io/badge/MeetStream-API-5755d9)](https://meetstream.ai)

## Quick start: install the extension

You need Git, Node.js 20 or newer, Chrome 116 or newer, and a MeetStream API key.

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
   - **More than one tab:** open the next tab from a link in a recorded tab (Ctrl-click, middle-click, or a link that opens a new tab). The status shows "Recording 2 tabs", and switching between those tabs is recorded too. Closing one of them is recorded as **Close tab**, and recording continues in the others. Tabs you open yourself (Ctrl+T, the **+** button, or the address bar) are not recorded.
4. Click **Stop**. To throw the recording away instead, click **Discard recording**.
5. Review **Playbook steps**. You can edit, delete or reorder steps, and **Add Say step** adds a line for Mia to say.
6. Click **Preview** to replay the unsaved steps in a new tab. Progress shows under the button, and **Stop preview** ends it. Nothing is saved or sent to MeetStream, so you can fix a step and preview again.

### Save it to an agent

1. Under **Save a playbook**, enter a **Playbook name**. Use lowercase letters, digits, `-` and `_`, up to 40 characters, starting with a letter or digit. Mia starts a walkthrough by typing `run <name>` in the meeting chat, so the name must be short and easy to type.
2. Check the **Description**. Mia reads it to decide when to show the playbook. Click **Redraft** for a fresh draft.
3. Choose a **Save destination**:
   - **Save as NEW agent** (the default) copies the settings of a template agent you choose and creates a new agent with this playbook.
   - **Add to existing agent** adds the playbook to an agent you choose. The extension backs the agent up first. **Restore last backup** puts that backup back.
4. Confirm the dialog. One agent holds up to 20 playbooks, and each playbook holds 1–50 steps.

**Save destination** is shown from the start, so you can pick it before you record.

A **multi-tab recording** offers **Save to My Browser (keeps tabs)**, selected by default. It stays in this extension and runs only in your own Chrome, because MeetStream agents run playbooks in one tab. Mia can still start it from Google Meet (see below).

To run a multi-tab recording in **MIA's browser**, choose **Save as NEW agent** or **Add to existing agent** instead. It is saved as one tab: a link that opened a new tab opens in the same tab, and switching back to a tab reopens the last page it showed. Anything typed or scrolled on that page before you left it is not restored, so keep the My Browser version for walkthroughs that depend on it.

**Pacing in MIA's browser:** A **Say** step makes Mia speak a line in the meeting before continuing. **Slow down for presenting** applies only to replays in your Chrome, so use **Add a Say step before each page** to pace MIA's browser with short lines you can edit or delete before saving.

**Updating a saved playbook:** save under the same name to the same agent and the button reads **Replace playbook on agent**. The confirmation says which playbook it replaces, and **Restore last backup** undoes it.

If the confirm dialog lists tools, those tools are copied without their saved credentials. Re-enter the credentials for each listed tool in the MeetStream dashboard.

### Save a sign-in password

If you signed in while recording, choose a **Login** before saving. After the save, click **Save password to agent**, then **Save** in the dialog. The extension opens the agent's Logins tab in the MeetStream dashboard and fills in the password. It shows one of these results:

| Message | What it means |
| --- | --- |
| Password saved to the agent. | Done. |
| Filled in. Click Save password on the Logins tab. | The fields are filled. Click **Save password** yourself. |
| Filled in, but the save could not be confirmed. Check the Logins tab. | Check that the login card shows the password as saved. If not, click **Save password**. |
| Type the password on the Logins tab. | The extension could not fill the fields. Type the password and click **Save password**. |

### Remember passwords in this browser

This option in **Options** is off by default. Turn it on before recording, then choose a named login when reviewing the recording. Chrome keeps the credentials encrypted on this computer. A Run, Preview, or Google Meet walkthrough in **My Browser** fills a sign-in form only when the page and the form's POST destination are on the login's allowed hosts or their subdomains. Other sign-in flows pause for you to sign in.

Anyone who can use this Chrome profile can run a remembered login. Turning the option off deletes the encrypted passwords and their key. The vault stays in the profile, separate from playbooks, exports, and the agent's saved password used by MIA's browser.

### Run it in your browser

1. Open the tab where the walkthrough should run.
2. Click **Run a playbook**, then choose an **Agent** and a **Saved playbook**. Playbooks marked **(My Browser)** are local multi-tab playbooks; they open in fresh tabs. After saving a playbook, click **Refresh agents** to reload the lists.
3. Click **Run in this browser**. **Stop** and **Continue** sit next to it.
4. Under **Presenting options**, **Slow down for presenting** is on by default. It highlights each target and waits **Pause between steps (seconds)** between steps (0–5, default 1.5). Turn it off for full-speed replay.
5. If the run pauses at a sign-in page, sign in yourself and click **Continue**. Click **Stop** to end the run.
6. Video player steps replay too: a click on the timeline (recorded as a time such as "0:39") jumps the video to that time. Chrome does not let a replayed click start playback with sound or enter fullscreen, so **Pause** with nothing playing and **Exit fullscreen** outside fullscreen count as done.

### AI fallback

In **Options**, choose Anthropic (Claude), OpenAI, Google (Gemini), or xAI (Grok), save your API key for that provider, and turn on **Use AI to find a step's target when it breaks**. This is off by default. For manual **My Browser** runs and previews, a missing click, type, or wait target can prompt the selected provider to choose among up to 150 visible interactive elements in the page's main frame. A potentially destructive action pauses for confirmation.

The selected provider receives the recorded target description, page title and URL without its query or fragment, and short labels and attributes for the candidates. Password fields, current field values, and text from type steps are excluded. Use the option only on pages whose visible labels you can share with the selected provider. A missing target usually costs one API call billed to your own key with that provider. A Claude compatibility retry can add a request. Each provider's key and model stay in this browser when you switch providers. Turn the checkbox off to stop future calls, or select **Clear key** to remove the selected provider's local key.

### Let Mia start it from a meeting

Supported meetings, in their browser clients only (the extension cannot run in the Zoom or Teams desktop apps):

| Platform | Links and tabs | Share the demo |
|---|---|---|
| Google Meet | `https://meet.google.com/abc-defg-hij` | **Present now** → **A tab** (or **A window** for multi-tab playbooks) |
| Zoom | `https://<name>.zoom.us/j/<id>?pwd=…`, or the web client tab `https://app.zoom.us/wc/<id>/join` | **Share Screen** in the web client → Chrome **Tab** (or **Window**) |
| Microsoft Teams | `https://teams.microsoft.com/l/meetup-join/…`, `https://teams.microsoft.com/meet/<id>?p=…`, `https://teams.live.com/meet/<id>?p=…` | **Share** in the web client → Chrome **Tab** (or **Window**) |

The extension sends MeetStream the invite link with only the parts needed to join: Zoom's `pwd`, Teams' `p` passcode, or the organizer `context`. The target line and the send confirmation show the link without them. Zoom needs your Zoom Meeting SDK app saved in MeetStream, and some Teams organizations block guest bots. See MeetStream's [Zoom](https://docs.meetstream.ai/guides/platforms/zoom) and [Teams](https://docs.meetstream.ai/guides/platforms/microsoft-teams) guides. After joining, the Teams web app can change its address, so a listening Teams tab only has to stay on Teams. The extension never records or replays in any `teams.microsoft.com` or `teams.live.com` page. MIA's browser mode is Google Meet only.

Click **Run a playbook**, choose an agent, and open **Run from a meeting**. It guides you through four steps. Only the current step is open; finished steps collapse to one line with **Change**, and later steps unlock in order.

1. **Where Mia runs:** choose **My browser** and confirm **Set up agent for my browser**.
2. **Meeting:** the open meeting tab is picked up on its own, or paste the meeting link. The panel names the detected platform. If several meetings are open, paste the link for yours. Keep one tab open for the selected meeting. For Teams, paste the meeting link: a joined Teams tab may no longer show it.
3. **Bring Mia in:** click **Send Mia to the meeting** and confirm the agent and meeting link, then admit her from the lobby or waiting room. The panel checks every few seconds until she is in; **Refresh status** checks right away. The request disables saved meeting audio and video. If Mia is already in the call, click **Mia is already here**.
4. **Share and listen:** switch to the demo tab, click **Listen for Mia in the meeting**, and share it in the meeting yourself. A checklist shows the demo tab, the listening state and what to share, and the panel lists the playbook names Mia can run.

Then ask Mia for the walkthrough. Mia posts `run <name>` in the chat and the extension runs it in the shared tab. Click **Stop listening** when you are done.

**Multi-tab (My Browser) playbooks from a meeting:** Mia can run these too. **Set up agent for my browser** adds your My Browser playbook names to Mia's list, so click it again after saving a new one. The playbook starts in the demo tab and opens its other tabs in the same window. Participants see only what you share, so:

- Move the meeting to its own Chrome window first (drag its tab out).
- In the meeting's share dialog, choose **Window** and pick the demo window, not a single tab.
- Everything in that window is visible while you share, so keep only the demo tabs in it.

> **Warning:** while listening is on, anyone in the meeting who types `run <name>` in the chat can start that saved playbook. In Teams, this covers any chat or channel shown in the listening tab, even after the meeting ends. Turn listening off when you don't need it.

### Let Mia run it in her own browser

This mode is Google Meet only: MeetStream's built-in screen tool supports only Google Meet.

1. Under **Run from a meeting**, step 1, choose **MIA's browser**. Step 4 then reads **Ask Mia**.
2. If you set the agent up for your browser before, click **Set up agent for MIA's browser** and confirm.
3. In the Google Meet call, ask Mia to show the playbook. [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)

## What it records and what it saves blank

- **Records:** clicks, typing, page navigation, scrolling and a few keys (Enter, Tab, Escape and shortcuts), in the starting tab and in tabs opened from its links.
- **Menus opened by hover:** a playbook cannot hover. A click on a link that can only be found by its position (for example inside a dropdown menu) is saved as **Open page** with that link's address.
- **Saves blank:** passwords, one-time codes, PINs and card codes, when the recorder recognises the field from its type, name, label or autocomplete hint. Other fields keep typed values, so review a recording for secrets before saving.
- **Sign-in password:** held in Chrome's memory for at most 10 minutes for the Logins tab and, if opted in, the local vault. It never enters the recording.
- **Works only inside web pages** (HTTP and HTTPS), not on the desktop or in other apps.

## How it works

```mermaid
flowchart LR
  subgraph EXT["Chrome extension (Manifest V3)"]
    CS["Content script<br/>captures clicks, typing,<br/>scrolls and keys"]
    BG["Service worker<br/>tracks tabs, records steps,<br/>replays playbooks"]
    SP["Side panel<br/>review, preview,<br/>save and run"]
  end
  CORE["src/core<br/>convert and validate<br/>(shared code)"]
  CLI["Node.js CLI<br/>convert, check,<br/>save, restore"]
  API[("MeetStream API<br/>agents and bots")]
  MIA["MIA in Google Meet"]
  LOCAL[("My Browser<br/>multi-tab playbooks")]

  CS -- "recorded steps" --> BG
  BG <--> SP
  SP --> CORE
  CLI --> CORE
  SP -- "GET, POST, PUT /api/v1/mia" --> API
  CLI -- "save, restore" --> API
  SP -- "multi-tab saves" --> LOCAL
  API -- "agent with playbooks" --> MIA
  MIA -- "run command in Meet chat" --> BG
```

| Layer | Built with |
| --- | --- |
| Extension | Chrome Manifest V3: side panel, service worker, content scripts, `scripting`, `webNavigation` |
| UI | Plain HTML, CSS and JavaScript modules. No framework or bundler. Geist font |
| Shared logic | `src/core/`: recording-to-playbook conversion and validation, copied into the extension by `extension/build.mjs` |
| CLI | Node.js 20+, with Puppeteer for headed or headless replay checks |
| Tests | `node:test`, with Puppeteer driving a real Chrome against local pages and mocked API responses |
| Platform | MeetStream MIA API (agents, playbooks, bots) and Google Meet |
| CI | GitHub Actions |

The extension records one tab, plus any tabs opened from links in it, converts the steps with the same code as the CLI (`src/core/`), and saves the playbook through the MeetStream API. Multi-tab playbooks are saved locally under **My Browser**, because MeetStream playbooks run in one tab:

- **Test key**, the agent lists and save checks read agents. [`GET /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#get-apiv1mia)
- **Save as NEW agent** creates an agent. [`POST /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#post-apiv1mia)
- **Add to existing agent**, **Restore last backup** and agent setup update an agent. [`PUT /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#put-apiv1mia)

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
- **Orange highlight:** on by default. The **Options** > **Appearance** > **Orange highlight** switch controls both the orange ring around the focused control in the extension and the orange box on each web page target during a run.
- **CLI:** set `MEETSTREAM_API_KEY` in `.env` (copy [.env.example](.env.example)) or in the shell before `save` or `restore`.
- **CLI sign-ins:** create a login on the agent's Logins tab and pass its name with `--login example-login`. For `check`, set `PLAYBOOK_LOGIN_EXAMPLE_LOGIN_USERNAME` and `PLAYBOOK_LOGIN_EXAMPLE_LOGIN_PASSWORD`.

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
- Microsoft Teams and Zoom are untested.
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
| A second tab was not recorded | Only tabs opened from a link in a recorded tab join the recording. Open it with Ctrl-click or middle-click instead of Ctrl+T. |
| A site ignores clicks during a run | Some sites ignore clicks that a script makes. Edit or delete that step, or run it in **MIA's browser**. |
| The playbook name is rejected | Use 1–40 lowercase letters, digits, `-` or `_`, starting with a letter or digit, for example `billing-demo`. |
| "Filled in, but the save could not be confirmed" | Open the agent's Logins tab. If the login does not show a saved password, click **Save password**. |
| Run is refused in a meeting tab | Switch to the tab you want to show. The extension never runs inside a Google Meet, Zoom, or Teams meeting tab. |
| Something broke after you updated the code | Run `node extension/build.mjs`, click the reload icon on the extension in `chrome://extensions`, and reload your open tabs. |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). The bundled Geist font uses the SIL Open Font License 1.1 ([license](extension/fonts/LICENSE)).

## About MeetStream

MeetStream provides APIs for building meeting bots and AI meeting agents. [MeetStream API documentation](https://docs.meetstream.ai/)
