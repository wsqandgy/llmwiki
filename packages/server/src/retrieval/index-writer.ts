/**
 * Keeps the search projection in step with the business tables.
 *
 * `prepare*` functions tokenize and are pure: call them before opening the transaction.
 * `put*` and `drop*` only run statements: call them inside the transaction that changes
 * the object, so the index row and the object commit or roll back together.
 */
import type { Db } from '../db/driver.ts';
import { firstParagraph } from '../text/markdown.ts';
import { nameKey } from '../text/normalize.ts';
import { indexText, tokenize, unigramSignature } from '../text/tokenize.ts';

interface PreparedField {
  /** Ranking tokens, space-separated, for the FTS5 column. */
  text: string;
  /** Unigram signature for the coverage check. */
  signature: string;
  unigrams: string[];
}

function prepareField(text: string): PreparedField {
  const tokens = tokenize(text);
  return { text: indexText(tokens.ranking), signature: unigramSignature(tokens.unigrams), unigrams: tokens.unigrams };
}

const EMPTY_FIELD: PreparedField = { text: '', signature: '', unigrams: [] };

function headUnigrams(fields: readonly PreparedField[]): string {
  return indexText([...new Set(fields.flatMap((field) => field.unigrams))]);
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export interface RawIndexInput {
  title: string;
  path: string;
  body: string;
}

export interface PreparedRawIndex {
  title: PreparedField;
  path: PreparedField;
  body: PreparedField;
  headUni: string;
}

function pathWords(path: string): string {
  // The extension says nothing about the content, and every file has one.
  return path.replace(/\.[A-Za-z0-9]{1,8}$/, '').replaceAll('/', ' ');
}

export function prepareRawIndex(input: RawIndexInput): PreparedRawIndex {
  const title = prepareField(input.title);
  const path = prepareField(pathWords(input.path));
  return { title, path, body: prepareField(input.body), headUni: headUnigrams([title, path]) };
}

export function dropRawIndex(db: Db, spaceId: string, rawId: string): void {
  const row = db.get<{ docId: number }>(
    'SELECT doc_id AS docId FROM raw_search WHERE space_id = ? AND raw_id = ?',
    [spaceId, rawId],
  );
  if (!row) return;
  db.run('DELETE FROM raw_fts WHERE rowid = ?', [row.docId]);
  db.run('DELETE FROM raw_search WHERE doc_id = ?', [row.docId]);
}

export function putRawIndex(db: Db, spaceId: string, rawId: string, rev: number, prepared: PreparedRawIndex): void {
  dropRawIndex(db, spaceId, rawId);
  const inserted = db.run(
    `INSERT INTO raw_search (space_id, raw_id, rev, sig_title, sig_path, sig_body) VALUES (?, ?, ?, ?, ?, ?)`,
    [spaceId, rawId, rev, prepared.title.signature, prepared.path.signature, prepared.body.signature],
  );
  db.run('INSERT INTO raw_fts (rowid, title, path, body, head_uni) VALUES (?, ?, ?, ?, ?)', [
    inserted.lastInsertRowid,
    prepared.title.text,
    prepared.path.text,
    prepared.body.text,
    prepared.headUni,
  ]);
}

// ---------------------------------------------------------------------------
// Wiki entries
// ---------------------------------------------------------------------------

/** Entry type that summarises one source. It is searchable by body only, never by head fields. */
export const SOURCE_SUMMARY_TYPE = 'source_summary';

export interface WikiIndexInput {
  type: string;
  slug: string;
  title: string;
  aliases: readonly string[];
  summary: string;
  judgment: string | null;
  /** Labels of the entry's evidence value in every language, so "deprecated" and "已废弃" both find it. */
  evidenceLabels?: readonly string[];
  body: string;
}

export interface WikiName {
  key: string;
  source: 'slug' | 'title' | 'alias';
}

export interface PreparedWikiIndex {
  title: PreparedField;
  aliases: PreparedField;
  lead: PreparedField;
  summary: PreparedField;
  body: PreparedField;
  headUni: string;
  names: WikiName[];
}

export function prepareWikiIndex(input: WikiIndexInput): PreparedWikiIndex {
  const names: WikiName[] = [];
  const seen = new Set<string>();
  const addName = (text: string, source: WikiName['source']): void => {
    const key = nameKey(text);
    if (key === '' || seen.has(`${source}\u0000${key}`)) return;
    seen.add(`${source}\u0000${key}`);
    names.push({ key, source });
  };
  addName(input.slug, 'slug');
  addName(input.title, 'title');
  for (const alias of input.aliases) addName(alias, 'alias');

  if (input.type === SOURCE_SUMMARY_TYPE) {
    // A source overview repeats its source's wording. If its title and summary competed in
    // the head fields, overviews would crowd out the entries that actually answer questions.
    const body = prepareField(`${input.title}\n${input.summary}\n${input.body}`);
    return { title: EMPTY_FIELD, aliases: EMPTY_FIELD, lead: EMPTY_FIELD, summary: EMPTY_FIELD, body, headUni: '', names };
  }

  const title = prepareField(input.title);
  const aliases = prepareField(input.aliases.join('\n'));
  const lead = prepareField(
    [input.slug, input.judgment ?? '', ...(input.evidenceLabels ?? []), firstParagraph(input.body)].join('\n'),
  );
  const summary = prepareField(input.summary);
  return {
    title,
    aliases,
    lead,
    summary,
    body: prepareField(input.body),
    headUni: headUnigrams([title, aliases, lead, summary]),
    names,
  };
}

/**
 * Takes an entry out of search results but keeps its names. Used when an entry is hidden:
 * it must stop being found, yet still count when a new entry is checked for duplicates.
 */
export function removeWikiFromSearch(db: Db, spaceId: string, wikiId: string): void {
  const row = db.get<{ docId: number }>(
    'SELECT doc_id AS docId FROM wiki_search WHERE space_id = ? AND wiki_id = ?',
    [spaceId, wikiId],
  );
  if (!row) return;
  db.run('DELETE FROM wiki_fts WHERE rowid = ?', [row.docId]);
  db.run('DELETE FROM wiki_search WHERE doc_id = ?', [row.docId]);
}

/** Removes an entry from search results and forgets its names. */
export function dropWikiIndex(db: Db, spaceId: string, wikiId: string): void {
  db.run('DELETE FROM wiki_names WHERE space_id = ? AND wiki_id = ?', [spaceId, wikiId]);
  removeWikiFromSearch(db, spaceId, wikiId);
}

export function putWikiIndex(db: Db, spaceId: string, wikiId: string, rev: number, prepared: PreparedWikiIndex): void {
  dropWikiIndex(db, spaceId, wikiId);
  const inserted = db.run(
    `INSERT INTO wiki_search (space_id, wiki_id, rev, sig_title, sig_aliases, sig_lead, sig_summary, sig_body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      spaceId,
      wikiId,
      rev,
      prepared.title.signature,
      prepared.aliases.signature,
      prepared.lead.signature,
      prepared.summary.signature,
      prepared.body.signature,
    ],
  );
  db.run('INSERT INTO wiki_fts (rowid, title, aliases, lead, summary, body, head_uni) VALUES (?, ?, ?, ?, ?, ?, ?)', [
    inserted.lastInsertRowid,
    prepared.title.text,
    prepared.aliases.text,
    prepared.lead.text,
    prepared.summary.text,
    prepared.body.text,
    prepared.headUni,
  ]);
  for (const name of prepared.names) {
    db.run('INSERT INTO wiki_names (space_id, name_key, wiki_id, source) VALUES (?, ?, ?, ?)', [
      spaceId,
      name.key,
      wikiId,
      name.source,
    ]);
  }
}

// ---------------------------------------------------------------------------
// Consistency
// ---------------------------------------------------------------------------

export interface IndexProblem {
  kind: 'raw' | 'wiki';
  spaceId: string;
  objectId: string;
  problem: 'missing' | 'stale' | 'orphan';
}

/**
 * Compares the projection with the business tables. An empty result means every active
 * object is indexed at its current revision and nothing else is.
 */
export function findIndexProblems(db: Db): IndexProblem[] {
  const problems: IndexProblem[] = [];
  const collect = (kind: 'raw' | 'wiki', problem: IndexProblem['problem'], sql: string): void => {
    for (const row of db.all<{ spaceId: string; objectId: string }>(sql)) {
      problems.push({ kind, spaceId: row.spaceId, objectId: row.objectId, problem });
    }
  };

  for (const kind of ['raw', 'wiki'] as const) {
    const search = `${kind}_search`;
    const idColumn = `${kind}_id`;
    collect(
      kind,
      'missing',
      `SELECT o.space_id AS spaceId, o.id AS objectId FROM ${kind} o
       LEFT JOIN ${search} s ON s.space_id = o.space_id AND s.${idColumn} = o.id
       WHERE o.status = 'active' AND s.doc_id IS NULL`,
    );
    collect(
      kind,
      'stale',
      `SELECT o.space_id AS spaceId, o.id AS objectId FROM ${kind} o
       JOIN ${search} s ON s.space_id = o.space_id AND s.${idColumn} = o.id
       WHERE o.status = 'active' AND s.rev <> o.current_rev`,
    );
    collect(
      kind,
      'orphan',
      `SELECT s.space_id AS spaceId, s.${idColumn} AS objectId FROM ${search} s
       LEFT JOIN ${kind} o ON o.space_id = s.space_id AND o.id = s.${idColumn}
       WHERE o.id IS NULL OR o.status <> 'active'`,
    );
  }

  // Every projection row must have its full-text row and the other way round.
  for (const kind of ['raw', 'wiki'] as const) {
    const rows = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${kind}_search`)!.n;
    const indexed = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${kind}_fts`)!.n;
    if (rows !== indexed) problems.push({ kind, spaceId: '*', objectId: `${rows} rows, ${indexed} indexed`, problem: 'orphan' });
  }
  return problems;
}
