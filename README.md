# Browser Playbook Recorder for MeetStream MIA

Browser Playbook Recorder is an open-source browser extension that records a walkthrough in your browser once and turns it into a playbook for MIA, the MeetStream AI meeting agent. MIA replays those steps on a shared screen during a Google Meet call. [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)

[![CI](https://github.com/ThalhaAhamed/browser-playbook-recorder/actions/workflows/ci.yml/badge.svg)](https://github.com/ThalhaAhamed/browser-playbook-recorder/actions/workflows/ci.yml) ![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933) [![MIT license](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![MeetStream](https://img.shields.io/badge/MeetStream-API-5755d9)](https://meetstream.ai)

## Quick start

Use Node.js 20 or newer and run these commands from the repository root.

### Browser extension (main path)

1. Install dependencies: `npm ci` (`npm.cmd ci` in PowerShell).
2. Build the extension: `node extension/build.mjs`.
3. Open `chrome://extensions` (or `edge://extensions`), turn on **Developer mode**, choose **Load unpacked**, and select the `extension` folder.
4. Open the side panel, choose **Options**, and save your MeetStream API key.
5. Open a public site, choose **Record**, do a short flow, and choose **Stop**.
6. Review the steps, playbook name, and drafted description.
7. Choose a template agent and **Save as NEW agent**. [MeetStream agent creation API](https://docs.meetstream.ai/guides/mia/mia-api-guide#post-apiv1mia)
8. If prompted, choose **Save password to agent** and confirm with **Save**. The extension saves it on the agent's Logins tab and reports the result.
9. In a Google Meet call with that agent, say "Mia, show <playbook>".

See [extension/README.md](extension/README.md) for details.

### CLI converter

#### macOS or Linux

```sh
npm ci
cp -n .env.example .env
node src/cli.js convert examples/recorder.json --name demo --description "demo flow"
node src/cli.js check playbook.json
```

#### Windows PowerShell

```powershell
npm.cmd ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
node src/cli.js convert examples/recorder.json --name demo --description "demo flow"
node src/cli.js check playbook.json
```

If Chrome is missing after installation, run `npx puppeteer browsers install chrome` on macOS or Linux, or `npx.cmd puppeteer browsers install chrome` in PowerShell, before running `check`.

## Installation

`npm ci` installs Puppeteer and its compatible Chrome. To use an installed Chrome instead, set `PUPPETEER_SKIP_DOWNLOAD=true` during installation and set `PUPPETEER_EXECUTABLE_PATH` to the Chrome executable for replay. [Puppeteer configuration](https://pptr.dev/guides/configuration)

## Why Browser Playbook Recorder?

| By hand | With Browser Playbook Recorder |
| --- | --- |
| Type each step. | Capture steps while you do the workflow. |
| Write a playbook description. | Review and edit a drafted description. |
| Set up a MIA agent. | Save to a new agent by default using a template. |

## How it works

The extension records clicks, field changes, navigation, scrolling, and supported keys in one tab, converts them with the same code as the CLI (`src/core/`), and saves the playbook through the MeetStream API. See [extension/README.md](extension/README.md).

- The extension lists agent configurations and reads them back to verify saves. [MeetStream GET documentation](https://docs.meetstream.ai/guides/mia/mia-api-guide#get-apiv1mia)
- Saving as a new agent creates a configuration. [MeetStream POST documentation](https://docs.meetstream.ai/guides/mia/mia-api-guide#post-apiv1mia)
- Appending to an agent or restoring a backup updates its configuration. [MeetStream PUT documentation](https://docs.meetstream.ai/guides/mia/mia-api-guide#put-apiv1mia)

### Run a saved playbook

Open the browser tab where you want to run the playbook. In the side panel, open **Run a playbook**, choose an agent and one of its saved playbooks, leave **Where to run** set to **My browser**, and select **Run**. The extension uses your current tab and its existing sign-in session. If it pauses at a sign-in page, sign in on the page and select **Continue**.

**Slow down for presenting** is on by default in **My browser**. It highlights click and typing targets, types one character at a time, and pauses for 1.5 seconds between steps by default. Set the pause from 0 to 5 seconds in half-second increments, or turn pacing off for immediate replay. The setting applies to runs you start from the panel and from Meet chat.

Local replay works on HTTP and HTTPS pages. Desktop apps are outside its scope. Some sites ignore synthetic input, which can prevent a step from working. To present a local run in a meeting, share the tab yourself.

To start a local walkthrough from chat, keep exactly one Google Meet meeting tab open in the same browser as the extension. Select the agent, choose **Set up agent for my browser**, and review and confirm the prompt and chat settings. Open the demo tab, choose **Listen for Mia in Google Meet**, then share that tab yourself and ask Mia for a walkthrough. The extension looks for an exact `run <playbook-name>` message. Choose **Stop listening** to disarm chat commands, or **Stop** to end a run.

On December 12, 2026, a typed request in a live Google Meet call in Chrome prompted Mia to post the command, and the extension ran the public Grafana walkthrough in the shared tab.

A Meet display name cannot prove who sent a command. Anyone in the meeting who sends a matching command can start a walkthrough while listening is on. The extension only runs saved playbooks from the chosen agent, in the demo tab selected when listening began.

For agent-side replay, choose **MIA's browser (in a meeting)**. If you previously set up the agent for local replay, choose **Set up agent for MIA's browser** and confirm the prompt change. In Google Meet, ask Mia to show the playbook. [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)

### CLI

1. Open the starting page in Chrome. Open DevTools and select **More tools → Recorder**.
2. Select **Create a new recording**, name it, and start recording. Perform the flow and stop the recording.
3. Select **Export → JSON file** and save it as `recording.json`. [Chrome Recorder documentation](https://developer.chrome.com/docs/devtools/recorder/reference/#export-a-user-flow)

| Command | Example |
| --- | --- |
| Convert a recording and write a per-step report | `node src/cli.js convert recording.json --name onboarding --description "Customer onboarding" --out onboarding.json` |
| Check a playbook in Chrome | `node src/cli.js check onboarding.json --headed` |
| Append a playbook to an agent using its config ID | `node src/cli.js save onboarding.json --agent YOUR_AGENT_CONFIG_ID` |
| Restore the full Agent section interactively | `node src/cli.js restore backups/YOUR_AGENT_CONFIG_ID-TIMESTAMP.json` |

`convert` defaults to `playbook.json` and writes `playbook.report.txt` beside it. Choose an unused output filename with `--out` when converting again. Review the report for dropped or approximate steps before saving.

`check` uses headless Chrome by default and returns a nonzero exit code if a step fails. Use `--headed` to watch the replay.

`save` backs up the full config in `backups/`, checks for concurrent changes, appends the playbook, and verifies all previous playbooks and the new one. A failed verification triggers a restore attempt and a nonzero exit. Both `save` and `restore` prompt by default. Use `--yes` to confirm in a noninteractive shell. Restoring replaces the full `Agent` section with the saved copy.

- `GET /api/v1/mia` reads the config before and after the save. [MeetStream GET documentation](https://docs.meetstream.ai/guides/mia/mia-api-guide#get-apiv1mia)
- `PUT /api/v1/mia` writes the complete `Agent` section for save and restore. [MeetStream PUT documentation](https://docs.meetstream.ai/guides/mia/mia-api-guide#put-apiv1mia)

## Configuration

Set `MEETSTREAM_API_KEY` in `.env` or in the shell before running `save` or `restore`.

### How passwords work

Create a named login on the agent’s **Logins** tab, then pass that name to `convert`, for example `--login example-login`. The converter replaces a recognized username field, secret field, and submit action with one login step. It stops when a secret field appears outside that sequence. Treat the original Recorder export as sensitive because it can contain the raw values.

For local `check`, set `PLAYBOOK_LOGIN_EXAMPLE_LOGIN_USERNAME` and `PLAYBOOK_LOGIN_EXAMPLE_LOGIN_PASSWORD` in `.env` or in the shell. Uppercase the login name and replace characters other than letters, digits, and underscores with underscores to form the variable names. The check skips the login step when either variable is missing.

### Limits

- While listening in Google Meet, live captions could render an exact `run <saved-name>` match and trigger that playbook.

- Playbook names must match `^[a-z0-9][a-z0-9_-]{0,39}$`. Each playbook has 1–50 steps, and each agent holds up to 20 playbooks.
- Recorder supports interactions that playbooks cannot express, including multiple tabs or frames, select changes, hover, double-click, and arbitrary wait expressions. The conversion report identifies unsupported interactions it detects. Scroll distances are approximate.
- MIA's cloud browser may not reach internal apps. A successful local replay only verifies local Chrome, and selectors may break when a page changes. [MeetStream screen tools limits](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)

## Running tests

Run `node extension/build.mjs`, then `npm test`. It runs the offline tests, including the extension's. It uses mocked API responses and a local HTTP fixture for Chrome replay. The browser tests look for Chrome in `PUPPETEER_EXECUTABLE_PATH`, then Puppeteer's download, then the normal install location. If Chrome is missing, they skip locally and fail in CI. A Chrome that is found but fails to launch fails the test.

## Project structure

- `extension/` contains the browser extension. `node extension/build.mjs` copies `src/core/` into it.
- `src/core/` contains the browser-compatible Recorder conversion, validation, and playbook merge and verification functions.
- `src/` contains the Node.js CLI, file I/O, Chrome replay, and MeetStream API client.
- `tests/` contains the offline tests and fixture recordings.
- `examples/` contains a sample Recorder export.

## Not tested yet

- Password saving on the MeetStream Logins tab after confirmation.
- Asking by voice in this mode.
- Microsoft Teams and Zoom.

## Frequently asked questions

### How are passwords handled?

The recorder replaces a recognized sign-in with a named login step. After you confirm, the extension saves the password on the agent's Logins tab. It keeps passwords only in Chrome's memory for at most 10 minutes and never writes them to disk. Playbook steps and public API requests carry no password. [How the extension handles passwords](extension/README.md#how-passwords-work)

### Which meeting platforms support replay?

MeetStream documents MIA's screen tools for Google Meet. With **My browser**, share the replay tab yourself. [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)

### Which AI model do I need?

Choose a MIA agent with a model that can see images. The extension warns if it does not recognize the selected model as image-capable. [MeetStream screen tools and supported models](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)

### How long can a playbook be?

The recorder accepts 1–50 steps per playbook and up to 20 playbooks per agent.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Report security problems as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)

The bundled Geist font is licensed under the SIL Open Font License 1.1. [Geist license](extension/fonts/LICENSE)

## About MeetStream

MeetStream provides APIs for building meeting bots and AI meeting agents. [MeetStream API documentation](https://docs.meetstream.ai/)
