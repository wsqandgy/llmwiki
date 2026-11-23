#!/usr/bin/env bash
#
# Sets up an LLMWiki server on this machine from the copy of the repository this script is
# in, and leaves it running with a first space and a first agent:
#
#   sudo ./scripts/setup-server.sh                  Linux with systemd: a service, daily backups
#   ./scripts/setup-server.sh --mode docker         Docker Compose
#   ./scripts/setup-server.sh --mode none           no service manager: installs and starts it
#
# It can be run again, also to upgrade: it stops the server, replaces the code, upgrades the
# database (the server copies it first), starts the server, and leaves an existing space,
# agent and token alone.
#
# What it does not do, and says so at the end: HTTPS for other machines, the administrator
# password of the web interface, and the machines where agents run, which have a script of
# their own: setup-agent.sh.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# say, die, run, quoted, find_node, check_install, install_code
# shellcheck source=scripts/setup-common.sh
. "$REPO/scripts/setup-common.sh"
INSTALL_PACKAGES="server cli"
NODE_HINT=", or use --mode docker"

usage() {
  cat <<'EOF'
Usage: scripts/setup-server.sh [options]

  --mode systemd|docker|none
                     systemd: a system service under its own account (needs root).
                     docker:  docker compose in this repository.
                     none:    no service manager; the server is started in the background.
                     Default: systemd on Linux when there is systemd, otherwise none.
  --space NAME       First space to create.                         Default: main
  --agent NAME       First agent to create, with a token.           Default: my-agent
  --role read|write  What the agent may do in the space.            Default: write
  --token-dir DIR    Where NAME.token is written, readable by you only. Default: here

Not with --mode docker:
  --prefix DIR       Where the code goes.   Default: /opt/llmwiki, or ~/.local/share/llmwiki
  --data DIR         The data directory.    Default: /var/lib/llmwiki, or ~/llmwiki-data
  --host HOST        Address to listen on.                          Default: 127.0.0.1
  --port N           Port to listen on.                             Default: 8787
  --trust-proxy      A reverse proxy is in front of the server.
  --no-web           Do not serve the web interface.

Only with --mode systemd:
  --user NAME        Account the service runs as; created if missing.  Default: llmwiki
  --bin-dir DIR      Where llmwiki-server and llmwiki are linked.      Default: /usr/local/bin
  --no-links         Do not link the commands anywhere.

Only with --mode docker:
  --domain NAME      Serve HTTPS for this name through Caddy (ports 80 and 443).

Backups (systemd, and docker on a machine with systemd when run as root):
  --backup-keep N    Take a backup every day and keep the newest N.  Default: 14
                     0 keeps every backup.
  --no-backup        Do not schedule backups.

  --dry-run          Print what would be done and change nothing.
  -h, --help         Show this help.
EOF
}

MODE=""
SPACE="main"
AGENT="my-agent"
ROLE="write"
TOKEN_DIR="$PWD"
PREFIX=""
DATA=""
HOST="127.0.0.1"
PORT="8787"
SERVICE_USER="llmwiki"
BIN_DIR="/usr/local/bin"
LINKS=1
DOMAIN=""
BACKUP=1
BACKUP_KEEP="14"
TRUST_PROXY=0
NO_WEB=0
DRY_RUN=0
# Options that only make sense in some modes, remembered so that a mistake is not silently ignored.
GIVEN=""

# For packaging and tests: where unit files and the backup command of the Docker setup go.
SYSTEMD_DIR="${LLMWIKI_SYSTEMD_DIR:-/etc/systemd/system}"
HELPER_DIR="${LLMWIKI_HELPER_DIR:-/usr/local/sbin}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode) need_value "$@"; MODE="$2"; shift 2 ;;
    --space) need_value "$@"; SPACE="$2"; shift 2 ;;
    --agent) need_value "$@"; AGENT="$2"; shift 2 ;;
    --role) need_value "$@"; ROLE="$2"; shift 2 ;;
    --token-dir) need_value "$@"; TOKEN_DIR="$2"; shift 2 ;;
    --prefix) need_value "$@"; PREFIX="$2"; GIVEN="$GIVEN --prefix"; shift 2 ;;
    --data) need_value "$@"; DATA="$2"; GIVEN="$GIVEN --data"; shift 2 ;;
    --host) need_value "$@"; HOST="$2"; GIVEN="$GIVEN --host"; shift 2 ;;
    --port) need_value "$@"; PORT="$2"; GIVEN="$GIVEN --port"; shift 2 ;;
    --trust-proxy) TRUST_PROXY=1; GIVEN="$GIVEN --trust-proxy"; shift ;;
    --no-web) NO_WEB=1; GIVEN="$GIVEN --no-web"; shift ;;
    --user) need_value "$@"; SERVICE_USER="$2"; GIVEN="$GIVEN --user"; shift 2 ;;
    --bin-dir) need_value "$@"; BIN_DIR="$2"; GIVEN="$GIVEN --bin-dir"; shift 2 ;;
    --no-links) LINKS=0; GIVEN="$GIVEN --no-links"; shift ;;
    --domain) need_value "$@"; DOMAIN="$2"; GIVEN="$GIVEN --domain"; shift 2 ;;
    --backup-keep) need_value "$@"; BACKUP_KEEP="$2"; shift 2 ;;
    --no-backup) BACKUP=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) printf 'error: unknown option %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

# ---- What was asked for ----

if [ -z "$MODE" ]; then
  if [ "$(uname -s)" = "Linux" ] && command -v systemctl >/dev/null 2>&1; then
    [ "$(id -u)" -eq 0 ] || die "on a machine with systemd this sets up a system service and needs root: run it with sudo, or pass --mode none to install for this account only"
    MODE="systemd"
  else
    MODE="none"
  fi
fi

refuse() { # refuse OPTION... : options that mean nothing in this mode
  local option
  for option in "$@"; do
    case " $GIVEN " in *" $option "*) die "$option cannot be used with --mode $MODE" ;; esac
  done
}

case "$MODE" in
  systemd)
    refuse --domain
    [ "$(id -u)" -eq 0 ] || die "--mode systemd needs root: run it with sudo"
    command -v systemctl >/dev/null 2>&1 || die "--mode systemd needs systemd, and there is no systemctl here"
    ;;
  docker)
    refuse --prefix --data --host --port --trust-proxy --no-web --user --bin-dir --no-links
    ;;
  none)
    refuse --user --bin-dir --no-links --domain
    ;;
  *) die "--mode must be systemd, docker or none" ;;
esac

case "$ROLE" in read | write) ;; *) die "--role must be read or write" ;; esac
case "$PORT" in '' | *[!0-9]*) die "--port must be a number" ;; esac
case "$BACKUP_KEEP" in '' | *[!0-9]*) die "--backup-keep must be a whole number" ;; esac
case "$SPACE" in '' | */* | -*) die "--space is not a usable name" ;; esac
# The agent's name becomes a file name.
case "$AGENT" in '' | */* | -* | .*) die "--agent is not a usable name" ;; esac
case "$SERVICE_USER" in '' | *[!a-z0-9_-]*) die "--user must be a system account name" ;; esac
case "$DOMAIN" in *[!A-Za-z0-9.-]*) die "--domain must be a host name" ;; esac

if [ "$MODE" = "systemd" ]; then
  : "${PREFIX:=/opt/llmwiki}"
  : "${DATA:=/var/lib/llmwiki}"
else
  : "${PREFIX:=$HOME/.local/share/llmwiki}"
  : "${DATA:=$HOME/llmwiki-data}"
fi
case "$PREFIX" in /*) ;; *) die "--prefix must be an absolute path" ;; esac
case "$DATA" in /*) ;; *) die "--data must be an absolute path" ;; esac
case "$TOKEN_DIR" in /*) ;; *) TOKEN_DIR="$PWD/$TOKEN_DIR" ;; esac
if [ "$MODE" = "systemd" ]; then
  # These end up in unit files, where quoting has rules of its own.
  case "$PREFIX$DATA$BIN_DIR" in *[!A-Za-z0-9/._-]*) die "with --mode systemd, --prefix, --data and --bin-dir may contain only letters, digits, and / . _ -" ;; esac
fi
TOKEN_FILE="$TOKEN_DIR/$AGENT.token"

# ---- Running things ----

as_service() { # run a command as the account the server runs as
  if [ "$MODE" != "systemd" ]; then
    "$@"
  elif command -v runuser >/dev/null 2>&1; then
    runuser -u "$SERVICE_USER" -- "$@"
  else
    su -s /bin/sh "$SERVICE_USER" -c "$(quoted "$@")"
  fi
}

server() { # llmwiki-server, as it has to be run in this mode
  if [ "$MODE" = "docker" ]; then
    compose exec -T llmwiki llmwiki-server "$@"
  else
    as_service "$PREFIX/bin/llmwiki-server" "$@" --data "$DATA"
  fi
}

compose() {
  if [ -n "$DOMAIN" ]; then
    LLMWIKI_DOMAIN="$DOMAIN" docker compose -f "$REPO/docker-compose.yml" --profile https "$@"
  else
    docker compose -f "$REPO/docker-compose.yml" "$@"
  fi
}

probe_host() {
  case "$HOST" in 0.0.0.0 | ::) printf '127.0.0.1' ;; *) printf '%s' "$HOST" ;; esac
}

# Paths as they appear in the commands printed for the reader to copy.
Q_SERVER="$(quoted "$PREFIX/bin/llmwiki-server")"
Q_DATA="$(quoted "$DATA")"
Q_COMPOSE="docker compose -f $(quoted "$REPO/docker-compose.yml")"

# When this stops halfway through an upgrade, say what state things are in.
STOPPED=0
STARTED=0
on_exit() {
  local code=$?
  if [ "$code" -ne 0 ] && [ "$STOPPED" -eq 1 ] && [ "$STARTED" -eq 0 ]; then
    printf 'The server was stopped for this and has not been started again. Once the cause is dealt with, run this script again.\n' >&2
  fi
  return 0
}
trap on_exit EXIT

is_ready() {
  local check="fetch(process.argv[1]).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
  if [ "$MODE" = "docker" ]; then
    compose exec -T llmwiki node -e "$check" "http://127.0.0.1:8787/readyz" >/dev/null 2>&1
  else
    "$NODE" -e "$check" "http://$(probe_host):$PORT/readyz" >/dev/null 2>&1
  fi
}

SERVER_PID=""
PID_FILE=""

where_the_log_is() {
  case "$MODE" in
    systemd) printf 'journalctl -u llmwiki -n 50' ;;
    docker) printf '%s logs llmwiki' "$Q_COMPOSE" ;;
    *) printf '%s' "$DATA/server.log" ;;
  esac
}

wait_ready() {
  [ "$DRY_RUN" -eq 1 ] && { say "+ wait until the server answers"; return 0; }
  local tries=0
  while :; do
    # A server that refused to start says why in its log; there is nothing to wait for.
    if [ -n "$SERVER_PID" ] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
      rm -f "$PID_FILE"
      printf 'error: the server stopped as soon as it was started. The end of %s:\n' "$DATA/server.log" >&2
      tail -n 5 "$DATA/server.log" >&2 || true
      exit 1
    fi
    is_ready && break
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || die "the server did not become ready within 30 seconds; see $(where_the_log_is)"
    sleep 0.5
  done
  STARTED=1
}

require_free_port() { # with our own server stopped, nothing else may be listening there
  if [ "$DRY_RUN" -eq 1 ]; then
    say "+ check that nothing else listens on $(probe_host):$PORT"
    return 0
  fi
  if "$NODE" -e 'const s = require("node:net").connect({ host: process.argv[1], port: Number(process.argv[2]) }); s.once("connect", () => process.exit(0)); s.once("error", () => process.exit(1)); setTimeout(() => process.exit(1), 2000);' "$(probe_host)" "$PORT" 2>/dev/null; then
    die "another program is listening on $(probe_host):$PORT; choose another --port"
  fi
}

start_options() {
  [ "$TRUST_PROXY" -eq 1 ] && printf '%s\n' --trust-proxy
  [ "$NO_WEB" -eq 1 ] && printf '%s\n' --no-web
  return 0
}

# ---- systemd ----

setup_systemd() {
  step "Preparing the account $SERVICE_USER"
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    local shell=/usr/sbin/nologin
    [ -x "$shell" ] || shell=/sbin/nologin
    [ -x "$shell" ] || shell=/bin/false
    run useradd --system --home-dir "$DATA" --shell "$shell" "$SERVICE_USER"
  fi
  # A Node.js that lives in somebody's home directory cannot be run by the service.
  if [ "$DRY_RUN" -eq 0 ] && ! as_service "$NODE" --version >/dev/null 2>&1; then
    die "the account $SERVICE_USER cannot run $NODE. Install Node.js for the whole system (a distribution package, or under /usr/local) and run this again"
  fi

  # A database is only ever upgraded while nothing has it open.
  if systemctl is-active --quiet llmwiki 2>/dev/null; then
    step "Stopping the running service"
    run systemctl stop llmwiki
    [ "$DRY_RUN" -eq 1 ] || STOPPED=1
  fi
  require_free_port

  install_code
  if [ "$DRY_RUN" -eq 0 ] && ! as_service test -r "$PREFIX/packages/server/src/bin.ts"; then
    die "the account $SERVICE_USER cannot read $PREFIX; choose a --prefix outside home directories"
  fi

  step "Creating or upgrading the database in $DATA"
  run mkdir -p "$DATA"
  run chown -R "$SERVICE_USER" "$DATA"
  run chmod 700 "$DATA"
  run as_service "$PREFIX/bin/llmwiki-server" init --data "$DATA"

  step "Installing and starting the service"
  local options=() option
  while IFS= read -r option; do [ -n "$option" ] && options+=("$option"); done <<EOF
$(start_options)
EOF
  if [ "$DRY_RUN" -eq 1 ]; then
    say "+ write $SYSTEMD_DIR/llmwiki.service (what \"llmwiki-server systemd-unit\" prints)"
  else
    {
      # In place of the instructions the command prints for doing all this by hand.
      printf '# Written by scripts/setup-server.sh, from what "llmwiki-server systemd-unit" prints.\n# To change it, run the script again with other options.\n\n'
      "$PREFIX/bin/llmwiki-server" systemd-unit --data "$DATA" --user "$SERVICE_USER" --host "$HOST" --port "$PORT" ${options[@]+"${options[@]}"} | sed '1,/^$/d'
    } >"$SYSTEMD_DIR/llmwiki.service.new"
    grep -q '^ExecStart=' "$SYSTEMD_DIR/llmwiki.service.new" || die "the unit file could not be written"
    chmod 644 "$SYSTEMD_DIR/llmwiki.service.new"
    mv -f "$SYSTEMD_DIR/llmwiki.service.new" "$SYSTEMD_DIR/llmwiki.service"
  fi
  run systemctl daemon-reload
  run systemctl enable llmwiki
  run systemctl restart llmwiki

  if [ "$LINKS" -eq 1 ] && [ -d "$BIN_DIR" ]; then
    local command
    for command in llmwiki-server llmwiki; do
      # A command somebody else put there, such as one installed with npm, is left alone.
      if [ -e "$BIN_DIR/$command" ] && [ "$(readlink "$BIN_DIR/$command" 2>/dev/null || true)" != "$PREFIX/bin/$command" ]; then
        say "note: $BIN_DIR/$command exists and is not from this script; left as it is"
      else
        run ln -sfn "$PREFIX/bin/$command" "$BIN_DIR/$command"
      fi
    done
  fi
}

# ---- Backups ----

schedule_backups() { # schedule_backups SERVICE_LINES : the lines that say what one backup run is
  step "Scheduling a daily backup"
  write_file "$SYSTEMD_DIR/llmwiki-backup.service" 644 <<EOF
# Written by scripts/setup-server.sh.
[Unit]
Description=LLMWiki backup

[Service]
Type=oneshot
$1
EOF
  write_file "$SYSTEMD_DIR/llmwiki-backup.timer" 644 <<'EOF'
# Written by scripts/setup-server.sh.
[Unit]
Description=Daily LLMWiki backup

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF
  run systemctl daemon-reload
  run systemctl enable --now llmwiki-backup.timer
}

unschedule_backups() { # --no-backup also takes away a schedule made by an earlier run
  [ -f "$SYSTEMD_DIR/llmwiki-backup.timer" ] || return 0
  step "Removing the backup schedule"
  run systemctl disable --now llmwiki-backup.timer
  run rm -f "$SYSTEMD_DIR/llmwiki-backup.timer" "$SYSTEMD_DIR/llmwiki-backup.service"
  run systemctl daemon-reload
}

# The shell line that removes old backups: the newest $BACKUP_KEEP scheduled ones stay. The
# copies the server takes before an upgrade have another name and are never touched.
prune_line() { # prune_line BACKUPS_DIR
  [ "$BACKUP_KEEP" -gt 0 ] || return 0
  printf 'ls -1t %s/backup-*.db 2>/dev/null | tail -n +%s | while IFS= read -r old; do rm -f -- "$old"; done\n' "$1" "$((BACKUP_KEEP + 1))"
}

setup_systemd_backups() {
  write_file "$PREFIX/bin/llmwiki-backup" 755 <<EOF
#!/bin/sh
# Written by scripts/setup-server.sh: one backup, then the oldest ones go.
set -eu
$PREFIX/bin/llmwiki-server backup --data $DATA >/dev/null
$(prune_line "$DATA/backups")
EOF
  schedule_backups "User=$SERVICE_USER
ExecStart=$PREFIX/bin/llmwiki-backup"
}

setup_docker_backups() {
  local helper="$HELPER_DIR/llmwiki-docker-backup"
  case "$helper" in *[!A-Za-z0-9/._-]*) die "the backup command cannot be installed at $helper: the path has characters a unit file cannot hold" ;; esac
  run mkdir -p "$HELPER_DIR"
  # The backup is taken, and the old ones removed, inside the container: that is where the
  # data is.
  write_file "$helper" 755 <<EOF
#!/bin/sh
# Written by scripts/setup-server.sh: one backup, then the oldest ones go.
set -eu
$(quoted "$(command -v docker)" compose -f "$REPO/docker-compose.yml" exec -T llmwiki sh -c "llmwiki-server backup >/dev/null
$(prune_line /data/backups)")
EOF
  schedule_backups "ExecStart=$helper"
}

# ---- No service manager ----

command_of() { # the command line of a process
  if [ -r "/proc/$1/cmdline" ]; then
    tr '\0' ' ' <"/proc/$1/cmdline"
  else
    ps -p "$1" -o command= 2>/dev/null
  fi
}

stop_ours() { # stops the server this script started earlier, if it is still running
  [ -f "$PID_FILE" ] || return 0
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  case "$pid" in '' | *[!0-9]*) return 0 ;; esac
  # A process id is reused after a restart of the machine: only a server on this data
  # directory is ours to stop.
  if kill -0 "$pid" 2>/dev/null && command_of "$pid" | grep -F -- "--data $DATA " >/dev/null; then
    step "Stopping the server started earlier (process $pid)"
    run kill -TERM "$pid"
    if [ "$DRY_RUN" -eq 0 ]; then
      STOPPED=1
      local tries=0
      while kill -0 "$pid" 2>/dev/null; do
        tries=$((tries + 1))
        [ "$tries" -lt 80 ] || die "the server (process $pid) did not stop within 20 seconds"
        sleep 0.25
      done
    fi
  fi
  run rm -f "$PID_FILE"
}

setup_none() {
  PID_FILE="$DATA/server.pid"
  stop_ours
  require_free_port
  install_code

  step "Creating or upgrading the database in $DATA"
  run "$PREFIX/bin/llmwiki-server" init --data "$DATA"

  step "Starting the server in the background"
  local options=() option
  while IFS= read -r option; do [ -n "$option" ] && options+=("$option"); done <<EOF
$(start_options)
EOF
  if [ "$DRY_RUN" -eq 1 ]; then
    say "+ start the server, its output appended to $DATA/server.log, its process id in $PID_FILE"
  else
    nohup "$PREFIX/bin/llmwiki-server" start --data "$DATA" --host "$HOST" --port "$PORT" ${options[@]+"${options[@]}"} >>"$DATA/server.log" 2>&1 &
    SERVER_PID="$!"
    printf '%s\n' "$SERVER_PID" >"$PID_FILE"
  fi
}

# ---- Docker ----

setup_docker() {
  command -v docker >/dev/null 2>&1 || die "--mode docker needs Docker, and there is no \"docker\" here"
  docker compose version >/dev/null 2>&1 || die "--mode docker needs Docker Compose (\"docker compose\")"
  step "Building the image and starting the container"
  # The container initialises or upgrades its database itself each time it starts.
  run compose up -d --build
}

# ---- The first space and the first agent ----

space_listed() { # succeeds when "admin space list" has $SPACE
  local check='let t = ""; process.stdin.on("data", (c) => (t += c)).on("end", () => process.exit(JSON.parse(t).spaces.some((s) => s.name === process.argv[1]) ? 0 : 1));'
  if [ "$MODE" = "docker" ]; then
    # Read inside the container: the host may have no Node.js at all.
    compose exec -T llmwiki sh -c 'llmwiki-server admin space list --json | node -e "$1" "$2"' sh "$check" "$SPACE"
  else
    server admin space list --json | "$NODE" -e "$check" "$SPACE"
  fi
}

TOKEN_NOTE=""

first_space_and_agent() {
  step "Creating the space \"$SPACE\" and the agent \"$AGENT\""
  if [ "$DRY_RUN" -eq 1 ]; then
    say "+ create the space unless it exists"
    say "+ create the agent unless it exists, and write its token to $TOKEN_FILE (mode 600)"
    TOKEN_NOTE="$TOKEN_FILE"
    return 0
  fi

  if space_listed; then
    say "The space \"$SPACE\" is there already."
  else
    server admin space create "$SPACE" >/dev/null
    say "Created the space \"$SPACE\"."
  fi

  if server admin agent show "$AGENT" --json >/dev/null 2>&1; then
    say "The agent \"$AGENT\" is there already; no new token was issued."
    TOKEN_NOTE="issued when the agent was created. For a new one, on this machine: llmwiki-server admin token issue $AGENT"
    return 0
  fi
  [ ! -e "$TOKEN_FILE" ] || die "$TOKEN_FILE exists and will not be overwritten; move it away or pass another --token-dir"
  mkdir -p "$TOKEN_DIR"
  # The token is the one thing the command prints on standard output. It goes straight into
  # a file only this account can read, and never onto the terminal.
  local said
  if ! said="$( (umask 077 && server admin agent create "$AGENT" --space "$SPACE" --role "$ROLE" >"$TOKEN_FILE") 2>&1)"; then
    rm -f "$TOKEN_FILE"
    die "the agent \"$AGENT\" could not be created: $said"
  fi
  [ -s "$TOKEN_FILE" ] || { rm -f "$TOKEN_FILE"; die "the agent was created, but no token came back. Issue one with: llmwiki-server admin token issue $AGENT"; }
  # Run with sudo, the file would otherwise belong to root and be of no use to whoever ran this.
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_UID:-}" ]; then
    chown "$SUDO_UID${SUDO_GID:+:$SUDO_GID}" "$TOKEN_FILE"
  fi
  say "Created the agent \"$AGENT\" ($ROLE in \"$SPACE\")."
  TOKEN_NOTE="$TOKEN_FILE"
}

# ---- What is left to do ----

BACKUP_NOTE=""

summary() {
  local url admin where
  case "$MODE" in
    docker)
      url="http://127.0.0.1:8787"
      [ -n "$DOMAIN" ] && url="https://$DOMAIN"
      admin="$Q_COMPOSE exec llmwiki llmwiki-server admin"
      where=""
      ;;
    systemd)
      url="http://$(probe_host):$PORT"
      admin="sudo -u $SERVICE_USER $Q_SERVER admin"
      where=" --data $Q_DATA"
      ;;
    *)
      url="http://$(probe_host):$PORT"
      admin="$Q_SERVER admin"
      where=" --data $Q_DATA"
      ;;
  esac

  printf '\n'
  if [ "$DRY_RUN" -eq 1 ]; then say "(Dry run. A real run would end with this:)"; fi
  say "LLMWiki is running at $url"
  [ "$NO_WEB" -eq 1 ] || say "  The same address in a browser opens the web interface; sign in with the token."
  say "  Space: $SPACE    Agent: $AGENT"
  say "  Token: $TOKEN_NOTE"
  case "$MODE" in
    systemd)
      say "  Service: systemctl status llmwiki    Log: journalctl -u llmwiki"
      ;;
    none)
      say "  Log: $DATA/server.log    Stop it: kill \$(cat $(quoted "$PID_FILE"))"
      say "  It does not come back by itself after the machine restarts: run this script again."
      ;;
    docker)
      say "  Container: $Q_COMPOSE ps"
      ;;
  esac
  say "  Admin commands, for example the list of agents:"
  say "    $admin agent list$where"
  say "  To upgrade: update this copy of the repository and run this script again with the same options."

  printf '\n'
  say "On each machine where an agent runs (this one included, if an agent runs here):"
  say "  copy this repository and the token file there, and in the repository run"
  say "    ./scripts/setup-agent.sh --url $url --token-file ./$AGENT.token"
  say "  It installs the command line \"llmwiki\", logs in, and installs the skill for the"
  say "  agents it finds (Codex, Claude Code)."

  printf '\n'
  say "Left for you:"
  if [ -z "$DOMAIN" ]; then
    say "  - HTTPS. The server speaks plain HTTP, and as set up here answers this machine only."
    say "    A token travels with every request, so before another machine connects, put TLS in"
    if [ "$MODE" = "docker" ]; then
      say "    front of it: run this again with --domain NAME, or use your own reverse proxy."
    else
      say "    front of it: a reverse proxy that forwards to $(probe_host):$PORT, and run this"
      say "    again with --trust-proxy."
    fi
  else
    say "  - Point the DNS name $DOMAIN at this machine and open ports 80 and 443; Caddy then"
    say "    obtains the certificate by itself."
  fi
  [ "$NO_WEB" -eq 1 ] || {
    say "  - To administer from the web interface, set a password (asked for on the terminal):"
    say "    $admin web password$where"
  }
  say "  - Backups: $BACKUP_NOTE"
}

# ---- Main ----

[ "$DRY_RUN" -eq 1 ] && say "Dry run: nothing is changed."

case "$MODE" in
  systemd)
    find_node
    check_install
    setup_systemd
    wait_ready
    first_space_and_agent
    if [ "$BACKUP" -eq 1 ]; then
      setup_systemd_backups
      BACKUP_NOTE="every day, into $DATA/backups"
      [ "$BACKUP_KEEP" -gt 0 ] && BACKUP_NOTE="$BACKUP_NOTE; the newest $BACKUP_KEEP are kept"
      BACKUP_NOTE="$BACKUP_NOTE. They are on the same disk: copy them elsewhere too."
    else
      unschedule_backups
      BACKUP_NOTE="not scheduled. Take one with: sudo -u $SERVICE_USER $Q_SERVER backup --data $Q_DATA"
    fi
    ;;
  none)
    find_node
    check_install
    setup_none
    wait_ready
    first_space_and_agent
    BACKUP_NOTE="not scheduled without a service manager. Take one with: $Q_SERVER backup --data $Q_DATA"
    ;;
  docker)
    setup_docker
    wait_ready
    first_space_and_agent
    if [ "$BACKUP" -eq 0 ]; then
      if command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then unschedule_backups; fi
      BACKUP_NOTE="not scheduled. Take one with: $Q_COMPOSE exec -T llmwiki llmwiki-server backup"
    elif command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
      setup_docker_backups
      BACKUP_NOTE="every day, into the volume of the container (/data/backups)"
      [ "$BACKUP_KEEP" -gt 0 ] && BACKUP_NOTE="$BACKUP_NOTE; the newest $BACKUP_KEEP are kept"
      BACKUP_NOTE="$BACKUP_NOTE. They are on the same disk: copy them elsewhere too."
    else
      BACKUP_NOTE="not scheduled: that needs systemd and root. Run this now and then, for example from cron:
    $Q_COMPOSE exec -T llmwiki llmwiki-server backup"
    fi
    ;;
esac

summary
