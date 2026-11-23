/**
 * Writes a compile submission: several wiki entries, their sources and links, the compiled
 * state of the sources and a receipt — all or nothing.
 *
 * Order of work, and why:
 *   1. shape checks that need no rules;
 *   2. receipt lookup — before anything else looks at current state, or a retry of a request
 *      that already succeeded would be judged against the entries it created itself;
 *   3. rules version, then the vocabulary of those rules;
 *   4. a plan, built from a read snapshot: every decision and all tokenizing happen here;
 *   5. one write transaction that builds the plan again against the state it will actually
 *      write to, and executes it. Nothing in the transaction waits on anything.
 */
import {
  TAG_MAX_PER_OBJECT,
  canonicalJson,
  type CompileManifest,
  type CompileOperation,
  type CompileReceipt,
  type CompileReceiptObject,
  type CompileWarning,
} from '@llmwiki/contracts';

import { recordAudit } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { newId } from '../ids.ts';
import { chargeBytes } from '../quota.ts';
import { prepareWikiIndex, putWikiIndex, type PreparedWikiIndex, type WikiIndexInput } from '../retrieval/index-writer.ts';
import { loadRules, type Rules } from '../rules/store.ts';
import { applyTagChange, normalizeTagList, type Tag } from '../tags/service.ts';
import { contentLength, displayLength, extractWikiLinks } from '../text/markdown.ts';
import { isReservedSlug, MAX_SLUG_LENGTH, nameKey, normalizeSlug, utf8Bytes } from '../text/normalize.ts';
import { checkCoverage, checkEntryBody, type CoverageSource } from './content-checks.ts';
import { checkAgainstRules, parseStructure, type ParsedApply } from './request.ts';

export interface CompileDeps {
  db: Db;
  clock: Clock;
}

export interface CompileActor {
  agentId: string;
  agentName: string;
  ownerNote: string;
}

const SOURCE_SUMMARY = 'source_summary';
const MAX_DUPLICATE_CANDIDATES = 5;
const MAX_ALIASES = 30;

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

type LinkTarget = { wikiId: string } | { batchIndex: number };

interface PlannedOperation {
  index: number;
  outcome: 'created' | 'updated' | 'rebuilt';
  /** Existing entry, or undefined for a new one (its id is assigned when writing). */
  wikiId: string | undefined;
  slug: string;
  /** Revision and state sequence the new revision will get. */
  rev: number;
  stateSeq: number;
  operation: CompileOperation;
  aliases: string[];
  sources: Array<{ rawId: string; rev: number }>;
  mentions: LinkTarget[];
  related: LinkTarget[];
  droppedRelated: string[];
  relations: Array<{ type: string; target: LinkTarget; sources: string[] }>;
  droppedRelations: NonNullable<CompileReceiptObject['droppedRelations']>;
  tagsAdd: Tag[];
  tagsRemove: Tag[];
  changeNotes: Record<string, unknown>;
  bytes: number;
  indexInput: WikiIndexInput;
}

interface Plan {
  operations: PlannedOperation[];
  processed: Array<{ rawId: string; rev: number }>;
  warnings: CompileWarning[];
}

/**
 * What the submission will leave the knowledge base saying about each source it marks done.
 * Entries built from the source earlier count as well: a long source is compiled over
 * several rounds, and the last round holds only what the earlier ones left.
 */
function coverageSources(db: Db, spaceId: string, request: ParsedApply, manifestRaws: ReadonlyMap<string, number>, planned: readonly PlannedOperation[]): CoverageSource[] {
  const rewritten = new Set(planned.flatMap((operation) => (operation.wikiId === undefined ? [] : [operation.wikiId])));
  return request.inputs
    .filter((input) => input.status === 'done')
    .map((input) => {
      const version = db.get<{ body: string }>('SELECT body FROM raw_versions WHERE space_id = ? AND raw_id = ? AND rev = ?', [
        spaceId,
        input.rawId,
        manifestRaws.get(input.rawId)!,
      ]);
      const existing = db
        .all<{ id: string; type: string; title: string; summary: string; body: string }>(
          `SELECT w.id AS id, v.type AS type, v.title AS title, v.summary AS summary, v.body AS body
             FROM wiki_sources s
             CROSS JOIN wiki w ON w.space_id = s.space_id AND w.id = s.wiki_id AND w.current_rev = s.wiki_rev
             CROSS JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
            WHERE s.space_id = ? AND s.raw_id = ? AND w.status = 'active'`,
          [spaceId, input.rawId],
        )
        .filter((entry) => !rewritten.has(entry.id));
      const overview = planned.find(
        (operation) => operation.operation.type === SOURCE_SUMMARY && operation.sources.some((source) => source.rawId === input.rawId),
      );
      return {
        rawId: input.rawId,
        body: version?.body ?? '',
        overviewOperation: overview?.index,
        hasOverview: existing.some((entry) => entry.type === SOURCE_SUMMARY),
        existingText: existing.map((entry) => `${entry.title}\n${entry.summary}\n${entry.body}`),
        explained: input.reason !== undefined,
      };
    });
}

interface WikiHead {
  id: string;
  slug: string;
  status: 'active' | 'hidden' | 'archived';
  rev: number;
  stateSeq: number;
  type: string;
  aliases: string;
  body: string;
}

function loadHead(db: Db, spaceId: string, wikiId: string): WikiHead | undefined {
  return db.get<WikiHead>(
    `SELECT w.id AS id, w.slug AS slug, w.status AS status, w.current_rev AS rev, w.state_seq AS stateSeq,
            v.type AS type, v.aliases AS aliases, v.body AS body
       FROM wiki w
       JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
      WHERE w.space_id = ? AND w.id = ?`,
    [spaceId, wikiId],
  );
}

interface StaleObject {
  kind: 'raw' | 'wiki';
  id: string;
  expectedStateSeq: number;
  /** Null when the object is gone or no longer usable. */
  currentStateSeq: number | null;
}

function versionConflict(stale: StaleObject[]): ApiError {
  return new ApiError(
    'version_conflict',
    'Something this submission is based on changed after the context was fetched. Fetch a new context and redo the draft against it.',
    { stale },
  );
}

interface PairCounts {
  counts: Map<string, number>;
  /** Number of pairs, repeats included: one less than the number of characters. */
  total: number;
}

function pairCounts(text: string): PairCounts {
  const counts = new Map<string, number>();
  let previous: string | undefined;
  let total = 0;
  for (const character of text) {
    if (previous !== undefined) {
      const pair = previous + character;
      counts.set(pair, (counts.get(pair) ?? 0) + 1);
      total += 1;
    }
    previous = character;
  }
  return { counts, total };
}

function diceOf(left: PairCounts, right: PairCounts): number {
  if (left.total + right.total === 0) return 0;
  let shared = 0;
  for (const [pair, count] of left.counts) shared += Math.min(count, right.counts.get(pair) ?? 0);
  return (2 * shared) / (left.total + right.total);
}

/** Sørensen–Dice similarity of two names over their character pairs: 1 for equal, 0 for nothing shared. */
export function nameSimilarity(a: string, b: string): number {
  return a === b ? 1 : diceOf(pairCounts(a), pairCounts(b));
}

/**
 * `nameSimilarity(name, other)` when it can reach `threshold`, otherwise 0 without working
 * it out. Two names cannot share more pairs than the shorter one has, which rules most of
 * a large space out by length alone.
 */
function similarityAtLeast(name: PairCounts, other: KnownName, threshold: number): number {
  if (2 * Math.min(name.total, other.pairs) < threshold * (name.total + other.pairs)) return 0;
  return diceOf(name, pairCounts(other.key));
}

interface DuplicateCandidate {
  wikiId: string;
  status: string;
  type: string;
  reason: 'same_name' | 'similar_name' | 'same_sources';
  /** Withheld for hidden entries: their names may repeat withdrawn content. */
  slug?: string;
  title?: string;
}

function describeCandidate(db: Db, spaceId: string, wikiId: string, reason: DuplicateCandidate['reason']): DuplicateCandidate {
  const row = db.get<{ status: string; type: string; slug: string; title: string }>(
    `SELECT w.status AS status, v.type AS type, w.slug AS slug, v.title AS title
       FROM wiki w
       JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
      WHERE w.space_id = ? AND w.id = ?`,
    [spaceId, wikiId],
  )!;
  return {
    wikiId,
    status: row.status,
    type: row.type,
    reason,
    ...(row.status === 'active' ? { slug: row.slug, title: row.title } : {}),
  };
}

interface KnownName {
  wikiId: string;
  key: string;
  type: string;
  /** How many character pairs the name has, repeats included. */
  pairs: number;
}

/**
 * Every name in the space, read once for a whole submission: each new entry is compared
 * with all of them, and a space can hold a great many.
 */
function knownNames(db: Db, spaceId: string): () => readonly KnownName[] {
  let names: KnownName[] | undefined;
  // Names are kept for active and hidden entries only, which is exactly the set to compare with.
  return () =>
    (names ??= db
      .all<Omit<KnownName, 'pairs'>>(
        `SELECT n.wiki_id AS wikiId, n.name_key AS key, v.type AS type
           FROM wiki_names n
           CROSS JOIN wiki w ON w.space_id = n.space_id AND w.id = n.wiki_id
           CROSS JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
          WHERE n.space_id = ? AND n.source IN ('title', 'alias') AND w.status IN ('active', 'hidden')`,
        [spaceId],
      )
      .map((row) => {
        let characters = 0;
        for (const _ of row.key) characters += 1;
        return { wikiId: row.wikiId, key: row.key, type: row.type, pairs: Math.max(0, characters - 1) };
      }));
}

/** Existing entries a new entry would duplicate by name. */
function findNameDuplicates(
  db: Db,
  spaceId: string,
  operation: CompileOperation,
  threshold: number,
  known: () => readonly KnownName[],
): DuplicateCandidate[] {
  const names = [...new Set([operation.title, ...(operation.aliases ?? [])].map(nameKey).filter((key) => key !== ''))].map((key) => ({
    key,
    pairs: pairCounts(key),
  }));
  if (names.length === 0) return [];
  const best = new Map<string, { score: number; exact: boolean }>();
  for (const row of known()) {
    for (const name of names) {
      const exact = row.key === name.key;
      // Similar names only count between entries of the same type: "refund policy" as a
      // rule and "refund policy" as a how-to are two legitimate entries.
      const score = exact ? 1 : row.type === operation.type ? similarityAtLeast(name.pairs, row, threshold) : 0;
      if (!exact && score < threshold) continue;
      const current = best.get(row.wikiId);
      if (!current || score > current.score) best.set(row.wikiId, { score, exact: exact || (current?.exact ?? false) });
    }
  }
  return [...best.entries()]
    .sort(([, a], [, b]) => b.score - a.score)
    .slice(0, MAX_DUPLICATE_CANDIDATES)
    .map(([wikiId, match]) => describeCandidate(db, spaceId, wikiId, match.exact ? 'same_name' : 'similar_name'));
}

/** Other source overviews that already cover one of these sources. */
function findOverviewsOf(db: Db, spaceId: string, rawIds: readonly string[], exceptWikiId: string | undefined): string[] {
  const found = new Set<string>();
  for (const rawId of rawIds) {
    const rows = db.all<{ wikiId: string }>(
      `SELECT w.id AS wikiId
         FROM wiki_sources s
         CROSS JOIN wiki w ON w.space_id = s.space_id AND w.id = s.wiki_id AND w.current_rev = s.wiki_rev
         CROSS JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
        WHERE s.space_id = ? AND s.raw_id = ? AND v.type = ? AND w.status IN ('active', 'hidden')`,
      [spaceId, rawId, SOURCE_SUMMARY],
    );
    for (const row of rows) if (row.wikiId !== exceptWikiId) found.add(row.wikiId);
  }
  return [...found];
}

/**
 * `coverage` adds the comparison of sources with entries. It is only wanted once, in the
 * rehearsal: it reads whole sources, which is too much work to repeat while holding the
 * write lock, and what it reads cannot change before the write without failing the version
 * checks that are repeated there.
 */
function buildPlan(db: Db, spaceId: string, request: ParsedApply, rules: Rules, coverage: boolean): Plan {
  const { manifest, operations } = request;
  const config = rules.config;
  const warnings: CompileWarning[] = [];
  const names = knownNames(db, spaceId);

  // ---- The sources the agent read must be exactly as it read them. ----
  const stale: StaleObject[] = [];
  const manifestRaws = new Map<string, number>();
  for (const entry of manifest.raws) {
    const row = db.get<{ status: string; rev: number; stateSeq: number }>(
      'SELECT status, current_rev AS rev, state_seq AS stateSeq FROM raw WHERE space_id = ? AND id = ?',
      [spaceId, entry.rawId],
    );
    if (!row || row.status !== 'active' || row.stateSeq !== entry.stateSeq || row.rev !== entry.rev) {
      stale.push({
        kind: 'raw',
        id: entry.rawId,
        expectedStateSeq: entry.stateSeq,
        currentStateSeq: row && row.status === 'active' ? row.stateSeq : null,
      });
    }
    manifestRaws.set(entry.rawId, entry.rev);
  }
  if (stale.length > 0) throw versionConflict(stale);

  const manifestWikis = new Map(manifest.wikis.map((entry) => [entry.wikiId, entry]));

  /**
   * Revision at which a source outside the manifest may be cited: the one an unchanged
   * candidate from the manifest cites. This is how an entry can take over content, and the
   * evidence for it, from a candidate the agent read.
   */
  const donorRevision = (rawId: string): number => {
    let revision: number | undefined;
    const changed: StaleObject[] = [];
    for (const entry of manifest.wikis) {
      const cited = db.get<{ rev: number; stateSeq: number; status: string }>(
        `SELECT s.raw_rev AS rev, w.state_seq AS stateSeq, w.status AS status
           FROM wiki w
           CROSS JOIN wiki_sources s ON s.space_id = w.space_id AND s.wiki_id = w.id AND s.wiki_rev = w.current_rev
          WHERE w.space_id = ? AND w.id = ? AND s.raw_id = ?`,
        [spaceId, entry.wikiId, rawId],
      );
      if (!cited) continue;
      if (cited.stateSeq !== entry.stateSeq || cited.status !== 'active') {
        changed.push({
          kind: 'wiki',
          id: entry.wikiId,
          expectedStateSeq: entry.stateSeq,
          currentStateSeq: cited.status === 'active' ? cited.stateSeq : null,
        });
        continue;
      }
      revision = Math.max(revision ?? 0, cited.rev);
    }
    if (revision !== undefined) {
      const usable = db.get(`SELECT 1 FROM raw WHERE space_id = ? AND id = ? AND status = 'active'`, [spaceId, rawId]);
      if (usable) return revision;
    }
    // The candidate it was taken from has changed since: what it cites now may not be what the agent read.
    if (changed.length > 0) throw versionConflict(changed);
    throw new ApiError(
      'target_not_in_context',
      `Source ${rawId} was not part of the context this submission is based on, so it cannot be cited`,
      { rawId },
    );
  };

  // ---- Slugs of the entries this batch creates, so that they can link to each other. ----
  const batchSlugs = new Map<string, number>();
  const slugs: Array<string | undefined> = operations.map((operation, index) => {
    if (operation.wikiId !== undefined) return undefined;
    const slug = normalizeSlug(operation.slug ?? operation.title);
    if (slug === '' || slug.length > MAX_SLUG_LENGTH || isReservedSlug(slug)) {
      throw new ApiError('invalid_request', `"operations[${index}]": the title does not give a usable slug; set "slug" explicitly`);
    }
    const taken = db.get<{ id: string }>('SELECT id FROM wiki WHERE space_id = ? AND slug = ?', [spaceId, slug]);
    if (taken || batchSlugs.has(slug)) {
      // Entries of every status count, including archived ones: the slug is the entry's identity.
      throw new ApiError(
        'slug_conflict',
        `An entry with the slug "${slug}" already exists. If it is the same topic, update it; otherwise add a qualifier to the title or set a different "slug".`,
        { operation: index, slug },
      );
    }
    batchSlugs.set(slug, index);
    return slug;
  });

  const resolveLink = (target: string, self: { index: number; wikiId: string | undefined }): LinkTarget | 'self' | undefined => {
    const slug = normalizeSlug(target);
    const inBatch = batchSlugs.get(slug);
    if (inBatch !== undefined) return inBatch === self.index ? 'self' : { batchIndex: inBatch };
    const row = db.get<{ id: string }>(`SELECT id FROM wiki WHERE space_id = ? AND slug = ? AND status = 'active'`, [spaceId, slug]);
    if (!row) return undefined;
    return row.id === self.wikiId ? 'self' : { wikiId: row.id };
  };
  const linkKey = (target: LinkTarget): string => ('wikiId' in target ? target.wikiId : `#${target.batchIndex}`);

  const planned: PlannedOperation[] = [];
  const overviewSources = new Map<string, number>();

  operations.forEach((operation, index) => {
    const what = `"operations[${index}]"`;
    let head: WikiHead | undefined;
    let outcome: PlannedOperation['outcome'] = 'created';

    // ---- Target ----
    if (operation.wikiId !== undefined) {
      const expected = manifestWikis.get(operation.wikiId);
      if (!expected) {
        throw new ApiError(
          'target_not_in_context',
          `Entry ${operation.wikiId} was not part of the context this submission is based on. Fetch a context that includes it before updating it.`,
          { operation: index, wikiId: operation.wikiId },
        );
      }
      head = loadHead(db, spaceId, operation.wikiId);
      if (!head || head.stateSeq !== expected.stateSeq || head.rev !== expected.rev) {
        throw versionConflict([
          { kind: 'wiki', id: operation.wikiId, expectedStateSeq: expected.stateSeq, currentStateSeq: head?.stateSeq ?? null },
        ]);
      }
      const rebuilding = manifest.rebuildWikiId === operation.wikiId;
      if (head.status === 'archived' || (head.status === 'hidden' && !rebuilding)) {
        throw new ApiError(
          'conflict',
          head.status === 'archived'
            ? `Entry ${operation.wikiId} is archived and cannot be written to`
            : `Entry ${operation.wikiId} is hidden; it can only be rewritten through a rebuild context`,
          { operation: index, wikiId: operation.wikiId, status: head.status },
        );
      }
      if (head.type !== operation.type) {
        throw new ApiError(
          'invalid_request',
          `${what}: an update cannot change the type (this entry is "${head.type}"). A different kind of knowledge is a new entry.`,
        );
      }
      outcome = rebuilding ? 'rebuilt' : 'updated';
    }

    // ---- Body ----
    checkEntryBody(operation.body, index, what, config.checks);
    const newLength = contentLength(operation.body);
    if (outcome === 'updated' && head) {
      const previousLength = contentLength(head.body);
      const { minPreviousChars, ratio } = config.checks.shrink;
      if (previousLength >= minPreviousChars && newLength < previousLength * ratio && operation.shrinkReason === undefined) {
        throw new ApiError(
          'markdown_shrink_rejected',
          `${what}: the new body has ${newLength} characters against ${previousLength} before. Updating means merging into the existing text, not summarising it. If the cut is intended, say why in "shrinkReason".`,
          { operation: index, previousChars: previousLength, newChars: newLength },
        );
      }
    }

    // ---- Sources ----
    const sources = new Map<string, number>();
    const changeNotes: Record<string, unknown> = {};
    if (head) {
      const cited = db.all<{ rawId: string; rev: number; status: string }>(
        `SELECT s.raw_id AS rawId, s.raw_rev AS rev, r.status AS status
           FROM wiki_sources s
           CROSS JOIN raw r ON r.space_id = s.space_id AND r.id = s.raw_id
          WHERE s.space_id = ? AND s.wiki_id = ? AND s.wiki_rev = ?`,
        [spaceId, head.id, head.rev],
      );
      const dropped: string[] = [];
      for (const source of cited) {
        if (source.status === 'active') {
          // A rebuild is written from the current text of the sources that remain, so that
          // is what it cites. An ordinary update leaves untouched sources where they were.
          const current = outcome === 'rebuilt' ? manifestRaws.get(source.rawId) : undefined;
          sources.set(source.rawId, current ?? source.rev);
        } else if (outcome === 'rebuilt') {
          dropped.push(source.rawId);
        }
      }
      if (dropped.length > 0) changeNotes['droppedSources'] = dropped;
      for (const removal of operation.removeSources ?? []) {
        if (!sources.delete(removal.rawId)) {
          throw new ApiError('invalid_request', `${what}.removeSources: ${removal.rawId} is not a source of this entry`);
        }
      }
      if (operation.removeSources?.length) changeNotes['removedSources'] = operation.removeSources;
    }
    for (const rawId of operation.addSources ?? []) {
      sources.set(rawId, manifestRaws.get(rawId) ?? donorRevision(rawId));
    }
    if (sources.size === 0) {
      throw new ApiError(
        'sources_empty',
        `${what}: the entry would be left without a valid source. Every entry must be traceable to at least one source.`,
        { operation: index },
      );
    }

    if (operation.type === SOURCE_SUMMARY) {
      for (const rawId of sources.keys()) {
        const other = overviewSources.get(rawId);
        if (other !== undefined) {
          throw new ApiError('invalid_request', `"operations[${other}]" and ${what} are both overviews of source ${rawId}; a source has one overview`);
        }
        overviewSources.set(rawId, index);
      }
      const existing = findOverviewsOf(db, spaceId, [...sources.keys()], head?.id);
      if (existing.length > 0) {
        // Not something `confirmNew` can wave through: one overview per source is a rule, not a guess.
        throw new ApiError(
          'possible_duplicate',
          `${what}: one of these sources already has an overview. Update that entry instead of writing a second one.`,
          { operation: index, candidates: existing.map((wikiId) => describeCandidate(db, spaceId, wikiId, 'same_sources')) },
        );
      }
    } else if (!head && operation.confirmNew === undefined) {
      const candidates = findNameDuplicates(db, spaceId, operation, config.checks.duplicate.similarSameType, names);
      if (candidates.length > 0) {
        throw new ApiError(
          'possible_duplicate',
          `${what}: an entry with the same or a very similar name already exists. Read it; then either update it, or keep this one and explain in "confirmNew" why it is a different topic.`,
          { operation: index, candidates },
        );
      }
    }
    if (operation.confirmNew) changeNotes['confirmNew'] = operation.confirmNew.reason;
    if (operation.shrinkReason !== undefined) changeNotes['shrinkReason'] = operation.shrinkReason;

    // ---- Aliases: kept unless explicitly removed, so one forgetful update cannot lose them. ----
    const titleKey = nameKey(operation.title);
    const aliasByKey = new Map<string, string>();
    const addAlias = (alias: string): void => {
      const key = nameKey(alias);
      if (key !== '' && key !== titleKey && !aliasByKey.has(key)) aliasByKey.set(key, alias);
    };
    if (head && outcome === 'updated') for (const alias of JSON.parse(head.aliases) as string[]) addAlias(alias);
    for (const alias of operation.aliases ?? []) addAlias(alias);
    for (const removal of operation.removeAliases ?? []) aliasByKey.delete(nameKey(removal.alias));
    if (operation.removeAliases?.length) changeNotes['removedAliases'] = operation.removeAliases;
    const aliases = [...aliasByKey.values()];
    if (aliases.length > MAX_ALIASES) {
      throw new ApiError('invalid_request', `${what}: the entry would have ${aliases.length} aliases; the limit is ${MAX_ALIASES}`);
    }

    // A name two entries answer to finds both and tells them apart for nobody. A new entry
    // is stopped for it above; an update, or an entry confirmed as new, is only told.
    const shared = new Map<string, string>();
    for (const [key, name] of [[titleKey, operation.title] as const, ...aliasByKey]) {
      if (key === '') continue;
      const other = names().find((known) => known.key === key && known.wikiId !== head?.id);
      if (other !== undefined) shared.set(name, other.wikiId);
    }
    for (const [name, wikiId] of shared) {
      const other = db.get<{ slug: string; status: string }>('SELECT slug, status FROM wiki WHERE space_id = ? AND id = ?', [spaceId, wikiId]);
      warnings.push({
        code: 'name_shared',
        // A hidden entry is not named: it may be hidden because its source had to go.
        message: `"${name}" is also a name of ${other?.status === 'active' ? `the entry "${other.slug}"` : 'another entry'}. Keep it only if both really go by it; otherwise remove it with "removeAliases"`,
        operation: index,
      });
    }

    // ---- Links ----
    const self = { index, wikiId: head?.id };
    const mentions = new Map<string, LinkTarget>();
    for (const target of extractWikiLinks(operation.body)) {
      const resolved = resolveLink(target, self);
      if (resolved === undefined || resolved === 'self') {
        throw new ApiError(
          'content_rejected',
          resolved === 'self'
            ? `${what}: the body links to the entry itself ("[[${target}]]")`
            : `${what}: the body links to "[[${target}]]", but there is no active entry with that slug in this space or in this submission`,
          { operation: index, check: resolved === 'self' ? 'self_link' : 'unknown_link', target },
        );
      }
      mentions.set(linkKey(resolved), resolved);
    }

    const related = new Map<string, LinkTarget>();
    const droppedRelated: string[] = [];
    const removedRelated = new Set((operation.removeRelated ?? []).map((removal) => normalizeSlug(removal.slug)));
    if (head && outcome === 'updated') {
      const previous = db.all<{ id: string; slug: string; status: string }>(
        `SELECT t.id AS id, t.slug AS slug, t.status AS status
           FROM wiki_links l
           CROSS JOIN wiki t ON t.space_id = l.space_id AND t.id = l.to_wiki_id
          WHERE l.space_id = ? AND l.wiki_id = ? AND l.wiki_rev = ? AND l.link_type = 'related'`,
        [spaceId, head.id, head.rev],
      );
      for (const target of previous) {
        if (removedRelated.has(target.slug)) continue;
        // A relation to an entry that has since been withdrawn is dropped and reported, not an error:
        // the agent did nothing wrong.
        if (target.status === 'active') related.set(target.id, { wikiId: target.id });
        else droppedRelated.push(target.slug);
      }
    }
    if (operation.removeRelated?.length) changeNotes['removedRelated'] = operation.removeRelated;
    for (const target of operation.related ?? []) {
      const resolved = resolveLink(target, self);
      if (resolved === undefined || resolved === 'self') {
        throw new ApiError(
          'content_rejected',
          resolved === 'self'
            ? `${what}: "related" lists the entry itself`
            : `${what}: "related" names "${target}", but there is no active entry with that slug in this space or in this submission`,
          { operation: index, check: resolved === 'self' ? 'self_link' : 'unknown_link', target },
        );
      }
      related.set(linkKey(resolved), resolved);
    }

    // ---- Typed relations: kept like weak relations, and only as long as a source backs them. ----
    const relations = new Map<string, { type: string; target: LinkTarget; sources: Set<string> }>();
    const droppedRelations: PlannedOperation['droppedRelations'] = [];
    const relationKey = (type: string, target: string): string => `${type}\n${target}`;
    const removedRelations = new Set((operation.removeRelations ?? []).map((removal) => relationKey(removal.type, normalizeSlug(removal.target))));
    if (head && outcome === 'updated') {
      const previous = db.all<{ id: string; slug: string; status: string; type: string; rawId: string | null }>(
        `SELECT t.id AS id, t.slug AS slug, t.status AS status, r.relation_type AS type, e.raw_id AS rawId
           FROM wiki_relations r
           CROSS JOIN wiki t ON t.space_id = r.space_id AND t.id = r.to_wiki_id
           LEFT JOIN wiki_relation_sources e
             ON e.space_id = r.space_id AND e.wiki_id = r.wiki_id AND e.wiki_rev = r.wiki_rev
            AND e.to_wiki_id = r.to_wiki_id AND e.relation_type = r.relation_type
          WHERE r.space_id = ? AND r.wiki_id = ? AND r.wiki_rev = ?
          ORDER BY r.relation_type, t.slug, e.raw_id`,
        [spaceId, head.id, head.rev],
      );
      const grouped = new Map<string, { id: string; slug: string; status: string; type: string; rawIds: string[] }>();
      for (const row of previous) {
        const key = relationKey(row.type, row.id);
        const group = grouped.get(key) ?? { id: row.id, slug: row.slug, status: row.status, type: row.type, rawIds: [] };
        if (row.rawId !== null) group.rawIds.push(row.rawId);
        grouped.set(key, group);
      }
      for (const [key, relation] of grouped) {
        if (removedRelations.has(relationKey(relation.type, relation.slug))) continue;
        // Neither is the agent's doing, so neither is an error: the relation is left behind and reported.
        if (relation.status !== 'active') {
          droppedRelations.push({ type: relation.type, target: relation.slug, reason: 'target_withdrawn' });
          continue;
        }
        const backed = relation.rawIds.filter((rawId) => sources.has(rawId));
        if (backed.length === 0) {
          droppedRelations.push({ type: relation.type, target: relation.slug, reason: 'no_source_left' });
          continue;
        }
        relations.set(key, { type: relation.type, target: { wikiId: relation.id }, sources: new Set(backed) });
      }
    }
    if (operation.removeRelations?.length) changeNotes['removedRelations'] = operation.removeRelations;
    for (const relation of operation.relations ?? []) {
      const resolved = resolveLink(relation.target, self);
      if (resolved === undefined || resolved === 'self') {
        throw new ApiError(
          'content_rejected',
          resolved === 'self'
            ? `${what}: a relation names the entry itself`
            : `${what}: a relation names "${relation.target}", but there is no active entry with that slug in this space or in this submission`,
          { operation: index, check: resolved === 'self' ? 'self_link' : 'unknown_link', target: relation.target },
        );
      }
      const unsupported = relation.sources.find((rawId) => !sources.has(rawId));
      if (unsupported !== undefined) {
        throw new ApiError(
          'invalid_request',
          `${what}: the relation "${relation.type}" to "${relation.target}" names ${unsupported} as its evidence, which is not a source of this entry. Evidence for a relation is one of the entry's own sources.`,
        );
      }
      const key = relationKey(relation.type, linkKey(resolved));
      const known = relations.get(key);
      if (known) for (const rawId of relation.sources) known.sources.add(rawId);
      else relations.set(key, { type: relation.type, target: resolved, sources: new Set(relation.sources) });
    }
    if (relations.size > config.relations.maxPerEntry) {
      throw new ApiError(
        'invalid_request',
        `${what}: the entry would state ${relations.size} typed relations; the limit is ${config.relations.maxPerEntry}. Keep the ones a reader would look for.`,
      );
    }

    // ---- Tags: belong to the entry, not to this revision, and are kept unless removed. ----
    const tagsAdd = normalizeTagList(operation.tags, `${what}.tags`);
    const tagsRemove = normalizeTagList(operation.removeTags, `${what}.removeTags`);
    const tagKeys = new Set(
      head ? db.all<{ key: string }>('SELECT tag_key AS key FROM wiki_tags WHERE space_id = ? AND wiki_id = ?', [spaceId, head.id]).map((row) => row.key) : [],
    );
    for (const tag of tagsRemove) tagKeys.delete(tag.key);
    for (const tag of tagsAdd) tagKeys.add(tag.key);
    if (tagKeys.size > TAG_MAX_PER_OBJECT) {
      throw new ApiError('invalid_request', `${what}: the entry would carry ${tagKeys.size} tags; the limit is ${TAG_MAX_PER_OBJECT}`);
    }

    // ---- Advisory limits ----
    const limits = config.checks.titleSummaryLimits;
    // Measured in Chinese characters; a Latin letter is half of one.
    if (displayLength(operation.title) > limits.titleMaxChars) {
      warnings.push({
        code: 'title_long',
        message: `The title is longer than ${limits.titleMaxChars} Chinese characters, or ${limits.titleMaxChars * 2} Latin letters`,
        operation: index,
      });
    }
    if (displayLength(operation.summary) > limits.summaryMaxChars) {
      warnings.push({
        code: 'summary_long',
        message: `The summary is longer than ${limits.summaryMaxChars} Chinese characters, or ${limits.summaryMaxChars * 2} Latin letters`,
        operation: index,
      });
    }

    const slug = head?.slug ?? slugs[index]!;
    const labels = operation.evidence === undefined ? undefined : config.evidence.values[operation.evidence];
    planned.push({
      index,
      outcome,
      wikiId: head?.id,
      slug,
      rev: head ? head.rev + 1 : 1,
      stateSeq: head ? head.stateSeq + 1 : 1,
      operation,
      aliases,
      sources: [...sources.entries()].map(([rawId, rev]) => ({ rawId, rev })).sort((a, b) => (a.rawId < b.rawId ? -1 : 1)),
      mentions: [...mentions.values()],
      related: [...related.values()],
      droppedRelated,
      relations: [...relations.values()].map((relation) => ({ ...relation, sources: [...relation.sources].sort() })),
      droppedRelations,
      tagsAdd,
      tagsRemove,
      changeNotes,
      bytes: utf8Bytes(operation.body),
      indexInput: {
        type: operation.type,
        slug,
        title: operation.title,
        aliases,
        summary: operation.summary,
        judgment: operation.judgment ?? null,
        evidenceLabels: labels ? [labels.zh, labels.en] : [],
        body: operation.body,
      },
    });
  });

  // `partial` leaves the source on the to-do list: more of it is still to be compiled.
  const processed = request.inputs
    .filter((input) => input.status !== 'partial')
    .map((input) => ({ rawId: input.rawId, rev: manifestRaws.get(input.rawId)! }));

  if (coverage) {
    const written = operations.flatMap((operation) => [operation.title, operation.summary, operation.judgment ?? '', ...(operation.aliases ?? []), operation.body]);
    warnings.push(...checkCoverage(coverageSources(db, spaceId, request, manifestRaws, planned), written, config.checks));
  }

  return { operations: planned, processed, warnings };
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

/**
 * Adds the current path of every source a receipt mentions. Paths are looked up when the
 * receipt is read and never stored in it: a receipt must not have to be scrubbed when a
 * source is purged, and a purged source simply has no path any more.
 */
function withPaths(db: Db, spaceId: string, stored: CompileReceipt): CompileReceipt {
  const inputs = stored.inputs ?? [];
  const ids = new Set<string>();
  for (const object of stored.objects) for (const source of object.sources) ids.add(source.rawId);
  for (const entry of [...inputs, ...stored.processed]) ids.add(entry.rawId);
  const paths = new Map(
    db
      .all<{ id: string; path: string }>(
        `SELECT id, path FROM raw WHERE space_id = ? AND status <> 'purged' AND id IN (SELECT value FROM json_each(?))`,
        [spaceId, JSON.stringify([...ids])],
      )
      .map((row) => [row.id, row.path]),
  );
  const named = <T extends { rawId: string }>(entry: T): T & { path?: string } => {
    const path = paths.get(entry.rawId);
    return path === undefined ? entry : { ...entry, path };
  };
  return {
    ...stored,
    objects: stored.objects.map((object) => ({ ...object, sources: object.sources.map(named) })),
    inputs: inputs.map(named),
    processed: stored.processed.map(named),
  };
}

function findReceipt(db: Db, spaceId: string, actorId: string, requestId: string): { digest: string; receipt: CompileReceipt } | undefined {
  const row = db.get<{ digest: string; result: string }>(
    `SELECT request_digest AS digest, result FROM compile_receipts
      WHERE space_id = ? AND actor_id = ? AND request_id = ?`,
    [spaceId, actorId, requestId],
  );
  return row ? { digest: row.digest, receipt: withPaths(db, spaceId, JSON.parse(row.result) as CompileReceipt) } : undefined;
}

function replay(db: Db, spaceId: string, actorId: string, request: ParsedApply): CompileReceipt | undefined {
  const stored = findReceipt(db, spaceId, actorId, request.requestId);
  if (!stored) return undefined;
  if (stored.digest !== request.digest) {
    throw new ApiError(
      'idempotency_conflict',
      'This request id was already used for a different submission. A request id must be derived from the content it identifies.',
    );
  }
  return stored.receipt;
}

/** An agent's own receipt. Other agents' receipts are not found, whatever their request id. */
export function getReceipt(db: Db, spaceId: string, actorId: string, requestId: string): CompileReceipt {
  if (!/^[0-9a-f]{64}$/.test(requestId)) throw new ApiError('invalid_request', 'The request id must be 64 hexadecimal characters');
  const stored = findReceipt(db, spaceId, actorId, requestId);
  if (!stored) throw new ApiError('not_found', 'No receipt with this request id');
  return stored.receipt;
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function assertRulesCurrent(manifest: CompileManifest, rules: Rules): void {
  if (manifest.rulesVersion !== rules.version) {
    throw new ApiError(
      'rules_changed',
      `The compile rules changed from "${manifest.rulesVersion}" to "${rules.version}" after this context was fetched. Fetch a new context and check the draft against the new rules.`,
      { contextRulesVersion: manifest.rulesVersion, currentRulesVersion: rules.version },
    );
  }
}

function execute(
  deps: CompileDeps,
  spaceId: string,
  actor: CompileActor,
  request: ParsedApply,
  rules: Rules,
  plan: Plan,
  prepared: ReadonlyMap<string, PreparedWikiIndex>,
): CompileReceipt {
  const { db, clock } = deps;
  const now = clock();
  const auditActor = { kind: 'agent', id: actor.agentId, name: actor.agentName, ownerNote: actor.ownerNote } as const;

  // New entries get their ids first, so that entries of one submission can link to each other.
  const ids = plan.operations.map((planned) => planned.wikiId ?? newId('wiki'));
  const targetId = (target: LinkTarget): string => ('wikiId' in target ? target.wikiId : ids[target.batchIndex]!);

  plan.operations.forEach((planned, position) => {
    const wikiId = ids[position]!;
    const { operation } = planned;
    chargeBytes(db, spaceId, actor.agentId, planned.bytes);
    if (planned.wikiId === undefined) {
      db.run(
        `INSERT INTO wiki (space_id, id, slug, status, current_rev, state_seq, created_at, updated_at)
         VALUES (?, ?, ?, 'active', 1, 1, ?, ?)`,
        [spaceId, wikiId, planned.slug, now, now],
      );
    } else {
      // A rebuilt entry comes back into service; an updated one was active already.
      db.run(
        `UPDATE wiki SET status = 'active', hidden_reason = NULL, current_rev = ?, state_seq = ?, updated_at = ?
          WHERE space_id = ? AND id = ?`,
        [planned.rev, planned.stateSeq, now, spaceId, wikiId],
      );
    }
    db.run(
      `INSERT INTO wiki_versions
         (space_id, wiki_id, rev, type, entity_type, title, aliases, summary, evidence, judgment, body, bytes,
          rules_version, change_notes, request_id, author_id, author_name, author_owner_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        spaceId,
        wikiId,
        planned.rev,
        operation.type,
        operation.entityType ?? null,
        operation.title,
        JSON.stringify(planned.aliases),
        operation.summary,
        operation.evidence ?? null,
        operation.judgment ?? null,
        operation.body,
        planned.bytes,
        rules.version,
        JSON.stringify(planned.changeNotes),
        request.requestId,
        actor.agentId,
        actor.agentName,
        actor.ownerNote,
        now,
      ],
    );
    for (const source of planned.sources) {
      db.run('INSERT INTO wiki_sources (space_id, wiki_id, wiki_rev, raw_id, raw_rev) VALUES (?, ?, ?, ?, ?)', [
        spaceId,
        wikiId,
        planned.rev,
        source.rawId,
        source.rev,
      ]);
    }
  });

  plan.operations.forEach((planned, position) => {
    const wikiId = ids[position]!;
    const link = (target: LinkTarget, type: 'mention' | 'related'): void => {
      db.run('INSERT INTO wiki_links (space_id, wiki_id, wiki_rev, to_wiki_id, link_type) VALUES (?, ?, ?, ?, ?)', [
        spaceId,
        wikiId,
        planned.rev,
        targetId(target),
        type,
      ]);
    };
    for (const target of planned.mentions) link(target, 'mention');
    for (const target of planned.related) link(target, 'related');
    for (const relation of planned.relations) {
      const to = targetId(relation.target);
      db.run('INSERT INTO wiki_relations (space_id, wiki_id, wiki_rev, to_wiki_id, relation_type) VALUES (?, ?, ?, ?, ?)', [
        spaceId,
        wikiId,
        planned.rev,
        to,
        relation.type,
      ]);
      for (const rawId of relation.sources) {
        db.run(
          `INSERT INTO wiki_relation_sources (space_id, wiki_id, wiki_rev, to_wiki_id, relation_type, raw_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [spaceId, wikiId, planned.rev, to, relation.type, rawId],
        );
      }
    }
    if (planned.tagsAdd.length + planned.tagsRemove.length > 0) {
      applyTagChange(db, spaceId, 'wiki', wikiId, planned.tagsAdd, planned.tagsRemove, now);
    }

    const key = canonicalJson(planned.indexInput);
    putWikiIndex(db, spaceId, wikiId, planned.rev, prepared.get(key) ?? prepareWikiIndex(planned.indexInput));
    recordAudit(db, clock, {
      actor: auditActor,
      action: planned.outcome === 'created' ? 'wiki.create' : planned.outcome === 'rebuilt' ? 'wiki.rebuild' : 'wiki.update',
      spaceId,
      targetKind: 'wiki',
      targetId: wikiId,
      targetRev: planned.rev,
      requestId: request.requestId,
      detail: { bytes: planned.bytes, sources: planned.sources.length },
    });
  });

  for (const source of plan.processed) {
    db.run('UPDATE raw SET processed_rev = ? WHERE space_id = ? AND id = ? AND processed_rev < ?', [
      source.rev,
      spaceId,
      source.rawId,
      source.rev,
    ]);
  }

  const objects: CompileReceiptObject[] = plan.operations.map((planned, position) => ({
    wikiId: ids[position]!,
    slug: planned.slug,
    rev: planned.rev,
    stateSeq: planned.stateSeq,
    outcome: planned.outcome,
    sources: planned.sources,
    ...(planned.droppedRelated.length > 0 ? { droppedRelated: planned.droppedRelated } : {}),
    ...(planned.droppedRelations.length > 0 ? { droppedRelations: planned.droppedRelations } : {}),
  }));
  const receipt: CompileReceipt = {
    requestId: request.requestId,
    spaceId,
    rulesVersion: rules.version,
    objects,
    // The status only: the reason an agent gives may quote the source, so it is not kept.
    inputs: request.inputs.map((input) => ({ rawId: input.rawId, status: input.status })),
    processed: plan.processed,
    warnings: plan.warnings,
    createdAt: now,
  };
  // Section headings are text of the source, so they go to the caller but not into the stored receipt.
  const stored: CompileReceipt = {
    ...receipt,
    warnings: receipt.warnings.map(({ sections: _sections, ...warning }) => warning),
  };
  db.run(
    `INSERT INTO compile_receipts (space_id, actor_id, request_id, request_digest, result, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [spaceId, actor.agentId, request.requestId, request.digest, JSON.stringify(stored), now],
  );
  return withPaths(db, spaceId, receipt);
}

/**
 * Applies a compile submission. `guard` runs first inside the write transaction; callers
 * use it to re-check the credential and the grant against the state the write will see.
 */
export function applyCompile(
  deps: CompileDeps,
  spaceId: string,
  actor: CompileActor,
  body: unknown,
  guard?: () => void,
): CompileReceipt {
  const { db } = deps;
  const request = parseStructure(spaceId, body);

  const already = replay(db, spaceId, actor.agentId, request);
  if (already) return already;

  // Everything below up to the transaction is a rehearsal: it fails fast without taking the
  // write lock, and it does the tokenizing, the only expensive part.
  const rules = loadRules(db);
  assertRulesCurrent(request.manifest, rules);
  checkAgainstRules(request, rules.config);
  const rehearsal = db.read(() => buildPlan(db, spaceId, request, rules, true));
  const prepared = new Map<string, PreparedWikiIndex>();
  for (const planned of rehearsal.operations) {
    prepared.set(canonicalJson(planned.indexInput), prepareWikiIndex(planned.indexInput));
  }

  return db.write(() => {
    guard?.();
    // A concurrent retry of the same request may have committed in the meantime.
    const committed = replay(db, spaceId, actor.agentId, request);
    if (committed) return committed;
    const current = loadRules(db);
    assertRulesCurrent(request.manifest, current);
    checkAgainstRules(request, current.config);
    // The authoritative plan: same code as the rehearsal, against the state being written to.
    const plan = buildPlan(db, spaceId, request, current, false);
    plan.warnings.push(...rehearsal.warnings.filter((warning) => warning.rawId !== undefined));
    return execute(deps, spaceId, actor, request, current, plan, prepared);
  });
}
