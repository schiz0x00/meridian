<p align="center">
  <img src="docs/logo.svg" width="88" height="88" alt="Meridian logo">
</p>

<h1 align="center">Meridian</h1>

<p align="center">
  A desktop console for your SSH servers: live metrics, terminals, files, containers,
  scripts and alerts in one window.<br>
  Nothing to install on the servers. No account, no cloud, no telemetry.
</p>

<p align="center">
  <a href="https://github.com/schiz0x00/meridian/actions/workflows/ci.yml"><img src="https://github.com/schiz0x00/meridian/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

![Fleet overview with five servers, live CPU chart and active alerts](docs/screenshots/overview.png)

Meridian connects to your servers over plain SSH and reads what a shell account can
already see (`/proc`, `df`, `ps`, `docker`). There is no agent to deploy and nothing
leaves your machine except the connections you set up yourself.

> **Status: early release (0.1).** Meridian is built and tested on Linux. The macOS and
> Windows code paths are in place but have not been run on those systems yet, and there
> are no prebuilt downloads: you run it from source. See [Known gaps](#known-gaps).

## What it does

### Watch the whole fleet

Every server gets a card with CPU, memory, disk and network, a health state, and its
history. Open one for per-core CPU, load, memory and swap, disk I/O, per-interface
traffic, TCP counters, GPU (NVIDIA) and uptime, over ranges from five minutes up.

![Server detail with CPU, memory and disk gauges and the connection inspector](docs/screenshots/server.png)

### Work in real terminals

Real SSH shells in tabs and split panes, with search, themes, a quick-key bar,
broadcast input across panes, and optional tmux or zellij sessions that survive a
disconnect.

![Two terminal panes side by side on the same server](docs/screenshots/terminal.png)

### Browse and edit files

An SFTP browser with upload by drag and drop, a transfer queue, previews, bookmarks,
copy between servers, and an editor with syntax highlighting that saves atomically.

![A Python script open in the built-in editor](docs/screenshots/files-editor.png)

### Manage containers

Docker and Podman over the same SSH connection: start, stop, logs, stats, inspect,
images, volumes, networks, Compose projects, and templates you can deploy to several
servers at once.

![Container list for a server with state, image, ports and resource use](docs/screenshots/containers.png)

### Get told when something is wrong

Alert rules on CPU, memory, disk, load, a server going offline or a container
stopping, with durations and cooldowns, a history, and optional desktop notifications.

![Active alerts and their history](docs/screenshots/alerts.png)

### And the rest

- **Processes**: a sortable, searchable table with a `top`-style summary and signals
  behind a confirmation.
- **Scripts**: a snippet library, and batch runs across many servers with live output
  per server, exit codes and history.
- **Networking**: local, remote and SOCKS port forwards, Wake-on-LAN, and discovery of
  SSH hosts on your LAN.
- **Connections**: password and key login (OpenSSH and PEM keys, with passphrases);
  jump hosts, SOCKS5 proxies and failover addresses; host keys checked and pinned, with
  a mismatch blocking the connection.
- **AI assistant** (optional): bring your own Anthropic-format or OpenAI-compatible
  endpoint, including local ones such as Ollama. It can read metrics and files and
  propose commands; every command waits for your approval, and a plan mode keeps it
  read-only. Reusable prompts are available as slash commands.
- **Everything by keyboard**: a command palette (`Ctrl+K` / `⌘K`), go-to shortcuts, and
  a shortcut list under `?`.
- **Light and dark themes**, following the system if you like.

<p>
  <img src="docs/screenshots/palette.png" width="49%" alt="Command palette searching for terminal actions">
  <img src="docs/screenshots/overview-light.png" width="49%" alt="Fleet overview in the light theme">
</p>

## Security

Meridian stores credentials for your servers, so this is the part to read.

- **Secrets are encrypted at rest** with AES-256-GCM. The master key is protected by
  the operating system's keychain.
- **The UI never sees a secret.** Passwords, private keys and API keys stay in the
  main process. The interface runs sandboxed with context isolation and no Node.js
  access, and talks to the main process through a small API where every call is
  validated.
- **Host keys are verified** on first connection and pinned. A changed key blocks the
  connection until you decide.
- **An app lock** with a passcode and auto-lock hides your servers and data and
  refuses requests from the interface while locked.
- **Destructive actions are confirmed** and written to an audit log.
- **Backups are encrypted** with a passphrase you choose. A plain configuration export
  leaves stored credentials out, but it does contain your scripts, container templates
  and assistant conversations as you wrote them.
- **No telemetry and no update pings.** The only network traffic is to the servers and
  proxies you add, the LAN scan and wake-up packets you trigger, and your AI provider
  if you configure one.

The full model is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). To report a
vulnerability, see [SECURITY.md](SECURITY.md).

## What a server needs

An SSH account. Metrics, processes and containers are read with standard tools, so
they need a Linux server with `/proc`; the terminal, file browser and port forwards
work with any SSH server. Root is not required: Meridian shows what the account you
log in with can see.

You can also track your own numbers: each server can have up to eight custom metrics,
each a one-line command whose output is a number, with a label, a unit and optional
warning and critical thresholds.

## Setup

You need [Node.js](https://nodejs.org) 22 or newer.

```sh
git clone https://github.com/schiz0x00/meridian.git
cd meridian
npm ci
npm run build
npm start
```

Recent npm versions hold back dependency install scripts until they are approved, which
leaves Electron without its binary (`node_modules/electron/dist` is missing and the app
cannot start). Approve the script as npm suggests, or run the step once:

```sh
node node_modules/electron/install.js
```

For development with live reload, use `npm run dev`.

## Development

| Command                    | What it does                                             |
| -------------------------- | -------------------------------------------------------- |
| `npm run dev`              | Run the app with live reload                             |
| `npm run build`            | Build main, preload and renderer into `out/`             |
| `npm start`                | Launch the built app                                     |
| `npm run typecheck`        | TypeScript, strict, for both processes                   |
| `npm run lint`             | ESLint                                                   |
| `npm run format`           | Prettier (`format:check` to verify only)                 |
| `npm run test:unit`        | Unit tests (Vitest)                                      |
| `npm run test:integration` | Tests against a real local SSH server                    |
| `npm run test:e2e`         | Build, then drive the real app with Playwright           |
| `npm run package`          | Unpacked build with electron-builder (not yet a release) |

The integration tests need the throwaway SSH server that ships with the repository. It
listens on `127.0.0.1:2222`, needs no root, and accepts only a key it generates:

```sh
scripts/test-sshd.sh start
npm run test:integration
scripts/test-sshd.sh stop
```

The end-to-end tests run under `xvfb-run` and include an audit of every page at three
window sizes in both themes for contrast, focus, labels, overflow and clipped text.

Built with Electron, React, TypeScript, [ssh2](https://github.com/mscdex/ssh2),
[xterm.js](https://xtermjs.org) and [CodeMirror](https://codemirror.net).
[CONTRIBUTING.md](CONTRIBUTING.md) has the ground rules, and
[docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md) describes the interface.

## Known gaps

- **macOS and Windows are untested.** The window chrome, keychain storage and
  shortcuts have platform-specific code that has only been exercised on Linux.
- **No installers yet.** There is no signed build, auto-update or package for any
  platform.
- **A desktop keychain is required.** On a Linux session without one (no GNOME Keyring
  or KWallet), Meridian cannot store credentials; the passphrase fallback is not wired
  into the interface yet.
- **No one-time codes.** Keyboard-interactive prompts are answered with the saved
  password, so servers that ask for a second factor cannot be used with password login.
- PKCS#8 keys and PuTTY `.ppk` files newer than version 2 are not accepted; convert
  them to OpenSSH format first.
- Agent forwarding uses the agent in `SSH_AUTH_SOCK` and is untested on Windows.
- The tray icon and native notification popups are covered by tests of their logic
  but have not been checked across desktop environments.
- The GPU process table has not been run against a real NVIDIA host.
- After unlocking the app, terminal sessions are still running but their tab and
  split layout is not restored.
- Mosh is not supported, and the assistant does not render Mermaid diagrams.

## License

[MIT](LICENSE)
