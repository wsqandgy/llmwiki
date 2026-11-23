#!/usr/bin/env bash
#
# Gets a machine where an agent runs (Codex, Claude Code) ready to use an LLMWiki server,
# from the copy of the repository this script is in:
#
#   ./scripts/setup-agent.sh --url https://kb.example.com --token-file ./my-agent.token
#
# It installs the command line "llmwiki" for this account and puts it on the PATH, logs in
# with the token, and installs the skill for the agents it finds. It is run as the account
# the agent runs as, not as root, and can be run again, also to upgrade.
#
# The server is set up by setup-server.sh, which also writes the token file.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# say, die, run, quoted, find_node, check_install, install_code
# shellcheck source=scripts/setup-common.sh
. "$REPO/scripts/setup-common.sh"
INSTALL_PACKAGES="cli"

usage() {
  cat <<'EOF'
Usage: scripts/setup-agent.sh [options]

  --url URL          Address of the LLMWiki server.
  --token-file FILE  The agent's token, as written when the agent was created on the server.
                     With --url, logs in. Without the two, the saved login is left as it is.
  --space NAME       Space to use when a command names none.
  --insecure-http    Allow plain HTTP to another machine. Only inside a network you trust.

  --agent NAME       Install the skill for this agent: codex or claude-code. May be given
                     more than once. Default: each of the two whose directory (~/.codex,
                     ~/.claude) exists. An installed skill that differs from the one that
                     ships with this version is replaced.
  --no-skill         Do not install the skill.

  --prefix DIR       Where the code goes.              Default: ~/.local/share/llmwiki
  --bin-dir DIR      Where the command "llmwiki" is linked. Default: ~/.local/bin or ~/bin
                     if on the PATH, else /usr/local/bin if writable, else ~/.local/bin.
  --no-link          Do not link the command anywhere.

  --dry-run          Print what would be done and change nothing.
  -h, --help         Show this help.
EOF
}

URL=""
TOKEN_FILE=""
SPACE=""
INSECURE_HTTP=0
AGENTS=""
SKILL=1
PREFIX="$HOME/.local/share/llmwiki"
BIN_DIR=""
LINK=1
DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --url) need_value "$@"; URL="$2"; shift 2 ;;
    --token-file) need_value "$@"; TOKEN_FILE="$2"; shift 2 ;;
    --space) need_value "$@"; SPACE="$2"; shift 2 ;;
    --insecure-http) INSECURE_HTTP=1; shift ;;
    --agent)
      need_value "$@"
      case "$2" in codex | claude-code) ;; *) die "--agent must be codex or claude-code" ;; esac
      case " $AGENTS " in *" $2 "*) ;; *) AGENTS="$AGENTS $2" ;; esac
      shift 2
      ;;
    --no-skill) SKILL=0; shift ;;
    --prefix) need_value "$@"; PREFIX="$2"; shift 2 ;;
    --bin-dir) need_value "$@"; BIN_DIR="$2"; shift 2 ;;
    --no-link) LINK=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) printf 'error: unknown option %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

# ---- What was asked for ----

case "$PREFIX" in /*) ;; *) die "--prefix must be an absolute path" ;; esac
case "$BIN_DIR" in '' | /*) ;; *) die "--bin-dir must be an absolute path" ;; esac
[ "$LINK" -eq 1 ] || [ -z "$BIN_DIR" ] || die "--bin-dir and --no-link cannot be used together"
[ "$SKILL" -eq 1 ] || [ -z "$AGENTS" ] || die "--agent and --no-skill cannot be used together"
if [ -n "$URL" ] && [ -z "$TOKEN_FILE" ]; then die "--url needs --token-file: the file with the agent's token"; fi
if [ -n "$TOKEN_FILE" ] && [ -z "$URL" ]; then die "--token-file needs --url: the address of the server"; fi
if [ -z "$URL" ] && { [ -n "$SPACE" ] || [ "$INSECURE_HTTP" -eq 1 ]; }; then die "--space and --insecure-http go with --url and --token-file"; fi
if [ -n "$TOKEN_FILE" ]; then
  [ -f "$TOKEN_FILE" ] || die "there is no token file at $TOKEN_FILE"
  [ -s "$TOKEN_FILE" ] || die "the token file $TOKEN_FILE is empty"
fi

# Everything here is per account: the login, the skill, the command. As root it would all
# land in root's home directory, where no agent looks.
if [ "$(id -u)" -eq 0 ]; then
  say "note: running as root. This sets up the account root, not the account of whoever called sudo."
fi

CLI="$PREFIX/bin/llmwiki"

on_path() { # on_path DIR
  case ":$PATH:" in *":$1:"*) return 0 ;; *) return 1 ;; esac
}

# ---- The command line ----

install_cli() {
  # In the place where setup-server.sh installs without a service manager, the command line
  # is there already, next to the server. Installing over it would take the server away.
  if [ -f "$PREFIX/$MARKER" ] && [ -f "$PREFIX/packages/server/package.json" ] && [ -x "$CLI" ]; then
    step "Using the command line installed with the server in $PREFIX"
    say "It is upgraded together with the server, by setup-server.sh."
    return 0
  fi
  check_install
  install_code
}

LINKED=""      # where the command was linked
PATH_NOTE=""   # what to tell the reader about their PATH

link_cli() {
  [ "$LINK" -eq 1 ] || return 0
  if [ -z "$BIN_DIR" ]; then
    if on_path "$HOME/.local/bin"; then
      BIN_DIR="$HOME/.local/bin"
    elif on_path "$HOME/bin"; then
      BIN_DIR="$HOME/bin"
    elif on_path /usr/local/bin && [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
      BIN_DIR="/usr/local/bin"
    else
      BIN_DIR="$HOME/.local/bin"
    fi
  fi
  step "Linking the command into $BIN_DIR"
  local target="$BIN_DIR/llmwiki"
  # A command somebody else put there, such as one installed with npm, is left alone.
  if { [ -e "$target" ] || [ -L "$target" ]; } && [ "$(readlink "$target" 2>/dev/null || true)" != "$CLI" ]; then
    say "note: $target exists and is not from this script; left as it is."
    PATH_NOTE="A different \"llmwiki\" is at $target. The one installed now is $CLI"
    return 0
  fi
  run mkdir -p "$BIN_DIR"
  run ln -sfn "$CLI" "$target"
  LINKED="$target"
  if ! on_path "$BIN_DIR"; then
    PATH_NOTE="$BIN_DIR is not on your PATH, so neither you nor an agent will find \"llmwiki\" yet. Add this line to your shell's start-up file (~/.zshrc, ~/.bashrc or ~/.profile) and open a new terminal:
      export PATH=$(quoted "$BIN_DIR"):\$PATH"
    return 0
  fi
  # On the PATH, but something earlier on it has the same name.
  local found
  found="$(command -v llmwiki 2>/dev/null || true)"
  if [ "$DRY_RUN" -eq 0 ] && [ -n "$found" ] && [ "$found" != "$target" ]; then
    PATH_NOTE="Another \"llmwiki\" comes first on your PATH: $found. The one installed now is $target"
  fi
}

# ---- Logging in ----

LOGIN_NOTE=""

log_in() {
  if [ -z "$URL" ]; then
    if [ "$DRY_RUN" -eq 0 ] && "$CLI" spaces list >/dev/null 2>&1; then
      LOGIN_NOTE="the login saved earlier still works; left as it is"
    else
      LOGIN_NOTE="not logged in yet. Run: llmwiki login --url URL --token-file FILE"
    fi
    return 0
  fi
  step "Logging in to $URL"
  local options=(--url "$URL" --token-file "$TOKEN_FILE")
  if [ -n "$SPACE" ]; then options+=(--space "$SPACE"); fi
  if [ "$INSECURE_HTTP" -eq 1 ]; then options+=(--insecure-http); fi
  # The command line checks the token against the server before it saves anything, and
  # keeps it in a file of its own that only this account can read.
  if ! run "$CLI" login "${options[@]}"; then
    die "logging in did not work; the reason is above. The command line is installed: once the cause is dealt with, run this script again"
  fi
  LOGIN_NOTE="logged in to $URL. The token is saved in the command line's own file now: delete $TOKEN_FILE, or keep it somewhere safe"
}

# ---- The skill ----

SKILL_NOTE=""

agent_home() { # agent_home AGENT : the directory the agent keeps its things in
  case "$1" in codex) printf '%s' "$HOME/.codex" ;; claude-code) printf '%s' "$HOME/.claude" ;; esac
}

install_skills() {
  if [ "$SKILL" -eq 0 ]; then
    SKILL_NOTE="not installed (--no-skill). Later: llmwiki skill install --agent codex   (or claude-code)"
    return 0
  fi
  local agent
  if [ -z "$AGENTS" ]; then
    for agent in codex claude-code; do
      if [ -d "$(agent_home "$agent")" ]; then AGENTS="$AGENTS $agent"; fi
    done
  fi
  if [ -z "$AGENTS" ]; then
    SKILL_NOTE="not installed: neither ~/.codex nor ~/.claude is here. Once the agent is installed: llmwiki skill install --agent codex   (or claude-code)"
    return 0
  fi

  step "Installing the skill"
  local installed="" destination source="$PREFIX/skills/llmwiki-skill"
  # shellcheck disable=SC2086
  for agent in $AGENTS; do
    destination="$(agent_home "$agent")/skills/llmwiki-skill"
    if [ "$DRY_RUN" -eq 1 ]; then
      say "+ install the skill for $agent in $destination, unless the same one is there"
    elif [ ! -e "$destination" ]; then
      "$CLI" skill install --agent "$agent"
    elif diff -r "$source" "$destination" >/dev/null 2>&1; then
      say "The skill for $agent is up to date ($destination)."
    else
      # The skill and the command line are written for each other: an older skill would
      # tell the agent to run commands this version does not have, or miss ones it has.
      "$CLI" skill install --agent "$agent" --force >/dev/null
      say "Replaced the skill for $agent, which differed from the one that ships with this version ($destination)."
    fi
    installed="$installed, $agent"
  done
  SKILL_NOTE="installed for ${installed#, }. An agent that is running now finds it after it is restarted"
}

# ---- What is left to do ----

summary() {
  local command="llmwiki"
  # Without a link on the PATH, the commands below only work with the full path.
  if [ -z "$LINKED" ] || ! on_path "$BIN_DIR"; then command="$(quoted "$CLI")"; fi

  printf '\n'
  if [ "$DRY_RUN" -eq 1 ]; then say "(Dry run. A real run would end with this:)"; fi
  say "This machine is set up for LLMWiki."
  say "  Command: $CLI${LINKED:+, linked as $LINKED}"
  say "  Login:   $LOGIN_NOTE"
  say "  Skill:   $SKILL_NOTE"
  if [ -n "$PATH_NOTE" ]; then
    printf '\n'
    say "Before anything else:"
    say "  - $PATH_NOTE"
  fi

  printf '\n'
  say "Now tell the agent what to do, for example:"
  say "  \"Import the documents in ./docs into the knowledge base, then compile.\""
  say "  \"Look it up in the knowledge base: what is the hotel allowance on business trips?\""
  say "Or run the commands yourself: $command --help"

  printf '\n'
  say "Optional:"
  say "  - MCP, for clients that read through it: the command is $(quoted "${LINKED:-$CLI}") with the"
  say "    argument \"mcp\". The README has the configuration for each client."
  say "  - To upgrade: update this copy of the repository and run this script again."
}

# ---- Main ----

[ "$DRY_RUN" -eq 1 ] && say "Dry run: nothing is changed."

find_node
install_cli
link_cli
log_in
install_skills
summary
