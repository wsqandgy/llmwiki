# LLMWiki

[中文](README.md)

LLMWiki is a knowledge base you host yourself, for agents: an agent imports Markdown documents, compiles them into wiki entries that say where they come from, and any agent you have granted access can query them afterwards.

- **One process, one SQLite file.** No database server, search engine, queue or object store, and no third-party runtime dependencies.
- **The server never calls a model.** Reading documents and writing entries is the agent's work, done with the agent's own model; the server stores, checks and retrieves. Deploying it needs no model key.
- **Every entry can say where it comes from.** An entry records which revision of which source it was written from. When the source changes, the entry is marked as out of date; when the source is withdrawn, the entry is hidden.
- **Search designed for Chinese, and good for English.** Two-character words are found, and a question the knowledge base cannot answer returns nothing instead of a handful of unrelated results.
- **Shared between agents.** Read or write access is granted per space, and a token can be revoked at any time.
- **People can read it too.** The server comes with a web interface: sign in with a token to search, read entries and sources, filter by tag and look at how entries are related.

## How it works

```text
          Markdown files                               a question
               │                                         │
               ▼                                         ▼
  agent ──► llmwiki raw import        agent ──► llmwiki query ──► entries + source evidence
               │                                         ▲
               ▼                                         │
  agent ──► llmwiki compile context ─► reads, drafts ─► llmwiki compile apply
            (the server hands out sources,             (the server checks the draft and
             related entries and the rules)             writes all of it or none)
```

There are three parts:

| | What it is | Where it goes |
|---|---|---|
| `llmwiki-server` | The server: HTTP API, storage, retrieval, content checks | One server, or your own computer |
| `llmwiki` | The command-line client an agent does everything through | Every machine that runs an agent |
| The skill | A document that tells the agent which command to use when | Installed with `llmwiki` into the agent's skills directory |

Claude Code and Codex are supported. For any other agent that can run commands, `llmwiki skill install --agent other` prints the instructions to wire in yourself.

Two more things come with them: the **web interface**, built into `llmwiki-server` and opened by pointing a browser at the server; and an **MCP server**, `llmwiki mcp`, which lets clients that cannot run commands query the knowledge base, read-only.

## Quick start

You need Node.js 22.18 or newer, or Docker.

### 1. Start the server

With npm:

```sh
npm install -g @llmwiki/server
llmwiki-server init --data ~/llmwiki-data
llmwiki-server start --data ~/llmwiki-data
```

Or with Docker, in this repository:

```sh
docker compose up -d
```

The server listens on port 8787 of this machine only. `start` runs in the foreground; for a long-running service see "Deploying on a server" below.

### 2. Create a space and give an agent a token

```sh
llmwiki-server admin space create manual --data ~/llmwiki-data
llmwiki-server admin agent create my-agent --space manual --role write \
  --token-file ./my-agent.token --data ~/llmwiki-data
```

With Docker, put `docker compose exec llmwiki` in front and leave out `--data`. A token is shown once, when it is created; here it goes straight into a file.

### 3. On the machine where the agent runs

```sh
npm install -g @llmwiki/cli
llmwiki login --url http://127.0.0.1:8787 --token-file ./my-agent.token
llmwiki skill install --agent codex        # or --agent claude-code
```

With a copy of this repository at hand, one command does these three steps; see [The machine of an agent](#the-machine-of-an-agent).

### 4. Put the agent to work

Talk to it. For example:

> Import the documents in `./docs` into the knowledge base, then compile them.

> Look it up in the knowledge base: what is the hotel allowance for business trips?

The agent follows the skill and runs `llmwiki raw import`, `llmwiki compile …` and `llmwiki query`. You can run the commands yourself as well; `llmwiki --help` lists them all.

That is eight commands from installation to the first query.

### 5. Look at it in a browser

Open `http://127.0.0.1:8787` and paste the token to sign in. You see what that token may see. More under [Web interface](#web-interface).

## Deploying on a server

### One command

Put this repository on the server and run, in its directory:

```sh
sudo ./scripts/setup-server.sh                 # Linux with systemd
./scripts/setup-server.sh --mode docker        # with Docker
./scripts/setup-server.sh --mode none          # no service manager (macOS, for one): installs for this account
```

The script finishes only when all of this is done, and ends by listing what is left for you:

- **With systemd**: it checks Node.js (22.18 or newer) and installs the code into `/opt/llmwiki`, using neither npm nor the network; creates the account `llmwiki` and the data directory `/var/lib/llmwiki`; initialises the database; writes and starts `llmwiki.service` (enabled at boot); and adds a timer that takes a backup every day and keeps the newest 14.
- **With Docker**: it builds the image and starts the container (the build fetches the base image from the network); the data is in the container's volume. Run as root on a machine with systemd, it adds the same daily backup timer; otherwise it ends by reminding you to arrange backups yourself.
- **Without a service manager**: the code goes to `~/.local/share/llmwiki`, the data to `~/llmwiki-data`, and the server is started in the background. It does not come back by itself after the machine restarts, and no backup is scheduled.
- In all three, it waits until the server is ready, creates a first space (`main`) and a first agent (`my-agent`, with write access), and writes the token to `my-agent.token` in the current directory. Only you can read the file, and the token never appears on the screen.

Common options: `--space`, `--agent`, `--role`, `--port`, `--data`, `--prefix`, `--token-dir`, `--backup-keep N`, `--no-backup`, `--trust-proxy`, `--domain` (HTTPS through Caddy, with Docker). `--dry-run` only prints what would be done; `--help` lists everything.

The script can be run again, and that is also how to upgrade: update the repository and run it with the same options. It stops the server, replaces the code, upgrades the database (the server takes a backup first) and starts the server; the existing space, agent and token are left alone. It only ever replaces a directory it made itself, and when the port belongs to another program it stops before changing anything.

Three things the script leaves to you:

1. **HTTPS.** As installed, the server answers this machine only. For other machines, see "Agents on other machines".
2. **The administrator password of the web interface.** When you want to administer from the browser, set it with the command the script prints at the end.
3. **The machines where agents run.** They have a script of their own; see the next section.

### The machine of an agent

Copy this repository and the token file written on the server to the machine where the agent (Codex, Claude Code) runs, and as the account the agent runs as (not root) run, in the repository:

```sh
./scripts/setup-agent.sh --url https://kb.example.com --token-file ./my-agent.token
```

It does three things:

- It installs the command line `llmwiki` into `~/.local/share/llmwiki` and links it into a directory on the PATH (`~/.local/bin`, `~/bin`, or a writable `/usr/local/bin`, in that order). When none of them is on the PATH it links into `~/.local/bin` and tells you which line to add to your shell's start-up file.
- It logs in with the token. The server checks the token before anything is saved, and the token then lives in the command line's own configuration file, which only you can read. After a successful login the token file can be deleted.
- It installs the skill for the agents it finds on the machine (Codex when there is `~/.codex`, Claude Code when there is `~/.claude`), or for the ones named with `--agent codex`. An installed skill that differs from the one of this version is replaced, because the skill and the command line are written for each other.

With the agent on the same machine as the server it is the same command, with `http://127.0.0.1:8787` as the address. The script can be run again: without `--url` it only brings the command line and the skill up to date and leaves the login alone. `--dry-run` only prints what would be done.

### Agents on other machines

The server itself speaks plain HTTP, and an agent's token travels with every request, so **access from another machine needs TLS**. Two ways:

- **Docker with Caddy**: point a host name at the server, open ports 80 and 443, then

  ```sh
  LLMWIKI_DOMAIN=kb.example.com docker compose --profile https up -d
  ```

  Caddy obtains and renews the certificate, and agents log in to `https://kb.example.com`.
- **Your own reverse proxy or a private network**: forward to `127.0.0.1:8787`.

`llmwiki` refuses to send a token over plain HTTP to any address but this machine; inside a network you trust, add `--insecure-http`.

The web interface is at the same address. With a reverse proxy of your own, have it pass `Host` on unchanged and start the server with `--trust-proxy` (the Docker setup with Caddy does both).

### Running under systemd

```sh
llmwiki-server systemd-unit --data /var/lib/llmwiki --user llmwiki
```

The command only prints a unit file and the steps to install it; it changes nothing, and is there for installing by hand. The script above uses what it prints. The service runs as its own account, and only that account can read the data directory. Options of `start`, such as `--trust-proxy` or `--rate-limit 600`, can be added to this command and end up in the unit file.

### Where admin commands run

Every `llmwiki-server admin …` command talks to the running server through a local socket in the data directory, so it runs on the server, as the account the server runs as. By default the admin API is not on the network port, and there is no admin token.

To manage the server from the web interface, set an administrator password on the server first (see [Web interface](#web-interface)). The password can be removed at any time, and with it every way of administering over the network. Purging content, replacing the compile rules, and backup and restore are only ever done on the server.

## Day-to-day administration

```sh
# spaces and agents
llmwiki-server admin space list
llmwiki-server admin agent list
llmwiki-server admin grant set my-agent --space manual --role read     # read | write | none
llmwiki-server admin token issue my-agent --token-file ./new.token
llmwiki-server admin token revoke my-agent --all

# withdrawing and purging
llmwiki-server admin raw archive --space manual --path policies/old.md   # can be undone; entries citing it are hidden
llmwiki-server admin raw purge --space manual --path notes/secret.md --with-entries --yes
                                                                         # cannot be undone; the bytes on disk go too

# usage and records
llmwiki-server admin stats --space manual --days 30
llmwiki-server admin withdrawn --space manual        # archived sources, hidden or archived entries
llmwiki-server admin audit --limit 50                # the most recent audit events

# tags
llmwiki-server admin tag list --space manual
llmwiki-server admin tag rename policy rules --space manual   # tags under it follow; merges into an existing tag
llmwiki-server admin tag delete scratch --space manual --yes
```

All of them take `--data DIR`, or the environment variable `LLMWIKI_DATA_DIR`.

**What a purge does not reach.** A purge erases what is in the database. Backups made earlier still hold the content, and copies an agent has already fetched cannot be recalled. When something has to be gone for good, delete the old backups as well and tell the people who used it.

### Compile rules

When compiling, an agent follows rules the server hands out: which kinds of entries to write, how to divide a source into entries, how to cite, how to read a long source. The built-in rules come in Chinese and English:

```sh
llmwiki-server admin rules show --out rules.md      # the rules in force
llmwiki-server admin rules reset --lang en          # the built-in English rules
llmwiki-server admin rules set --rules-version team-v1 --file rules.md --config config.json
```

A replacement needs a new version name; a name is never used twice. The exported text carries the old version name in its title: change it along with the content, or agents will read the old name there. Once the rules change, compiles in progress are asked to read them again.

## Tags, relations and the graph

**Tags** classify entries and sources, for filtering. An agent tags the entries it compiles as the rules say; a batch of sources can be tagged on import; and tags can be added and removed at any time:

```sh
llmwiki raw import ./docs/hr --tag policy/hr       # every source of this import carries the tag
llmwiki tag add common --wiki travel-expenses      # tag one entry
llmwiki tag list                                   # the tags in use in the space, with counts
llmwiki query --tag policy -- annual leave         # search only what carries the tag
```

`/` makes a hierarchy: a filter for `policy` includes `policy/hr`. Changing tags writes no new revision and never makes a compile in progress conflict.

**Relations** connect entries. Besides `[[entry]]` links in the text and "related entries", an agent can record a relation with a name and a direction, such as "Travel expenses depends on Hotel rates". Each one names the source that says so; when that source stops being a source of the entry, the relation goes with it. Seven kinds come built in (depends on, is part of, uses, causes, is owned by, is similar to, conflicts with), and the configuration of the compile rules can change the list.

**The graph** draws those connections:

```sh
llmwiki graph                                      # the best-connected entries
llmwiki graph --focus travel-expenses --depth 2    # two steps around one entry
llmwiki graph --format mermaid                     # as Mermaid or DOT, to paste into a document
```

The "Graph" page of the web interface shows the same, to look at and click through.

## Web interface

The server comes with a web interface; there is nothing more to install or build. Point a browser at the server.

**Two ways to sign in.**

| Sign in with | What you can do |
|---|---|
| An agent's access token | What the token can: search and read the spaces it is granted, see tags, the graph and the maintenance view; with write access, add and remove tags. |
| The administrator password | Browse every space, and manage spaces, agents, tokens and grants, archive and restore, tidy tags, see usage and the audit trail. |

There is no administrator password by default, and until one is set nobody can sign in as administrator over the network. Set it on the server:

```sh
llmwiki-server admin web password            # generates one and shows it this once
llmwiki-server admin web password --password-stdin < ./password.txt   # or one of your own
llmwiki-server admin web disable             # removes the password and ends every administrator session
llmwiki-server admin web status
```

**What the administrator cannot do from the web.** Purging content, replacing the compile rules, changing the administrator password, and backup and restore are done on the server only. They cannot be undone, or reach every agent at once, and should not be one browser session away. On the web the administrator reads content and does not write it: entries and sources are written by agents.

**For deployment.**

- The web interface is on by default; `llmwiki-server start --no-web` leaves it off, and the port then serves nothing but the API agents use.
- Signing in from another machine needs HTTPS: a sign-in over plain HTTP is refused. Inside a network you trust, start the server with `--web-insecure-http`.
- Behind a reverse proxy, add `--trust-proxy`, so that the limit on failed sign-ins counts by the real address of the caller.
- A session opened with a token ends after 12 hours without use or after 7 days; an administrator session after 1 hour and 12 hours. Revoking a token ends the sessions opened with it at once.
- Entries and sources come from documents of many hands, and the page shows them as text only: it runs no script from them, loads no image from them, and follows external links only to http, https and mailto.

## MCP

Clients that cannot run commands can query the knowledge base through MCP. `llmwiki mcp` is a read-only MCP server on standard input and output, using the address and token saved by `llmwiki login`:

```sh
claude mcp add llmwiki -- llmwiki mcp            # Claude Code
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.llmwiki]
command = "llmwiki"
args = ["mcp"]
```

```json
{
  "mcpServers": {
    "llmwiki": { "command": "llmwiki", "args": ["mcp"] }
  }
}
```

The last form is the one Claude Desktop and most other clients read. To keep it to one space, add `"--space", "manual"` to the arguments.

It offers search, reading entries and sources, listing entries and tags, the graph and the maintenance view. Importing and compiling are not part of it: they need files and a process in steps, and stay with the `llmwiki` command and the skill.

## Backup, restore and upgrade

```sh
llmwiki-server backup --data ~/llmwiki-data                     # also while the server runs
llmwiki-server restore --from BACKUP.db --data ~/llmwiki-new --previous ~/llmwiki-data
```

A backup is a complete copy of one moment in the past. Restoring follows three rules:

1. **Only into a new or empty directory.** The directory in use is left alone, to go back to.
2. **Every token in the backup is revoked.** Tokens revoked and access withdrawn after the backup are still valid inside it; issue new tokens after a restore.
3. **With `--previous`** (the data directory the backup was taken from), purges made after the backup and grants removed or lowered since are applied again, and sources and entries archived since are listed for review. Without it, all of that comes back with the restore, and the command lists the spaces to review one by one.

To upgrade: stop the server, install the new version, run `llmwiki-server init` once. It backs up first, then upgrades the database. Where `scripts/setup-server.sh` did the installation, update the repository and run the script again: it does all of these steps. Databases only move forward. When the release notes say the index has to be rebuilt, run `llmwiki-server reindex` while the server is stopped.

To take a whole space with you:

```sh
llmwiki export --out ./export --space manual
```

You get the sources at their paths, the entries as Markdown with front matter that records the path and revision of every source, and a manifest. The file names are safe on Windows, macOS and Linux.

## Privacy and security

- **No telemetry.** Neither the server nor the CLI sends anything to the project or to any third party. Data moves between your server and the agents you authorised, and nowhere else.
- **What an agent retrieves goes into its model's context**, and from there wherever that agent and its model provider take it. Keep that in mind when granting read access.
- **Tokens are stored as digests.** A token is shown once, when issued; the audit trail holds object ids and who acted, never document content, paths or tokens.
- **Queries are not logged by default.** The access log has routes, status codes and timings; `start --log-queries` adds the text of queries, in a log file that no purge reaches.
- **The database is not encrypted.** The data directory and its files are readable by the server's account only; for encryption at rest, use an encrypted disk or volume.
- **Web sessions.** Signing in gives the browser a cookie that scripts cannot read, and the server keeps only a digest of it; neither token nor password stays in the page. A request that changes something must carry a value of that session and come from a page of this server, so another site cannot use your sign-in. The administrator password is stored as a scrypt hash, and repeated wrong attempts are turned away for a while. Restoring a backup clears every session and the administrator password.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Which model

Compiling (reading sources, writing entries) asks more of a model than querying. This is what was measured with the evaluation corpus: 30 documents, one of them about 30,000 tokens long and read in chunks. Each model started from an empty knowledge base, compiled everything following the skill, and then answered 20 fixed questions.

| Model (and the agent it ran in) | Entries | Of 139 prepared questions, answerable from the entries: scored mechanically / after reading the failures | Submissions the server refused | 20 questions answered end to end |
|---|---:|---:|---:|---:|
| Claude Sonnet 5.5 (Claude Code) | 109 | 139 / 139 | 0 | all right, 30 queries |
| Claude Haiku 5.5 (Claude Code) | 130 | 137 / 139 | 5, all accepted once corrected | all right, 42 queries |
| Codex (reporting its model as GPT-6) | 74 | 127 / 139 | 1, accepted once corrected | all right, 31 queries |

- **All three work, and they write very differently.** Codex compresses: its entries come to a little over four tenths of the text of the other two, and keep nearly the same share of the sources' figures (82% against 85% and 84%). The mechanical score misses about one in ten for writing like that, which is why the table also gives the result after each failure was read; two of Codex's answers lack one detail each.
- **A small model gets there, in more rounds.** One of Haiku's submissions was refused for leaving two sections of a source out, three were stopped as possible duplicates of existing entries, and 9 aliases were also names of other entries. Of the three "sections missing" warnings it received, two were real omissions, and it added the content.
- **A small model is enough for querying.** Six of the twenty questions were put in other words than the documents use, and two have no answer in the knowledge base; all three models got all of them right. When a first query found nothing, they asked again in the documents' own terms, as the skill tells them to.
- None of the models wrote a figure that is in no source. Sonnet and Haiku each stated one fact from another source in an entry without citing that source; Codex did not.

The scoring is mechanical (whether the facts are there, not how well an entry is written); how it works, how it leans for different ways of writing, and how to reproduce it is in [eval/README.md](eval/README.md).

## Size and speed

One measurement, not a promise. The machine is a Mac with an Apple M4 Pro (the server is single-threaded and uses one core); the knowledge base holds 10,000 sources and 10,000 entries, and everything goes over HTTP:

| | Median | P95 |
|---|---:|---:|
| Query, idle server, 1 client | 17 ms | 62 ms |
| Query, 8 clients at once | 132 ms | 277 ms |
| Query, while one agent keeps importing and compiling | 96 ms | 318 ms |
| Import one source | 2 ms | 4 ms |
| Compile context for 5 sources | 101 ms | 148 ms |
| Submit 5 entries | 106 ms | 186 ms |

- The database file is 136 MB, five times the text of the sources and entries (27 MB); the server process holds about 160 MB of memory.
- Restart until ready: 0.13 s. Offline reindex: 3.8 s. Backup: 0.8 s.
- Submitting entries gets slower in proportion to the number of entries (about 0.18 s per submission at 10,000), because every new entry is compared with every existing name for duplicates. Measure first before going to hundreds of thousands.

The documents are synthetic, with sentences drawn from the evaluation corpus. To reproduce: `node packages/server/bench/scale.ts --docs 10000`.

## Scope of the first version

In it: import and versions, compiling with content checks, search, spaces and grants for several agents, withdrawing and purging, backup and restore, export; tags, typed relations between entries and the graph, the web interface, a read-only MCP server.

Not in it:

- Importing and compiling through MCP; editing entries in the web interface.
- Vector search. Retrieval matches words and ranks by rules; a question that paraphrases the text is found less often than one that shares its wording. The skill has agents retry with other keywords.
- English stemming.
- Running the server natively on Windows (use Docker).

**What has been run.** So far the server and the CLI have been run and tested on macOS (Apple Silicon) only, under Node 22 and 26. Linux, the Docker image, and the CLI on Windows are supported by design and not yet tested. The setup script `scripts/setup-server.sh`, in its mode without a service manager, and the script for the machine of an agent, `scripts/setup-agent.sh`, have been run for real on macOS; its systemd and Docker modes have only been through automated tests with stand-ins for `systemctl`, `useradd`, `docker` and the like (with a real server behind them), not on a real Linux machine or a real Docker. The web interface has been tried in a Chromium-based browser only, at an address of this machine; access through HTTPS and a reverse proxy is covered by automated tests and has not been tried on a real deployment. The MCP server is written to the public specification, covered by automated tests, and has been used from Codex (all eight tools were called); the configuration for Claude Code and Claude Desktop follows their formats and has not been tried one by one.

## Development

```sh
git clone <this repository> && cd llmwiki
npm install
npm test
npx llmwiki-server init --data ./data && npx llmwiki-server start --data ./data
```

The sources are TypeScript that Node runs as it is; development needs no build. See [CONTRIBUTING.md](CONTRIBUTING.md) for layout and conventions, and [eval/README.md](eval/README.md) for the evaluation corpus and scoring.

Why it is built this way (how the data stays consistent, how retrieval works, the strongest objection to each main decision, and what is known to fall short) is in the [design notes](docs/design.md), which are in Chinese.

## License

No license has been chosen yet; one will be added before the first public release. Until then this repository grants no permission to use, copy or distribute it.
