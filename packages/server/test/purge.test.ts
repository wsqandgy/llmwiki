import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { canonicalJson, type CompileContextResponse, type CompileOperation, type CompileReceipt } from '@llmwiki/contracts';

import { applyCompile, getReceipt, type CompileActor } from '../src/compile/apply.ts';
import { buildCompileContext } from '../src/compile/context.ts';
import { isApiError } from '../src/errors.ts';
import { getStatus } from '../src/maintenance/status.ts';
import { purgeRaw, purgeWikiRevisions, resolvePurgeTarget } from '../src/purge/service.ts';
import { getRawById, getRawByPath, importRaw, prepareImport, restoreRaw } from '../src/raw/service.ts';
import { findIndexProblems } from '../src/retrieval/index-writer.ts';
import { search } from '../src/retrieval/search.ts';
import { loadRules } from '../src/rules/store.ts';
import { archiveWiki, restoreWiki } from '../src/wiki/admin.ts';
import { getWiki } from '../src/wiki/service.ts';
import { createTestDb, insertAgent, insertSpace, type TestDb } from './helpers.ts';

const WRITER: CompileActor = { agentId: 'a_writer', agentName: 'codex-a', ownerNote: 'docs team' };
const SPACE = 's_manual';

// One made-up secret per place it could end up in, so a leak names its own source.
const MARK = {
  body: 'ZQXBODY7731KEY',
  title: 'ZQXTITLE7732KEY',
  path: 'zqxpath7733key',
  summary: 'ZQXSUMMARY7734KEY',
  alias: 'ZQXALIAS7735KEY',
  cjk: '鲲鹏口令丙丁戊',
};
const SECRET_PATH = `ops/${MARK.path}.md`;
const SECRET = `# ${MARK.title} 值班手册\n\n## 登录\n\n值班账号的口令是 ${MARK.body}，暗号是${MARK.cjk}，每九十天更换一次。\n`;
const CLEAN = '# 值班制度\n\n## 排班\n\n值班每班八小时，交接时填写交接记录并由双方签字确认。\n';

describe('purge', () => {
  let t: TestDb;
  let secret: string;
  let clean: string;
  const deps = () => ({ db: t.db, clock: t.clock });
  const count = (sql: string, params: string[] = []): number => t.db.get<{ n: number }>(sql, params)!.n;
  const put = (path: string, body: string): string =>
    importRaw(deps(), SPACE, WRITER, prepareImport(path, body), { rev: 0, stateSeq: 0 }).rawId;
  const context = (request: Record<string, unknown>): CompileContextResponse => buildCompileContext(t.db, SPACE, request, loadRules(t.db));
  const submit = (ctx: CompileContextResponse, operations: CompileOperation[]): CompileReceipt => {
    const payload = { manifest: ctx.manifest, inputs: ctx.manifest.raws.map((raw) => ({ rawId: raw.rawId, status: 'done' as const })), operations };
    return applyCompile(deps(), SPACE, WRITER, { requestId: createHash('sha256').update(canonicalJson(payload)).digest('hex'), ...payload });
  };
  const rejects = (fn: () => unknown, code: string): void => {
    assert.throws(fn, (error: unknown) => {
      if (!isApiError(error)) throw error;
      assert.equal(error.code, code, error.message);
      return true;
    });
  };
  /** Every marker still present in the bytes on disk, whatever its letter case. */
  const onDisk = (): string[] => {
    const found = new Set<string>();
    for (const file of [t.path, `${t.path}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      const folded = bytes.toString('latin1').toLowerCase();
      for (const [name, mark] of Object.entries(MARK)) {
        if (folded.includes(mark.toLowerCase()) || bytes.includes(Buffer.from(mark, 'utf8'))) found.add(name);
      }
    }
    return [...found].sort();
  };
  const anywhere = (value: unknown): string[] => {
    const text = JSON.stringify(value).toLowerCase();
    return Object.entries(MARK)
      .filter(([, mark]) => text.includes(mark.toLowerCase()))
      .map(([name]) => name);
  };

  /** The secret source, an entry built on it, an entry an administrator archived, and a bystander. */
  const seed = () => {
    secret = put(SECRET_PATH, SECRET);
    clean = put('ops/duty.md', CLEAN);
    const leaked = submit(context({ rawIds: [secret, clean] }), [
      {
        type: 'manual',
        title: `${MARK.title} 登录办法`,
        summary: `值班账号怎样登录 ${MARK.summary}`,
        aliases: [MARK.alias],
        body: `## 登录\n\n值班账号的口令是 ${MARK.body}，暗号是${MARK.cjk}，每九十天更换一次。值班每班八小时。\n`,
        addSources: [secret, clean],
      },
      {
        type: 'concept',
        title: '值班口令轮换',
        summary: '口令多久换一次',
        body: `## 周期\n\n口令 ${MARK.body} 每九十天更换一次，由值班长负责。\n`,
        addSources: [secret],
      },
      { type: 'manual', title: '值班排班', summary: '每班多长、怎样交接', body: '## 排班\n\n值班每班八小时，交接时填写交接记录并由双方签字确认。\n', addSources: [clean] },
    ]);
    const [login, rotation, shifts] = leaked.objects.map((object) => object.wikiId) as [string, string, string];
    archiveWiki(deps(), SPACE, rotation);
    return { leaked, login, rotation, shifts };
  };

  beforeEach(() => {
    t = createTestDb();
    insertAgent(t.db, WRITER.agentId, WRITER.agentName);
    insertSpace(t.db, SPACE, 'manual');
  });

  afterEach(() => {
    assert.deepEqual(findIndexProblems(t.db), [], 'the search index must match the business tables after every test');
    t.close();
  });

  it('leaves no trace of a source and the entries written from it, in any answer or on disk', () => {
    const { leaked, login, rotation, shifts } = seed();
    const before = context({ rawIds: [secret] });
    t.db.checkpoint();
    assert.deepEqual(onDisk(), ['alias', 'body', 'cjk', 'path', 'summary', 'title'], 'the scan must be able to find what it looks for');
    const usedBefore = t.db.get<{ used: number }>('SELECT used_bytes AS used FROM spaces WHERE id = ?', [SPACE])!.used;

    const result = purgeRaw(deps(), SPACE, secret, { withEntries: true });
    assert.deepEqual([result.status, result.versions, result.citingWikis], ['purged', 1, []]);
    assert.deepEqual(result.hiddenWikis.map((wiki) => wiki.wikiId), [login]);
    assert.deepEqual(
      result.purgedWikis.map((wiki) => [wiki.wikiId, wiki.slug, wiki.status, wiki.revs, wiki.retired]).sort(),
      [[login, `purged-${login}`, 'archived', [1], true], [rotation, `purged-${rotation}`, 'archived', [1], true]].sort(),
    );

    // Nothing an agent can ask for returns any of it.
    for (const mark of Object.values(MARK)) {
      const found = search(t.db, { spaceIds: [SPACE], query: mark });
      assert.deepEqual([found.wikis, found.raws], [[], []], mark);
    }
    rejects(() => getRawById(t.db, SPACE, secret), 'not_found');
    rejects(() => getRawByPath(t.db, SPACE, SECRET_PATH), 'not_found');
    rejects(() => getWiki(t.db, SPACE, login), 'not_found');
    const receipt = getReceipt(t.db, SPACE, WRITER.agentId, leaked.requestId);
    assert.deepEqual(receipt.objects.map((object) => object.slug), [`purged-${login}`, `purged-${rotation}`, '值班排班']);
    assert.deepEqual(anywhere(receipt), []);
    assert.deepEqual(anywhere(getStatus(t.db, SPACE)), []);
    assert.deepEqual(anywhere(context({ rawIds: [clean] })), []);
    assert.deepEqual(anywhere(t.db.all('SELECT * FROM audit_events')), []);
    assert.deepEqual(
      t.db.all<{ action: string; detail: string }>(`SELECT action, detail FROM audit_events WHERE action LIKE '%purge%' ORDER BY id`).map((row) => ({ ...row })),
      [
        { action: 'raw.purge', detail: '{"versions":1,"hiddenWikis":1}' },
        { action: 'wiki.purge_revisions', detail: '{"revs":"1","retired":true}' },
        { action: 'wiki.purge_revisions', detail: '{"revs":"1","retired":true}' },
      ],
    );

    // A context fetched before the purge cannot bring anything back.
    rejects(() => submit(before, [{ type: 'manual', title: '登录办法', summary: '怎样登录', body: SECRET, addSources: [secret] }]), 'version_conflict');

    // The administrator's own decisions stand, and what had nothing to do with it is untouched.
    assert.equal(t.db.get<{ status: string }>('SELECT status FROM wiki WHERE id = ?', [rotation])!.status, 'archived');
    assert.equal(getWiki(t.db, SPACE, shifts).slug, '值班排班');
    assert.equal(search(t.db, { spaceIds: [SPACE], query: '值班排班' }).wikis[0]!.wikiId, shifts);
    rejects(() => restoreWiki(deps(), SPACE, login), 'conflict');
    rejects(() => restoreRaw(deps(), SPACE, secret), 'not_found');

    // The space is charged for what is left, no more.
    const left = count('SELECT COALESCE(SUM(bytes), 0) AS n FROM raw_versions') + count('SELECT COALESCE(SUM(bytes), 0) AS n FROM wiki_versions');
    const usedAfter = t.db.get<{ used: number }>('SELECT used_bytes AS used FROM spaces WHERE id = ?', [SPACE])!.used;
    assert.equal(usedAfter, left);
    assert.ok(usedAfter < usedBefore);

    // Not in the database file, and not in the write-ahead log.
    assert.deepEqual(onDisk(), []);
  });

  it('without the entries, hides those that cite the source and says which revisions still hold its text', () => {
    const { login, rotation, shifts } = seed();
    const result = purgeRaw(deps(), SPACE, secret);
    assert.deepEqual(result.purgedWikis, []);
    assert.deepEqual(result.hiddenWikis.map((wiki) => wiki.wikiId), [login]);
    assert.deepEqual(
      result.citingWikis.map((wiki) => [wiki.wikiId, wiki.status, wiki.revs]).sort(),
      [[login, 'hidden', [1]], [rotation, 'archived', [1]]].sort(),
    );

    const status = getStatus(t.db, SPACE, { kind: 'hidden_wikis' }).hiddenWikis!.items;
    assert.deepEqual(
      status.map((wiki) => [wiki.wikiId, wiki.reason, wiki.validSources.map((source) => source.rawId), wiki.withdrawnSources]),
      [[login, 'source_purged', [clean], [{ rawId: secret, status: 'purged' }]]],
    );
    // The entry cannot simply be switched back on: one of its sources is gone for good.
    rejects(() => restoreWiki(deps(), SPACE, login), 'conflict');

    // It can be rebuilt from the source that remains; the rebuild is never shown the old text.
    const rebuild = context({ rebuildWikiId: login });
    assert.deepEqual(anywhere(rebuild), ['title'], 'only the slug, which is the identity of the entry');
    assert.deepEqual(rebuild.raws.map((raw) => raw.rawId), [clean]);
    const rebuilt = submit(rebuild, [
      { wikiId: login, type: 'manual', title: '值班登录办法', summary: '值班账号怎样登录', body: '## 排班\n\n值班每班八小时，交接时填写交接记录并由双方签字确认。\n' },
    ]);
    assert.deepEqual(rebuilt.objects.map((object) => [object.outcome, object.sources.map((source) => source.rawId)]), [['rebuilt', [clean]]]);

    // Its first revision still holds the secret until that revision is erased; the entry stays in service.
    const erased = purgeWikiRevisions(deps(), SPACE, login, [1]);
    assert.deepEqual([erased.revs, erased.retired, erased.status], [[1], false, 'active']);
    assert.deepEqual(
      { ...t.db.get('SELECT title, aliases, summary, judgment, body, bytes, change_notes AS notes FROM wiki_versions WHERE wiki_id = ? AND rev = 1', [login]) },
      { title: '', aliases: '[]', summary: '', judgment: null, body: '', bytes: 0, notes: '{"purged":true}' },
    );
    assert.equal(getWiki(t.db, SPACE, login).title, '值班登录办法');
    assert.equal(getWiki(t.db, SPACE, shifts).rev, 1);

    // The slug was made from the first title. Erasing every revision retires the entry and replaces it.
    assert.deepEqual(onDisk(), ['body', 'title']);
    const retired = purgeWikiRevisions(deps(), SPACE, login, 'all');
    assert.deepEqual([retired.revs, retired.retired, retired.slug], [[2], true, `purged-${login}`]);
    purgeWikiRevisions(deps(), SPACE, rotation, 'all');
    assert.deepEqual(onDisk(), []);
  });

  it('is safe to repeat, and refuses what does not exist', () => {
    const { login } = seed();
    assert.equal(resolvePurgeTarget(t.db, SPACE, { path: SECRET_PATH }), secret);
    purgeRaw(deps(), SPACE, secret);
    const again = purgeRaw(deps(), SPACE, secret);
    assert.deepEqual([again.versions, again.hiddenWikis], [0, []]);
    assert.equal(count(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'raw.purge'`), 1);
    // The path is gone with the source; only the id still names it.
    rejects(() => resolvePurgeTarget(t.db, SPACE, { path: SECRET_PATH }), 'not_found');
    assert.equal(resolvePurgeTarget(t.db, SPACE, { rawId: secret }), secret);
    rejects(() => resolvePurgeTarget(t.db, SPACE, { rawId: 'r_0000000000000000' }), 'not_found');
    rejects(() => purgeRaw(deps(), 's_other', secret), 'not_found');

    rejects(() => purgeWikiRevisions(deps(), SPACE, login, [7]), 'not_found');
    rejects(() => purgeWikiRevisions(deps(), SPACE, login, []), 'invalid_request');
    rejects(() => purgeWikiRevisions(deps(), SPACE, 'w_0000000000000000', 'all'), 'not_found');
    purgeWikiRevisions(deps(), SPACE, login, 'all');
    const repeated = purgeWikiRevisions(deps(), SPACE, login, 'all');
    assert.deepEqual([repeated.revs, repeated.retired], [[], true]);
    assert.equal(count(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'wiki.purge_revisions'`), 1);

    // The path is free again: importing there starts a new source, it does not revive the old one.
    const fresh = put(SECRET_PATH, '# 值班手册\n\n口令改由密码管理器下发。\n');
    assert.notEqual(fresh, secret);
    assert.equal(getRawById(t.db, SPACE, fresh).rev, 1);
  });
});
