/**
 * Query pipeline: normalise, tokenize, recall per field, drop fields that cover too little
 * of the query, add exact-name and phrase bonuses, rank, then cut excerpts.
 *
 * Wiki entries and sources are searched separately and returned separately: sources are
 * evidence an agent can check against, and must not push entries out of the result list
 * (or the other way round).
 */
import {
  QUERY_DEFAULT_LIMIT,
  QUERY_MAX_CHARS,
  QUERY_MAX_LIMIT,
  QUERY_RAW_LIMIT,
  type Excerpt,
  type QueryLink,
  type QueryRawHit,
  type QueryRelation,
  type QueryResponse,
  type QuerySource,
  type QueryWikiHit,
} from '@llmwiki/contracts';

import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { normalizeTagList, readTags, tagFilter, type Tag, type TagFilter } from '../tags/service.ts';
import { nameKey } from '../text/normalize.ts';
import { TOKENIZER_VERSION, countCovered, isCjkToken, quoteToken, tokenize } from '../text/tokenize.ts';
import { SOURCE_SUMMARY_TYPE } from './index-writer.ts';
import { buildQueryTerms, isSufficient, keywordTerms, selectPassage, type QueryTerms } from './passage.ts';
import { focusWords, inStatedRange, subjectNouns } from './focus.ts';
import { bestSemanticPassage, closeAlternatives, semanticQuery, uncommonCharacters, type FocusTerm } from './semantic.ts';
import { normalizeQuery, spokenKeywords } from './query-normalize.ts';

// Tuning constants. The relative order matters more than the values: an exact name beats a
// phrase in a head field, which beats a phrase in the body, which beats loose token matches.
// The values come from the tokenizer experiment and are re-checked by the retrieval benchmark.

const CANDIDATES_PER_FIELD = 200;
const EXACT_NAME_BONUS = 1000;
const HEAD_PHRASE_BONUS = 30;
const BODY_PHRASE_BONUS = 12;
/** At most this many entries with an exact or phrase hit in a head field are pinned to the top. */
const PINNED_HEAD_HITS = 3;
/**
 * Ranked candidates are checked one by one against the passage-level coverage rule until the
 * result list is full. This bounds how many documents are read for one query.
 */
const MAX_EXAMINED_PER_RESULT = 4;
/**
 * One hop along links: entries connected to the strongest matches are added after everything
 * that matched, as context. Only the first few matches are followed and only a few neighbours
 * added, so that a well-connected entry cannot fill the list with its surroundings.
 */
const RELATED_PARENTS = 3;
const RELATED_LIMIT = 3;
/** A query of more terms than this is a sentence in all but name; only the first few are looked up. */
const MAX_KEYWORD_TERMS = 8;

interface FieldSpec {
  column: string;
  signature: string;
  weight: number;
  head: boolean;
}

interface KindSpec {
  kind: 'wiki' | 'raw';
  fts: string;
  search: string;
  idColumn: string;
  /** Every FTS5 column in declaration order: `bm25()` takes one weight per column. */
  columns: readonly string[];
  fields: readonly FieldSpec[];
  headUniWeight: number;
}

const WIKI: KindSpec = {
  kind: 'wiki',
  fts: 'wiki_fts',
  search: 'wiki_search',
  idColumn: 'wiki_id',
  columns: ['title', 'aliases', 'lead', 'summary', 'body', 'head_uni'],
  fields: [
    { column: 'title', signature: 'sig_title', weight: 8, head: true },
    { column: 'aliases', signature: 'sig_aliases', weight: 6, head: true },
    { column: 'lead', signature: 'sig_lead', weight: 5, head: true },
    { column: 'summary', signature: 'sig_summary', weight: 3, head: true },
    { column: 'body', signature: 'sig_body', weight: 2, head: false },
  ],
  headUniWeight: 4,
};

const RAW: KindSpec = {
  kind: 'raw',
  fts: 'raw_fts',
  search: 'raw_search',
  idColumn: 'raw_id',
  columns: ['title', 'path', 'body', 'head_uni'],
  fields: [
    { column: 'title', signature: 'sig_title', weight: 8, head: true },
    { column: 'path', signature: 'sig_path', weight: 4, head: true },
    { column: 'body', signature: 'sig_body', weight: 2, head: false },
  ],
  headUniWeight: 4,
};

interface ParsedQuery {
  normalized: string;
  /** Distinct ranking tokens. */
  tokens: string[];
  /** Ranking tokens in query order, for phrase matching. */
  sequence: string[];
  /** Folded query without whitespace; empty when too short to count as a phrase. */
  phrase: string;
  nameKeys: string[];
  /** What a returned passage has to contain; see `QueryTerms`. */
  terms: QueryTerms;
}

function parseQuery(query: string): ParsedQuery {
  const normalized = normalizeQuery(query);
  const { ranking } = tokenize(normalized);
  const key = nameKey(normalized);
  const terms = buildQueryTerms(normalized);
  return {
    terms,
    normalized,
    tokens: [...new Set(ranking)],
    sequence: ranking,
    phrase: Array.from(key).length >= 2 ? key : '',
    nameKeys: [...new Set([key, nameKey(query)])].filter((value) => value !== ''),
  };
}

interface Scored {
  spaceId: string;
  objectId: string;
  rev: number;
  head: number;
  body: number;
  /** An exact name or a whole-query phrase was found in a head field. */
  pinned: boolean;
}

interface CandidateRow {
  docId: number;
  spaceId: string;
  objectId: string;
  rev: number;
  score: number;
}

class Scoreboard {
  readonly #byDoc = new Map<number, Scored>();

  entry(row: Pick<CandidateRow, 'docId' | 'spaceId' | 'objectId' | 'rev'>): Scored {
    let scored = this.#byDoc.get(row.docId);
    if (!scored) {
      scored = { spaceId: row.spaceId, objectId: row.objectId, rev: row.rev, head: 0, body: 0, pinned: false };
      this.#byDoc.set(row.docId, scored);
    }
    return scored;
  }

  /** Pinned head hits first, then everything by total score. Ties break on ids so the order is stable. */
  ranked(): Scored[] {
    const byScore = (a: Scored, b: Scored): number =>
      b.head + b.body - (a.head + a.body) ||
      (a.spaceId < b.spaceId ? -1 : a.spaceId > b.spaceId ? 1 : 0) ||
      (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0);
    const all = [...this.#byDoc.values()].sort(byScore);
    const pinned = all.filter((scored) => scored.pinned).slice(0, PINNED_HEAD_HITS);
    const pinnedSet = new Set(pinned);
    return [...pinned, ...all.filter((scored) => !pinnedSet.has(scored))];
  }
}

const SPACE_FILTER = 's.space_id IN (SELECT value FROM json_each(?))';

/**
 * What a search is restricted to. Both restrictions are part of every recall query, so that
 * they apply before the best candidates are taken, not after.
 */
interface Scope {
  /** JSON list of the space ids to search. */
  spaces: string;
  tags: readonly Tag[];
}

function tagsOf(kind: KindSpec, scope: Scope): TagFilter {
  return tagFilter(kind.kind, scope.tags, 's.space_id', `s.${kind.idColumn}`);
}

function selectBase(kind: KindSpec, extraColumns: string, weights: string, tagged: TagFilter): string {
  return `SELECT s.doc_id AS docId, s.space_id AS spaceId, s.${kind.idColumn} AS objectId, s.rev AS rev${extraColumns},
                 bm25(${kind.fts}, ${weights}) AS score
            FROM ${kind.fts} JOIN ${kind.search} s ON s.doc_id = ${kind.fts}.rowid
           WHERE ${kind.fts} MATCH ? AND ${SPACE_FILTER}${tagged.sql}
           ORDER BY score LIMIT ${CANDIDATES_PER_FIELD}`;
}

function weightsFor(kind: KindSpec, column: string, weight: number): string {
  return kind.columns.map((name) => (name === column ? weight : 0)).join(', ');
}

/**
 * First, cheap cut during recall: do the fields named by these signatures contain enough of
 * the query, or of one of its parts? It uses the same units and thresholds as the passage
 * check that follows, only over whole fields, so it can never drop a document the passage
 * check would have accepted.
 */
function fieldsCoverEnough(terms: QueryTerms, signatures: readonly string[]): boolean {
  return isSufficient(
    terms,
    terms.units.map((unit) => signatures.some((signature) => countCovered(signature, [unit.token]) === 1)),
  );
}

/** Token recall and scoring shared by entries and sources. */
function recall(db: Db, kind: KindSpec, query: ParsedQuery, scope: Scope): Scoreboard {
  const board = new Scoreboard();
  if (query.tokens.length === 0) return board;
  const anyToken = query.tokens.map(quoteToken).join(' OR ');
  const tagged = tagsOf(kind, scope);
  const within = [scope.spaces, ...tagged.params];

  for (const field of kind.fields) {
    const rows = db.all<CandidateRow & { signature: string }>(
      selectBase(kind, `, s.${field.signature} AS signature`, weightsFor(kind, field.column, field.weight), tagged),
      [`${field.column} : (${anyToken})`, ...within],
    );
    for (const row of rows) {
      if (!fieldsCoverEnough(query.terms, [row.signature])) continue;
      const scored = board.entry(row);
      if (field.head) scored.head -= row.score;
      else scored.body -= row.score;
    }
  }

  // A lone CJK character is only a token of its own where it stands alone in the text, so
  // one-character queries are answered from the unigram column of the head fields first.
  const singles = query.tokens.filter((token) => isCjkToken(token) && Array.from(token).length === 1);
  if (singles.length > 0) {
    const headSignatures = kind.fields.filter((field) => field.head).map((field) => field.signature);
    const rows = db.all<CandidateRow & Record<string, string>>(
      selectBase(
        kind,
        headSignatures.map((name) => `, s.${name} AS ${name}`).join(''),
        weightsFor(kind, 'head_uni', kind.headUniWeight),
        tagged,
      ),
      [`head_uni : (${singles.map(quoteToken).join(' OR ')})`, ...within],
    );
    for (const row of rows) {
      if (!fieldsCoverEnough(query.terms, headSignatures.map((name) => row[name]!))) continue;
      board.entry(row).head -= row.score;
    }

    // Body text is indexed by pairs only. Every pair that begins with the character is found
    // by prefix, and that reaches the character wherever another one follows it; where it
    // ends a run of text it goes unseen. Good enough for 丙 in 丙档, at no cost in index size.
    for (const field of kind.fields.filter((candidate) => !candidate.head)) {
      const inBody = db.all<CandidateRow & { signature: string }>(
        selectBase(kind, `, s.${field.signature} AS signature`, weightsFor(kind, field.column, field.weight), tagged),
        [`${field.column} : (${singles.map((token) => `${quoteToken(token)} *`).join(' OR ')})`, ...within],
      );
      for (const row of inBody) {
        if (!fieldsCoverEnough(query.terms, [row.signature])) continue;
        board.entry(row).body -= row.score;
      }
    }
  }

  if (query.phrase !== '') {
    const phrase = quoteToken(query.sequence.join(' '));
    const headColumns = kind.fields.filter((field) => field.head).map((field) => field.column);
    const inHead = new Set<number>();
    const noWeights = kind.columns.map(() => 1).join(', ');
    for (const row of db.all<CandidateRow>(selectBase(kind, '', noWeights, tagged), [`{${headColumns.join(' ')}} : ${phrase}`, ...within])) {
      const scored = board.entry(row);
      scored.head += HEAD_PHRASE_BONUS;
      scored.pinned = true;
      inHead.add(row.docId);
    }
    for (const row of db.all<CandidateRow>(selectBase(kind, '', noWeights, tagged), [`body : ${phrase}`, ...within])) {
      if (!inHead.has(row.docId)) board.entry(row).body += BODY_PHRASE_BONUS;
    }
  }
  return board;
}

function addExactNames(db: Db, board: Scoreboard, query: ParsedQuery, scope: Scope): void {
  if (query.nameKeys.length === 0) return;
  const tagged = tagsOf(WIKI, scope);
  const rows = db.all<CandidateRow>(
    `SELECT DISTINCT s.doc_id AS docId, s.space_id AS spaceId, s.wiki_id AS objectId, s.rev AS rev, 0 AS score
       FROM wiki_names n
       CROSS JOIN wiki_search s ON s.space_id = n.space_id AND s.wiki_id = n.wiki_id
       CROSS JOIN wiki_versions v ON v.space_id = s.space_id AND v.wiki_id = s.wiki_id AND v.rev = s.rev
      WHERE n.space_id IN (SELECT value FROM json_each(?)) AND n.name_key IN (SELECT value FROM json_each(?)) AND v.type <> ?${tagged.sql}`,
    [scope.spaces, JSON.stringify(query.nameKeys), SOURCE_SUMMARY_TYPE, ...tagged.params],
  );
  for (const row of rows) {
    const scored = board.entry(row);
    scored.head += EXACT_NAME_BONUS;
    scored.pinned = true;
  }
}

/**
 * A candidate that is not pinned must show a passage that, together with its headings and
 * the document's head fields, contains the required share of the query — or of one part of
 * it, when the query asks several things. The per-field check during recall is only a cheap
 * first cut: a long document contains almost every common character somewhere, so it
 * "covers" nearly any question. Asking for the characters to occur together in one passage
 * is what lets a question the space cannot answer come back empty instead of with five
 * loosely related documents.
 *
 * Function words of English questions are not required, and a question in several parts may
 * be covered part by part. Without those two allowances a real agent was given an outdated
 * answer: it asked for a deposit "and" a cut-off time, the document that changed both
 * covers them in two sections, and neither section alone repeated enough of the question.
 */
function coversEnough(hit: Pick<Scored, 'pinned'>, sufficient: boolean): boolean {
  return hit.pinned || sufficient;
}

type Target = Pick<Scored, 'spaceId' | 'objectId' | 'rev'>;

/**
 * Reads an entry for the result list. An entry found by the query (`hit`) must pass the
 * coverage rule; one reached through a link (`via`) is context and is taken as it is.
 */
function hydrateWiki(db: Db, hit: Target, query: ParsedQuery, accept: { hit: Scored } | { semantic: Excerpt } | { via: NonNullable<QueryWikiHit['via']> }): QueryWikiHit | undefined {
  const row = db.get<{
    slug: string;
    type: string;
    title: string;
    aliases: string;
    summary: string;
    evidence: string | null;
    judgment: string | null;
    body: string;
  }>(
    `SELECT w.slug AS slug, v.type AS type, v.title AS title, v.aliases AS aliases, v.summary AS summary,
            v.evidence AS evidence, v.judgment AS judgment, v.body AS body
       FROM wiki w
       JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
      WHERE w.space_id = ? AND w.id = ? AND w.status = 'active' AND w.current_rev = ?`,
    [hit.spaceId, hit.objectId, hit.rev],
  );
  if (!row) return undefined;
  const aliases = JSON.parse(row.aliases) as string[];
  const context = [row.title, row.slug, ...aliases, row.summary, row.judgment ?? ''].join('\n');
  const passage = 'semantic' in accept ? { excerpt: accept.semantic, sufficient: true } : selectPassage(row.body, query.terms, context);
  if ('hit' in accept && !coversEnough(accept.hit, passage.sufficient)) return undefined;

  const sources = db.all<Omit<QuerySource, 'updated'>>(
    `SELECT s.raw_id AS rawId, r.path AS path, s.raw_rev AS citedRev, r.current_rev AS currentRev
       FROM wiki_sources s
       CROSS JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
      WHERE s.space_id = ? AND s.wiki_id = ? AND s.wiki_rev = ? AND r.status = 'active'
      ORDER BY r.path`,
    [hit.spaceId, hit.objectId, hit.rev],
  );
  const links = db.all<QueryLink>(
    `SELECT l.to_wiki_id AS wikiId, t.slug AS slug, tv.title AS title, l.link_type AS linkType
       FROM wiki_links l
       CROSS JOIN wiki t ON t.space_id = l.space_id AND t.id = l.to_wiki_id AND t.status = 'active'
       CROSS JOIN wiki_versions tv ON tv.space_id = t.space_id AND tv.wiki_id = t.id AND tv.rev = t.current_rev
      WHERE l.space_id = ? AND l.wiki_id = ? AND l.wiki_rev = ?
      ORDER BY t.slug, l.link_type`,
    [hit.spaceId, hit.objectId, hit.rev],
  );
  const relations = db.all<QueryRelation>(
    `SELECT r.to_wiki_id AS wikiId, t.slug AS slug, tv.title AS title, r.relation_type AS type
       FROM wiki_relations r
       CROSS JOIN wiki t ON t.space_id = r.space_id AND t.id = r.to_wiki_id AND t.status = 'active'
       CROSS JOIN wiki_versions tv ON tv.space_id = t.space_id AND tv.wiki_id = t.id AND tv.rev = t.current_rev
      WHERE r.space_id = ? AND r.wiki_id = ? AND r.wiki_rev = ?
      ORDER BY r.relation_type, t.slug`,
    [hit.spaceId, hit.objectId, hit.rev],
  );

  return {
    kind: 'wiki',
    spaceId: hit.spaceId,
    wikiId: hit.objectId,
    rev: hit.rev,
    slug: row.slug,
    type: row.type,
    title: row.title,
    summary: row.summary,
    evidence: row.evidence,
    judgment: row.judgment,
    excerpt: passage.excerpt,
    sources: sources.map((source) => ({ ...source, updated: source.currentRev > source.citedRev })),
    links: links.map((link) => ({ ...link })),
    relations: relations.map((relation) => ({ ...relation })),
    tags: readTags(db, hit.spaceId, 'wiki', hit.objectId),
    ...('via' in accept ? { via: accept.via } : {}),
  };
}

type Via = NonNullable<QueryWikiHit['via']>;

/**
 * Entries one link away from the strongest matches that did not match themselves. Links and
 * typed relations are followed in both directions, within the space of the match, to active
 * entries only; a tag filter applies to them as it does to matches. Order: by the rank of
 * the match they hang on, links in the text first, then typed relations, then weak
 * relations, outgoing before incoming.
 */
function relatedEntries(db: Db, matches: readonly QueryWikiHit[], query: ParsedQuery, scope: Scope, room: number): QueryWikiHit[] {
  const taken = new Set(matches.map((match) => `${match.spaceId}/${match.wikiId}`));
  const related: QueryWikiHit[] = [];
  const outTagged = tagFilter('wiki', scope.tags, 't.space_id', 't.id');
  const inTagged = tagFilter('wiki', scope.tags, 'f.space_id', 'f.id');
  for (const match of matches.slice(0, RELATED_PARENTS)) {
    const from = [match.spaceId, match.wikiId, match.rev, ...outTagged.params];
    const to = [match.spaceId, match.wikiId, ...inTagged.params];
    const neighbours = db.all<{ wikiId: string; rev: number; linkType: Via['linkType']; relationType: string | null; direction: Via['direction'] }>(
      `SELECT t.id AS wikiId, t.current_rev AS rev, l.link_type AS linkType, NULL AS relationType, 'out' AS direction,
              CASE l.link_type WHEN 'mention' THEN 0 ELSE 2 END AS rank
         FROM wiki_links l
         CROSS JOIN wiki t ON t.space_id = l.space_id AND t.id = l.to_wiki_id AND t.status = 'active'
        WHERE l.space_id = ? AND l.wiki_id = ? AND l.wiki_rev = ?${outTagged.sql}
       UNION ALL
       SELECT f.id AS wikiId, f.current_rev AS rev, l.link_type AS linkType, NULL AS relationType, 'in' AS direction,
              CASE l.link_type WHEN 'mention' THEN 0 ELSE 2 END AS rank
         FROM wiki_links l
         CROSS JOIN wiki f ON f.space_id = l.space_id AND f.id = l.wiki_id AND f.current_rev = l.wiki_rev AND f.status = 'active'
        WHERE l.space_id = ? AND l.to_wiki_id = ?${inTagged.sql}
       UNION ALL
       SELECT t.id AS wikiId, t.current_rev AS rev, 'relation' AS linkType, r.relation_type AS relationType, 'out' AS direction, 1 AS rank
         FROM wiki_relations r
         CROSS JOIN wiki t ON t.space_id = r.space_id AND t.id = r.to_wiki_id AND t.status = 'active'
        WHERE r.space_id = ? AND r.wiki_id = ? AND r.wiki_rev = ?${outTagged.sql}
       UNION ALL
       SELECT f.id AS wikiId, f.current_rev AS rev, 'relation' AS linkType, r.relation_type AS relationType, 'in' AS direction, 1 AS rank
         FROM wiki_relations r
         CROSS JOIN wiki f ON f.space_id = r.space_id AND f.id = r.wiki_id AND f.current_rev = r.wiki_rev AND f.status = 'active'
        WHERE r.space_id = ? AND r.to_wiki_id = ?${inTagged.sql}
        ORDER BY rank, direction DESC, relationType, wikiId`,
      [...from, ...to, ...from, ...to],
    );
    for (const neighbour of neighbours) {
      if (related.length >= Math.min(room, RELATED_LIMIT)) return related;
      const key = `${match.spaceId}/${neighbour.wikiId}`;
      if (taken.has(key)) continue;
      taken.add(key);
      const wiki = hydrateWiki(db, { spaceId: match.spaceId, objectId: neighbour.wikiId, rev: neighbour.rev }, query, {
        via: {
          wikiId: match.wikiId,
          slug: match.slug,
          linkType: neighbour.linkType,
          ...(neighbour.relationType === null ? {} : { relationType: neighbour.relationType }),
          direction: neighbour.direction,
        },
      });
      if (wiki) related.push(wiki);
    }
  }
  return related;
}

function hydrateRaw(db: Db, hit: Target & { pinned: boolean }, query: ParsedQuery, semantic?: Excerpt): QueryRawHit | undefined {
  const row = db.get<{ path: string; title: string; body: string }>(
    `SELECT r.path AS path, v.title AS title, v.body AS body
       FROM raw r
       JOIN raw_versions v ON v.space_id = r.space_id AND v.raw_id = r.id AND v.rev = r.current_rev
      WHERE r.space_id = ? AND r.id = ? AND r.status = 'active' AND r.current_rev = ?`,
    [hit.spaceId, hit.objectId, hit.rev],
  );
  if (!row) return undefined;
  const passage = semantic ? { excerpt: semantic, sufficient: true } : selectPassage(row.body, query.terms, `${row.title}\n${row.path.replaceAll('/', ' ')}`);
  if (!coversEnough(hit, passage.sufficient)) return undefined;
  return {
    kind: 'raw',
    spaceId: hit.spaceId,
    rawId: hit.objectId,
    rev: hit.rev,
    path: row.path,
    title: row.title,
    excerpt: passage.excerpt,
    tags: readTags(db, hit.spaceId, 'raw', hit.objectId),
  };
}

/**
 * For a query written as separate terms: those that occur nowhere in the searched spaces,
 * in any source or entry.
 *
 * Two keywords of two characters each are four characters, so the coverage rule is met by
 * either keyword alone. That is right when both exist and a passage happens to hold one;
 * it misleads when one of them exists nowhere: an agent searching "员工 年假" in a knowledge
 * base without a word on 年假 was handed everything about 员工. Dropping such results
 * would also drop the document that answers in other words, so they stay, and the caller
 * is told which of its terms found nothing at all.
 *
 * A term counts as present when any of its tokens occurs: for a CJK term, any of its
 * character pairs. A lone CJK character is never reported, since the body is not indexed
 * by single characters.
 */
function absentTerms(db: Db, normalized: string, spaces: string): string[] {
  const absent: string[] = [];
  for (const term of keywordTerms(normalized).slice(0, MAX_KEYWORD_TERMS)) {
    const tokens = [...new Set(tokenize(term).ranking)].filter((token) => !(isCjkToken(token) && Array.from(token).length === 1));
    if (tokens.length === 0) continue;
    const match = tokens.map(quoteToken).join(' OR ');
    const occurs = [WIKI, RAW].some(
      (kind) =>
        db.get(
          `SELECT 1 FROM ${kind.fts} JOIN ${kind.search} s ON s.doc_id = ${kind.fts}.rowid
            WHERE ${kind.fts} MATCH ? AND ${SPACE_FILTER} LIMIT 1`,
          [match, spaces],
        ) !== undefined,
    );
    if (!occurs) absent.push(term);
  }
  return absent;
}

/** Scope and tag filters are applied before counting sources. A bounded count is
 * enough to distinguish a term used by few documents from a common one. */
function sourceFrequency(db: Db, scope: Scope, word: string, maximum: number, kind = RAW): number {
  const tagged = tagsOf(kind, scope);
  const tokens = tokenize(word).ranking;
  const match = quoteToken(tokens.join(' ')) + (word.length === 1 ? '*' : '');
  return db.all(
    `SELECT 1 FROM ${kind.fts} CROSS JOIN ${kind.search} s ON s.doc_id=${kind.fts}.rowid
     WHERE ${kind.fts} MATCH ? AND ${SPACE_FILTER}${tagged.sql} LIMIT ?`,
    [match, scope.spaces, ...tagged.params, maximum],
  ).length;
}

type SemanticInput = NonNullable<ReturnType<typeof semanticQuery>>;
interface SemanticMatch extends Target { score: number; excerpt: Excerpt }

function semanticPassage(db: Db, kind: KindSpec, hit: Target, query: SemanticInput, focus?: FocusTerm[]) {
  const key = [kind.kind, hit.spaceId, hit.objectId, hit.rev].join('/');
  return bestSemanticPassage(db, key, () => db.get<{ title: string; body: string }>(
    `SELECT title, body FROM ${kind.kind}_versions WHERE space_id=? AND ${kind.idColumn}=? AND rev=?`,
    [hit.spaceId, hit.objectId, hit.rev],
  ), query, focus);
}

/** Public-vocabulary expansion gets a bounded pool from the existing FTS index; only
 * active, in-scope revisions enter the passage reranker. Identical revisions reuse vectors.
 */
function semanticMatches(db: Db, kind: KindSpec, scope: Scope, query: ParsedQuery, semantic: SemanticInput, focus?: FocusTerm[]): SemanticMatch[] {
  const tagged = tagsOf(kind, scope);
  const budget = 2 * 1024 * 1024;
  type Candidate = Target & { bytes: number };
  const columns = `s.space_id AS spaceId, s.${kind.idColumn} AS objectId, s.rev, v.bytes`;
  const version = `CROSS JOIN ${kind.kind}_versions v ON v.space_id=s.space_id AND v.${kind.idColumn}=s.${kind.idColumn} AND v.rev=s.rev`;
  const statement = `SELECT ${columns} FROM ${kind.fts} CROSS JOIN ${kind.search} s ON s.doc_id = ${kind.fts}.rowid ${version}
    WHERE ${kind.fts} MATCH ? AND ${SPACE_FILTER}${tagged.sql} ORDER BY rank, s.space_id, s.${kind.idColumn} LIMIT 24`;
  const candidates = new Map<string, Candidate>();
  // Compare small collections exhaustively, even when paraphrases share no tokens.
  // Probe at most 97 indexed ids, even when the tag matches nothing in a large space.
  const small = db.all<Candidate & { allowed: number }>(
    `SELECT ${columns}, (1${tagged.sql}) AS allowed FROM ${kind.search} s ${version}
     WHERE ${SPACE_FILTER} AND s.${kind.idColumn} > '' LIMIT 97`, [...tagged.params, scope.spaces]);
  if (small.length <= 96 && small.reduce((sum, row) => sum + row.bytes, 0) <= budget) {
    for (const hit of small) {
      if (hit.allowed) candidates.set(hit.spaceId + '/' + hit.objectId, hit);
    }
  } else {
    const expansions = new Set(semantic.words.flatMap((word) => tokenize(word).ranking));
    for (const tokens of [query.tokens, [...expansions]]) {
      const match = tokens.map(quoteToken).join(' OR ');
      if (!match) continue;
      for (const hit of db.all<Candidate>(statement, [match, scope.spaces, ...tagged.params])) {
        candidates.set(hit.spaceId + '/' + hit.objectId, hit);
      }
    }
  }
  const results: SemanticMatch[] = [];
  let remaining = budget;
  for (const hit of candidates.values()) {
    if (hit.bytes > remaining || hit.bytes > 256 * 1024) continue;
    remaining -= hit.bytes;
    const match = semanticPassage(db, kind, hit, semantic, focus);
    if (match && match.score >= 0.55) results.push({ ...hit, ...match });
  }
  return results.sort((a, b) => b.score - a.score || a.spaceId.localeCompare(b.spaceId) || a.objectId.localeCompare(b.objectId));
}

/** Promote independent passage evidence without evicting the only citation to an
 * already visible source. Several entries frequently cite the same manual. */
function blendWikis(items: QueryWikiHit[], promoted: QueryWikiHit[], limit: number, comparison: boolean): QueryWikiHit[] {
  const width = Math.min(5, limit);
  const key = (w: QueryWikiHit) => w.spaceId + '/' + w.wikiId;
  const sources = (w: QueryWikiHit) => w.sources.map((s) => w.spaceId + '/' + s.rawId);
  const visible = items.slice(0, width);
  const pinned = visible.filter((hit) => !hit.via).slice(0, 2);
  let position = pinned.length;
  for (const candidate of promoted) {
    const existing = visible.findIndex((w) => key(w) === key(candidate));
    if (existing >= 0 && existing < position) continue;
    if (existing >= 0) {
      visible.splice(existing, 1);
    } else if (visible.length === width) {
      let replace = -1;
      for (let i = visible.length - 1; i >= position; i--) {
        if (comparison && /^\s*\|.*\n\s*\|[-: |]+\|/m.test(visible[i]!.excerpt.text)) continue;
        const covered = new Set([...visible.slice(0, i), ...visible.slice(i + 1), candidate].flatMap(sources));
        if (sources(visible[i]!).every((source) => covered.has(source))) {
          replace = i;
          break;
        }
      }
      if (replace < 0) continue;
      visible.splice(replace, 1);
    }
    // A lexical match already has a context window (possibly a table or several
    // clauses). Promotion changes its rank without discarding that evidence.
    const original = items.find((hit) => key(hit) === key(candidate) && !hit.via);
    visible.splice(position++, 0, original ?? candidate);
  }
  const seen = new Set(visible.map(key));
  return [...visible, ...items.filter((hit) => !seen.has(key(hit)))].slice(0, limit);
}

function citedMatch(db: Db, scope: Scope, source: QueryRawHit, semantic: SemanticInput): SemanticMatch | undefined {
  const tag = tagsOf(WIKI, scope);
  const citing = db.all<Target>(
    `SELECT s.space_id AS spaceId, s.wiki_id AS objectId, s.rev
       FROM wiki_sources c CROSS JOIN wiki_search s ON s.space_id=c.space_id AND s.wiki_id=c.wiki_id AND s.rev=c.wiki_rev
       CROSS JOIN wiki_versions v ON v.space_id=s.space_id AND v.wiki_id=s.wiki_id AND v.rev=s.rev
      WHERE c.space_id=? AND c.raw_id=? AND c.raw_rev=? AND v.bytes <= 65536${tag.sql} ORDER BY c.wiki_id LIMIT 32`,
    [source.spaceId, source.rawId, source.rev, ...tag.params]);
  let best: SemanticMatch | undefined;
  for (const hit of citing) {
    const passage = semanticPassage(db, WIKI, hit, semantic);
    if (passage && passage.score >= 0.4 && (!best || passage.score > best.score)) best = { ...hit, ...passage };
  }
  return best;
}

function addSemantic(db: Db, scope: Scope, query: ParsedQuery, response: QueryResponse, limit: number): void {
  const semantic = semanticQuery(query.normalized);
  if (!semantic) return;
  const slots = response.wikis.filter((w) => !w.via).length < 2 ? 4 : 2;
  const matches = semanticMatches(db, WIKI, scope, query, semantic).slice(0, slots);
  const literal = response.raws.filter((raw) => nameKey(raw.title) === query.phrase || nameKey(raw.excerpt.text).includes(query.phrase));
  const first = response.raws[0];
  let source = literal.length === 1 ? literal[0] : undefined;
  if (!source && first && semantic.phrases.filter((phrase) => first.excerpt.text.includes(phrase)).length >= 3) {
    source = first;
  }
  if (source && query.phrase.length >= 6) {
    const cited = citedMatch(db, scope, source, semantic);
    if (cited && !matches.some((hit) => hit.spaceId === cited.spaceId && hit.objectId === cited.objectId)) {
      matches.unshift(cited);
      matches.splice(slots);
    }
  }
  const rawMatches = response.raws.length < QUERY_RAW_LIMIT ? semanticMatches(db, RAW, scope, query, semantic).slice(0, 4) : [];
  const wikis = matches.flatMap((hit) => hydrateWiki(db, hit, query, { semantic: hit.excerpt }) ?? []);
  // With no literal evidence, require a strong single passage or agreement across
  // the two channels before surfacing a semantically related topic.
  if (!response.raws.length && !response.wikis.length) {
    const strong = [...matches, ...rawMatches].some((hit) => hit.score >= 0.68);
    const shared = wikis.some((wiki) => wiki.sources.some((s) =>
      rawMatches.some((raw) => raw.spaceId === wiki.spaceId && raw.objectId === s.rawId)));
    if (!strong && !shared) return;
  }
  response.wikis = blendWikis(response.wikis, wikis, limit, /分别|各自|对比|比较|区别|差异/u.test(query.normalized));
  // Raw evidence often contains exact identifiers and table rows. Fill vacancies in this
  // channel, leaving existing lexical ranks intact.
  if (response.raws.length < QUERY_RAW_LIMIT) {
    for (const hit of rawMatches) {
      if (response.raws.some((r) => r.spaceId === hit.spaceId && r.rawId === hit.objectId)) continue;
      const raw = hydrateRaw(db, { ...hit, pinned: false }, query, hit.excerpt);
      if (raw) response.raws.push(raw);
      if (response.raws.length === QUERY_RAW_LIMIT) break;
    }
  }
}

/** A rare term in a scoped source can carry more information than the
 * conversational words around it. Check the wiki passage and raw independently. */
function addFocused(db: Db, scope: Scope, query: ParsedQuery, response: QueryResponse, limit: number): void {
  if (!/吗|么|怎样|如何|多久|多少|能不能|要不要|可不可以|行不行|能否/u.test(response.query)) return;
  // Comparisons and multi-question prompts often need several distinct rows or
  // passages. Keep their literal evidence together.
  if (/分别|各自|对比|比较|区别|差异/u.test(response.query) || (response.query.match(/[？?]/gu)?.length ?? 0) > 1) return;
  const semantic = semanticQuery(query.normalized);
  if (!semantic) return;
  const focus: FocusTerm[] = [];
  const seen = new Set<string>();
  const consider = (text: string, weight: number): boolean => {
    if (seen.has(text)) return true;
    seen.add(text);
    const count = sourceFrequency(db, scope, text, 7) || sourceFrequency(db, scope, text, 7, WIKI);
    if (count > 0 && count < 7) focus.push({ text, weight: weight / (1 + 0.45 * Math.log(count)) });
    return count > 0;
  };
  for (const text of focusWords(query.normalized)) {
    if (!consider(text, text.length === 1 ? 0.17 : 0.24)) {
      for (const alternative of closeAlternatives(text).slice(0, 2)) consider(alternative, 0.17);
    }
  }
  for (const char of uncommonCharacters(query.normalized)) {
    const count = sourceFrequency(db, scope, char, 3);
    if (count > 0 && count < 3) focus.push({ text: char, weight: 0.32 });
  }
  if (!focus.length && !semantic.head && !semantic.quantities.length) return;
  const wikis = semanticMatches(db, WIKI, scope, query, semantic, focus).slice(0, 6);
  const raws = semanticMatches(db, RAW, scope, query, semantic, focus).slice(0, 3);
  const candidates = wikis.flatMap((w) => {
    const wiki = hydrateWiki(db, w, query, { semantic: w.excerpt });
    if (!wiki) return [];
    const agrees = raws.some((r) => r.spaceId === w.spaceId && wiki.sources.some((s) => s.rawId === r.objectId));
    const distinctive = w === wikis[0] && w.score - (wikis[1]?.score ?? 0) >= 0.08;
    return w.score >= 0.73 || (distinctive && w.score >= 0.65) || (agrees && w.score >= 0.59) ? [wiki] : [];
  });
  if (!response.raws.length && !response.wikis.length) {
    // Reopening an empty search requires evidence for more than a generic
    // shared subject. A matching numeric range can be specific on its own.
    const corroborated = candidates.some((wiki) => {
      const evidence = [wiki.title, ...wiki.excerpt.headingPath, wiki.excerpt.text].join(' ');
      const anchors = focus.filter((term) => evidence.includes(term.text));
      return (anchors.length >= 2 || inStatedRange(wiki.excerpt.text, semantic.quantities)) &&
        raws.some((r) => wiki.spaceId === r.spaceId && wiki.sources.some((source) => source.rawId === r.objectId));
    });
    if (!corroborated) return;
  }
  for (const wiki of candidates) {
    const width = Math.min(5, limit);
    const visible = response.wikis.slice(0, width);
    if (visible.some((w) => w.wikiId === wiki.wikiId && w.spaceId === wiki.spaceId)) continue;
    const sameSource = (w: QueryWikiHit, rawId: string) => w.spaceId === wiki.spaceId && w.sources.some((s) => s.rawId === rawId);
    if (wiki.sources.every((s) => visible.some((w) => sameSource(w, s.rawId)))) continue;
    let position = visible.length;
    if (visible.length === width) {
      // Move a repeated source down before displacing an independent one.
      position = visible.findLastIndex((hit, i) => i >= 2 && hit.sources.every((s) =>
        visible.some((other, j) => i !== j && hit.spaceId === other.spaceId && other.sources.some((src) => src.rawId === s.rawId))));
      if (position < 0) {
        const last = visible.at(-1)!;
        if (width < 3 || !last.sources.every((s) => response.raws.some((r) =>
          r.spaceId === last.spaceId && r.rawId === s.rawId))) continue;
        position = width - 1;
      }
    }
    response.wikis = response.wikis.filter((w) => w.wikiId !== wiki.wikiId || w.spaceId !== wiki.spaceId);
    // Retain displaced entries below the first page of evidence, within the requested limit.
    const displaced = visible.length === width ? response.wikis.splice(position, 1) : [];
    response.wikis.splice(Math.min(width - 1, response.wikis.length), 0, wiki, ...displaced);
    response.wikis.length = Math.min(limit, response.wikis.length);
    break;
  }
  // A current citation can carry a strong semantic hit over to the raw
  // channel. Only fill a free slot, and require raw tags and revision to agree.
  for (const wiki of candidates.slice(0, 1)) {
    if (response.raws.length >= QUERY_RAW_LIMIT) break;
    for (const source of wiki.sources) {
      if (response.raws.length >= QUERY_RAW_LIMIT || source.updated || response.raws.some((r) => r.spaceId === wiki.spaceId && r.rawId === source.rawId)) continue;
      const raw = hydrateRaw(db, { spaceId: wiki.spaceId, objectId: source.rawId, rev: source.citedRev, pinned: true }, query);
      if (raw && scope.tags.every((tag) => raw.tags.some((name) => name.toLowerCase() === tag.key || name.toLowerCase().startsWith(tag.key + '/')))) response.raws.push(raw);
    }
  }
  for (const hit of raws) {
    if (response.raws.length >= QUERY_RAW_LIMIT) break;
    if (hit.score < 0.72 || response.raws.some((r) => r.spaceId === hit.spaceId && r.rawId === hit.objectId)) continue;
    const raw = hydrateRaw(db, { ...hit, pinned: false }, query, hit.excerpt);
    if (raw) response.raws.push(raw);
  }
}

/** Refuses to search an index that a different tokenizer wrote: the results would be silently wrong. */
function assertIndexMatchesTokenizer(db: Db): void {
  const recorded = db.get<{ value: string }>(`SELECT value FROM meta WHERE key = 'tokenizer_version'`)?.value;
  if (recorded !== undefined && recorded !== TOKENIZER_VERSION) {
    throw new ApiError(
      'maintenance',
      'The search index was built by a different tokenizer version and must be rebuilt with "llmwiki-server reindex"',
    );
  }
}

/** Records the tokenizer version on first start. A database that already has one keeps it. */
export function ensureTokenizerVersion(db: Db): void {
  db.run(`INSERT INTO meta (key, value) VALUES ('tokenizer_version', ?) ON CONFLICT (key) DO NOTHING`, [
    TOKENIZER_VERSION,
  ]);
}

export interface SearchInput {
  /** Spaces the caller is allowed to read. Filtering happens inside every recall query. */
  spaceIds: readonly string[];
  query: unknown;
  limit?: unknown;
  /** Only entries and sources carrying every one of these tags. */
  tags?: unknown;
}

export function search(db: Db, input: SearchInput): QueryResponse {
  if (typeof input.query !== 'string' || input.query.trim() === '') {
    throw new ApiError('invalid_request', '"query" must be a non-empty string');
  }
  if (input.query.length > QUERY_MAX_CHARS) {
    throw new ApiError('invalid_request', `"query" must be at most ${QUERY_MAX_CHARS} characters`);
  }
  let limit = QUERY_DEFAULT_LIMIT;
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1) {
      throw new ApiError('invalid_request', '"limit" must be a positive integer');
    }
    limit = Math.min(input.limit, QUERY_MAX_LIMIT);
  }

  const tags = normalizeTagList(input.tags, '"tags"');
  const query = parseQuery(input.query);
  const response: QueryResponse = { query: input.query, normalizedQuery: query.normalized, wikis: [], raws: [] };
  if (input.spaceIds.length === 0 || query.tokens.length === 0) return response;

  const spaces = JSON.stringify([...new Set(input.spaceIds)]);
  const scope: Scope = { spaces, tags };

  return db.read(() => {
    assertIndexMatchesTokenizer(db);

    const wikiBoard = recall(db, WIKI, query, scope);
    addExactNames(db, wikiBoard, query, scope);
    for (const hit of wikiBoard.ranked().slice(0, limit * MAX_EXAMINED_PER_RESULT)) {
      if (response.wikis.length >= limit) break;
      const wiki = hydrateWiki(db, hit, query, { hit });
      if (wiki) response.wikis.push(wiki);
    }

    for (const hit of recall(db, RAW, query, scope).ranked().slice(0, QUERY_RAW_LIMIT * MAX_EXAMINED_PER_RESULT)) {
      if (response.raws.length >= QUERY_RAW_LIMIT) break;
      const raw = hydrateRaw(db, hit, query);
      if (raw) response.raws.push(raw);
    }

    if (response.wikis.length < limit || response.raws.length < QUERY_RAW_LIMIT) {
      const words = spokenKeywords(query.normalized);
      if (words.length > 0) {
        const fallback = parseQuery(words.join(' '));
        const supports = (title: string, excerpt: QueryWikiHit['excerpt']): boolean => {
          const passage = [title, ...excerpt.headingPath, excerpt.text].join(' ').toLowerCase();
          return words.filter((word) => passage.includes(word.toLowerCase())).length >= Math.max(2, Math.ceil(words.length / 2));
        };
        if (response.wikis.length < limit) {
          for (const hit of recall(db, WIKI, fallback, scope).ranked().slice(0, limit * MAX_EXAMINED_PER_RESULT)) {
            if (response.wikis.some((wiki) => wiki.spaceId === hit.spaceId && wiki.wikiId === hit.objectId)) continue;
            const wiki = hydrateWiki(db, hit, fallback, { hit });
            if (wiki && supports(wiki.title, wiki.excerpt)) response.wikis.push(wiki);
            if (response.wikis.length === limit) break;
          }
        }
        if (response.raws.length < QUERY_RAW_LIMIT) {
          for (const hit of recall(db, RAW, fallback, scope).ranked().slice(0, QUERY_RAW_LIMIT * MAX_EXAMINED_PER_RESULT)) {
            if (response.raws.some((raw) => raw.spaceId === hit.spaceId && raw.rawId === hit.objectId)) continue;
            const raw = hydrateRaw(db, hit, fallback);
            if (raw && supports(raw.title, raw.excerpt)) response.raws.push(raw);
            if (response.raws.length === QUERY_RAW_LIMIT) break;
          }
        }
      }
    }
    const absent = absentTerms(db, query.normalized, spaces);
    if (absent.length > 0) response.absentTerms = absent;
    const explicit = keywordTerms(query.normalized);
    // In a keyword list, refuse matches on a minority of the requested concepts.
    // A spoken choice such as 能不能 or 开没开 is a question, not a required concept.
    const conceptList = explicit.every((word) => /^\p{Script=Han}+$/u.test(word) && !/(\p{Script=Han})[不没]\1|[吗呢？?]/u.test(word));
    if (conceptList && absent.length >= 2 && absent.length * 2 > explicit.length) {
      response.wikis = [];
      response.raws = [];
      return response;
    }
    const missingSubjects = subjectNouns(query.normalized).filter((word) =>
      (!explicit.includes(word) || absent.includes(word)) &&
      ![word, ...closeAlternatives(word)].some((term) =>
        sourceFrequency(db, scope, term, 1) || sourceFrequency(db, scope, term, 1, WIKI)));
    if (missingSubjects.length) {
      response.wikis = [];
      response.raws = [];
      response.absentTerms = [...new Set([...absent, ...missingSubjects])];
      return response;
    }
    response.wikis.push(...relatedEntries(db, response.wikis, query, scope, limit - response.wikis.length));
    if (absent.length === 0) {
      addSemantic(db, scope, query, response, limit);
      addFocused(db, scope, query, response, limit);
    }
    return response;
  });
}
