# Contributing

Thanks for looking. Bug reports, fixes and focused features are all welcome.

## Getting set up

You need Node.js 22 or newer and, for the integration and end-to-end tests, an
OpenSSH server binary (`sshd`) and `xvfb-run` on Linux.

```sh
npm ci
npm run dev
```

If Electron does not start after `npm ci`, see the note under Run from source in the
[README](README.md#run-from-source).

## Before you open a pull request

Run the checks that CI runs:

```sh
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
npm run build
```

If you touched SSH, SFTP, containers, scripts or anything else that talks to a server,
also run the integration tests. They use a throwaway SSH server on `127.0.0.1:2222`
that needs no root:

```sh
scripts/test-sshd.sh start
npm run test:integration
scripts/test-sshd.sh stop
```

If you touched the UI, run the end-to-end tests, which drive the built app and include
an accessibility and layout audit of every page:

```sh
npm run test:e2e
```

## Ground rules

- **The renderer never gets a secret.** Passwords, private keys, passphrases and API
  keys stay in the main process. New IPC must not return them.
- **Every IPC handler validates its input** with a zod schema and goes through
  `registerHandler`, which also checks the sender and the app lock.
- **No new runtime network calls.** The app talks to the servers the user adds and
  the AI provider the user configures, and nothing else. No telemetry.
- **Destructive actions ask first** and are written to the audit log.
- **Tests come with the change.** A bug fix should include a test that fails without it.
- Keep pull requests to one topic. Describe what you changed and how you checked it.

## Layout

`src/main` is the privileged process, `src/preload` the bridge, `src/renderer` the
React UI and `src/shared` the types and schemas both sides use. More detail is in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and
[docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md).

## Releasing

A release is cut by changing the version, nothing else:

1. Set the new `version` in `package.json` and move the entries under "Unreleased" in
   `CHANGELOG.md` to a heading for that version.
2. Merge to `main`.

The Release workflow sees a version with no `v<version>` tag, builds the installers on
Linux, macOS and Windows runners, tags the commit and publishes a GitHub release with
the installers, checksums and that changelog section as its notes. A version containing
a hyphen (`1.2.0-beta.1`) is published as a pre-release. To build the installers without
releasing, run the workflow by hand from the Actions tab and leave "publish" off; they
are attached to the run. What gets built is defined in `electron-builder.yml`.

## Reporting security problems

Not in a public issue, please. See [SECURITY.md](SECURITY.md).
