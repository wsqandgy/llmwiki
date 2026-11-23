import { recordAudit, type AuditActor } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { removeWikiFromSearch } from '../retrieval/index-writer.ts';

export type HiddenReason = 'source_archived' | 'source_purged';

export interface HiddenWiki {
  wikiId: string;
  slug: string;
  stateSeq: number;
}

/**
 * Hides every active entry whose current revision cites `rawId`.
 *
 * An entry built on a withdrawn source must stop being served immediately, in the same
 * transaction that withdraws the source. Hiding bumps `state_seq`, so a compile context
 * fetched earlier can no longer write to the entry. Entries an administrator archived are
 * left alone: they are not candidates for recompilation.
 */
export function hideWikisCiting(
  db: Db,
  clock: Clock,
  actor: AuditActor,
  spaceId: string,
  rawId: string,
  reason: HiddenReason,
): HiddenWiki[] {
  const affected = db.all<{ wikiId: string; slug: string; stateSeq: number }>(
    `SELECT w.id AS wikiId, w.slug AS slug, w.state_seq AS stateSeq
       FROM wiki_sources s
       CROSS JOIN wiki w
         ON w.space_id = s.space_id AND w.id = s.wiki_id AND w.current_rev = s.wiki_rev
      WHERE s.space_id = ? AND s.raw_id = ? AND w.status = 'active'
      ORDER BY w.slug`,
    [spaceId, rawId],
  );

  const now = clock();
  const hidden: HiddenWiki[] = [];
  for (const wiki of affected) {
    const stateSeq = wiki.stateSeq + 1;
    db.run(
      `UPDATE wiki SET status = 'hidden', hidden_reason = ?, state_seq = ?, updated_at = ?
        WHERE space_id = ? AND id = ?`,
      [reason, stateSeq, now, spaceId, wiki.wikiId],
    );
    removeWikiFromSearch(db, spaceId, wiki.wikiId);
    recordAudit(db, clock, {
      actor,
      action: 'wiki.hide',
      spaceId,
      targetKind: 'wiki',
      targetId: wiki.wikiId,
      detail: { reason, rawId },
    });
    hidden.push({ wikiId: wiki.wikiId, slug: wiki.slug, stateSeq });
  }
  return hidden;
}
