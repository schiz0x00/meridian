# Meridian — Architecture

## 1. Product shape

Meridian is a single-window Electron desktop console for servers reachable over SSH
(metrics need Linux; terminal, files and tunnels work with any SSH server). It does not install an agent. The main process owns every privileged
operation (SSH, SFTP, Docker exec, tunnels, crypto, filesystem); the renderer is a
sandboxed React UI that talks to it through a narrow, validated IPC API.

```
┌──────────────────────────── Electron main ────────────────────────────┐
│ store (config.json)  secrets (secrets.enc, AES-256-GCM)  logs         │
│ ConnectionManager (ssh2) ─ host keys, jump host, SOCKS5, failover     │
│ MetricsService ─ collector/parser/history/scheduler/alerts            │
│ SftpService  ContainerService  TerminalService  ScriptsService            │
│ TunnelService  Discovery  Wol  KeyService  Assistant  Backup          │
│ IPC handlers (zod-validated) ────────────────┐                        │
└──────────────────────────────────────────────┼────────────────────────┘
                                               │ contextBridge (preload)
┌──────────────────────────────────────────────┼────────────────────────┐
│ renderer (sandboxed, no Node)                 ▼                        │
│ React 19 + zustand + xterm.js + CodeMirror 6 + custom SVG charts      │
└───────────────────────────────────────────────────────────────────────┘
```

## 2. Stack

- Electron 45, electron-vite 6, Vite 7, TypeScript 5.9 (strict)
- React 19, zustand 5, lucide-react
- ssh2 1.17 (SSH/SFTP/forwarding), socks 2.8 (SOCKS5 client)
- zod 4 (IPC/store validation)
- @xterm/xterm 6 + fit/search/web-links addons
- CodeMirror 6 (editor), react-markdown + remark-gfm (assistant)
- Vitest 5 (unit/integration), Playwright 1.65 (Electron E2E)
- electron-builder (unpacked build only; no installer targets configured yet)

No runtime network calls except user-configured AI provider and the servers the user
adds. No telemetry.

## 3. Directory layout

```
src/
  shared/               # used by both processes
    types.ts            # domain types
    schemas.ts          # zod schemas + validation helpers
    ipc.ts              # channel names, request/response/event types
    format.ts           # bytes, rates, duration, percent, relative time
    metrics.ts          # MetricSample, health calculation, thresholds
    terminal-themes.ts  # built-in xterm themes
    quick-keys.ts       # default quick keys + escape sequences
    skills.ts           # assistant skills: names, expansion
    window-chrome.ts    # which native window buttons each platform uses
    constants.ts
  main/
    index.ts            # app lifecycle, single-instance lock
    window.ts           # BrowserWindow creation, native chrome, bounds
    window-state.ts     # pure bounds clamping
    security.ts         # CSP, navigation guards, permission handler
    logger.ts           # file logger with redaction
    notifications.ts    # which desktop notifications to show
    paths.ts            # userData paths, test overrides
    ipc/                # one file per channel namespace
      index.ts          # registerHandler(): sender check, lock gate, validation, envelope
    store/
      store.ts          # versioned JSON store, debounced atomic writes
      atomic.ts         # tmp + rename writes
      crypto.ts         # AES-256-GCM, scrypt
      secrets.ts        # master key, OS keychain or passphrase
      defaults.ts
    ssh/
      connection-manager.ts   # pooled, reference-counted connections
      connection.ts           # direct / jump host / SOCKS5 / failover
      host-keys.ts            # known hosts, mismatch blocking
      keys.ts                 # generate / import / parse / fingerprint
      errors.ts               # normalised error categories
    services/           # inventory (servers, groups), keys, proxy profiles
    metrics/            # collector script, parser, history, scheduler, process signals
    alerts/             # rule evaluation and the engine
    terminal/           # shell sessions, output coalescing, flow control, presets
    sftp/               # browsing, file operations, transfers
    containers/         # Docker / Podman command building and parsing
    scripts/            # snippet library and batch runner
    tunnels/            # local, remote and SOCKS forwards
    discovery/  wol/    # LAN discovery, Wake-on-LAN
    assistant/          # providers (Anthropic and OpenAI formats), tools, turns
    lock/               # app lock, passcode, what is allowed while locked
    audit/              # audit log and per-action descriptors
    backup/             # encrypted backup and restore
    shell/              # tray and application menu
  preload/
    index.ts            # contextBridge only; no fs/os/child_process
  renderer/
    index.html
    src/
      main.tsx  App.tsx
      api/client.ts     # typed wrapper over window.meridian
      state/            # zustand stores, one per area, plus the event wiring
      pages/            # one component per route
      components/       # shell, ui primitives and per-area components
      lib/              # pure helpers: charts, router, shortcuts, fuzzy search, …
      styles/           # tokens.css, base.css, components.css and per-area sheets
tests/
  unit/  integration/  e2e/
scripts/test-sshd.sh    # throwaway SSH server for the integration tests
docs/
```

## 4. IPC contract

Every request returns an envelope. Preload unwraps it and throws an `Error` whose
message is `CODE: message`; the renderer's API client turns that into a typed
`MeridianApiError` with `code` and `message`.

```ts
type IpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; details?: unknown } };
```

Rules:

- `ipcMain.handle` only through `registerHandler(channel, schema, fn)`.
- Validate `event.senderFrame.url` starts with the app origin (`file://` in prod,
  dev server URL in dev).
- Validate payload with zod. Never trust renderer input.
- Never return secret material. Server snapshots expose `keyId` and the booleans
  `hasPassword`, `hasKey` and `hasKeyPassphrase` only. Key snapshots expose public key + fingerprint.
- Preload exposes a frozen object with explicit methods; no generic `invoke(channel)`.
- Events are a discriminated union sent on `meridian:event`; preload filters and
  subscribes. Payloads never contain secrets.
- Terminal output travels as bytes on its own channel, `meridian:terminal-data`; other
  streams are small JSON events.

Channel namespaces: `app:`, `servers:`, `groups:`, `keys:`, `hostKeys:`, `proxies:`,
`metrics:`, `alerts:`, `terminal:`, `sftp:`, `containers:`, `scripts:`, `tunnels:`,
`wol:`, `discovery:`, `assistant:`, `settings:`, `lock:`, `audit:`, `backup:`, `logs:`,
`shell:`, and `test:` (test mode only).

## 5. Domain model (see `src/shared/types.ts` for the authoritative shape)

```ts
ServerProfile {
  id, name, host, port, username,
  authType: 'password'|'key', keyId?, passwordRef?, keyPassphraseRef?,
  groupIds[], tags[], notes,
  terminalType: 'ssh'|'mosh',       // only ssh is implemented
  terminalSessionMode?, terminalSessionName?,   // tmux / zellij preset
  jumpServerId?, proxyId?, failover?: {host,port,jumpServerId?},
  startupScript?, sftpDefaultDir,
  metricsEnabled, containersEnabled, containerRuntime: 'docker'|'podman',
  agentForwarding, keepaliveSeconds,
  wolMac?, wolBroadcast?, defaultInterface?, hiddenDisks[], customMetrics?,
  createdAt, updatedAt
}
```

Runtime state (`ServerRuntimeSnapshot`) is separate and never persisted: `status`,
`lastError`, `latencyMs`, the last sample and its history. Alert events are the
exception: up to 500 are kept in the store.

MetricSample (unified, byte units): hostname, os, kernel, arch, uptimeSeconds,
cpu{usagePercent, coreCount, model, temperatureC?, breakdown, cores[]},
load{one,five,fifteen}, memory{total,used,free,available,buffers,cached,swapTotal,swapUsed},
disks[], network{defaultInterface, interfaces[]}, protocols{tcp,udp,ip,icmp}, gpus[],
processes[], timestamp.

Health: `nominal | strained | critical | offline | connecting | error`, score 0–100,
computed from CPU, memory, disk and load in `shared/metrics.ts`.

## 6. Secrets

- `secrets.enc` = `{version, updatedAt, payload}` where the payload is
  AES-256-GCM({v, nonce, tag, ciphertext}) over a JSON map of `secretRef -> string`;
  refs are opaque (`sec_<uuid>`).
- Master key: 32 random bytes. Preferred: encrypted with Electron `safeStorage` and
  stored as `master.key`. If the OS backend is unavailable/`basic_text`, the store
  starts locked and the app shows a passphrase screen before anything else (create on
  first run, unlock afterwards; wrong attempts are rate-limited). The passphrase is
  stretched with scrypt (N=2^15,r=8,p=1) and wraps a random master key in the key-meta
  file, so changing it is one atomic file replace. While the store is locked every
  channel except its own status/unlock, a redacted bootstrap, window controls and quit
  is refused.
  Test mode (`MERIDIAN_TEST_MODE=1`) uses `MERIDIAN_TEST_MASTER_KEY` (base64, 32 bytes)
  and never writes key material.
- File mode 0600, directory 0700. Atomic writes (tmp + rename).
- Logs redact values for keys matching `/pass(word)?|secret|token|api.?key|private/i`.
- Renderer never receives secrets. Editing a saved credential shows a masked placeholder;
  leaving it untouched keeps the old value.
- Export excludes secrets by default; encrypted backup with a user passphrase includes
  them (scrypt + AES-GCM) and is clearly labelled.

## 7. SSH connection lifecycle

`ConnectionManager` keeps a small pool of `SshConnection`s per server id (up to 4, about
8 sessions each), reference-counted by consumers (metrics, sftp, containers, terminal,
scripts, tunnels). A connection:

1. Resolves transport: direct, jump host (connect bastion → `forwardOut` to target →
   `client.connect({sock})`), SOCKS5 (`SocksClient` → `client.connect({sock})`), or
   failover (retry alternate host/port).
2. Verifies host key: known → compare; unknown → throw `HOST_KEY_UNKNOWN` with
   fingerprint; mismatch → throw `HOST_KEY_MISMATCH` and never connect. UI accepts/
   replaces via explicit action.
3. Authenticates: password or private key (+passphrase). A keyboard-interactive prompt
   that asks for the password is answered from the saved one; any other prompt (a
   one-time code, say) is sanitised and shown to the user in a dialog, one per server
   at a time, with a 2-minute limit during which the connect timeout is paused. Only
   connections started by a direct user action may prompt; background work fails with
   a "needs sign-in" state instead.
4. Sets the keepalive interval and the connect timeout. Server status reaches the UI
   through metrics updates.
5. On close, rejects pending ops, notifies consumers; reconnect lazily on next request.

Terminal sessions and long-running streams hold a reference so the connection is not
closed underneath them. Idle connections close after 5 minutes with no refs.

## 8. Metrics

- Built-in collector is one POSIX shell script with section markers and `LC_ALL=C`,
  bounded by a 20 s exec timeout on the client side. Reads `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`,
  `/proc/uptime`, `/proc/net/dev`, `/proc/net/snmp`, `/proc/net/netstat`,
  `/proc/diskstats`, `/proc/mounts`, `df -kP`, `ps`, `/sys/class/thermal` and optional
  `nvidia-smi`.
- CPU/disk/network rates are deltas against the previous snapshot kept in main memory.
  First sample uses a second `/proc/stat` read 200 ms later for CPU.
- Custom metrics: up to eight per server, each a user-defined one-line command with a
  label, unit and optional thresholds. They run as extra sections of the same collector
  script, each bounded by a 2 s `timeout`; the output must be a number. The thresholds
  only colour the tile and never raise alerts.
- Scheduler: per-server interval from settings (default 5 s), jittered, max 4 concurrent
  collections, paused when app hidden if user chooses. Offline after 90 s without sample.
- History: in-memory ring (default 720 compact points), not persisted across restarts.
  Never store full process lists in history.
- Alerts engine evaluates rules after each sample; dedupes with cooldown; emits events
  and native notifications; persists active/resolved history. A custom metric rule
  matches the configured label (the first one, if a server repeats it). While the server
  is not online or the metric has no number the value is unknown, and the alert stays as
  it is. Once the server no longer defines that label, because it was removed or
  renamed, the alert resolves at the next evaluation.

## 9. Terminal

`TerminalService.open()` gets a shared connection, opens `shell({term:'xterm-256color',
cols,rows})`, attaches the optional tmux or zellij session, runs the startup script, and
streams raw bytes. Resize uses `setWindow`. Close ends the channel only. Main keeps a
256 KiB replay buffer per session so a pane can re-attach after the app is unlocked.
OSC 9 and OSC 777 notification sequences are handled in the renderer. Scrollback, themes
and fonts live in the renderer; no PTY is spawned locally. Split panes are a renderer layout concern: each
pane owns one session id.

## 10. SFTP / Docker / scripts / tunnels

- SFTP paths are remote strings; operations use ssh2 SFTP and do not go through a
  shell, with one exception, saving with sudo (below). Recursive delete traverses with
  SFTP. Editor refuses files > 2 MB or binary. Transfers are pipelined SFTP reads and
  writes in 32 KiB chunks with progress and cancellation.
- Save with sudo (`sftp:writeTextSudo`) stages the content over SFTP in a new 0600 file
  in the login user's home, then runs a constant `sh` script under sudo that copies it
  over the existing target. Paths are only ever shell-quoted positional arguments, and
  paths with a backslash or control character are refused. `sudo -n` is tried first;
  only if it asks for a password is one requested through the sign-in prompt and written
  once to stdin of `sudo -k -S`. It is never stored or logged. The modification time is
  checked before each attempt, and the staged file is removed afterwards. The copy is
  not atomic, and if the connection is lost the staged file can stay behind.
- Docker commands are whitelisted, ids/names validated against a strict regex, all
  arguments shell-quoted. Logs stream via a channel; inspect JSON parsed and capped.
  Create and template deploy build one command from individually shell-quoted parts.
- Scripts are intentionally arbitrary shell, but run only after explicit Run; live output
  is capped at 1 MiB per server and stored output at 64 KiB. Concurrency defaults to 4
  (1 to 16); cancellation kills the remote process group and marks the run cancelled.
- Tunnels bind 127.0.0.1 by default. Binding 0.0.0.0 shows a warning, and for SOCKS
  tunnels requires ticking a confirmation; the main process itself accepts either.
  Local forward pipes sockets to `forwardOut`; bytes/connections tracked; clean shutdown
  on app quit.

## 11. Security checklist (enforced in code review)

- `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`,
  `webviewTag: false`, `allowRunningInsecureContent: false`.
- Preload uses only `contextBridge`, `ipcRenderer` and `webUtils` (for dropped files);
  no `fs`, `child_process`, `os`, `require`.
- Strict CSP in production; no `unsafe-eval`; `unsafe-inline` only for styles.
- Block `will-navigate`, deny `window.open`; external links via `shell.openExternal`
  after protocol allowlist (https/http only).
- Deny all permission requests (camera/mic/geolocation/notifications from renderer).
- No remote module; no `<webview>`; no loading remote HTML.
- Validate every IPC payload; cap sizes (file reads, script output, AI context).
- Dangerous actions (delete server, remove container, recursive delete, kill, running a
  script on several servers) ask for confirmation in the interface.
- Monitoring stops retrying a server after an authentication or host-key failure until
  the profile changes or the user refreshes; other failures back off exponentially up
  to 5 minutes. The app-lock passcode locks out after 5 wrong attempts, doubling from
  30 s to 15 min. Interactive connects (terminal, files, scripts) are not rate-limited.
- Never log credentials, key material, API keys, or full command output that may contain
  secrets. Redact.
- Keep the renderer bundle free of secrets and Node built-ins.

## 12. Window / lifecycle

- Custom title bar with the platform's own window buttons: the real traffic lights on
  macOS, a caption-button overlay on Windows, the desktop's window frame on Linux (see
  `shared/window-chrome.ts`). Min 960×640; default 1440×900; bounds persisted; restore
  clamped to visible displays.
- Single-instance lock; second launch focuses window.
- Optional tray icon (off by default): fleet status, a few server rows, Open Meridian,
  Pause/Resume monitoring, Lock now, Quit.
- `before-quit`: flush the store and logs, then close tunnels and SSH connections on a
  best-effort basis.
- Deep links optional; not required.

## 13. Testing strategy

- Unit (Vitest, node and jsdom): parsers, health, alerts, crypto, store, format,
  validation, key fingerprint/randomart, container command builder, tunnel validation,
  AI request builders, lock gating, renderer stores and helpers.
- Integration (Vitest, node): local sshd on 127.0.0.1:2222 (`scripts/test-sshd.sh`):
  connect/auth/host-key, exec, SFTP list/read/write, metrics collector parse, Docker
  service against real daemon, terminal shell exec via service, tunnel forwarding.
- E2E (Playwright Electron): full UI journey with a fresh userData dir and test master
  key. Covers onboarding, key import, server add, host-key accept, dashboard metrics,
  terminal command, SFTP CRUD, container action, script run, process kill, tunnel,
  alert, theme/responsive, restart persistence, security boundary.
- Visual: screenshots at 1440×900 (dark/light), 1100×760, 800×900 inspected manually.
- Commands: `npm run typecheck`, `npm run lint`, `npm run format:check`,
  `npm run test:unit`, `npm run test:integration`, `npm run build`,
  `npm run test:e2e`.

## 14. Coding conventions

- TypeScript strict; no `any` in shared/main public APIs; `unknown` + zod at boundaries.
- Small modules; one responsibility; no god service. Pure parsing/formatting separated
  from IO so it is testable.
- Errors: typed `MeridianError` codes (`AUTH_FAILED`, `HOST_KEY_UNKNOWN`,
  `HOST_KEY_MISMATCH`, `TIMEOUT`, `NETWORK`, `SFTP_NOT_FOUND`, `PERMISSION_DENIED`,
  `DOCKER_UNAVAILABLE`, `VALIDATION`, `CANCELLED`, `INTERNAL`, `FORBIDDEN`, `NOT_FOUND`,
  `CONFLICT`, `LOCKED`, `DECRYPT_FAILED`, `UNSUPPORTED`, `QUOTA`, `RATE_LIMITED`). User-facing messages are
  actionable; details go to logs.
- All async resources closed in `finally`; no unhandled rejections; `process.on`
  handlers log and keep the app alive.
- Renderer: functional components, hooks, zustand selectors; no business logic that
  belongs in main. Every async action has loading/error/empty states.
- Accessibility: semantic buttons, labels, focus-visible, keyboard operability,
  `aria-live` for toasts, reduced-motion support.
- No TODO/stub shipped as complete. Deferred features are disabled with a clear reason.
