# Security policy

Meridian holds SSH credentials and runs commands on your servers, so security reports
are taken seriously.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting instead:
**Security → Report a vulnerability** on this repository
(<https://github.com/schiz0x00/meridian/security/advisories/new>).

Include what you found, how to reproduce it, and the version or commit you tested.
You should get a first reply within a week.

## Supported versions

Only the latest release and `main` receive fixes. The project is pre-1.0.

## What is in scope

- Reading a stored secret (password, private key, passphrase, API key) from the
  renderer, the logs, an export, or the files on disk without the master key.
- Bypassing the app lock, the host-key check, or the IPC validation layer.
- Getting a server, a file it serves, or an assistant reply to run code or commands
  on the desktop, or to run a command on a server without the approval the UI promises.
- Escaping the renderer sandbox.

## What is not

- An attacker who already controls your desktop account or your unlocked session.
- A server you connected to doing what its own administrator can do.
- Anything that needs a modified build of the app.

The security model is described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
