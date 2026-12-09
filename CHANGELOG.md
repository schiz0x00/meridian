# Changelog

All notable changes to Meridian are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/).

## [Unreleased]

## [0.2.0] - 2026-12-09

### Added

- Passphrase protection for stored credentials on desktops without an OS keychain:
  create, unlock and change it; wrong attempts are rate-limited.
- Login prompts from servers (one-time codes and other keyboard-interactive questions)
  are shown in a dialog. Servers waiting for a code show "Sign-in needed".
- Import of PKCS#8 private keys and PuTTY `.ppk` files (encrypted version 3 files
  excepted).
- Installers built automatically for each release: macOS universal `.dmg`, Windows
  setup for x64 and arm64, and Linux AppImage, `.deb` and `.rpm` for x64 and arm64.

### Changed

- The plain configuration export no longer contains assistant conversations and states
  what it includes before writing.

## [0.1.0] - 2026-12-09

First public release. Built and tested on Linux; macOS and Windows are untested.

### Added

- **Servers**: inventory with groups, tags, search and batch add; password and key login; jump hosts, SOCKS5 proxies and failover addresses;
  host-key verification with a known-hosts manager.
- **Monitoring**: fleet dashboard and per-server detail with CPU (per core), load,
  memory, swap, disks and disk I/O, network per interface, TCP counters, NVIDIA GPU,
  history charts, and up to eight custom metrics per server.
- **Alerts**: rules on CPU, memory, disk, load, offline servers and stopped containers,
  with durations, cooldowns, history and optional desktop notifications.
- **Terminal**: SSH shells in tabs and split panes, search, themes, quick keys,
  broadcast input, tmux and zellij session presets.
- **Files**: SFTP browser with drag-and-drop upload, transfer queue, previews,
  bookmarks, cross-server copy and a syntax-highlighting editor.
- **Containers**: Docker and Podman management with logs, stats, inspect, images,
  volumes, networks, Compose projects and deployable templates.
- **Processes**: live process table with a summary and signals.
- **Scripts**: snippet library and batch runs across servers with live output.
- **Networking**: local, remote and SOCKS port forwards, Wake-on-LAN, LAN discovery.
- **Assistant**: optional AI assistant for Anthropic-format and OpenAI-compatible
  endpoints, with tool approvals, a read-only plan mode and slash-command skills.
- **Security**: secrets encrypted with AES-256-GCM under a key held in the OS keychain, a sandboxed interface that never receives secrets, app lock with auto-lock,
  encrypted backup and restore, and an audit log.
- **Desktop**: native window controls per platform, tray icon, application menu,
  command palette, keyboard shortcuts, light and dark themes.

[Unreleased]: https://github.com/schiz0x00/meridian/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/schiz0x00/meridian/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/schiz0x00/meridian/releases/tag/v0.1.0
