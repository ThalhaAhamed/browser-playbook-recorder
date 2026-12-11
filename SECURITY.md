# Security

## Reporting a vulnerability

Please report it privately with GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue for a security problem.

## How the extension handles secrets

- The MeetStream API key is stored only in Chrome's local extension storage and is masked in the options page.
- The public MIA API accepts only login metadata, never usernames or passwords. Passwords are saved once in the MeetStream dashboard.
- While recording, the sign-in username and password are read only for the dashboard prefill. They go to the background worker and are kept in memory-only session storage, never in the recording, local storage, logs, or API requests.
- They are deleted when you press **Stop** and no complete username and password pair was captured, when the prefill runs, on **Discard recording**, when a new recording starts, when the playbook is saved without a login step, or 10 minutes after capture.
- The extension never clicks **Save password** for you.

The original Chrome Recorder export used with the CLI can contain raw values. Treat it as sensitive.

Never commit `.env` or real keys.
