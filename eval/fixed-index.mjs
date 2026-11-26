// Load only the published example documents and their compiled entries into a fresh database.
// Fixture order defines stable ids (and therefore the production ranker's tie break).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareImport } from '../packages/server/src/raw/service.ts';
import { rebuildIndex } from '../packages/server/src/retrieval/reindex.ts';
import { search } from '../packages/server/src/retrieval/search.ts';
import { createTestDb, insertAgent, insertRaw, insertSpace, seedWiki } from '../packages/server/test/helpers.ts';

export function openFixedIndex(root, snapshot) {
  const space = 's_eval';
  const agent = 'a_eval';
  const index = createTestDb();
  const { db } = index;
  try {
    insertSpace(db, space, 'eval');
    insertAgent(db, agent, 'reader');
    const sources = new Map(snapshot.raws.map((path, n) => [path, 'r_' + String(n).padStart(8, '0')]));
    const entries = new Map(snapshot.wikis.map((w, n) => [w.slug, 'w_' + String(n).padStart(8, '0')]));
    for (const [path, id] of sources) {
      const raw = prepareImport(path, readFileSync(join(root, 'corpus', path), 'utf8'));
      insertRaw(db, space, id, path, agent);
      db.run('UPDATE raw_versions SET title=?,body=?,content_hash=?,bytes=? WHERE space_id=? AND raw_id=? AND rev=1',
        [raw.title, raw.body, raw.contentHash, raw.bytes, space, id]);
    }
    for (const w of snapshot.wikis) {
      seedWiki(db, { ...w, id: entries.get(w.slug), spaceId: space, agentId: agent, sources: w.sources.map((path) => [sources.get(path), 1]) });
    }
    for (const w of snapshot.wikis) {
      for (const [slug, type] of w.links) {
        db.run('INSERT INTO wiki_links (space_id,wiki_id,wiki_rev,to_wiki_id,link_type) VALUES (?,?,1,?,?)',
          [space, entries.get(w.slug), entries.get(slug), type]);
      }
      for (const [slug, type] of w.relations) {
        db.run('INSERT INTO wiki_relations (space_id,wiki_id,wiki_rev,to_wiki_id,relation_type) VALUES (?,?,1,?,?)',
          [space, entries.get(w.slug), entries.get(slug), type]);
      }
    }
    rebuildIndex(db);
    return { query: (text) => search(db, { spaceIds: [space], query: text }), close: () => index.close() };
  } catch (error) {
    index.close();
    throw error;
  }
}
