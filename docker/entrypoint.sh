#!/bin/sh
# Entry point of the LLMWiki server image.
#
#   (no arguments)            initialise or upgrade /data, then run the server
#   --rate-limit 0 ...        the same, with these options added to "start"
#   llmwiki-server backup     any other command is run as it is
set -eu

if [ "$#" -gt 0 ] && [ "${1#-}" = "$1" ]; then
  exec "$@"
fi

# Safe to repeat: creates the database on the first start, upgrades it after an image
# update (a copy is written to /data/backups first), and otherwise changes nothing.
llmwiki-server init

# With a domain set, Caddy stands in front of the server (the "https" profile of
# docker-compose.yml), and the address of whoever signs in to the web interface is the one
# Caddy passes on.
if [ -n "${LLMWIKI_DOMAIN:-}" ]; then
  set -- --trust-proxy "$@"
fi

# Inside a container the server has to listen on the container's own address to be
# reachable at all. Which host ports lead to it is decided in docker-compose.yml.
exec llmwiki-server start --host 0.0.0.0 --port 8787 "$@"
