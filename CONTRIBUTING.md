# Contributing

## Setup

Use Node.js 22.12 or newer. From the repository root:

```sh
npm ci
node extension/build.mjs
```

On Windows PowerShell use `npm.cmd ci`.

## Test

```sh
npm test
```

Tests are offline. The browser tests look for Chrome in `PUPPETEER_EXECUTABLE_PATH`, then Puppeteer's download, then the normal install location. If Chrome is missing, they skip locally and fail in CI. A Chrome that is found but fails to launch fails the test.

## Branches

Use short kebab-case names that describe the change, such as `fix-login-prefill`. Dependency changes use `chore(deps):` or `fix(deps):` prefixes.

## Pull requests

- Give the PR a short, plain title that says what it does.
- Fill in the PR template: what changes, why, how it was tested, notes for reviewers.
- Run `npm test` and `node extension/build.mjs` first.
- Never record, log or commit passwords, API keys or `.env`.

See [AGENTS.md](AGENTS.md) for where things live.
