-- Full-text search projection and query statistics.
--
-- Business tables are the truth; everything here can be rebuilt from them (`reindex`).
-- Only the current content of active objects is indexed. A search row is replaced in the
-- same transaction that changes the object, so a rollback can never leave an orphan.
--
-- Token text is produced by the server's own tokenizer and stored space-separated, so the
-- FTS5 tokenizer only has to split on spaces. The tables are contentless: token text is
-- never shown, excerpts are cut from the original Markdown at query time.

-- One row per active wiki entry. `doc_id` is the rowid of the matching `wiki_fts` row.
CREATE TABLE wiki_search (
  doc_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id    TEXT NOT NULL,
  wiki_id     TEXT NOT NULL,
  rev         INTEGER NOT NULL,
  -- Which unigrams each field contains; decides whether a field covers enough of a query.
  sig_title   TEXT NOT NULL DEFAULT '',
  sig_aliases TEXT NOT NULL DEFAULT '',
  sig_lead    TEXT NOT NULL DEFAULT '',
  sig_summary TEXT NOT NULL DEFAULT '',
  sig_body    TEXT NOT NULL DEFAULT '',
  UNIQUE (space_id, wiki_id),
  FOREIGN KEY (space_id, wiki_id, rev) REFERENCES wiki_versions (space_id, wiki_id, rev)
) STRICT;

CREATE VIRTUAL TABLE wiki_fts USING fts5(
  title,
  aliases,
  -- slug, judgment and the opening paragraph
  lead,
  summary,
  body,
  -- single-character tokens of the head fields, for one-character queries
  head_uni,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 0'
);

-- Normalised slug, title and aliases of current revisions, for exact-name lookups:
-- the strongest retrieval signal, and the duplicate check when an entry is created.
CREATE TABLE wiki_names (
  space_id TEXT NOT NULL,
  name_key TEXT NOT NULL,
  wiki_id  TEXT NOT NULL,
  source   TEXT NOT NULL CHECK (source IN ('slug', 'title', 'alias')),
  PRIMARY KEY (space_id, name_key, wiki_id, source),
  FOREIGN KEY (space_id, wiki_id) REFERENCES wiki (space_id, id)
) STRICT, WITHOUT ROWID;

CREATE INDEX wiki_names_by_wiki ON wiki_names (space_id, wiki_id);

-- One row per active source. `doc_id` is the rowid of the matching `raw_fts` row.
CREATE TABLE raw_search (
  doc_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id  TEXT NOT NULL,
  raw_id    TEXT NOT NULL,
  rev       INTEGER NOT NULL,
  sig_title TEXT NOT NULL DEFAULT '',
  sig_path  TEXT NOT NULL DEFAULT '',
  sig_body  TEXT NOT NULL DEFAULT '',
  UNIQUE (space_id, raw_id),
  FOREIGN KEY (space_id, raw_id, rev) REFERENCES raw_versions (space_id, raw_id, rev)
) STRICT;

CREATE VIRTUAL TABLE raw_fts USING fts5(
  title,
  path,
  body,
  head_uni,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 0'
);

-- Per space, agent and UTC day. Query text is not recorded here.
CREATE TABLE query_stats (
  space_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  day      TEXT NOT NULL,
  queries  INTEGER NOT NULL DEFAULT 0,
  -- Queries that returned nothing from this space.
  misses   INTEGER NOT NULL DEFAULT 0,
  total_ms INTEGER NOT NULL DEFAULT 0,
  max_ms   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (space_id, agent_id, day)
) STRICT, WITHOUT ROWID;
