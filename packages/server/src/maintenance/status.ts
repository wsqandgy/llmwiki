/**
 * The maintenance view: sources waiting to be compiled, entries whose sources moved on,
 * and entries hidden because a source was withdrawn. Without it nobody would know which
 * entries need attention after a source changes, and knowledge would quietly go stale.
 */
import {
  STATUS_KINDS,
  type HiddenWiki,
  type PendingRaw,
  type StaleWiki,
  type StatusKind,
  type StatusPage,
  type StatusResponse,
} from '@llmwiki/contracts';

import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';

export const STATUS_DEFAULT_LIMIT = 50;
export const STATUS_MAX_LIMIT = 200;

export interface StatusOptions {
  kind?: string;
  cursor?: string;
  limit?: number;
}

function page<T>(rows: T[], limit: number, idOf: (row: T) => string): StatusPage<T> {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? idOf(items[items.length - 1]!) : null };
}

function pendingRaws(db: Db, spaceId: string, after: string, limit: number): StatusPage<PendingRaw> {
  const rows = db.all<PendingRaw>(
    `SELECT r.id AS rawId, r.path AS path, v.title AS title, r.current_rev AS rev,
            r.processed_rev AS processedRev, r.updated_at AS updatedAt,
            (SELECT COUNT(DISTINCT w.id)
               FROM wiki_sources s
               CROSS JOIN wiki w ON w.space_id = s.space_id AND w.id = s.wiki_id AND w.current_rev = s.wiki_rev
              WHERE s.space_id = r.space_id AND s.raw_id = r.id AND w.status = 'active') AS entries
       FROM raw r
       JOIN raw_versions v ON v.space_id = r.space_id AND v.raw_id = r.id AND v.rev = r.current_rev
      WHERE r.space_id = ? AND r.status = 'active' AND r.processed_rev < r.current_rev AND r.id > ?
      ORDER BY r.id LIMIT ?`,
    [spaceId, after, limit + 1],
  );
  return page(rows.map((row) => ({ ...row })), limit, (row) => row.rawId);
}

const STALE_CONDITION = `w.status = 'active' AND r.status = 'active' AND r.current_rev > s.raw_rev`;
const CURRENT_SOURCES = `wiki_sources s ON s.space_id = w.space_id AND s.wiki_id = w.id AND s.wiki_rev = w.current_rev`;

function staleWikis(db: Db, spaceId: string, after: string, limit: number): StatusPage<StaleWiki> {
  const heads = db.all<{ wikiId: string; slug: string; title: string; rev: number }>(
    `SELECT DISTINCT w.id AS wikiId, w.slug AS slug, v.title AS title, w.current_rev AS rev
       FROM wiki w
       JOIN ${CURRENT_SOURCES}
       JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
       JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
      WHERE w.space_id = ? AND ${STALE_CONDITION} AND w.id > ?
      ORDER BY w.id LIMIT ?`,
    [spaceId, after, limit + 1],
  );
  const items = heads.map((head) => ({
    ...head,
    updatedSources: db
      .all<StaleWiki['updatedSources'][number]>(
        `SELECT s.raw_id AS rawId, r.path AS path, s.raw_rev AS citedRev, r.current_rev AS currentRev
           FROM wiki w
           CROSS JOIN ${CURRENT_SOURCES}
           CROSS JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
          WHERE w.space_id = ? AND w.id = ? AND ${STALE_CONDITION}
          ORDER BY r.path`,
        [spaceId, head.wikiId],
      )
      .map((source) => ({ ...source })),
  }));
  return page(items, limit, (row) => row.wikiId);
}

function hiddenWikis(db: Db, spaceId: string, after: string, limit: number): StatusPage<HiddenWiki> {
  const heads = db.all<{ wikiId: string; slug: string; type: string; reason: HiddenWiki['reason'] }>(
    `SELECT w.id AS wikiId, w.slug AS slug, v.type AS type, w.hidden_reason AS reason
       FROM wiki w
       JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
      WHERE w.space_id = ? AND w.status = 'hidden' AND w.id > ?
      ORDER BY w.id LIMIT ?`,
    [spaceId, after, limit + 1],
  );
  const items = heads.map((head) => {
    const sources = db.all<{ rawId: string; path: string; status: 'active' | 'archived' | 'purged' }>(
      `SELECT s.raw_id AS rawId, r.path AS path, r.status AS status
         FROM wiki w
         CROSS JOIN ${CURRENT_SOURCES}
         CROSS JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
        WHERE w.space_id = ? AND w.id = ?
        ORDER BY r.path`,
      [spaceId, head.wikiId],
    );
    const validSources: HiddenWiki['validSources'] = [];
    const withdrawnSources: HiddenWiki['withdrawnSources'] = [];
    for (const source of sources) {
      // The path of a withdrawn source is not repeated here: it may be what had to go.
      if (source.status === 'active') validSources.push({ rawId: source.rawId, path: source.path });
      else withdrawnSources.push({ rawId: source.rawId, status: source.status });
    }
    return { ...head, validSources, withdrawnSources };
  });
  return page(items, limit, (row) => row.wikiId);
}

function counts(db: Db, spaceId: string): StatusResponse['counts'] {
  const count = (sql: string): number => db.get<{ n: number }>(sql, [spaceId])!.n;
  return {
    pendingRaws: count(
      `SELECT COUNT(*) AS n FROM raw r WHERE r.space_id = ? AND r.status = 'active' AND r.processed_rev < r.current_rev`,
    ),
    staleWikis: count(
      `SELECT COUNT(DISTINCT w.id) AS n
         FROM wiki w
         JOIN ${CURRENT_SOURCES}
         JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
        WHERE w.space_id = ? AND ${STALE_CONDITION}`,
    ),
    hiddenWikis: count(`SELECT COUNT(*) AS n FROM wiki w WHERE w.space_id = ? AND w.status = 'hidden'`),
  };
}

export function getStatus(db: Db, spaceId: string, options: StatusOptions = {}): StatusResponse {
  const kind = options.kind;
  if (kind !== undefined && !STATUS_KINDS.includes(kind as StatusKind)) {
    throw new ApiError('invalid_request', `"kind" must be one of: ${STATUS_KINDS.join(', ')}`);
  }
  if (options.cursor !== undefined && kind === undefined) {
    throw new ApiError('invalid_request', '"cursor" needs "kind": each list is paged on its own');
  }
  const limit = Math.min(Math.max(options.limit ?? STATUS_DEFAULT_LIMIT, 1), STATUS_MAX_LIMIT);
  const after = options.cursor ?? '';
  const wants = (name: StatusKind): boolean => kind === undefined || kind === name;

  return db.read(() => {
    const response: StatusResponse = { counts: counts(db, spaceId) };
    if (wants('pending_raws')) response.pendingRaws = pendingRaws(db, spaceId, after, limit);
    if (wants('stale_wikis')) response.staleWikis = staleWikis(db, spaceId, after, limit);
    if (wants('hidden_wikis')) response.hiddenWikis = hiddenWikis(db, spaceId, after, limit);
    return response;
  });
}
