import { recordAudit } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { dropWikiIndex, prepareWikiIndex, putWikiIndex } from '../retrieval/index-writer.ts';
import { loadRules } from '../rules/store.ts';
import { normalizeSlug } from '../text/normalize.ts';

export interface WikiAdminDeps {
  db: Db;
  clock: Clock;
}

export interface WikiAdminResult {
  wikiId: string;
  slug: string;
  status: 'active' | 'archived';
  stateSeq: number;
}

interface Head {
  id: string;
  slug: string;
  status: 'active' | 'hidden' | 'archived';
  rev: number;
  stateSeq: number;
}

function notFound(): ApiError {
  return new ApiError('not_found', 'No such wiki entry in this space');
}

/** Resolves an administrator's reference (id or slug) to an entry of any status. */
export function resolveWikiRef(db: Db, spaceId: string, ref: { wikiId?: string; slug?: string }): string {
  if ((ref.wikiId === undefined) === (ref.slug === undefined)) {
    throw new ApiError('invalid_request', 'Give exactly one of "wikiId" or "slug"');
  }
  const row =
    ref.wikiId !== undefined
      ? db.get<{ id: string }>('SELECT id FROM wiki WHERE space_id = ? AND id = ?', [spaceId, ref.wikiId])
      : db.get<{ id: string }>('SELECT id FROM wiki WHERE space_id = ? AND slug = ?', [spaceId, normalizeSlug(ref.slug!)]);
  if (!row) throw notFound();
  return row.id;
}

function head(db: Db, spaceId: string, wikiId: string): Head {
  const row = db.get<Head>(
    'SELECT id, slug, status, current_rev AS rev, state_seq AS stateSeq FROM wiki WHERE space_id = ? AND id = ?',
    [spaceId, wikiId],
  );
  if (!row) throw notFound();
  return row;
}

/**
 * Takes an entry out of service by the administrator's decision. Unlike a hidden entry it
 * is not offered for recompilation and no longer counts as a possible duplicate; its slug
 * stays taken. Archiving twice is a no-op.
 */
export function archiveWiki(deps: WikiAdminDeps, spaceId: string, wikiId: string): WikiAdminResult {
  const { db, clock } = deps;
  return db.write(() => {
    const current = head(db, spaceId, wikiId);
    if (current.status === 'archived') {
      return { wikiId, slug: current.slug, status: 'archived', stateSeq: current.stateSeq };
    }
    const stateSeq = current.stateSeq + 1;
    db.run(
      `UPDATE wiki SET status = 'archived', hidden_reason = NULL, state_seq = ?, updated_at = ? WHERE space_id = ? AND id = ?`,
      [stateSeq, clock(), spaceId, wikiId],
    );
    dropWikiIndex(db, spaceId, wikiId);
    recordAudit(db, clock, {
      actor: { kind: 'admin' },
      action: 'wiki.archive',
      spaceId,
      targetKind: 'wiki',
      targetId: wikiId,
      targetRev: current.rev,
      detail: { from: current.status },
    });
    return { wikiId, slug: current.slug, status: 'archived', stateSeq };
  });
}

function assertSourcesValid(db: Db, spaceId: string, wikiId: string, rev: number): void {
  const purged = db.get('SELECT 1 FROM wiki_versions WHERE space_id = ? AND wiki_id = ? AND rev = ? AND purged_at IS NOT NULL', [spaceId, wikiId, rev]);
  if (purged) {
    throw new ApiError('conflict', 'The content of this entry was purged; there is nothing to restore. Compile a new entry instead.', { wikiId });
  }
  const withdrawn = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM wiki_sources s
       CROSS JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
      WHERE s.space_id = ? AND s.wiki_id = ? AND s.wiki_rev = ? AND r.status <> 'active'`,
    [spaceId, wikiId, rev],
  )!.n;
  if (withdrawn > 0) {
    throw new ApiError(
      'conflict',
      `${withdrawn} of the sources this entry cites ${withdrawn === 1 ? 'is' : 'are'} withdrawn. Restore ${withdrawn === 1 ? 'it' : 'them'} first, or have an agent rebuild the entry from the sources that remain.`,
      { wikiId, withdrawnSources: withdrawn },
    );
  }
}

/**
 * Puts a hidden or archived entry back into service as it is. Only possible while every
 * source its current revision cites is valid: an entry that cites a withdrawn source has to
 * be rebuilt from what remains, not restored.
 */
export function restoreWiki(deps: WikiAdminDeps, spaceId: string, wikiId: string): WikiAdminResult {
  const { db, clock } = deps;

  // Tokenizing happens outside the write transaction; the state is checked again inside it.
  const seen = db.read(() => {
    const current = head(db, spaceId, wikiId);
    if (current.status === 'active') return { current, prepared: undefined };
    assertSourcesValid(db, spaceId, wikiId, current.rev);
    const version = db.get<{
      type: string;
      title: string;
      aliases: string;
      summary: string;
      evidence: string | null;
      judgment: string | null;
      body: string;
    }>(
      `SELECT type, title, aliases, summary, evidence, judgment, body
         FROM wiki_versions WHERE space_id = ? AND wiki_id = ? AND rev = ?`,
      [spaceId, wikiId, current.rev],
    )!;
    const labels = version.evidence === null ? undefined : loadRules(db).config.evidence.values[version.evidence];
    return {
      current,
      prepared: prepareWikiIndex({
        type: version.type,
        slug: current.slug,
        title: version.title,
        aliases: JSON.parse(version.aliases) as string[],
        summary: version.summary,
        judgment: version.judgment,
        evidenceLabels: labels ? [labels.zh, labels.en] : [],
        body: version.body,
      }),
    };
  });
  if (seen.prepared === undefined) {
    return { wikiId, slug: seen.current.slug, status: 'active', stateSeq: seen.current.stateSeq };
  }
  const prepared = seen.prepared;

  return db.write(() => {
    const current = head(db, spaceId, wikiId);
    if (current.status === 'active' || current.stateSeq !== seen.current.stateSeq) {
      throw new ApiError('conflict', 'The entry changed while it was being restored; try again');
    }
    // A source may have been withdrawn since the check above; a hidden entry's state would not show it.
    assertSourcesValid(db, spaceId, wikiId, current.rev);
    const stateSeq = current.stateSeq + 1;
    db.run(
      `UPDATE wiki SET status = 'active', hidden_reason = NULL, state_seq = ?, updated_at = ? WHERE space_id = ? AND id = ?`,
      [stateSeq, clock(), spaceId, wikiId],
    );
    putWikiIndex(db, spaceId, wikiId, current.rev, prepared);
    recordAudit(db, clock, {
      actor: { kind: 'admin' },
      action: 'wiki.restore',
      spaceId,
      targetKind: 'wiki',
      targetId: wikiId,
      targetRev: current.rev,
      detail: { from: current.status },
    });
    return { wikiId, slug: current.slug, status: 'active', stateSeq };
  });
}
