# Shared by setup-server.sh and setup-agent.sh; sourced, not run.
#
# The caller sets REPO (the copy of the repository), PREFIX (where the code goes), DRY_RUN
# (0 or 1) and INSTALL_PACKAGES (which of "server" and "cli" to install).

MARKER=".llmwiki-install"

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

need_value() {
  [ "$#" -ge 2 ] || die "$1 needs a value"
}

quoted() { # the arguments as one line that any shell reads back as the same arguments
  local out="" arg
  for arg in "$@"; do
    case "$arg" in
      '' | *[!A-Za-z0-9_/.:=@%+,-]*) arg="'$(printf '%s' "$arg" | sed "s/'/'\\\\''/g")'" ;;
    esac
    out="$out $arg"
  done
  printf '%s' "${out# }"
}

run() { # run COMMAND...
  if [ "$DRY_RUN" -eq 1 ]; then
    say "+ $(quoted "$@")"
  else
    "$@"
  fi
}

write_file() { # write_file PATH MODE : content on standard input
  if [ "$DRY_RUN" -eq 1 ]; then
    say "+ write $1 (mode $2)"
    cat >/dev/null
  else
    cat >"$1.new"
    chmod "$2" "$1.new"
    mv -f "$1.new" "$1"
  fi
}

find_node() {
  NODE="$(command -v node || true)"
  [ -n "$NODE" ] || die "Node.js 22.18 or newer is needed and no \"node\" was found. Install it from your distribution or from nodejs.org${NODE_HINT:-}"
  "$NODE" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' ||
    die "Node.js 22.18 or newer is needed; $NODE is $("$NODE" --version)"
}

check_install() { # everything that can refuse the installation, before anything is stopped
  local package
  for package in contracts $INSTALL_PACKAGES; do
    [ -f "$REPO/packages/$package/package.json" ] || die "$REPO is not a copy of the LLMWiki repository"
  done
  # Only a directory one of these scripts made is ever replaced.
  if [ -d "$PREFIX" ] && [ -n "$(ls -A "$PREFIX" 2>/dev/null)" ] && [ ! -f "$PREFIX/$MARKER" ]; then
    die "$PREFIX exists, is not empty, and was not made by this script; choose another --prefix"
  fi
  return 0
}

install_code() {
  step "Installing the code into $PREFIX"
  local package command
  run mkdir -p "$PREFIX"
  run touch "$PREFIX/$MARKER"
  run rm -rf "$PREFIX/packages" "$PREFIX/skills" "$PREFIX/node_modules" "$PREFIX/bin"
  if [ "$DRY_RUN" -eq 1 ]; then
    say "+ copy package.json, skills/ and packages/ (contracts $INSTALL_PACKAGES) from $REPO"
  else
    local paths="package.json skills packages/contracts"
    for package in $INSTALL_PACKAGES; do paths="$paths packages/$package"; done
    # The names have no spaces, and are meant to be split.
    # shellcheck disable=SC2086
    (cd "$REPO" && tar --exclude=node_modules -cf - $paths) | (cd "$PREFIX" && tar -xf -)
    # Tests and benchmarks are not part of an installation. Removed by name: what a
    # wildcard in a tar pattern matches differs from one tar to the next.
    for package in "$PREFIX"/packages/*; do
      rm -rf "$package/test" "$package/bench"
    done
  fi
  # The one thing a package manager would do here: let the server and the command line find
  # the definitions they share. The project has no other dependencies.
  run mkdir -p "$PREFIX/node_modules/@llmwiki" "$PREFIX/bin"
  run ln -sfn ../../packages/contracts "$PREFIX/node_modules/@llmwiki/contracts"
  for package in $INSTALL_PACKAGES; do
    command="llmwiki"
    [ "$package" = "server" ] && command="llmwiki-server"
    write_file "$PREFIX/bin/$command" 755 <<EOF
#!/bin/sh
exec $(quoted "$NODE" "$PREFIX/packages/$package/src/bin.ts") "\$@"
EOF
  done
  # Readable by another account, such as the one a service runs as, whatever the umask of
  # whoever ran this.
  run chmod -R go+rX "$PREFIX/packages" "$PREFIX/skills" "$PREFIX/node_modules" "$PREFIX/bin" "$PREFIX/package.json"
}
