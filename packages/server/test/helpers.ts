import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fixedClock, type Clock } from '../src/clock.ts';
import { openDatabase, type Db } from '../src/db/driver.ts';
import { loadMigrations, migrate } from '../src/db/migrate.ts';
import { prepareWikiIndex, putWikiIndex } from '../src/retrieval/index-writer.ts';

export interface TestDb {
  db: Db;
  dir: string;
  path: string;
  clock: Clock;
  close(): void;
}

/** A real on-disk database in a private temp directory, so WAL behaves as it does in production. */
export function createTestDb(options: { migrated?: boolean } = {}): TestDb {
  const dir = mkdtempSync(join(tmpdir(), 'llmwiki-test-'));
  const path = join(dir, 'llmwiki.db');
  const db = openDatabase({ path });
  const clock = fixedClock();
  if (options.migrated ?? true) migrate(db, loadMigrations(), clock);
  let closed = false;
  return {
    db,
    dir,
    path,
    clock,
    close() {
      if (closed) return;
      closed = true;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const AT = '2026-01-01T00:00:00.000Z';

// Minimal row builders for schema-level tests. Service-level tests should go through services.

export function insertSpace(db: Db, id: string, name: string): void {
  db.run('INSERT INTO spaces (id, name, created_at) VALUES (?, ?, ?)', [id, name, AT]);
}

export function insertAgent(db: Db, id: string, name: string): void {
  db.run('INSERT INTO agents (id, name, created_at) VALUES (?, ?, ?)', [id, name, AT]);
}

export function insertRaw(db: Db, spaceId: string, id: string, path: string, agentId: string): void {
  db.write(() => {
    db.run(
      `INSERT INTO raw (space_id, id, path, current_rev, state_seq, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?)`,
      [spaceId, id, path, AT, AT],
    );
    db.run(
      `INSERT INTO raw_versions (space_id, raw_id, rev, title, body, content_hash, bytes, imported_by, imported_by_name, created_at)
       VALUES (?, ?, 1, ?, 'body', 'hash', 4, ?, 'tester', ?)`,
      [spaceId, id, path, agentId, AT],
    );
  });
}

export function insertWiki(db: Db, spaceId: string, id: string, slug: string, agentId: string): void {
  db.write(() => {
    db.run(
      `INSERT INTO wiki (space_id, id, slug, current_rev, state_seq, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?)`,
      [spaceId, id, slug, AT, AT],
    );
    db.run(
      `INSERT INTO wiki_versions (space_id, wiki_id, rev, type, title, body, bytes, rules_version,
                                  author_id, author_name, author_owner_note, created_at)
       VALUES (?, ?, 1, 'concept', ?, 'body', 4, 'default-v1', ?, 'tester', '', ?)`,
      [spaceId, id, slug, agentId, AT],
    );
  });
}

export interface SeedWiki {
  spaceId: string;
  id: string;
  slug: string;
  agentId: string;
  type?: string;
  title?: string;
  aliases?: string[];
  summary?: string;
  evidence?: string | null;
  judgment?: string | null;
  body?: string;
  /** Sources cited by revision 1, as [rawId, rawRev]. */
  sources?: Array<[string, number]>;
}

/**
 * Writes a complete, indexed wiki entry directly. Stands in for the compile path in tests
 * of code that only reads entries (search, visibility, maintenance).
 */
export function seedWiki(db: Db, wiki: SeedWiki): void {
  const type = wiki.type ?? 'concept';
  const title = wiki.title ?? wiki.slug;
  const aliases = wiki.aliases ?? [];
  const summary = wiki.summary ?? '';
  const judgment = wiki.judgment ?? null;
  const body = wiki.body ?? 'body';
  const prepared = prepareWikiIndex({ type, slug: wiki.slug, title, aliases, summary, judgment, body });
  db.write(() => {
    db.run(
      `INSERT INTO wiki (space_id, id, slug, current_rev, state_seq, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?)`,
      [wiki.spaceId, wiki.id, wiki.slug, AT, AT],
    );
    db.run(
      `INSERT INTO wiki_versions (space_id, wiki_id, rev, type, title, aliases, summary, evidence, judgment, body, bytes,
                                  rules_version, author_id, author_name, author_owner_note, created_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'default-v1', ?, 'tester', '', ?)`,
      [
        wiki.spaceId,
        wiki.id,
        type,
        title,
        JSON.stringify(aliases),
        summary,
        wiki.evidence ?? null,
        judgment,
        body,
        Buffer.byteLength(body, 'utf8'),
        wiki.agentId,
        AT,
      ],
    );
    for (const [rawId, rawRev] of wiki.sources ?? []) {
      db.run('INSERT INTO wiki_sources (space_id, wiki_id, wiki_rev, raw_id, raw_rev) VALUES (?, ?, 1, ?, ?)', [
        wiki.spaceId,
        wiki.id,
        rawId,
        rawRev,
      ]);
    }
    putWikiIndex(db, wiki.spaceId, wiki.id, 1, prepared);
  });
}
