# Changelog

Versions follow [semantic versioning](https://semver.org). The server, the CLI and the
shared contracts are released together under one version number. Database migrations only
go forward; within a major version an upgrade needs no manual work on the data, and the
export format (`llmwiki-export/v1`) only gains fields.

## 0.1.0 (not yet released)

The first version.

### Server (`llmwiki-server`)

- One process, one SQLite file, no other services. Public HTTP API on a TCP port, admin
  API on a Unix socket inside the data directory.
- Spaces, agents, tokens and per-space read or write grants. Tokens are shown once and
  stored as digests; revoking one takes effect on the next request.
- Sources: versioned Markdown by path; archive, restore and purge. A purge erases every
  version, the title and the path, and scrubs the bytes from the database file.
- Search over sources and wiki entries with SQLite FTS5: a tokenizer written for Chinese
  (overlapping character pairs) that also handles English, phrase boosts, a minimum-match
  rule so that questions without an answer return nothing, excerpts chosen per query, one
  hop along entry links, and `absentTerms` for words that occur nowhere.
- Compiling: the server hands an agent the sources, the candidate entries and the rules,
  and takes back a draft. A submission is checked against the versions the agent read and
  is applied as a whole or not at all. Checks on the content reject stubs, placeholders,
  entries cut in half, duplicates, and sources marked done whose figures or sections are
  missing from the entries. Whether a section is missing is judged against how the same
  entries cover the other sections of that source, so that a writer who compresses is not
  told that what it covered is missing.
- Compile rules in Chinese and English, replaceable by the administrator.
- Maintenance views: sources waiting to be compiled, entries whose source has changed,
  entries hidden because a source was withdrawn.
- Storage quotas per space and per agent, a request limit per token, an audit trail that
  holds ids and never content.
- `init`, `start`, `backup`, `restore`, `reindex`, `systemd-unit`. A restore revokes every
  token and, given the directory the backup came from, applies later purges and withdrawn
  grants again. `systemd-unit` takes the options of `start` (`--rate-limit`,
  `--log-queries`, `--no-web`, `--trust-proxy`, `--web-insecure-http`) and writes them into
  the unit file.
- Tags on entries and sources: set through a compile draft, on import or by hand, with `/`
  for hierarchy; lists, searches and the graph can be filtered by tag. Changing tags writes
  no revision.
- Typed relations between entries ("depends on", "is part of", …), each with the sources
  that state it. The types come from the compile rules; a relation is kept across updates
  for as long as one of its sources is still a source of the entry.
- A graph endpoint: the entries of a space with their links, weak relations and typed
  relations, as an overview or around one entry.
- A web interface on the public port: search, entries, sources, tags, the graph and the
  maintenance view for whoever signs in with an agent's token; spaces, agents, tokens,
  grants, archiving, tags, usage and the audit trail for the administrator, once a password
  has been set on the server. Sessions are cookies the page cannot read, every change needs
  a per-session token and the server's own origin, failed sign-ins are limited, and the
  page loads nothing from anywhere else. `start --no-web` leaves it off. Purging, replacing
  the rules and backups stay on the admin socket.
- `admin tag`, `admin web`, `admin audit` and `admin withdrawn`.

### CLI (`llmwiki`)

- `login`, `spaces list`, `raw import|list|get`, `query`, `wiki list|get`, `status`,
  `compile context|notes|apply|receipt`, `export`, `skill install`.
- Long sources are laid out in chunks with a note file for each; a draft is not sent until
  every chunk has been read and written about.
- Every write is read back, searched for by its title, and reported.
- `export` writes a space into a directory that can be taken anywhere: sources at their
  paths, entries as Markdown with front matter, a manifest (`llmwiki-export/v1`).
- Refuses to send a token over plain HTTP to another machine unless told to.
- `tag list|add|remove`, `graph` (text, Mermaid or DOT), and `--tag` on `query`, `wiki list`,
  `raw list` and `raw import`.
- `mcp`: a read-only MCP server on standard input and output, for clients that cannot run
  commands. It serves protocol revision 2026-07-28 and the earlier revisions that open with
  `initialize`, side by side.

### Skill

- One `SKILL.md` for Claude Code and Codex, installed by `llmwiki skill install` and always
  the version that matches the CLI.

### Packaging

- npm packages built from the TypeScript sources; a Docker image and a Compose file with
  an optional Caddy service for HTTPS.
- `scripts/setup-server.sh` sets a server up from a copy of the repository in one command:
  as a systemd service under its own account with a daily backup, with Docker Compose, or
  without a service manager. It creates a first space and a first agent, writes the token
  to a file only the caller can read, and can be run again to upgrade. It needs neither npm
  nor the network. The systemd and Docker modes are tested with stand-ins for the system
  commands only.
- `scripts/setup-agent.sh` gets the machine of an agent ready in one command: it installs
  `llmwiki` for the account and links it onto the PATH, logs in with a token file, and
  installs the skill for the agents it finds (Codex, Claude Code), replacing a skill that
  no longer matches the version installed.
