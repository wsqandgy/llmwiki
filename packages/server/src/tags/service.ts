/**
 * Tags on entries and sources.
 *
 * A tag classifies an object and belongs to the object, not to a revision of it: changing
 * tags writes no revision and does not move `state_seq`. Changes are sets to add and sets
 * to remove, so repeating one is harmless and two callers do not undo each other.
 *
 * `/` makes a tag a child of another: a filter for `policy` also finds `policy/hr`.
 */
import {
  TAG_MAX_CHARS,
  TAG_MAX_PER_OBJECT,
  TAG_MAX_PER_REQUEST,
  type AdminTagChangeResponse,
  type TagChangeResponse,
  type TagListResponse,
  type TagTargetKind,
  type TagUsage,
} from '@llmwiki/contracts';

import { recordAudit, type AuditActor } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';

export interface TagDeps {
  db: Db;
  clock: Clock;
}

export interface Tag {
  /** As written, tidied. */
  tag: string;
  /** What two spellings of the same tag have in common. */
  key: string;
}

const TABLES = {
  wiki: { table: 'wiki_tags', id: 'wiki_id', object: 'wiki', byTag: 'wiki_tags_by_tag' },
  raw: { table: 'raw_tags', id: 'raw_id', object: 'raw', byTag: 'raw_tags_by_tag' },
} as const;

// A comma separates tags on a command line, `#` starts one in running text, and neither
// should be able to hide inside a name.
const FORBIDDEN = /[,#\p{Cc}\p{Cf}\p{Co}\p{Cn}]/u;

function invalid(message: string): ApiError {
  return new ApiError('invalid_request', message);
}

/** Tidies one tag and derives its key. Throws `invalid_request` naming what is wrong with it. */
export function normalizeTag(value: unknown, what = 'A tag'): Tag {
  if (typeof value !== 'string') throw invalid(`${what} must be a string`);
  const segments = value
    .normalize('NFKC')
    .split('/')
    .map((segment) => segment.replace(/\s+/gu, ' ').trim());
  if (segments.some((segment) => segment === '')) {
    throw invalid(`${what} must not be empty, and must not start or end with "/" or have an empty part between two "/"`);
  }
  const tag = segments.join('/');
  if (FORBIDDEN.test(tag)) throw invalid(`${what} must not contain a comma, "#" or control characters`);
  if (Array.from(tag).length > TAG_MAX_CHARS) throw invalid(`${what} must be at most ${TAG_MAX_CHARS} characters`);
  return { tag, key: tag.toLowerCase() };
}

/** A list of tags from a request, without repeats. `undefined` reads as an empty list. */
export function normalizeTagList(value: unknown, what: string): Tag[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid(`${what} must be a list of tags`);
  if (value.length > TAG_MAX_PER_REQUEST) throw invalid(`${what} may name at most ${TAG_MAX_PER_REQUEST} tags`);
  const byKey = new Map<string, Tag>();
  value.forEach((entry, index) => {
    const tag = normalizeTag(entry, `${what}[${index}]`);
    if (!byKey.has(tag.key)) byKey.set(tag.key, tag);
  });
  return [...byKey.values()];
}

/** Tags given in a query string: `tag=a&tag=b`, or `tag=a,b`. */
export function tagsFromQuery(query: URLSearchParams, name = 'tag'): Tag[] {
  const values = query.getAll(name).flatMap((value) => value.split(','));
  return normalizeTagList(values.length === 0 ? undefined : values, `"${name}"`);
}

/** True for the tag itself and for everything under it. */
const UNDER = (column: string, value: string): string =>
  `(${column} = ${value} OR substr(${column}, 1, length(${value}) + 1) = ${value} || '/')`;

export interface TagFilter {
  /** A condition to AND into a WHERE clause; empty when there is nothing to filter by. */
  sql: string;
  params: string[];
}

/**
 * Condition "the object carries every one of these tags". `space` and `id` are the SQL
 * expressions for the object's space and id in the surrounding query.
 */
export function tagFilter(kind: TagTargetKind, tags: readonly Tag[], space: string, id: string): TagFilter {
  if (tags.length === 0) return { sql: '', params: [] };
  const { table, id: idColumn } = TABLES[kind];
  const keys = JSON.stringify([...new Set(tags.map((tag) => tag.key))]);
  return {
    sql: ` AND NOT EXISTS (
             SELECT 1 FROM json_each(?) wanted
              WHERE NOT EXISTS (
                SELECT 1 FROM ${table} tg
                 WHERE tg.space_id = ${space} AND tg.${idColumn} = ${id} AND ${UNDER('tg.tag_key', 'wanted.value')}))`,
    params: [keys],
  };
}

/** The tags of several objects of one kind, each list in alphabetical order. */
export function readTagsOf(db: Db, spaceId: string, kind: TagTargetKind, ids: readonly string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  if (ids.length === 0) return found;
  const { table, id } = TABLES[kind];
  // Driven from the ids, and sorted here: asked to sort, SQLite would rather walk every tag of the space in order.
  const rows = db
    .all<{ id: string; key: string; tag: string }>(
      `SELECT tg.${id} AS id, tg.tag_key AS key, tg.tag AS tag
         FROM json_each(?) wanted
         CROSS JOIN ${table} tg ON tg.space_id = ? AND tg.${id} = wanted.value`,
      [JSON.stringify(ids), spaceId],
    )
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const row of rows) {
    const list = found.get(row.id);
    if (list) list.push(row.tag);
    else found.set(row.id, [row.tag]);
  }
  return found;
}

export function readTags(db: Db, spaceId: string, kind: TagTargetKind, id: string): string[] {
  return readTagsOf(db, spaceId, kind, [id]).get(id) ?? [];
}

/** How the space already spells this tag, if it has it. */
function knownSpelling(db: Db, spaceId: string, key: string): string | undefined {
  for (const { table, byTag } of Object.values(TABLES)) {
    // The index is named: left to choose, SQLite reads every tag of the space to find one.
    const row = db.get<{ tag: string }>(`SELECT tag FROM ${table} INDEXED BY ${byTag} WHERE space_id = ? AND tag_key = ? LIMIT 1`, [spaceId, key]);
    if (row) return row.tag;
  }
  return undefined;
}

export interface TagChange {
  added: number;
  removed: number;
  /** Every tag the object carries afterwards. */
  tags: string[];
}

/**
 * Adds and removes tags of one object. Must run inside a write transaction; the caller has
 * checked that the object exists and may be written to.
 */
export function applyTagChange(
  db: Db,
  spaceId: string,
  kind: TagTargetKind,
  id: string,
  add: readonly Tag[],
  remove: readonly Tag[],
  now: string,
): TagChange {
  const { table, id: idColumn } = TABLES[kind];
  const current = new Set(
    db.all<{ key: string }>(`SELECT tag_key AS key FROM ${table} WHERE space_id = ? AND ${idColumn} = ?`, [spaceId, id]).map((row) => row.key),
  );
  let removed = 0;
  for (const tag of remove) {
    if (!current.delete(tag.key)) continue;
    db.run(`DELETE FROM ${table} WHERE space_id = ? AND ${idColumn} = ? AND tag_key = ?`, [spaceId, id, tag.key]);
    removed += 1;
  }
  let added = 0;
  for (const tag of add) {
    if (current.has(tag.key)) continue;
    current.add(tag.key);
    if (current.size > TAG_MAX_PER_OBJECT) {
      throw new ApiError('invalid_request', `One ${kind === 'wiki' ? 'entry' : 'source'} may carry at most ${TAG_MAX_PER_OBJECT} tags`);
    }
    db.run(`INSERT INTO ${table} (space_id, ${idColumn}, tag_key, tag, created_at) VALUES (?, ?, ?, ?, ?)`, [
      spaceId,
      id,
      tag.key,
      knownSpelling(db, spaceId, tag.key) ?? tag.tag,
      now,
    ]);
    added += 1;
  }
  return { added, removed, tags: readTags(db, spaceId, kind, id) };
}

/** Takes every tag off an object whose content has been erased. Inside a write transaction. */
export function dropTags(db: Db, spaceId: string, kind: TagTargetKind, id: string): void {
  const { table, id: idColumn } = TABLES[kind];
  db.run(`DELETE FROM ${table} WHERE space_id = ? AND ${idColumn} = ?`, [spaceId, id]);
}

function parseTarget(body: Record<string, unknown>): { kind: TagTargetKind; id: string } {
  const kind = body['kind'];
  if (kind !== 'wiki' && kind !== 'raw') throw invalid('"kind" must be "wiki" or "raw"');
  const id = body['id'];
  if (typeof id !== 'string' || id === '') throw invalid('"id" must be the id of an entry or a source');
  return { kind, id };
}

/**
 * Changes the tags of one active entry or source. `guard` runs first inside the write
 * transaction, to re-check the caller against the state the write will see.
 */
export function changeTags(deps: TagDeps, spaceId: string, actor: AuditActor, body: Record<string, unknown>, guard?: () => void): TagChangeResponse {
  const { db, clock } = deps;
  const { kind, id } = parseTarget(body);
  const add = normalizeTagList(body['add'], '"add"');
  const remove = normalizeTagList(body['remove'], '"remove"');
  if (add.length === 0 && remove.length === 0) throw invalid('Name at least one tag in "add" or "remove"');
  const both = add.find((tag) => remove.some((other) => other.key === tag.key));
  if (both) throw invalid(`"${both.tag}" is in both "add" and "remove"`);

  return db.write(() => {
    guard?.();
    // Withdrawn objects are not found: a reader learns nothing about them, and neither does a tagger.
    const exists = db.get(`SELECT 1 FROM ${TABLES[kind].object} WHERE space_id = ? AND id = ? AND status = 'active'`, [spaceId, id]);
    if (!exists) throw new ApiError('not_found', kind === 'wiki' ? 'No such wiki entry in this space' : 'No such source in this space');
    const change = applyTagChange(db, spaceId, kind, id, add, remove, clock());
    if (change.added + change.removed > 0) {
      // Counts only: a tag is somebody's wording, and the audit trail holds none of that.
      recordAudit(db, clock, {
        actor,
        action: 'tags.change',
        spaceId,
        targetKind: kind,
        targetId: id,
        detail: { added: change.added, removed: change.removed },
      });
    }
    return { kind, id, tags: change.tags };
  });
}

/** Every tag in use in the space, with the number of active entries and sources carrying it. */
export function listTags(db: Db, spaceId: string): TagListResponse {
  const usage = new Map<string, TagUsage>();
  for (const kind of ['wiki', 'raw'] as const) {
    const { table, id, object } = TABLES[kind];
    const rows = db.all<{ key: string; tag: string; n: number }>(
      `SELECT tg.tag_key AS key, MIN(tg.tag) AS tag, COUNT(*) AS n
         FROM ${table} tg
         CROSS JOIN ${object} o ON o.space_id = tg.space_id AND o.id = tg.${id} AND o.status = 'active'
        WHERE tg.space_id = ?
        GROUP BY tg.tag_key`,
      [spaceId],
    );
    for (const row of rows) {
      const entry = usage.get(row.key) ?? { tag: row.tag, wikis: 0, raws: 0 };
      if (kind === 'wiki') entry.wikis = row.n;
      else entry.raws = row.n;
      usage.set(row.key, entry);
    }
  }
  return { tags: [...usage.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, entry]) => entry) };
}

/** The most used tags of a space, for a compile context: what an agent should reuse before inventing. */
export function commonTags(db: Db, spaceId: string, limit: number): TagUsage[] {
  return listTags(db, spaceId)
    .tags.sort((a, b) => b.wikis + b.raws - (a.wikis + a.raws) || (a.tag < b.tag ? -1 : 1))
    .slice(0, limit);
}

const ADMIN: AuditActor = { kind: 'admin' };

interface TaggedRow {
  id: string;
  key: string;
  tag: string;
}

/** Every use of a tag and of the tags under it. */
function rowsUnder(db: Db, spaceId: string, kind: TagTargetKind, key: string): TaggedRow[] {
  const { table, id, byTag } = TABLES[kind];
  // One range of the index holds the tag and its children ("0" is the character after "/"),
  // along with a few neighbours such as "policy-old" that are dropped here.
  return db
    .all<TaggedRow>(
      `SELECT ${id} AS id, tag_key AS key, tag FROM ${table} INDEXED BY ${byTag}
        WHERE space_id = ? AND tag_key >= ? AND tag_key < ?`,
      [spaceId, key, `${key}0`],
    )
    .filter((row) => row.key === key || row.key.startsWith(`${key}/`));
}

/**
 * Renames a tag across the space, children included: renaming `policy` to `rules` turns
 * `policy/hr` into `rules/hr`. Where an object already carries the new name the two merge.
 */
export function renameTag(deps: TagDeps, spaceId: string, fromValue: unknown, toValue: unknown): AdminTagChangeResponse {
  const { db, clock } = deps;
  const from = normalizeTag(fromValue, '"from"');
  const to = normalizeTag(toValue, '"to"');
  const depth = from.tag.split('/').length;

  return db.write(() => {
    const now = clock();
    const result: AdminTagChangeResponse = { wikis: 0, raws: 0 };
    let found = false;
    for (const kind of ['wiki', 'raw'] as const) {
      const { table, id } = TABLES[kind];
      const rows = rowsUnder(db, spaceId, kind, from.key);
      const touched = new Set<string>();
      for (const row of rows) {
        found = true;
        const rest = row.tag.split('/').slice(depth);
        const next = normalizeTag([to.tag, ...rest].join('/'), 'The renamed tag');
        if (next.key === row.key && next.tag === row.tag) continue;
        db.run(`DELETE FROM ${table} WHERE space_id = ? AND ${id} = ? AND tag_key = ?`, [spaceId, row.id, row.key]);
        // Spelled as the space already spells the target, unless this is only a change of spelling.
        const spelling = next.key === row.key ? next.tag : (knownSpelling(db, spaceId, next.key) ?? next.tag);
        db.run(
          `INSERT INTO ${table} (space_id, ${id}, tag_key, tag, created_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (space_id, ${id}, tag_key) DO UPDATE SET tag = excluded.tag`,
          [spaceId, row.id, next.key, spelling, now],
        );
        touched.add(row.id);
      }
      // A change of spelling only: every other object carrying the tag follows.
      if (from.key === to.key) db.run(`UPDATE ${table} SET tag = ? WHERE space_id = ? AND tag_key = ?`, [to.tag, spaceId, to.key]);
      if (kind === 'wiki') result.wikis = touched.size;
      else result.raws = touched.size;
    }
    if (!found) throw new ApiError('not_found', 'No such tag in this space');
    recordAudit(db, clock, { actor: ADMIN, action: 'tags.rename', spaceId, detail: { wikis: result.wikis, raws: result.raws } });
    return result;
  });
}

/** Takes a tag, and everything under it, off every object in the space. */
export function deleteTag(deps: TagDeps, spaceId: string, value: unknown): AdminTagChangeResponse {
  const { db, clock } = deps;
  const tag = normalizeTag(value, '"tag"');
  return db.write(() => {
    const result: AdminTagChangeResponse = { wikis: 0, raws: 0 };
    for (const kind of ['wiki', 'raw'] as const) {
      const { table, id } = TABLES[kind];
      const rows = rowsUnder(db, spaceId, kind, tag.key);
      for (const row of rows) {
        db.run(`DELETE FROM ${table} WHERE space_id = ? AND ${id} = ? AND tag_key = ?`, [spaceId, row.id, row.key]);
      }
      const objects = new Set(rows.map((row) => row.id)).size;
      if (kind === 'wiki') result.wikis = objects;
      else result.raws = objects;
    }
    if (result.wikis + result.raws === 0) throw new ApiError('not_found', 'No such tag in this space');
    recordAudit(db, clock, { actor: ADMIN, action: 'tags.delete', spaceId, detail: { wikis: result.wikis, raws: result.raws } });
    return result;
  });
}
