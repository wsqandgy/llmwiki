-- Tags on entries and sources, and typed relations between entries.

-- ---------------------------------------------------------------------------
-- Tags
-- ---------------------------------------------------------------------------

-- A tag classifies an object; it is not part of any revision. Changing tags writes no
-- revision and leaves `state_seq` alone: a tag does not change what an entry says, and
-- tidying tags must not make an agent's compile conflict.
--
-- There is no register of tags. A tag exists while something carries it.

CREATE TABLE wiki_tags (
  space_id   TEXT NOT NULL,
  wiki_id    TEXT NOT NULL,
  -- Folded form, for comparing. `tag` is the spelling first used in the space.
  tag_key    TEXT NOT NULL CHECK (length(tag_key) > 0),
  tag        TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space_id, wiki_id, tag_key),
  FOREIGN KEY (space_id, wiki_id) REFERENCES wiki (space_id, id)
) STRICT, WITHOUT ROWID;

CREATE INDEX wiki_tags_by_tag ON wiki_tags (space_id, tag_key, wiki_id);

CREATE TABLE raw_tags (
  space_id   TEXT NOT NULL,
  raw_id     TEXT NOT NULL,
  tag_key    TEXT NOT NULL CHECK (length(tag_key) > 0),
  tag        TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space_id, raw_id, tag_key),
  FOREIGN KEY (space_id, raw_id) REFERENCES raw (space_id, id)
) STRICT, WITHOUT ROWID;

CREATE INDEX raw_tags_by_tag ON raw_tags (space_id, tag_key, raw_id);

-- ---------------------------------------------------------------------------
-- Typed relations, per wiki revision
-- ---------------------------------------------------------------------------

-- "This entry depends on that one." The type is one of those the compile rules define;
-- like entry types it is validated by the server, so a rules change needs no schema change.
CREATE TABLE wiki_relations (
  space_id      TEXT NOT NULL,
  wiki_id       TEXT NOT NULL,
  wiki_rev      INTEGER NOT NULL,
  to_wiki_id    TEXT NOT NULL,
  relation_type TEXT NOT NULL CHECK (length(relation_type) > 0),
  PRIMARY KEY (space_id, wiki_id, wiki_rev, to_wiki_id, relation_type),
  CHECK (to_wiki_id <> wiki_id),
  FOREIGN KEY (space_id, wiki_id, wiki_rev) REFERENCES wiki_versions (space_id, wiki_id, rev),
  FOREIGN KEY (space_id, to_wiki_id) REFERENCES wiki (space_id, id)
) STRICT, WITHOUT ROWID;

CREATE INDEX wiki_relations_by_target ON wiki_relations (space_id, to_wiki_id, wiki_id, wiki_rev);

-- The sources that say so: one row for each. The second foreign key is the rule that a
-- relation can only be supported by a source the same revision cites.
CREATE TABLE wiki_relation_sources (
  space_id      TEXT NOT NULL,
  wiki_id       TEXT NOT NULL,
  wiki_rev      INTEGER NOT NULL,
  to_wiki_id    TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  raw_id        TEXT NOT NULL,
  PRIMARY KEY (space_id, wiki_id, wiki_rev, to_wiki_id, relation_type, raw_id),
  FOREIGN KEY (space_id, wiki_id, wiki_rev, to_wiki_id, relation_type)
    REFERENCES wiki_relations (space_id, wiki_id, wiki_rev, to_wiki_id, relation_type),
  FOREIGN KEY (space_id, wiki_id, wiki_rev, raw_id)
    REFERENCES wiki_sources (space_id, wiki_id, wiki_rev, raw_id)
) STRICT, WITHOUT ROWID;
