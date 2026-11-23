/**
 * Rebuilds the search index from the business tables, which are the truth. Needed after a
 * tokenizer change (the stored tokens no longer match what queries produce), and whenever
 * the index is suspected of being wrong: it holds nothing that cannot be derived again.
 */
import type { Db } from '../db/driver.ts';
import { loadRules } from '../rules/store.ts';
import { TOKENIZER_VERSION } from '../text/tokenize.ts';
import { prepareRawIndex, prepareWikiIndex, putRawIndex, putWikiIndex } from './index-writer.ts';

export interface ReindexReport {
  raws: number;
  wikis: number;
  /** Hidden entries: out of search, but their names still guard against duplicates. */
  hiddenWikis: number;
  tokenizerVersion: string;
}

/**
 * One transaction: either the whole index is new, or nothing changed. Documents are read one
 * at a time, so memory stays at the size of the largest one.
 */
export function rebuildIndex(db: Db): ReindexReport {
  return db.write(() => {
    // A contentless FTS5 table is emptied with its own command; a plain DELETE would visit every row.
    db.exec(`INSERT INTO raw_fts (raw_fts) VALUES ('delete-all')`);
    db.exec(`INSERT INTO wiki_fts (wiki_fts) VALUES ('delete-all')`);
    db.exec('DELETE FROM raw_search');
    db.exec('DELETE FROM wiki_search');
    db.exec('DELETE FROM wiki_names');

    const raws = db.all<{ spaceId: string; id: string; rev: number; path: string }>(
      `SELECT space_id AS spaceId, id, current_rev AS rev, path FROM raw WHERE status = 'active' ORDER BY space_id, id`,
    );
    for (const raw of raws) {
      const version = db.get<{ title: string; body: string }>(
        'SELECT title, body FROM raw_versions WHERE space_id = ? AND raw_id = ? AND rev = ?',
        [raw.spaceId, raw.id, raw.rev],
      )!;
      putRawIndex(db, raw.spaceId, raw.id, raw.rev, prepareRawIndex({ title: version.title, path: raw.path, body: version.body }));
    }

    const evidence = loadRules(db).config.evidence.values;
    const wikis = db.all<{ spaceId: string; id: string; rev: number; slug: string; status: 'active' | 'hidden' }>(
      `SELECT space_id AS spaceId, id, current_rev AS rev, slug, status FROM wiki WHERE status IN ('active', 'hidden') ORDER BY space_id, id`,
    );
    let hidden = 0;
    for (const wiki of wikis) {
      const version = db.get<{
        type: string;
        title: string;
        aliases: string;
        summary: string;
        evidence: string | null;
        judgment: string | null;
        body: string;
      }>(
        'SELECT type, title, aliases, summary, evidence, judgment, body FROM wiki_versions WHERE space_id = ? AND wiki_id = ? AND rev = ?',
        [wiki.spaceId, wiki.id, wiki.rev],
      )!;
      const labels = version.evidence === null ? undefined : evidence[version.evidence];
      const prepared = prepareWikiIndex({
        type: version.type,
        slug: wiki.slug,
        title: version.title,
        aliases: JSON.parse(version.aliases) as string[],
        summary: version.summary,
        judgment: version.judgment,
        evidenceLabels: labels ? [labels.zh, labels.en] : [],
        body: version.body,
      });
      if (wiki.status === 'active') {
        putWikiIndex(db, wiki.spaceId, wiki.id, wiki.rev, prepared);
      } else {
        hidden += 1;
        for (const name of prepared.names) {
          db.run('INSERT INTO wiki_names (space_id, name_key, wiki_id, source) VALUES (?, ?, ?, ?)', [wiki.spaceId, name.key, wiki.id, name.source]);
        }
      }
    }

    db.run(`INSERT INTO meta (key, value) VALUES ('tokenizer_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [
      TOKENIZER_VERSION,
    ]);
    return { raws: raws.length, wikis: wikis.length - hidden, hiddenWikis: hidden, tokenizerVersion: TOKENIZER_VERSION };
  });
}
