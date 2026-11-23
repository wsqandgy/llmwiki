import type { WikiDetail, WikiLinkRef, WikiListResponse, WikiSourceRef, WikiSummary } from '@llmwiki/contracts';

import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { readTags, readTagsOf, tagFilter, type Tag } from '../tags/service.ts';
import { normalizeSlug } from '../text/normalize.ts';
import { readInRelations, readOutRelations } from './relations.ts';

interface HeadRow {
  wikiId: string;
  slug: string;
  type: string;
  title: string;
  summary: string;
  rev: number;
  stateSeq: number;
  updatedAt: string;
}

const HEAD_COLUMNS = `w.id AS wikiId, w.slug AS slug, v.type AS type, v.title AS title, v.summary AS summary,
  w.current_rev AS rev, w.state_seq AS stateSeq, w.updated_at AS updatedAt`;

const CURRENT_VERSION = `JOIN wiki_versions v
  ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev`;

function notFound(): ApiError {
  // One message for "never existed", "hidden" and "archived": readers learn nothing about withdrawn entries.
  return new ApiError('not_found', 'No such wiki entry in this space');
}

export function readWikiSources(db: Db, spaceId: string, wikiId: string, rev: number): WikiSourceRef[] {
  return db
    .all<Omit<WikiSourceRef, 'updated'>>(
      `SELECT s.raw_id AS rawId, r.path AS path, s.raw_rev AS citedRev, r.current_rev AS currentRev
         FROM wiki_sources s
         CROSS JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
        WHERE s.space_id = ? AND s.wiki_id = ? AND s.wiki_rev = ? AND r.status = 'active'
        ORDER BY r.path`,
      [spaceId, wikiId, rev],
    )
    .map((source) => ({ ...source, updated: source.currentRev > source.citedRev }));
}

/** Links from the given revision to entries that are active now. */
export function readOutLinks(db: Db, spaceId: string, wikiId: string, rev: number): WikiLinkRef[] {
  return db
    .all<WikiLinkRef>(
      `SELECT l.to_wiki_id AS wikiId, t.slug AS slug, tv.title AS title, l.link_type AS linkType
         FROM wiki_links l
         CROSS JOIN wiki t ON t.space_id = l.space_id AND t.id = l.to_wiki_id AND t.status = 'active'
         CROSS JOIN wiki_versions tv ON tv.space_id = t.space_id AND tv.wiki_id = t.id AND tv.rev = t.current_rev
        WHERE l.space_id = ? AND l.wiki_id = ? AND l.wiki_rev = ?
        ORDER BY t.slug, l.link_type`,
      [spaceId, wikiId, rev],
    )
    .map((link) => ({ ...link }));
}

/** Links to this entry from the current revisions of other active entries. */
function readInLinks(db: Db, spaceId: string, wikiId: string): WikiLinkRef[] {
  return db
    .all<WikiLinkRef>(
      `SELECT l.wiki_id AS wikiId, f.slug AS slug, fv.title AS title, l.link_type AS linkType
         FROM wiki_links l
         CROSS JOIN wiki f ON f.space_id = l.space_id AND f.id = l.wiki_id AND f.current_rev = l.wiki_rev AND f.status = 'active'
         CROSS JOIN wiki_versions fv ON fv.space_id = f.space_id AND fv.wiki_id = f.id AND fv.rev = f.current_rev
        WHERE l.space_id = ? AND l.to_wiki_id = ?
        ORDER BY f.slug, l.link_type`,
      [spaceId, wikiId],
    )
    .map((link) => ({ ...link }));
}

function detail(db: Db, spaceId: string, where: string, param: string): WikiDetail {
  return db.read(() => {
    const row = db.get<
      HeadRow & {
        entityType: string | null;
        aliases: string;
        evidence: string | null;
        judgment: string | null;
        body: string;
        rulesVersion: string;
        authorName: string;
        authorOwnerNote: string;
      }
    >(
      `SELECT ${HEAD_COLUMNS}, v.entity_type AS entityType, v.aliases AS aliases, v.evidence AS evidence,
              v.judgment AS judgment, v.body AS body, v.rules_version AS rulesVersion,
              v.author_name AS authorName, v.author_owner_note AS authorOwnerNote
         FROM wiki w ${CURRENT_VERSION}
        WHERE w.space_id = ? AND ${where} AND w.status = 'active'`,
      [spaceId, param],
    );
    if (!row) throw notFound();
    return {
      wikiId: row.wikiId,
      slug: row.slug,
      type: row.type,
      title: row.title,
      summary: row.summary,
      rev: row.rev,
      stateSeq: row.stateSeq,
      updatedAt: row.updatedAt,
      tags: readTags(db, spaceId, 'wiki', row.wikiId),
      entityType: row.entityType,
      aliases: JSON.parse(row.aliases) as string[],
      evidence: row.evidence,
      judgment: row.judgment,
      body: row.body,
      rulesVersion: row.rulesVersion,
      author: { name: row.authorName, ownerNote: row.authorOwnerNote },
      sources: readWikiSources(db, spaceId, row.wikiId, row.rev),
      outLinks: readOutLinks(db, spaceId, row.wikiId, row.rev),
      inLinks: readInLinks(db, spaceId, row.wikiId),
      outRelations: readOutRelations(db, spaceId, row.wikiId, row.rev),
      inRelations: readInRelations(db, spaceId, row.wikiId),
    };
  });
}

/** The current revision of an active entry. Hidden and archived entries are not found. */
export function getWiki(db: Db, spaceId: string, wikiId: string): WikiDetail {
  return detail(db, spaceId, 'w.id = ?', wikiId);
}

/** Like `getWiki`, by slug. The slug is normalised first, so a title usually works too. */
export function getWikiBySlug(db: Db, spaceId: string, slug: string): WikiDetail {
  const normalized = normalizeSlug(slug);
  if (normalized === '') throw new ApiError('invalid_request', '"slug" must not be empty');
  return detail(db, spaceId, 'w.slug = ?', normalized);
}

export const WIKI_LIST_DEFAULT_LIMIT = 100;
export const WIKI_LIST_MAX_LIMIT = 500;

export interface WikiListOptions {
  cursor?: string;
  limit?: number;
  /** Only entries that carry every one of these tags. */
  tags?: readonly Tag[];
  /** Only entries of this type. */
  type?: string;
}

/** Active entries ordered by slug, one page at a time. The cursor is the last slug of the previous page. */
export function listWiki(db: Db, spaceId: string, options: WikiListOptions = {}): WikiListResponse {
  const limit = Math.min(Math.max(options.limit ?? WIKI_LIST_DEFAULT_LIMIT, 1), WIKI_LIST_MAX_LIMIT);
  let after = '';
  if (options.cursor !== undefined) {
    after = Buffer.from(options.cursor, 'base64url').toString('utf8');
    if (after === '' || Buffer.from(after, 'utf8').toString('base64url') !== options.cursor) {
      throw new ApiError('invalid_request', '"cursor" is not valid');
    }
  }
  const tagged = tagFilter('wiki', options.tags ?? [], 'w.space_id', 'w.id');
  const rows = db.read(() =>
    db.all<HeadRow>(
      `SELECT ${HEAD_COLUMNS} FROM wiki w ${CURRENT_VERSION}
        WHERE w.space_id = ? AND w.status = 'active' AND w.slug > ?${options.type === undefined ? '' : ' AND v.type = ?'}${tagged.sql}
        ORDER BY w.slug LIMIT ?`,
      [spaceId, after, ...(options.type === undefined ? [] : [options.type]), ...tagged.params, limit + 1],
    ),
  );
  const tags = readTagsOf(db, spaceId, 'wiki', rows.slice(0, limit).map((row) => row.wikiId));
  const page: WikiSummary[] = rows.slice(0, limit).map((row) => ({ ...row, tags: tags.get(row.wikiId) ?? [] }));
  return {
    items: page,
    nextCursor: rows.length > limit ? Buffer.from(page[page.length - 1]!.slug, 'utf8').toString('base64url') : null,
  };
}
