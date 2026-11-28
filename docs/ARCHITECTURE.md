# Meridian — Architecture

## 1. Product shape

Meridian is a single-window Electron desktop console for Linux/BSD/macOS servers
reachable over SSH. It does not install an agent. The main process owns every privileged
operation (SSH, SFTP, Docker exec, tunnels, crypto, filesystem); the renderer is a
sandboxed React UI that talks to it through a narrow, validated IPC API.

```
┌──────────────────────────── Electron main ────────────────────────────┐
│ store (config.json)  secrets (secrets.enc, AES-256-GCM)  logs         │
│ ConnectionManager (ssh2) ─ host keys, jump host, SOCKS5, failover     │
│ MetricsService ─ collector/parser/history/scheduler/alerts            │
│ SftpService  DockerService  TerminalService  ScriptRunner             │
│ TunnelManager  Discovery  Wol  KeyService  Assistant  Backup          │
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
- electron-builder (Linux unpacked/AppImage; packaging optional)

No runtime network calls except user-configured AI provider and the servers the user
adds. No telemetry.

## 3. Directory layout

```
src/
  shared/
    types.ts            # domain types shared by main/renderer
    schemas.ts          # zod schemas + validation helpers
    ipc.ts              # channel names, request/response/event types
    format.ts           # bytes, rates, duration, percent, relative time
    metrics.ts          # MetricSample, health calculation, thresholds
    terminal-themes.ts  # built-in xterm themes
    quick-keys.ts       # default quick keys + escape sequences
    constants.ts
  main/
    index.ts            # app lifecycle, window, tray, single-instance lock
    window.ts           # BrowserWindow creation, bounds persistence
    security.ts         # CSP, navigation guards, permission handler
    logger.ts           # rotating file logger, redaction
    paths.ts            # userData paths, test overrides
    ipc/
      index.ts          # registerIpc(), sender validation, envelope
      app.ts servers.ts metrics.ts terminal.ts sftp.ts docker.ts
      scripts.ts tunnels.ts alerts.ts keys.ts settings.ts assistant.ts
      logs.ts backup.ts shell.ts
    store/
      store.ts          # atomic JSON store, migrations, debounced writes
      secrets.ts        # master key, AES-GCM, OS keychain/passphrase
      defaults.ts       # default settings, seed shapes
      migrations.ts
    ssh/
      connection-manager.ts
      transport.ts      # direct / jump / SOCKS5 / failover
      host-keys.ts
      keys.ts           # generate/import/parse/fingerprint/randomart
      errors.ts         # normalized SshError categories
    metrics/
      collector.ts      # remote POSIX script
      parser.ts         # parse sections into MetricSample
      custom.ts         # neoserver_metrics JSON validation
      history.ts        # ring buffers + compact persistence
      service.ts        # scheduler, per-server state
    sftp/service.ts
    docker/service.ts
    terminal/service.ts
    scripts/runner.ts
    tunnels/manager.ts
    alerts/engine.ts
    discovery.ts
    wol.ts
    assistant/service.ts provider.ts tools.ts
    backup.ts
    test-mode.ts
  preload/
    index.ts            # contextBridge only; no fs/os/child_process
  renderer/
    index.html
    src/
      main.tsx
      App.tsx
      styles/{tokens.css,base.css,components.css,pages.css}
      api/client.ts     # typed wrapper over window.meridian
      state/{app.ts,events.ts,selectors.ts}
      components/...
      pages/{Overview,Servers,ServerDetail,Terminal,Files,Containers,
             Processes,Scripts,Tunnels,Alerts,Assistant,Keys,Settings}.tsx
      lib/{charts,format,hooks,keyboard}.ts
tests/
  unit/ integration/ e2e/
scripts/test-sshd.sh
docs/
```

## 4. IPC contract

Every request returns an envelope; preload unwraps it and throws a typed
`MeridianError` with `code`, `message`, `details?`.

```ts
type IpcResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; details?: unknown } };
```

Rules:

- `ipcMain.handle` only through `registerHandler(channel, schema, fn)`.
- Validate `event.senderFrame.url` starts with the app origin (`file://` in prod,
  dev server URL in dev).
- Validate payload with zod. Never trust renderer input.
- Never return secret material. Server snapshots expose `hasPassword`, `keyId`,
  `hasPassphrase` booleans only. Key snapshots expose public key + fingerprint.
- Preload exposes a frozen object with explicit methods; no generic `invoke(channel)`.
- Events are a discriminated union sent on `meridian:event`; preload filters and
  subscribes. Payloads never contain secrets.
- Streaming terminal data uses `Uint8Array`; other streams are small JSON events.

Channel namespaces: `app:`, `servers:`, `metrics:`, `terminal:`, `sftp:`, `docker:`,
`scripts:`, `tunnels:`, `alerts:`, `keys:`, `settings:`, `assistant:`, `logs:`,
`backup:`, `shell:`.

## 5. Domain model (see `src/shared/types.ts` for the authoritative shape)

```ts
ServerProfile {
  id, name, host, port, username,
  authType: 'password'|'key', keyId?, hasPassword,
  groupIds[], tags[], notes,
  terminalType: 'ssh'|'mosh',       // mosh only when binary available
  jumpServerId?, proxyId?, failover?: {host,port,jumpServerId?},
  startupScript?, sftpDefaultDir,
  metricsEnabled, containersEnabled, containerRuntime: 'docker'|'podman',
  agentForwarding, keepaliveSeconds,
  wolMac?, defaultInterface?, hiddenDisks[],
  createdAt, updatedAt
}
```

Runtime state is separate and never persisted: `status`, `lastError`, `latencyMs`,
`lastSample`, `history`, `containers`, `activeAlerts`.

MetricSample (unified, byte units): hostname, os, kernel, arch, uptimeSeconds,
cpu{usagePercent, coreCount, model, temperatureC?, breakdown, cores[]},
load{one,five,fifteen}, memory{total,used,free,available,buffers,cached,swapTotal,swapUsed},
disks[], network{defaultInterface, interfaces[]}, protocols{tcp,udp,ip,icmp}, gpus[],
processes[], timestamp, source:'builtin'|'custom'.

Health: `nominal | strained | critical | offline | connecting | error`, score 0–100,
computed from CPU/mem/disk/load/alerts in `shared/metrics.ts`.

## 6. Secrets

- `secrets.enc` = AES-256-GCM({v, nonce, tag, ciphertext}) over a JSON map of
  `secretRef -> string`; refs are opaque UUIDs.
- Master key: 32 random bytes. Preferred: encrypted with Electron `safeStorage` and
  stored as `master.key`. If the OS backend is unavailable/`basic_text`, require an
  app passphrase; derive key with scrypt (N=2^15,r=8,p=1) and store salt+verifier.
  Test mode (`MERIDIAN_TEST_MODE=1`) uses `MERIDIAN_TEST_MASTER_KEY` (base64, 32 bytes)
  and never writes key material.
- File mode 0600, directory 0700. Atomic writes (tmp + rename).
- Logs redact values for keys matching `/pass(word)?|secret|token|api.?key|private/i`.
- Renderer never receives secrets. Editing a saved credential shows a masked placeholder;
  leaving it untouched keeps the old value.
- Export excludes secrets by default; encrypted backup with a user passphrase includes
  them (scrypt + AES-GCM) and is clearly labelled.

## 7. SSH connection lifecycle

`ConnectionManager` keeps one `ServerConnection` per server id, reference-counted by
consumers (metrics, sftp, docker, terminal, scripts, tunnels). A connection:

1. Resolves transport: direct, jump host (connect bastion → `forwardOut` to target →
   `client.connect({sock})`), SOCKS5 (`SocksClient` → `client.connect({sock})`), or
   failover (retry alternate host/port).
2. Verifies host key: known → compare; unknown → throw `HOST_KEY_UNKNOWN` with
   fingerprint; mismatch → throw `HOST_KEY_MISMATCH` and never connect. UI accepts/
   replaces via explicit action.
3. Authenticates: password, private key (+passphrase), keyboard-interactive for 2FA.
4. Sets keepalive interval and timeout. Emits status events.
5. On close, rejects pending ops, notifies consumers; reconnect lazily on next request.

Terminal sessions and long-running streams hold a reference so the connection is not
closed underneath them. Idle connections close after 5 minutes with no refs (configurable).

## 8. Metrics

- Built-in collector is one POSIX shell script with section markers, `LC_ALL=C`,
  `timeout`-bounded. Reads `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`,
  `/proc/uptime`, `/proc/net/dev`, `/proc/net/snmp`, `/proc/net/netstat`,
  `/proc/diskstats`, `/proc/mounts`, `df -kP`, `ps`, optional `nvidia-smi`/`sensors`.
- CPU/disk/network rates are deltas against the previous snapshot kept in main memory.
  First sample uses a second `/proc/stat` read 200 ms later for CPU.
- Custom metrics: if `command -v neoserver_metrics` succeeds, run
  `neoserver_metrics '<name>'` only; validate JSON v1; a failing command is an error
  with no fallback. 2 MB cap, 20 s timeout.
- Scheduler: per-server interval from settings (default 5 s), jittered, max 4 concurrent
  collections, paused when app hidden if user chooses. Offline after 90 s without sample.
- History: in-memory ring (default 720 compact points) + throttled compact persistence
  for 24 h; charts aggregate on read. Never store full process lists in history.
- Alerts engine evaluates rules after each sample; dedupes with cooldown; emits events
  and native notifications; persists active/resolved history.

## 9. Terminal

`TerminalService.open()` gets a shared connection, opens `shell({term:'xterm-256color',
cols,rows})`, applies startup script, optional tmux attach, and streams raw bytes.
Resize uses `setWindow`. Close ends the channel only. OSC 7501 reports are parsed in
main for notifications but still forwarded. Terminal scrollback/themes/fonts live in the
renderer; no PTY is spawned locally. Split panes are a renderer layout concern: each
pane owns one session id.

## 10. SFTP / Docker / scripts / tunnels

- SFTP paths are remote strings; operations use ssh2 SFTP, never shell interpolation.
  Recursive delete traverses with SFTP. Editor refuses files > 2 MB or binary.
  Transfers stream via `fastGet`/`fastPut` with progress and cancellation.
- Docker commands are whitelisted, ids/names validated against a strict regex, all
  arguments shell-quoted. Logs stream via a channel; inspect JSON parsed and capped.
  Create/template deploy builds an argv array (no shell) where possible.
- Scripts are intentionally arbitrary shell, but run only after explicit Run; output
  capped per server (200 KB) and history truncated. Concurrency 4; cancellation closes
  the channel and marks cancelled.
- Tunnels bind 127.0.0.1 by default; 0.0.0.0 requires an explicit warning toggle.
  Local forward pipes sockets to `forwardOut`; bytes/connections tracked; clean shutdown
  on app quit.

## 11. Security checklist (enforced in code review)

- `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`,
  `webviewTag: false`, `allowRunningInsecureContent: false`.
- Preload only `contextBridge` + `ipcRenderer`; no `fs`, `child_process`, `os`, `require`.
- Strict CSP in production; no `unsafe-eval`; `unsafe-inline` only for styles.
- Block `will-navigate`, deny `window.open`; external links via `shell.openExternal`
  after protocol allowlist (https/http only).
- Deny all permission requests (camera/mic/geolocation/notifications from renderer).
- No remote module; no `<webview>`; no loading remote HTML.
- Validate every IPC payload; cap sizes (file reads, script output, AI context).
- Dangerous actions (delete server, remove container, recursive delete, kill, install
  key, run destructive script) require confirmation.
- Rate-limit auth attempts per server; exponential backoff after failures.
- Never log credentials, key material, API keys, or full command output that may contain
  secrets. Redact.
- Keep the renderer bundle free of secrets and Node built-ins.

## 12. Window / lifecycle

- Frameless window with custom titlebar; drag region; min 960×640; default 1440×900;
  bounds persisted; restore clamped to visible displays.
- Single-instance lock; second launch focuses window.
- Tray menu (Show/Hide, Refresh all, Pause monitoring, Quit) with a generated icon.
- `before-quit`: stop tunnels, close SSH connections, flush store/history/logs.
- Deep links optional; not required.

## 13. Testing strategy

- Unit (Vitest, node): parsers, health, alerts, crypto, store migrations, format,
  validation, key fingerprint/randomart, docker arg builder, terminal theme lookup,
  script safety, tunnel validation, AI request builders.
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
  `DOCKER_UNAVAILABLE`, `VALIDATION`, `CANCELLED`, `INTERNAL`). User-facing messages are
  actionable; details go to logs.
- All async resources closed in `finally`; no unhandled rejections; `process.on`
  handlers log and keep the app alive.
- Renderer: functional components, hooks, zustand selectors; no business logic that
  belongs in main. Every async action has loading/error/empty states.
- Accessibility: semantic buttons, labels, focus-visible, keyboard operability,
  `aria-live` for toasts, reduced-motion support.
- No TODO/stub shipped as complete. Deferred features are disabled with a clear reason.
