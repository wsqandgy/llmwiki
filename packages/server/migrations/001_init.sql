-- Core tables: identity, sources, wiki entries, provenance, receipts and audit.
--
-- Conventions
--   * Times are UTC ISO-8601 strings.
--   * Ids are opaque strings. Content tables are keyed by (space_id, id) so that composite
--     foreign keys make cross-space references impossible, not merely unchecked.
--   * `rev` grows only when content changes; `state_seq` grows on every change to the object
--     (new revision, archive, hide, restore, purge) and is what concurrency checks compare.
--   * Version rows are never overwritten. Purging blanks their content but keeps the row.

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

-- ---------------------------------------------------------------------------
-- Identity and grants
-- ---------------------------------------------------------------------------

CREATE TABLE spaces (
  id          TEXT PRIMARY KEY,
  -- Short name used on the command line. Renamable; `all` is reserved for cross-space queries.
  name        TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 64 AND name <> 'all'),
  -- Logical bytes: UTF-8 size of every source version and wiki revision body. NULL = unlimited.
  quota_bytes INTEGER CHECK (quota_bytes IS NULL OR quota_bytes >= 0),
  used_bytes  INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  created_at  TEXT NOT NULL
) STRICT;

CREATE TABLE agents (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 64),
  -- Who the agent belongs to (a name or contact). Copied into audit rows at write time.
  owner_note  TEXT NOT NULL DEFAULT '',
  quota_bytes INTEGER CHECK (quota_bytes IS NULL OR quota_bytes >= 0),
  used_bytes  INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  created_at  TEXT NOT NULL
) STRICT;

CREATE TABLE credentials (
  id           TEXT PRIMARY KEY,
  agent_id     TEXT NOT NULL REFERENCES agents (id),
  -- Digest of a random high-entropy token. The token itself is never stored.
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
) STRICT;

CREATE INDEX credentials_by_agent ON credentials (agent_id);

CREATE TABLE space_grants (
  agent_id   TEXT NOT NULL REFERENCES agents (id),
  space_id   TEXT NOT NULL REFERENCES spaces (id),
  role       TEXT NOT NULL CHECK (role IN ('read', 'write')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, space_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX space_grants_by_space ON space_grants (space_id);

-- ---------------------------------------------------------------------------
-- Sources ("raw" Markdown) and their versions
-- ---------------------------------------------------------------------------

CREATE TABLE raw (
  space_id      TEXT NOT NULL REFERENCES spaces (id),
  id            TEXT NOT NULL,
  -- Normalised logical path. Becomes `purged/<id>` when the source is purged.
  path          TEXT NOT NULL CHECK (length(path) > 0),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'purged')),
  current_rev   INTEGER NOT NULL CHECK (current_rev >= 1),
  state_seq     INTEGER NOT NULL CHECK (state_seq >= 1),
  -- Highest revision a compile has marked `done` or `no_output`. 0 = never compiled.
  processed_rev INTEGER NOT NULL DEFAULT 0 CHECK (processed_rev >= 0 AND processed_rev <= current_rev),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (space_id, id),
  UNIQUE (space_id, path),
  -- Deferred: the head row and its first version are inserted in the same transaction.
  FOREIGN KEY (space_id, id, current_rev)
    REFERENCES raw_versions (space_id, raw_id, rev) DEFERRABLE INITIALLY DEFERRED
) STRICT;

-- Sources waiting to be compiled, for the maintenance view.
CREATE INDEX raw_pending ON raw (space_id, id) WHERE status = 'active' AND processed_rev < current_rev;

CREATE TABLE raw_versions (
  space_id         TEXT NOT NULL,
  raw_id           TEXT NOT NULL,
  rev              INTEGER NOT NULL CHECK (rev >= 1),
  title            TEXT NOT NULL,
  -- UTF-8 text with the BOM removed and line endings normalised to LF.
  body             TEXT NOT NULL,
  -- SHA-256 of `body`. Empty once purged.
  content_hash     TEXT NOT NULL,
  bytes            INTEGER NOT NULL CHECK (bytes >= 0),
  imported_by      TEXT NOT NULL REFERENCES agents (id),
  imported_by_name TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  purged_at        TEXT,
  PRIMARY KEY (space_id, raw_id, rev),
  FOREIGN KEY (space_id, raw_id) REFERENCES raw (space_id, id)
) STRICT;

-- Finds other sources with identical content when choosing compile candidates.
CREATE INDEX raw_versions_by_hash ON raw_versions (space_id, content_hash);

-- ---------------------------------------------------------------------------
-- Wiki entries and their revisions
-- ---------------------------------------------------------------------------

CREATE TABLE wiki (
  space_id      TEXT NOT NULL REFERENCES spaces (id),
  id            TEXT NOT NULL,
  -- Normalised and fixed at creation. Becomes `purged-<id>` when revisions are purged.
  slug          TEXT NOT NULL CHECK (length(slug) > 0),
  -- hidden: a cited source was archived or purged. archived: an administrator's decision.
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden', 'archived')),
  hidden_reason TEXT CHECK (hidden_reason IS NULL OR hidden_reason IN ('source_archived', 'source_purged')),
  current_rev   INTEGER NOT NULL CHECK (current_rev >= 1),
  state_seq     INTEGER NOT NULL CHECK (state_seq >= 1),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (space_id, id),
  UNIQUE (space_id, slug),
  CHECK ((status = 'hidden') = (hidden_reason IS NOT NULL)),
  FOREIGN KEY (space_id, id, current_rev)
    REFERENCES wiki_versions (space_id, wiki_id, rev) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE INDEX wiki_by_status ON wiki (space_id, status, id);

CREATE TABLE wiki_versions (
  space_id          TEXT NOT NULL,
  wiki_id           TEXT NOT NULL,
  rev               INTEGER NOT NULL CHECK (rev >= 1),
  -- One of the entry types defined by the compile rules; validated by the server, not here,
  -- so that a rules change does not need a schema change.
  type              TEXT NOT NULL,
  entity_type       TEXT,
  title             TEXT NOT NULL,
  aliases           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases)),
  summary           TEXT NOT NULL DEFAULT '',
  -- How well-founded the entry is: a stable value from the compile rules, for the types that need one.
  evidence          TEXT,
  -- One sentence on the entry's current standing, in the entry's own language.
  judgment          TEXT,
  body              TEXT NOT NULL,
  bytes             INTEGER NOT NULL CHECK (bytes >= 0),
  rules_version     TEXT NOT NULL,
  -- Reasons recorded with the revision: shrinkReason, confirmNew, removed sources, purge markers.
  change_notes      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(change_notes)),
  -- Compile request that produced this revision; NULL for revisions written by the server itself.
  request_id        TEXT,
  author_id         TEXT NOT NULL REFERENCES agents (id),
  -- Snapshots: later edits to the agent do not rewrite history.
  author_name       TEXT NOT NULL,
  author_owner_note TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  purged_at         TEXT,
  PRIMARY KEY (space_id, wiki_id, rev),
  FOREIGN KEY (space_id, wiki_id) REFERENCES wiki (space_id, id)
) STRICT;

-- ---------------------------------------------------------------------------
-- Provenance and links, per wiki revision
-- ---------------------------------------------------------------------------

-- One row per source per revision: a revision cites exactly one version of each source.
CREATE TABLE wiki_sources (
  space_id TEXT NOT NULL,
  wiki_id  TEXT NOT NULL,
  wiki_rev INTEGER NOT NULL,
  raw_id   TEXT NOT NULL,
  raw_rev  INTEGER NOT NULL,
  PRIMARY KEY (space_id, wiki_id, wiki_rev, raw_id),
  FOREIGN KEY (space_id, wiki_id, wiki_rev) REFERENCES wiki_versions (space_id, wiki_id, rev),
  FOREIGN KEY (space_id, raw_id, raw_rev) REFERENCES raw_versions (space_id, raw_id, rev)
) STRICT, WITHOUT ROWID;

-- "Which entries cite this source?" for archive cascades and the maintenance view.
CREATE INDEX wiki_sources_by_raw ON wiki_sources (space_id, raw_id, wiki_id, wiki_rev);

CREATE TABLE wiki_links (
  space_id   TEXT NOT NULL,
  wiki_id    TEXT NOT NULL,
  wiki_rev   INTEGER NOT NULL,
  to_wiki_id TEXT NOT NULL,
  -- mention: a [[slug]] link in the body. related: a weak relation declared in the draft.
  link_type  TEXT NOT NULL CHECK (link_type IN ('mention', 'related')),
  PRIMARY KEY (space_id, wiki_id, wiki_rev, to_wiki_id, link_type),
  CHECK (to_wiki_id <> wiki_id),
  FOREIGN KEY (space_id, wiki_id, wiki_rev) REFERENCES wiki_versions (space_id, wiki_id, rev),
  FOREIGN KEY (space_id, to_wiki_id) REFERENCES wiki (space_id, id)
) STRICT, WITHOUT ROWID;

CREATE INDEX wiki_links_by_target ON wiki_links (space_id, to_wiki_id, wiki_id, wiki_rev);

-- ---------------------------------------------------------------------------
-- Receipts and audit
-- ---------------------------------------------------------------------------

-- Written in the same transaction as the content, so a retried request returns the
-- original result instead of writing twice.
CREATE TABLE compile_receipts (
  space_id       TEXT NOT NULL REFERENCES spaces (id),
  actor_id       TEXT NOT NULL REFERENCES agents (id),
  request_id     TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  result         TEXT NOT NULL CHECK (json_valid(result)),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (space_id, actor_id, request_id)
) STRICT, WITHOUT ROWID;

-- No foreign keys: audit rows must survive whatever happens to the objects they describe.
CREATE TABLE audit_events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  at               TEXT NOT NULL,
  actor_kind       TEXT NOT NULL CHECK (actor_kind IN ('admin', 'agent', 'system')),
  actor_id         TEXT,
  actor_name       TEXT,
  actor_owner_note TEXT,
  action           TEXT NOT NULL,
  space_id         TEXT,
  target_kind      TEXT,
  target_id        TEXT,
  target_rev       INTEGER,
  request_id       TEXT,
  -- Never holds document content: purge must not have to scrub the audit trail.
  detail           TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail))
) STRICT;

CREATE INDEX audit_events_by_space ON audit_events (space_id, id);
CREATE INDEX audit_events_by_target ON audit_events (target_kind, target_id, id);
