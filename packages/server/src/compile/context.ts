/**
 * Builds what an agent needs to compile sources: the sources themselves, the existing
 * entries it should consider updating instead of duplicating, the rules, and a manifest of
 * every version it was shown.
 */
import {
  COMPILE_MAX_RAWS,
  COMPILE_MAX_RAW_BYTES,
  type CandidateReason,
  type CompileContextCandidate,
  type CompileContextRaw,
  type CompileContextResponse,
  type CompileManifest,
  type CompileRebuildTarget,
} from '@llmwiki/contracts';

import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { isId } from '../ids.ts';
import { search } from '../retrieval/search.ts';
import type { Rules } from '../rules/store.ts';
import { commonTags, readTags } from '../tags/service.ts';
import { parseBlocks } from '../text/markdown.ts';
import { readOutRelations } from '../wiki/relations.ts';

export const MAX_CANDIDATES = 16;
const MAX_REQUESTED_WIKIS = 10;
/** Candidate bodies beyond this many characters in total are left out; the entry is still listed. */
const CANDIDATE_BODY_BUDGET_CHARS = 400_000;
const SEARCHES_PER_RAW = 6;
const HITS_PER_SEARCH = 5;
/** How many of the space's tags a context lists for reuse. */
const CONTEXT_TAGS = 100;

// Words that say what kind of document something is, not what it is about. Searching for
// them finds every other "overview" or "notes" rather than entries on the same topic.
const LOW_SIGNAL = new Set(
  [
    '文档', '方案', '说明', '概述', '背景', '总结', '小结', '附录', '简介', '介绍', '目录', '前言', '其他', '备注',
    'overview', 'introduction', 'summary', 'notes', 'appendix', 'background', 'contents', 'misc', 'other',
  ].map((word) => word.toLowerCase()),
);

function readIdList(value: unknown, name: string, kind: 'raw' | 'wiki', max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string' && isId(item, kind))) {
    throw new ApiError('invalid_request', `"${name}" must be a list of ${kind} ids`);
  }
  const unique = [...new Set(value)];
  if (unique.length > max) {
    throw new ApiError('invalid_request', `"${name}" may list at most ${max} ids; compile the rest in another round`);
  }
  return unique;
}

interface RawRow {
  rawId: string;
  path: string;
  title: string;
  rev: number;
  stateSeq: number;
  bytes: number;
  body: string;
  contentHash: string;
}

function loadRaw(db: Db, spaceId: string, rawId: string): RawRow {
  const row = db.get<RawRow>(
    `SELECT r.id AS rawId, r.path AS path, v.title AS title, r.current_rev AS rev, r.state_seq AS stateSeq,
            v.bytes AS bytes, v.body AS body, v.content_hash AS contentHash
       FROM raw r
       JOIN raw_versions v ON v.space_id = r.space_id AND v.raw_id = r.id AND v.rev = r.current_rev
      WHERE r.space_id = ? AND r.id = ? AND r.status = 'active'`,
    [spaceId, rawId],
  );
  if (!row) throw new ApiError('not_found', `Source ${rawId} does not exist in this space or has been withdrawn`, { rawId });
  return row;
}

/** Active sources cited by the current revision of an entry. */
function validSourceIds(db: Db, spaceId: string, wikiId: string): string[] {
  return db
    .all<{ rawId: string }>(
      `SELECT s.raw_id AS rawId
         FROM wiki w
         CROSS JOIN wiki_sources s ON s.space_id = w.space_id AND s.wiki_id = w.id AND s.wiki_rev = w.current_rev
         CROSS JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
        WHERE w.space_id = ? AND w.id = ? AND r.status = 'active'
        ORDER BY r.path`,
      [spaceId, wikiId],
    )
    .map((row) => row.rawId);
}

interface CandidateRow {
  wikiId: string;
  slug: string;
  rev: number;
  stateSeq: number;
  type: string;
  entityType: string | null;
  title: string;
  aliases: string;
  summary: string;
  evidence: string | null;
  judgment: string | null;
  body: string;
}

function loadActiveWiki(db: Db, spaceId: string, wikiId: string): CandidateRow | undefined {
  return db.get<CandidateRow>(
    `SELECT w.id AS wikiId, w.slug AS slug, w.current_rev AS rev, w.state_seq AS stateSeq, v.type AS type,
            v.entity_type AS entityType, v.title AS title, v.aliases AS aliases, v.summary AS summary,
            v.evidence AS evidence, v.judgment AS judgment, v.body AS body
       FROM wiki w
       JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
      WHERE w.space_id = ? AND w.id = ? AND w.status = 'active'`,
    [spaceId, wikiId],
  );
}

function wikisCiting(db: Db, spaceId: string, rawId: string): string[] {
  return db
    .all<{ wikiId: string }>(
      `SELECT w.id AS wikiId
         FROM wiki_sources s
         CROSS JOIN wiki w ON w.space_id = s.space_id AND w.id = s.wiki_id AND w.current_rev = s.wiki_rev
        WHERE s.space_id = ? AND s.raw_id = ? AND w.status = 'active'
        ORDER BY w.slug`,
      [spaceId, rawId],
    )
    .map((row) => row.wikiId);
}

/** Queries that describe what a source is about: its title and its section headings. */
function topicQueries(raw: RawRow): string[] {
  const queries: string[] = [];
  const seen = new Set<string>();
  const add = (text: string): void => {
    const cleaned = text
      .split(/\s+/u)
      .filter((word) => !LOW_SIGNAL.has(word.toLowerCase()))
      .join(' ')
      .trim()
      .slice(0, 200);
    const key = cleaned.toLowerCase();
    if (cleaned === '' || LOW_SIGNAL.has(key) || seen.has(key)) return;
    seen.add(key);
    queries.push(cleaned);
  };
  add(raw.title);
  for (const block of parseBlocks(raw.body)) {
    if (queries.length >= SEARCHES_PER_RAW) break;
    if (block.kind === 'heading' && block.level !== undefined && block.level <= 3) add(block.title ?? '');
  }
  return queries;
}

function findByTopic(db: Db, spaceId: string, queries: readonly string[]): string[][] {
  return queries.map((query) => {
    try {
      return search(db, { spaceIds: [spaceId], query, limit: HITS_PER_SEARCH }).wikis.map((hit) => hit.wikiId);
    } catch (error) {
      // A heading made only of punctuation is not a usable query; it simply finds nothing.
      if (error instanceof ApiError && error.code === 'invalid_request') return [];
      throw error;
    }
  });
}

function toCandidate(db: Db, spaceId: string, row: CandidateRow, reason: CandidateReason, withBody: boolean): CompileContextCandidate {
  const sources = db
    .all<{ rawId: string; path: string; rev: number }>(
      `SELECT s.raw_id AS rawId, r.path AS path, s.raw_rev AS rev
         FROM wiki_sources s
         CROSS JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
        WHERE s.space_id = ? AND s.wiki_id = ? AND s.wiki_rev = ? AND r.status = 'active'
        ORDER BY r.path`,
      [spaceId, row.wikiId, row.rev],
    )
    .map((source) => ({ ...source }));
  const related = db
    .all<{ slug: string }>(
      `SELECT t.slug AS slug
         FROM wiki_links l
         CROSS JOIN wiki t ON t.space_id = l.space_id AND t.id = l.to_wiki_id AND t.status = 'active'
        WHERE l.space_id = ? AND l.wiki_id = ? AND l.wiki_rev = ? AND l.link_type = 'related'
        ORDER BY t.slug`,
      [spaceId, row.wikiId, row.rev],
    )
    .map((link) => link.slug);
  return {
    wikiId: row.wikiId,
    slug: row.slug,
    rev: row.rev,
    type: row.type,
    entityType: row.entityType,
    title: row.title,
    aliases: JSON.parse(row.aliases) as string[],
    summary: row.summary,
    evidence: row.evidence,
    judgment: row.judgment,
    sources,
    related,
    relations: readOutRelations(db, spaceId, row.wikiId, row.rev).map((relation) => ({
      type: relation.type,
      target: relation.slug,
      sources: relation.sources.map((source) => source.rawId),
    })),
    tags: readTags(db, spaceId, 'wiki', row.wikiId),
    body: withBody ? row.body : null,
    reason,
  };
}

export function buildCompileContext(db: Db, spaceId: string, input: unknown, rules: Rules): CompileContextResponse {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ApiError('invalid_request', 'request body must be a JSON object');
  }
  const body = input as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!['rawIds', 'wikiIds', 'rebuildWikiId'].includes(key)) {
      throw new ApiError('invalid_request', `request body has an unknown field "${key}"`);
    }
  }
  const requestedRaws = readIdList(body['rawIds'], 'rawIds', 'raw', COMPILE_MAX_RAWS);
  const requestedWikis = readIdList(body['wikiIds'], 'wikiIds', 'wiki', MAX_REQUESTED_WIKIS);
  const rebuildWikiId = body['rebuildWikiId'];
  if (rebuildWikiId !== undefined && (typeof rebuildWikiId !== 'string' || !isId(rebuildWikiId, 'wiki'))) {
    throw new ApiError('invalid_request', '"rebuildWikiId" must be a wiki id');
  }
  if (requestedRaws.length === 0 && requestedWikis.length === 0 && rebuildWikiId === undefined) {
    throw new ApiError('invalid_request', 'Name at least one source ("rawIds"), entry ("wikiIds") or "rebuildWikiId"');
  }

  // One read transaction: every version in the manifest is from the same moment.
  return db.read(() => {
    let rebuild: CompileRebuildTarget | null = null;
    let rebuildHead: { wikiId: string; rev: number; stateSeq: number } | undefined;
    const rawIds = [...requestedRaws];
    const addRaws = (ids: readonly string[]): void => {
      for (const id of ids) if (!rawIds.includes(id)) rawIds.push(id);
    };

    if (rebuildWikiId !== undefined) {
      const target = db.get<{ slug: string; status: string; rev: number; stateSeq: number; type: string; entityType: string | null }>(
        `SELECT w.slug AS slug, w.status AS status, w.current_rev AS rev, w.state_seq AS stateSeq,
                v.type AS type, v.entity_type AS entityType
           FROM wiki w
           JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
          WHERE w.space_id = ? AND w.id = ?`,
        [spaceId, rebuildWikiId],
      );
      if (!target || target.status === 'archived') throw new ApiError('not_found', 'No such wiki entry in this space');
      if (target.status !== 'hidden') {
        throw new ApiError('conflict', 'This entry is not hidden; update it through "wikiIds" instead of rebuilding it');
      }
      const valid = validSourceIds(db, spaceId, rebuildWikiId);
      const cited = db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM wiki_sources WHERE space_id = ? AND wiki_id = ? AND wiki_rev = ?',
        [spaceId, rebuildWikiId, target.rev],
      )!.n;
      addRaws(valid);
      // Identity only. The old title, summary, aliases and body may repeat withdrawn content,
      // and an agent that was granted access after the withdrawal must not receive it.
      rebuild = {
        wikiId: rebuildWikiId,
        slug: target.slug,
        type: target.type,
        entityType: target.entityType,
        validSources: [],
        withdrawnSources: cited - valid.length,
      };
      rebuildHead = { wikiId: rebuildWikiId, rev: target.rev, stateSeq: target.stateSeq };
    }

    const requestedRows: CandidateRow[] = [];
    for (const wikiId of requestedWikis) {
      const row = loadActiveWiki(db, spaceId, wikiId);
      if (!row) throw new ApiError('not_found', `Wiki entry ${wikiId} does not exist in this space or is not active`, { wikiId });
      requestedRows.push(row);
      // Updating an entry means re-reading what it is built on.
      if (requestedRaws.length === 0) addRaws(validSourceIds(db, spaceId, wikiId));
    }

    if (rawIds.length === 0) {
      throw new ApiError('conflict', 'None of the sources this entry cites is still valid, so there is nothing to compile from');
    }
    if (rawIds.length > COMPILE_MAX_RAWS) {
      throw new ApiError('invalid_request', `A context may hold at most ${COMPILE_MAX_RAWS} sources; name fewer and compile in rounds`);
    }

    const rawRows = rawIds.map((rawId) => loadRaw(db, spaceId, rawId));
    const totalBytes = rawRows.reduce((sum, row) => sum + row.bytes, 0);
    if (totalBytes > COMPILE_MAX_RAW_BYTES) {
      throw new ApiError(
        'payload_too_large',
        `These sources total ${totalBytes} bytes; a context may hold at most ${COMPILE_MAX_RAW_BYTES}. Compile them in smaller groups.`,
        { bytes: totalBytes, limitBytes: COMPILE_MAX_RAW_BYTES },
      );
    }
    if (rebuild) {
      rebuild.validSources = rawRows
        .filter((row) => validSourceIds(db, spaceId, rebuild!.wikiId).includes(row.rawId))
        .map((row) => ({ rawId: row.rawId, path: row.path }));
    }

    // Candidates, strongest reason first: asked for by name, built on the same source,
    // built on a source with identical content, then found by searching for the topic.
    const chosen = new Map<string, CandidateReason>();
    const offer = (wikiId: string, reason: CandidateReason): void => {
      if (chosen.size < MAX_CANDIDATES && !chosen.has(wikiId)) chosen.set(wikiId, reason);
    };
    for (const row of requestedRows) offer(row.wikiId, 'requested');

    const builtByRaw = new Map<string, string[]>();
    for (const raw of rawRows) {
      const citing = wikisCiting(db, spaceId, raw.rawId);
      builtByRaw.set(raw.rawId, citing);
      for (const wikiId of citing) offer(wikiId, 'cites_source');
    }
    for (const raw of rawRows) {
      const twins = db.all<{ rawId: string }>(
        `SELECT r.id AS rawId
           FROM raw r
           JOIN raw_versions v ON v.space_id = r.space_id AND v.raw_id = r.id AND v.rev = r.current_rev
          WHERE r.space_id = ? AND r.status = 'active' AND v.content_hash = ? AND r.id <> ?`,
        [spaceId, raw.contentHash, raw.rawId],
      );
      for (const twin of twins) for (const wikiId of wikisCiting(db, spaceId, twin.rawId)) offer(wikiId, 'same_content');
    }
    for (const raw of rawRows) {
      const [byTitle = [], ...byHeading] = findByTopic(db, spaceId, topicQueries(raw));
      for (const wikiId of byTitle) offer(wikiId, 'title_match');
      // Interleave the heading searches so one long section list cannot crowd out the others.
      for (let rank = 0; rank < HITS_PER_SEARCH; rank += 1) {
        for (const hits of byHeading) {
          const wikiId = hits[rank];
          if (wikiId !== undefined) offer(wikiId, 'body_match');
        }
      }
    }

    const candidates: CompileContextCandidate[] = [];
    const manifestWikis: CompileManifest['wikis'] = [];
    let budget = CANDIDATE_BODY_BUDGET_CHARS;
    for (const [wikiId, reason] of chosen) {
      const row = loadActiveWiki(db, spaceId, wikiId);
      if (!row) continue;
      // Entries the caller asked for always come in full: they are about to be rewritten.
      const withBody = reason === 'requested' || row.body.length <= budget;
      if (withBody) budget -= row.body.length;
      candidates.push(toCandidate(db, spaceId, row, reason, withBody));
      manifestWikis.push({ wikiId: row.wikiId, rev: row.rev, stateSeq: row.stateSeq });
    }
    if (rebuildHead) manifestWikis.push(rebuildHead);

    const raws: CompileContextRaw[] = rawRows.map((row) => ({
      rawId: row.rawId,
      path: row.path,
      title: row.title,
      rev: row.rev,
      bytes: row.bytes,
      body: row.body,
      builtWikis: (builtByRaw.get(row.rawId) ?? []).flatMap((wikiId) => {
        const built = loadActiveWiki(db, spaceId, wikiId);
        return built ? [{ wikiId: built.wikiId, slug: built.slug, type: built.type, title: built.title }] : [];
      }),
    }));

    return {
      manifest: {
        spaceId,
        raws: rawRows.map((row) => ({ rawId: row.rawId, rev: row.rev, stateSeq: row.stateSeq })),
        wikis: manifestWikis,
        rebuildWikiId: rebuildWikiId ?? null,
        rulesVersion: rules.version,
      },
      rules: { version: rules.version, text: rules.text, config: rules.config },
      raws,
      candidates,
      rebuild,
      tags: commonTags(db, spaceId, CONTEXT_TAGS),
    };
  });
}
