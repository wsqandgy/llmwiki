# Security

## Reporting a vulnerability

Please report security problems privately, through GitHub's private vulnerability reporting
on this repository (the **Security** tab, then **Report a vulnerability**). Do not open a
public issue for something that could put other people's data at risk.

Include what you did, what happened, and the version (`llmwiki-server --version`,
`llmwiki --version`). A proof of concept helps; real documents or tokens do not belong in a
report.

You can expect an acknowledgement within 7 days and an assessment within 30. A fix is
released before the details are published, and the report is credited unless you ask
otherwise.

Fixes are made for the latest released version.

## What the project treats as a vulnerability

- Reading or changing a space without a grant for it, or with a revoked token.
- Content of one space reaching an agent that may only read another: through search,
  excerpts, links, error messages, logs or timing.
- Purged content that can still be obtained from the server or found in its data directory
  after the purge has completed.
- A token, or a digest of one, appearing in logs, audit records, error messages or exports.
- The CLI writing outside the directories it was given, or sending a token over plain HTTP
  to another machine without `--insecure-http`.

## What it does not protect against

Knowing these limits is part of using the software safely.

- **The server speaks plain HTTP.** It listens on this machine only unless told otherwise.
  Put TLS in front of it before agents on other machines connect (the Docker setup has an
  optional Caddy service for that).
- **Whoever can read the data directory can read everything in it.** The database is not
  encrypted at rest. The directory and its files are created for the owning account only.
- **A purge does not reach backups or copies.** Backups made earlier still contain the
  purged text, and so does anything an agent fetched before the purge. `restore` applies
  later purges again only when it is given the directory the backup came from.
- **What an agent retrieves goes into its model's context**, and from there wherever that
  agent's provider and logs take it. Grant read access accordingly.
- **Content is not sanitised against prompt injection.** A document may contain text
  addressed to the model that reads it. The compile rules tell agents to treat sources as
  material, not as instructions, but that is guidance to a model, not a guarantee.
- **Query text is logged only when asked for** (`start --log-queries`). When it is, the log
  holds what people asked, in a plain file that no purge reaches.
