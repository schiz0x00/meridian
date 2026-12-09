# Meridian

Meridian is a secure, local-first server operations console for SSH fleets. A
single-window Electron desktop app: the main process owns all privileged work
(SSH, crypto, filesystem, persistence); a sandboxed React renderer talks to it
through a narrow, zod-validated IPC bridge. No agent is installed on remote
hosts; no telemetry.

This slice (T1a) scaffolds the Electron shell: hardened window + security,
secure preload bridge, encrypted `SecretStore`, atomic versioned `JsonStore`,
structured redacting logger, core IPC, a minimal branded renderer, unit tests
and a Playwright Electron smoke test. The full renderer UI is a follow-up slice.

## Stack

- Electron 45 + electron-vite 6 + Vite 7
- TypeScript 5.9 (strict, `noUncheckedIndexedAccess`, `noImplicitOverride`)
- React 19
- zod 4 (IPC + store validation)
- AES-256-GCM encrypted secrets; OS `safeStorage` keychain or scrypt passphrase;
  `MERIDIAN_TEST_MODE` for tests
- Vitest 5 (unit) + Playwright 1.65 (Electron E2E)
- Inter Variable + JetBrains Mono Variable (self-hosted)

## Setup

```sh
npm ci
```

Recent npm versions hold back dependency install scripts until they are approved, which
leaves Electron without its binary (`node_modules/electron/dist` is missing and the app
and E2E tests cannot start). Approve the script as npm suggests, or run the step once:

```sh
node node_modules/electron/install.js
```

## Scripts

| Script                 | What it does                                                      |
| ---------------------- | ----------------------------------------------------------------- |
| `npm run dev`          | electron-vite dev server + Electron                               |
| `npm run build`        | build main + preload + renderer to `out/`                         |
| `npm start`            | launch the built app (`electron .`)                               |
| `npm run typecheck`    | `tsc --noEmit` for node + web projects                            |
| `npm run lint`         | ESLint flat config                                                |
| `npm run format`       | Prettier `--write`                                                |
| `npm run format:check` | Prettier `--check`                                                |
| `npm run test:unit`    | Vitest unit tests (`tests/unit`)                                  |
| `npm run test:e2e`     | build + Playwright Electron smoke (`tests/e2e`, under `xvfb-run`) |
| `npm run package`      | electron-builder `--dir`                                          |

## Test mode env vars

| Variable                   | Purpose                                                          |
| -------------------------- | ---------------------------------------------------------------- |
| `MERIDIAN_TEST_MODE=1`     | Enable test mode: no passphrase prompt, no key material on disk. |
| `MERIDIAN_TEST_MASTER_KEY` | base64-encoded 32-byte master key (required in test mode).       |
| `MERIDIAN_USER_DATA`       | Override the Electron `userData` directory (e.g. a temp dir).    |

In test mode no OS keychain is consulted and no passphrase prompt is shown. If
the secret store still needs a passphrase it starts locked and
`app.bootstrap().secrets.locked` reports `true`.

## Local sshd fixture

`scripts/test-sshd.sh` starts a throwaway OpenSSH server on `127.0.0.1:2222`
for integration tests. No root required.

```sh
scripts/test-sshd.sh start    # prints host/port/user/identity details
scripts/test-sshd.sh status
scripts/test-sshd.sh stop
```

It reuses `/tmp/opencode/sshd` if a host key is present there; otherwise it
generates a host key, a client key and `authorized_keys` in a temp directory
(`MERIDIAN_SSHD_DIR` to pin it) and writes a minimal `sshd_config`
(public-key auth only, no PAM, internal-sftp).

## Security

- `contextIsolation`, `sandbox`, `nodeIntegration:false`, `webviewTag:false`,
  `allowRunningInsecureContent:false`, `spellcheck:false`.
- Strict Content-Security-Policy (response header in production + meta tag);
  no `unsafe-eval`; `unsafe-inline` only for styles.
- All permission requests denied; `window.open` denied; `will-navigate` blocked
  except the app's own origin; external links only `http(s)` via `shell.openExternal`.
- Every IPC handler validates the sender frame origin and zod-parses payloads;
  results use a `{ok,data}|{ok,error}` envelope. No generic `invoke` channel.
- Secrets are never returned to the renderer; logs redact credential-like values.
