/**
 * Erasing content that should never have been imported: a credential, personal data.
 *
 * Archiving only hides, and history is otherwise never rewritten, so this is the one place
 * where stored text is destroyed. The rows stay, emptied, because ids hold the provenance
 * chain together and carry no meaning of their own. What must not survive is the text,
 * wherever it went: bodies, titles, the path of a source, the slug, aliases and summary of
 * an entry, receipts, the search index, and the pages SQLite has freed.
 *
 * Two things are out of reach and have to be said to whoever runs this: backups made
 * before, and whatever agents already downloaded.
 */
import type { CompileReceipt } from '@llmwiki/contracts';

import { recordAudit, type AuditActor } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { releaseBytes } from '../quota.ts';
import { dropRawIndex, dropWikiIndex } from '../retrieval/index-writer.ts';
import { dropTags } from '../tags/service.ts';
import { normalizeRawPath } from '../text/normalize.ts';
import { hideWikisCiting, type HiddenWiki } from '../wiki/visibility.ts';

export interface PurgeDeps {
  db: Db;
  clock: Clock;
}

const ADMIN: AuditActor = { kind: 'admin' };

export interface PurgedRevisions {
  wikiId: string;
  /** The slug after the purge: a placeholder once the current revision is gone. */
  slug: string;
  status: 'active' | 'hidden' | 'archived';
  stateSeq: number;
  /** Revisions erased by this call; empty when they were erased before. */
  revs: number[];
  /** True when the current revision was erased: the entry is archived for good and its slug replaced. */
  retired: boolean;
}

export interface CitingWiki {
  wikiId: string;
  slug: string;
  status: 'active' | 'hidden' | 'archived';
  /** Revisions written from the source that still hold their text. */
  revs: number[];
}

export interface RawPurgeResult {
  rawId: string;
  status: 'purged';
  stateSeq: number;
  /** Versions erased by this call; 0 when the source was purged before. */
  versions: number;
  /** Entries taken out of service because their current revision cites the source. */
  hiddenWikis: HiddenWiki[];
  /** Entries with revisions written from the source. Their text may repeat what was purged. */
  citingWikis: CitingWiki[];
  /** Filled when the entries were purged along with the source. */
  purgedWikis: PurgedRevisions[];
}

function noSuchSource(): ApiError {
  return new ApiError('not_found', 'No such source in this space');
}

/** An administrator's reference to a source of any status; a purged one only by id, its path is gone. */
export function resolvePurgeTarget(db: Db, spaceId: string, ref: { rawId?: string; path?: string }): string {
  if ((ref.rawId === undefined) === (ref.path === undefined)) {
    throw new ApiError('invalid_request', 'Give exactly one of "rawId" or "path"');
  }
  const row =
    ref.rawId !== undefined
      ? db.get<{ id: string }>('SELECT id FROM raw WHERE space_id = ? AND id = ?', [spaceId, ref.rawId])
      : db.get<{ id: string }>(`SELECT id FROM raw WHERE space_id = ? AND path = ? AND status <> 'purged'`, [
          spaceId,
          normalizeRawPath(ref.path),
        ]);
  if (!row) throw noSuchSource();
  return row.id;
}

function placeholderSlug(wikiId: string): string {
  return `purged-${wikiId}`;
}

/** Replaces the slug of a retired entry wherever a receipt repeats it. */
function scrubReceipts(db: Db, spaceId: string, wikiId: string, oldSlug: string, placeholder: string): void {
  // The slug as it appears inside a JSON string, so that the scan finds escaped characters too.
  const needle = JSON.stringify(oldSlug).slice(1, -1);
  const rows = db.all<{ actorId: string; requestId: string; result: string }>(
    `SELECT actor_id AS actorId, request_id AS requestId, result FROM compile_receipts
      WHERE space_id = ? AND (instr(result, ?) > 0 OR instr(result, ?) > 0)`,
    [spaceId, wikiId, needle],
  );
  for (const row of rows) {
    const receipt = JSON.parse(row.result) as CompileReceipt;
    let changed = false;
    for (const object of receipt.objects) {
      if (object.wikiId === wikiId && object.slug !== placeholder) {
        object.slug = placeholder;
        changed = true;
      }
      if (object.droppedRelated?.includes(oldSlug)) {
        object.droppedRelated = object.droppedRelated.map((slug) => (slug === oldSlug ? placeholder : slug));
        changed = true;
      }
      for (const relation of object.droppedRelations ?? []) {
        if (relation.target !== oldSlug) continue;
        relation.target = placeholder;
        changed = true;
      }
    }
    if (changed) {
      db.run('UPDATE compile_receipts SET result = ? WHERE space_id = ? AND actor_id = ? AND request_id = ?', [
        JSON.stringify(receipt),
        spaceId,
        row.actorId,
        row.requestId,
      ]);
    }
  }
}

/** Erases revisions of one entry. Must run inside a write transaction. */
function eraseRevisions(deps: PurgeDeps, spaceId: string, wikiId: string, selection: readonly number[] | 'all'): PurgedRevisions {
  const { db, clock } = deps;
  const head = db.get<{ slug: string; status: PurgedRevisions['status']; rev: number; stateSeq: number }>(
    'SELECT slug, status, current_rev AS rev, state_seq AS stateSeq FROM wiki WHERE space_id = ? AND id = ?',
    [spaceId, wikiId],
  );
  if (!head) throw new ApiError('not_found', 'No such wiki entry in this space');

  const versions = db.all<{ rev: number; bytes: number; authorId: string; purged: number }>(
    `SELECT rev, bytes, author_id AS authorId, purged_at IS NOT NULL AS purged
       FROM wiki_versions WHERE space_id = ? AND wiki_id = ? ORDER BY rev`,
    [spaceId, wikiId],
  );
  const known = new Map(versions.map((version) => [version.rev, version]));
  const wanted = selection === 'all' ? versions.map((version) => version.rev) : [...new Set(selection)].sort((a, b) => a - b);
  for (const rev of wanted) {
    if (!known.has(rev)) throw new ApiError('not_found', `Entry ${wikiId} has no revision ${rev}`, { wikiId, rev });
  }
  const targets = wanted.filter((rev) => known.get(rev)!.purged === 0);
  const retiring = wanted.includes(head.rev);
  const placeholder = placeholderSlug(wikiId);
  if (targets.length === 0 && (!retiring || head.slug === placeholder)) {
    return { wikiId, slug: head.slug, status: head.status, stateSeq: head.stateSeq, revs: [], retired: head.slug === placeholder };
  }

  const now = clock();
  for (const rev of targets) {
    const version = known.get(rev)!;
    // The reasons kept with a revision (why it shrank, why a source was removed) may quote it.
    db.run(
      `UPDATE wiki_versions
          SET title = '', aliases = '[]', summary = '', judgment = NULL, body = '', bytes = 0,
              change_notes = '{"purged":true}', purged_at = ?
        WHERE space_id = ? AND wiki_id = ? AND rev = ?`,
      [now, spaceId, wikiId, rev],
    );
    releaseBytes(db, spaceId, version.authorId, version.bytes);
  }

  const stateSeq = head.stateSeq + 1;
  let status = head.status;
  let slug = head.slug;
  if (retiring) {
    // An entry cannot stay in service, or come back, with nothing in it. Its slug was made
    // from its title, so that goes too, which also frees the name for a clean new entry.
    status = 'archived';
    slug = placeholder;
    db.run(
      `UPDATE wiki SET slug = ?, status = 'archived', hidden_reason = NULL, state_seq = ?, updated_at = ? WHERE space_id = ? AND id = ?`,
      [slug, stateSeq, now, spaceId, wikiId],
    );
    dropWikiIndex(db, spaceId, wikiId);
    // A tag is somebody's wording about the entry, and the entry is gone.
    dropTags(db, spaceId, 'wiki', wikiId);
    if (head.slug !== placeholder) scrubReceipts(db, spaceId, wikiId, head.slug, placeholder);
  } else {
    db.run('UPDATE wiki SET state_seq = ?, updated_at = ? WHERE space_id = ? AND id = ?', [stateSeq, now, spaceId, wikiId]);
  }
  recordAudit(db, clock, {
    actor: ADMIN,
    action: 'wiki.purge_revisions',
    spaceId,
    targetKind: 'wiki',
    targetId: wikiId,
    detail: { revs: targets.join(','), retired: retiring },
  });
  return { wikiId, slug, status, stateSeq, revs: targets, retired: retiring };
}

/**
 * Deleted rows of the search index stay in its segments until they are merged, and freed
 * pages stay in the write-ahead log until it is checkpointed. Neither can wait.
 */
function scrubStorage(db: Db): void {
  db.exec(`INSERT INTO raw_fts (raw_fts) VALUES ('optimize')`);
  db.exec(`INSERT INTO wiki_fts (wiki_fts) VALUES ('optimize')`);
  db.checkpoint();
}

/**
 * Erases the listed revisions of an entry, or all of them: title, aliases, summary,
 * judgment and body. When the current revision is among them the entry is archived for
 * good and its slug replaced by a placeholder, in the entry and in every receipt.
 * Erasing what is already erased is a no-op.
 */
export function purgeWikiRevisions(deps: PurgeDeps, spaceId: string, wikiId: string, selection: readonly number[] | 'all'): PurgedRevisions {
  if (selection !== 'all' && selection.length === 0) throw new ApiError('invalid_request', 'Name the revisions to purge, or all of them');
  const result = deps.db.write(() => eraseRevisions(deps, spaceId, wikiId, selection));
  scrubStorage(deps.db);
  return result;
}

function citingWikis(db: Db, spaceId: string, rawId: string): CitingWiki[] {
  const rows = db.all<{ wikiId: string; slug: string; status: CitingWiki['status']; rev: number }>(
    `SELECT w.id AS wikiId, w.slug AS slug, w.status AS status, s.wiki_rev AS rev
       FROM wiki_sources s
       CROSS JOIN wiki w ON w.space_id = s.space_id AND w.id = s.wiki_id
       CROSS JOIN wiki_versions v ON v.space_id = s.space_id AND v.wiki_id = s.wiki_id AND v.rev = s.wiki_rev
      WHERE s.space_id = ? AND s.raw_id = ? AND v.purged_at IS NULL
      ORDER BY w.id, s.wiki_rev`,
    [spaceId, rawId],
  );
  const byWiki = new Map<string, CitingWiki>();
  for (const row of rows) {
    const entry = byWiki.get(row.wikiId) ?? { wikiId: row.wikiId, slug: row.slug, status: row.status, revs: [] };
    entry.revs.push(row.rev);
    byWiki.set(row.wikiId, entry);
  }
  return [...byWiki.values()];
}

/**
 * Erases every version of a source: body, hash and title, and its path. The source becomes
 * `purged`, which cannot be undone, and leaves search. Active entries that cite it are
 * hidden; entries an administrator archived stay archived. A compile context fetched
 * before can no longer be submitted, because the source's state has moved on.
 *
 * Entries written from the source are listed, because their text may repeat what was
 * purged. With `withEntries` every revision that cites the source is erased as well.
 */
export function purgeRaw(deps: PurgeDeps, spaceId: string, rawId: string, options: { withEntries?: boolean } = {}): RawPurgeResult {
  const { db, clock } = deps;
  const result = db.write((): RawPurgeResult => {
    const head = db.get<{ status: string; rev: number; stateSeq: number }>(
      'SELECT status, current_rev AS rev, state_seq AS stateSeq FROM raw WHERE space_id = ? AND id = ?',
      [spaceId, rawId],
    );
    if (!head) throw noSuchSource();

    let stateSeq = head.stateSeq;
    let erased = 0;
    let hiddenWikis: HiddenWiki[] = [];
    if (head.status !== 'purged') {
      const now = clock();
      const versions = db.all<{ rev: number; bytes: number; importedBy: string }>(
        'SELECT rev, bytes, imported_by AS importedBy FROM raw_versions WHERE space_id = ? AND raw_id = ? AND purged_at IS NULL',
        [spaceId, rawId],
      );
      for (const version of versions) releaseBytes(db, spaceId, version.importedBy, version.bytes);
      db.run(
        `UPDATE raw_versions SET title = '', body = '', content_hash = '', bytes = 0, purged_at = ?
          WHERE space_id = ? AND raw_id = ? AND purged_at IS NULL`,
        [now, spaceId, rawId],
      );
      erased = versions.length;
      stateSeq = head.stateSeq + 1;
      db.run(`UPDATE raw SET path = ?, status = 'purged', state_seq = ?, updated_at = ? WHERE space_id = ? AND id = ?`, [
        `purged/${rawId}`,
        stateSeq,
        now,
        spaceId,
        rawId,
      ]);
      dropRawIndex(db, spaceId, rawId);
      dropTags(db, spaceId, 'raw', rawId);

      hiddenWikis = hideWikisCiting(db, clock, ADMIN, spaceId, rawId, 'source_purged');
      // Entries hidden when this source was merely archived: it will not come back now.
      db.run(
        `UPDATE wiki SET hidden_reason = 'source_purged', state_seq = state_seq + 1, updated_at = ?
          WHERE space_id = ? AND status = 'hidden' AND hidden_reason = 'source_archived'
            AND id IN (SELECT s.wiki_id FROM wiki_sources s
                        WHERE s.space_id = wiki.space_id AND s.wiki_id = wiki.id AND s.wiki_rev = wiki.current_rev AND s.raw_id = ?)`,
        [now, spaceId, rawId],
      );
      recordAudit(db, clock, {
        actor: ADMIN,
        action: 'raw.purge',
        spaceId,
        targetKind: 'raw',
        targetId: rawId,
        detail: { versions: erased, hiddenWikis: hiddenWikis.length },
      });
    }

    const purgedWikis = options.withEntries
      ? citingWikis(db, spaceId, rawId).map((wiki) => eraseRevisions(deps, spaceId, wiki.wikiId, wiki.revs))
      : [];
    return { rawId, status: 'purged', stateSeq, versions: erased, hiddenWikis, citingWikis: citingWikis(db, spaceId, rawId), purgedWikis };
  });
  scrubStorage(db);
  return result;
}
