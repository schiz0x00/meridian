#!/usr/bin/env bash
# Meridian local sshd test fixture.
#
# Starts a throwaway OpenSSH server on 127.0.0.1:2222 for integration tests.
# No root required. Reuses /tmp/opencode/sshd if it is present, otherwise
# generates host + client keys and a config in a temp directory.
#
# Usage: scripts/test-sshd.sh {start|stop|status}
set -euo pipefail

HOST="127.0.0.1"
PORT="2222"
SHARED_DIR="/tmp/opencode/sshd"

SSHD_BIN="${SSHD_BIN:-}"
if [ -z "${SSHD_BIN}" ]; then
  if command -v sshd >/dev/null 2>&1; then
    SSHD_BIN="$(command -v sshd)"
  elif [ -x /usr/sbin/sshd ]; then
    SSHD_BIN="/usr/sbin/sshd"
  else
    echo "error: sshd binary not found" >&2
    exit 1
  fi
fi

SSH_KEYGEN_BIN="$(command -v ssh-keygen || true)"
USER_NAME="$(id -un)"

log() { printf '%s\n' "$*"; }

pick_dir() {
  if [ -d "${SHARED_DIR}" ] && [ -f "${SHARED_DIR}/host_ed25519" ]; then
    printf '%s' "${SHARED_DIR}"
    return 0
  fi
  # Stable default (not mktemp-random): the test helper must be able to
  # find the generated client key without parsing this script's stdout.
  # Keep in sync with tests/integration/helpers/sshd.ts.
  local dir
  dir="${MERIDIAN_SSHD_DIR:-${TMPDIR:-/tmp}/meridian-sshd-fixture}"
  mkdir -p "${dir}"
  printf '%s' "${dir}"
}

pidfile_of() { printf '%s/sshd.pid' "$1"; }

is_running() {
  local pidfile="$1"
  [ -f "${pidfile}" ] || return 1
  local pid
  pid="$(cat "${pidfile}" 2>/dev/null || true)"
  [ -n "${pid}" ] || return 1
  kill -0 "${pid}" 2>/dev/null
}

generate_fixture() {
  local dir="$1"
  mkdir -p "${dir}"
  chmod 700 "${dir}"

  if [ -z "${SSH_KEYGEN_BIN}" ]; then
    echo "error: ssh-keygen not found" >&2
    exit 1
  fi

  if [ ! -f "${dir}/host_ed25519" ]; then
    "${SSH_KEYGEN_BIN}" -q -t ed25519 -N "" -f "${dir}/host_ed25519" -C "meridian-test-host"
  fi
  if [ ! -f "${dir}/client_ed25519" ]; then
    "${SSH_KEYGEN_BIN}" -q -t ed25519 -N "" -f "${dir}/client_ed25519" -C "meridian-test-client"
  fi
  ensure_client_authorized "${dir}"
  chmod 600 "${dir}/host_ed25519" "${dir}/client_ed25519"
}

ensure_client_authorized() {
  local dir="$1"
  mkdir -p "${HOME}/.ssh"
  chmod 700 "${HOME}/.ssh" 2>/dev/null || true
  touch "${HOME}/.ssh/authorized_keys"
  chmod 600 "${HOME}/.ssh/authorized_keys" 2>/dev/null || true
  if ! grep -qxFf "${dir}/client_ed25519.pub" "${HOME}/.ssh/authorized_keys" 2>/dev/null; then
    # Appending to a file without a trailing newline would merge lines.
    if [ -s "${HOME}/.ssh/authorized_keys" ] && [ "$(tail -c 1 "${HOME}/.ssh/authorized_keys" | wc -l)" -eq 0 ]; then
      printf '\n' >> "${HOME}/.ssh/authorized_keys"
    fi
    cat "${dir}/client_ed25519.pub" >> "${HOME}/.ssh/authorized_keys"
  fi
}

# $2=1 adds the per-source penalty exemption (OpenSSH >= 10 only; callers
# validate with `sshd -t` and fall back). Without it, the integration
# suite's intentional wrong-key test gets 127.0.0.1 penalty-boxed and
# every subsequent test in the run fails with dropped connections.
write_sshd_config() {
  local dir="$1"
  local exempt="${2:-0}"
  {
    echo "Port ${PORT}"
    echo "ListenAddress ${HOST}"
    echo "HostKey ${dir}/host_ed25519"
    echo "PidFile ${dir}/sshd.pid"
    # No AuthorizedKeysFile: defaults to ~/.ssh/authorized_keys (see above).
    echo "PasswordAuthentication no"
    echo "KbdInteractiveAuthentication no"
    echo "PubkeyAuthentication yes"
    echo "UsePAM no"
    echo "StrictModes no"
    echo "PermitRootLogin no"
    # start:rate:full. A bare "MaxStartups 100" keeps start at the default
    # of 10, so sshd randomly drops 30% of handshakes once ten are pending
    # and parallel test files fail with "Connection lost before handshake".
    echo "MaxStartups 500:30:1000"
    echo "Subsystem sftp internal-sftp"
    echo "LogLevel VERBOSE"
    if [ "${exempt}" = "1" ]; then
      echo "PerSourcePenaltyExemptList 127.0.0.1/32"
    fi
  } > "${dir}/sshd_config"
}

# Ensure the privilege-separation directory exists (read-only fallback ok).
ensure_priv_sep() {
  if [ ! -d /run/sshd ]; then
    mkdir -p /run/sshd 2>/dev/null || true
  fi
}

print_details() {
  local dir="$1"
  local identity="${dir}/client_ed25519"
  [ -f "${identity}" ] || identity="${dir}/host_ed25519"
  cat <<EOF
Meridian test sshd ready
  host:           ${HOST}
  port:           ${PORT}
  user:           ${USER_NAME}
  identity:       ${identity}
  host key:       ${dir}/host_ed25519.pub
  authorized:     ~/.ssh/authorized_keys
  config:         ${dir}/sshd_config
  log:            ${dir}/sshd.log
  pidfile:        $(pidfile_of "${dir}")

Connect with:
  ssh -i ${identity} -p ${PORT} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null ${USER_NAME}@${HOST}
EOF
}

cmd_start() {
  local dir
  dir="$(pick_dir)"

  # If already running, report and exit.
  if is_running "$(pidfile_of "${dir}")"; then
    log "sshd already running (pid $(cat "$(pidfile_of "${dir}")"))"
    print_details "${dir}"
    return 0
  fi

  if [ ! -f "${dir}/host_ed25519" ] || [ ! -f "${dir}/client_ed25519" ]; then
    generate_fixture "${dir}"
  fi
  # sshd reads ~/.ssh/authorized_keys (see ensure_client_authorized):
  # key-install appends there too, so both sides must agree on the file.
  ensure_client_authorized "${dir}"
  # Always (re)write config so fixture fixes reach pre-existing dirs;
  # fall back without the exemption if this sshd is too old for it.
  write_sshd_config "${dir}" 1
  if ! "${SSHD_BIN}" -t -f "${dir}/sshd_config" 2>/dev/null; then
    write_sshd_config "${dir}" 0
  fi

  ensure_priv_sep

  # Free a stale pidfile.
  rm -f "$(pidfile_of "${dir}")"

  "${SSHD_BIN}" -f "${dir}/sshd_config" -E "${dir}/sshd.log"

  # Wait briefly for the listener.
  local tries=0
  while [ ${tries} -lt 50 ]; do
    if is_running "$(pidfile_of "${dir}")"; then break; fi
    tries=$((tries + 1))
    sleep 0.1
  done

  print_details "${dir}"
}

cmd_stop() {
  local dir
  dir="$(pick_dir)"
  local pidfile
  pidfile="$(pidfile_of "${dir}")"
  if ! is_running "${pidfile}"; then
    log "sshd not running"
    rm -f "${pidfile}"
    return 0
  fi
  local pid
  pid="$(cat "${pidfile}")"
  kill "${pid}" 2>/dev/null || true
  local tries=0
  while kill -0 "${pid}" 2>/dev/null && [ ${tries} -lt 50 ]; do
    tries=$((tries + 1))
    sleep 0.1
  done
  rm -f "${pidfile}"
  log "sshd stopped (pid ${pid})"
}

cmd_status() {
  local dir
  dir="$(pick_dir)"
  local pidfile
  pidfile="$(pidfile_of "${dir}")"
  if is_running "${pidfile}"; then
    log "running (pid $(cat "${pidfile}"), ${HOST}:${PORT})"
    print_details "${dir}"
    return 0
  fi
  log "not running"
  return 1
}

action="${1:-start}"
case "${action}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  *)
    echo "usage: $0 {start|stop|status}" >&2
    exit 2
    ;;
esac
