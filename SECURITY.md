# Security

## Reporting a vulnerability

Please report it privately with GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue for a security problem.

## How the extension handles secrets

- The MeetStream API key is stored only in Chrome's local extension storage and is masked in the options page.
- The public MIA API accepts only login metadata, never usernames or passwords. Passwords are saved once in the MeetStream dashboard.
- While recording, the sign-in username and password are also copied for the dashboard prefill. That copy goes to the background worker and is kept in memory-only session storage. The password never enters the recording, local storage, logs, or API requests. A normal username field is recorded as an ordinary typing step.
- Passwords, one-time codes, PINs and card codes are saved blank only when the recorder recognises the field. Other fields keep typed values, so review a recording for secrets before saving.
- The prefill copy is deleted when you press **Stop** and no complete username and password pair was captured, when the prefill runs, on **Discard recording**, when a new recording starts, when the playbook is saved without a login step, or 10 minutes after capture.
- The extension clicks **Save password** only after you confirm, and only when exactly one Save button is bound to the filled fields.

The original Chrome Recorder export used with the CLI can contain raw values. Treat it as sensitive.

Never commit `.env` or real keys.
