/**
 * Reading typed relations. Like links they are stored per revision; only the current
 * revision of an active entry counts, and only towards an entry that is active as well.
 */
import type { WikiOutRelation, WikiRelationRef } from '@llmwiki/contracts';

import type { Db } from '../db/driver.ts';

/** Relations the given revision states, each with the active sources that support it. */
export function readOutRelations(db: Db, spaceId: string, wikiId: string, rev: number): WikiOutRelation[] {
  const rows = db.all<{ wikiId: string; slug: string; title: string; type: string; rawId: string | null; path: string | null; citedRev: number | null }>(
    `SELECT r.to_wiki_id AS wikiId, t.slug AS slug, tv.title AS title, r.relation_type AS type,
            src.id AS rawId, src.path AS path, cited.raw_rev AS citedRev
       FROM wiki_relations r
       CROSS JOIN wiki t ON t.space_id = r.space_id AND t.id = r.to_wiki_id AND t.status = 'active'
       CROSS JOIN wiki_versions tv ON tv.space_id = t.space_id AND tv.wiki_id = t.id AND tv.rev = t.current_rev
       LEFT JOIN wiki_relation_sources e
         ON e.space_id = r.space_id AND e.wiki_id = r.wiki_id AND e.wiki_rev = r.wiki_rev
        AND e.to_wiki_id = r.to_wiki_id AND e.relation_type = r.relation_type
       LEFT JOIN raw src ON src.space_id = e.space_id AND src.id = e.raw_id AND src.status = 'active'
       LEFT JOIN wiki_sources cited
         ON cited.space_id = e.space_id AND cited.wiki_id = e.wiki_id AND cited.wiki_rev = e.wiki_rev AND cited.raw_id = e.raw_id
      WHERE r.space_id = ? AND r.wiki_id = ? AND r.wiki_rev = ?
      ORDER BY r.relation_type, t.slug, src.path`,
    [spaceId, wikiId, rev],
  );
  const relations = new Map<string, WikiOutRelation>();
  for (const row of rows) {
    const key = `${row.type}\n${row.wikiId}`;
    let relation = relations.get(key);
    if (!relation) {
      relation = { wikiId: row.wikiId, slug: row.slug, title: row.title, type: row.type, sources: [] };
      relations.set(key, relation);
    }
    if (row.rawId !== null && row.path !== null && row.citedRev !== null) relation.sources.push({ rawId: row.rawId, path: row.path, citedRev: row.citedRev });
  }
  return [...relations.values()];
}

/** Relations that the current revisions of other active entries state about this one. */
export function readInRelations(db: Db, spaceId: string, wikiId: string): WikiRelationRef[] {
  return db
    .all<WikiRelationRef>(
      `SELECT r.wiki_id AS wikiId, f.slug AS slug, fv.title AS title, r.relation_type AS type
         FROM wiki_relations r
         CROSS JOIN wiki f ON f.space_id = r.space_id AND f.id = r.wiki_id AND f.current_rev = r.wiki_rev AND f.status = 'active'
         CROSS JOIN wiki_versions fv ON fv.space_id = f.space_id AND fv.wiki_id = f.id AND fv.rev = f.current_rev
        WHERE r.space_id = ? AND r.to_wiki_id = ?
        ORDER BY r.relation_type, f.slug`,
      [spaceId, wikiId],
    )
    .map((relation) => ({ ...relation }));
}
