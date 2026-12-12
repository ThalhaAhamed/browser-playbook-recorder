# Changelog

## Unreleased

- The README is a step-by-step setup and usage guide with a troubleshooting table. Bug reports and feature requests use GitHub issue forms.
- The side panel shows walkthrough progress, clearer status messages, and hints for disabled Run and Save actions. Save fields appear once a recording exists.
- My browser runs can pause between steps, highlight click and typing targets, and type at a readable pace.
- Walkthrough highlights follow moving targets, and invalid CSS selectors are named in the failure status.

- The panel, Options page, and dialog use a dark theme regardless of system preference. The extension bundles the Geist font.
- Run a saved playbook in the active browser tab, with progress, Stop, and a prompt for manual sign-in.
- Listen for walkthrough commands in Google Meet chat and run saved playbooks in a chosen demo tab.
- Browser replay allows up to 15 seconds for click and type targets and for wait steps without a custom timeout.
- Browser Playbook Recorder records a walkthrough, converts it to a MIA playbook, and saves it as a new agent or appends it to an existing one, with backup and restore.
- Login steps with save-once passwords and a dashboard prefill helper.
- CLI converter: `convert`, `check`, `save` and `restore` for Chrome DevTools Recorder exports.
- The recorder handles repeated button text, late-loading content and client-side routing, and warns when an agent's model may not be able to see images.
- Replay handles form submissions, redirect chains and focus-only text field clicks, and Logins prefill fills only the selected card's username and password.
- Offline tests.
