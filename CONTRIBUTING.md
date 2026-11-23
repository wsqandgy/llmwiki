# Contributing

## Setting up

Node 22.18 or newer is all that is needed. There are no runtime dependencies and no build
step for development: Node runs the TypeScript sources as they are.

```sh
npm install          # TypeScript and the Node type definitions, for type checking only
npm test             # every test, with the built-in test runner
npm run typecheck
```

Run the tests on the oldest and the newest Node you have before sending a change; the
project supports every release from 22.18 on, and `node:sqlite` has changed between them.

## Layout

```text
packages/contracts   request, response and error shapes shared by server and CLI
packages/server      llmwiki-server: HTTP API, admin socket, storage, retrieval
  migrations/        numbered SQL files; applied in order, never edited after release
  rules/             the built-in compile rules, Chinese and English
  web/               the web interface: one page, plain JavaScript modules and a stylesheet,
                     served as they are (no build step, no dependencies)
  bench/             retrieval and scale benchmarks
packages/cli         llmwiki: what an agent runs
skills/              the skill that tells an agent how to use the CLI
eval/                public evaluation corpus, questions and scorers
docs/                design notes: why it is built this way (in Chinese)
test/e2e/            the whole path with the real server and the real CLI
scripts/             package build, install smoke test, release check, server and agent setup
```

## Conventions

- **TypeScript that Node can run directly**: erasable syntax only (no enums, namespaces or
  parameter properties), relative imports with the `.ts` extension, `import type` for
  types.
- **No runtime dependencies.** If something seems to need one, open an issue first.
- **The server never calls a model.** Reading and writing is the agent's work; the server
  stores, checks and retrieves.
- **Comments say why**, as statements about the code as it is. Not what changed, not who
  asked.
- **A schema change is a new migration file.** A released migration is never edited: its
  checksum is recorded in every database that ran it.
- **A change to the tokenizer** changes what is in every index: raise `TOKENIZER_VERSION`,
  and say so in the changelog, because every installation has to run `reindex`.
- **Errors meant for an agent** carry a stable `code`; the CLI and the skill tell agents
  what to do by that code. A new code needs a row in the skill's table.
- **The web page builds nodes, never markup.** No `innerHTML` or anything like it, no inline
  script or style, nothing loaded from another origin; entries and sources are shown as
  text, whoever wrote them. A test checks all of this, and every text of the interface
  exists in both languages (`web/assets/i18n.js`).

## Retrieval changes

`eval/` holds the questions the ranking is judged by, split in two. Tune on `tune`:

```sh
node packages/server/bench/retrieval.ts --split tune --misses
```

Do not look at the misses of `holdout` while changing the ranking; it exists to tell
whether a change generalises. Report both splits in the pull request, before and after.

## The evaluation corpus

Everything under `eval/corpus` is fiction written for this project. Additions must be
original, must not copy or adapt any real organisation's documents, and must not contradict
the documents already there unless the contradiction is the point (see the groups in
`eval/README.md`). Run `node eval/validate.mjs` after changing anything in `eval/`.

## Before a release

```sh
npm run test:package             # builds the packages, installs them from tarballs, runs first use
node scripts/release-check.mjs   # nothing private in git (files and commits), in the packages, or in the image
```

## What does not belong in this repository

Material from an employer or a customer, in any form: documents, data, names of internal
systems, or code written for someone else. Example content is invented. Keep the names
that must not appear in a local `.release-denylist`; the release check looks for them.
