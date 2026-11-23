import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import { canonicalJson, type CompileOperation } from '@llmwiki/contracts';

import { applyCompile, type CompileActor } from '../src/compile/apply.ts';
import { buildCompileContext } from '../src/compile/context.ts';
import type { Db } from '../src/db/driver.ts';
import { buildGraph } from '../src/graph/service.ts';
import { getStatus } from '../src/maintenance/status.ts';
import { purgeRaw } from '../src/purge/service.ts';
import { archiveRaw, getRawById, getRawByPath, importRaw, listRaw, prepareImport, restoreRaw } from '../src/raw/service.ts';
import { search } from '../src/retrieval/search.ts';
import { loadRules } from '../src/rules/store.ts';
import { changeTags, deleteTag, listTags, normalizeTag, renameTag } from '../src/tags/service.ts';
import { archiveWiki, restoreWiki } from '../src/wiki/admin.ts';
import { getWiki, getWikiBySlug, listWiki } from '../src/wiki/service.ts';
import { createTestDb, insertAgent, insertSpace } from './helpers.ts';

const WRITER: CompileActor = { agentId: 'a_writer', agentName: 'codex-a', ownerNote: '' };
const SPACE = 's_manual';

/** Tables that stay small however much is stored, so reading all of one is fine. */
const SMALL_TABLES = new Set(['meta', 'spaces', 'agents', 'credentials', 'space_grants', 'schema_migrations']);
/** Statements that are meant to look at a whole space, each with the reason. */
const WHOLE_SPACE_ON_PURPOSE: Array<[RegExp, string]> = [
  [/r\.current_rev > s\.raw_rev/, 'the maintenance view counts and lists entries whose source has changed; nothing marks them in advance'],
  [/FROM wiki_names n\s+CROSS JOIN wiki w/, 'a new name is compared with every name of the space for similarity'],
  [/FROM compile_receipts[\s\S]*instr\(result/, 'a purge goes through every receipt of the space for mentions of what is erased'],
  [/FROM (wiki|raw)_tags tg\s+CROSS JOIN (wiki|raw) o/, 'listing the tags of a space counts every object that carries one'],
  [/FROM wiki f\s+CROSS JOIN wiki_(links|relations)/, 'the graph of a space is every edge between its entries'],
  [/SELECT w\.id AS wikiId, w\.slug AS slug, v\.title AS title, v\.type AS type\s+FROM wiki w/, 'the graph of a space ranks all of its entries by how connected they are'],
];

/**
 * A lookup that finds one entry, its sources or its links must cost the same in a space of
 * ten entries and in one of a hundred thousand. SQLite decides how to run a statement
 * without knowing how large the tables are, and an `ORDER BY` on a joined table is enough
 * to make it walk every row of a space to answer a question about one. These statements
 * were found that way, by a benchmark at ten thousand entries; this test keeps them found.
 *
 * It runs every everyday operation once, collects the statements they execute, and asks
 * SQLite for the plan of each.
 */
describe('query plans', () => {
  it('never walks a whole space to look up one entry, source or link', () => {
    const t = createTestDb();
    const statements = new Map<string, unknown[]>();
    const db = new Proxy(t.db, {
      get(target, property) {
        if (property === 'all' || property === 'get' || property === 'run') {
          return (sql: string, params: unknown[] = []) => {
            if (!statements.has(sql)) statements.set(sql, params);
            return (target as unknown as Record<string, (sql: string, params: unknown[]) => unknown>)[property as string]!(sql, params);
          };
        }
        const value = (target as unknown as Record<string | symbol, unknown>)[property];
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as Db;
    const deps = { db, clock: t.clock };

    try {
      insertAgent(t.db, WRITER.agentId, WRITER.agentName);
      insertSpace(t.db, SPACE, 'manual');
      const rules = loadRules(t.db);
      const put = (path: string, body: string): string => importRaw(deps, SPACE, WRITER, prepareImport(path, body), { rev: 0, stateSeq: 0 }).rawId;
      const compile = (rawIds: string[], operations: CompileOperation[]): string[] => {
        const ctx = buildCompileContext(db, SPACE, { rawIds }, rules);
        const payload = { manifest: ctx.manifest, inputs: rawIds.map((rawId) => ({ rawId, status: 'done' as const })), operations };
        const requestId = createHash('sha256').update(canonicalJson(payload)).digest('hex');
        return applyCompile(deps, SPACE, WRITER, { requestId, ...payload }).objects.map((object) => object.wikiId);
      };
      const entry = (title: string, rawIds: string[], extra: Partial<CompileOperation> = {}): CompileOperation => ({
        type: 'manual',
        title,
        summary: `${title}怎样办理`,
        body: `## 步骤\n\n办理${title}时先提交申请，再由主管审批，最后归档备查。\n`,
        addSources: rawIds,
        ...extra,
      });

      // ---- every everyday operation, once ----
      const travel = put('policy/travel.md', '# 差旅报销\n\n出差返回后三十天内提交报销。\n');
      const hotel = put('policy/hotel.md', '# 住宿标准\n\n一类城市每晚 450 元。\n');
      const [travelEntry] = compile([travel], [entry('差旅报销', [travel], { aliases: ['出差报销'] })]);
      const [hotelEntry] = compile(
        [hotel],
        [
          entry('住宿标准', [hotel], {
            related: ['差旅报销'],
            relations: [{ type: 'part_of', target: '差旅报销', sources: [hotel] }],
            tags: ['制度/行政'],
            body: '## 规定\n\n一类城市每晚 450 元，详见[[差旅报销]]的提交要求。\n',
          }),
        ],
      );
      // An update that carries the relation and the tags over.
      {
        const ctx = buildCompileContext(db, SPACE, { wikiIds: [hotelEntry!] }, rules);
        const payload = {
          manifest: ctx.manifest,
          inputs: ctx.manifest.raws.map((raw) => ({ rawId: raw.rawId, status: 'done' as const })),
          operations: [entry('住宿标准', [], { wikiId: hotelEntry!, tags: ['常用'], body: '## 规定\n\n一类城市每晚 450 元，二类城市每晚 350 元，详见[[差旅报销]]的提交要求。\n' })],
        };
        applyCompile(deps, SPACE, WRITER, { requestId: createHash('sha256').update(canonicalJson(payload)).digest('hex'), ...payload });
      }
      const agent = { kind: 'agent', id: WRITER.agentId, name: WRITER.agentName, ownerNote: '' } as const;
      changeTags(deps, SPACE, agent, { kind: 'wiki', id: travelEntry!, add: ['制度/财务'] });
      changeTags(deps, SPACE, agent, { kind: 'raw', id: travel, add: ['制度/财务'], remove: ['没有'] });
      listTags(db, SPACE);
      buildGraph(db, SPACE);
      buildGraph(db, SPACE, { focus: travelEntry!, depth: 2, tags: [normalizeTag('制度')] });
      search(db, { spaceIds: [SPACE], query: '住宿标准', tags: ['制度'] });
      listWiki(db, SPACE, { limit: 10, tags: [normalizeTag('制度')], type: 'manual' });
      listRaw(db, SPACE, { limit: 10, tags: [normalizeTag('制度')] });
      // A second round on the same source, an update of an entry, and a source that changed afterwards.
      compile([travel], [entry('差旅报销', [travel], { wikiId: travelEntry!, body: '## 步骤\n\n出差返回后三十天内提交行程单和票据，由主管审批后归档。\n' })]);
      importRaw(deps, SPACE, WRITER, prepareImport('policy/hotel.md', '# 住宿标准\n\n一类城市每晚 480 元。\n'), { rev: 1, stateSeq: 1 });

      search(db, { spaceIds: [SPACE], query: '差旅报销' });
      search(db, { spaceIds: [SPACE], query: '帮我查一下出差住宿每晚多少钱' });
      getWiki(db, SPACE, hotelEntry!);
      getWikiBySlug(db, SPACE, '差旅报销');
      listWiki(db, SPACE, { limit: 10 });
      getRawById(db, SPACE, travel);
      getRawById(db, SPACE, hotel, 1);
      getRawByPath(db, SPACE, 'policy/travel.md');
      listRaw(db, SPACE, { limit: 10 });
      getStatus(db, SPACE, {});
      for (const kind of ['pending_raws', 'stale_wikis', 'hidden_wikis']) getStatus(db, SPACE, { kind, limit: 10 });

      archiveRaw(deps, SPACE, hotel);
      getStatus(db, SPACE, { kind: 'hidden_wikis', limit: 10 });
      restoreRaw(deps, SPACE, hotel);
      archiveWiki(deps, SPACE, hotelEntry!);
      restoreWiki(deps, SPACE, hotelEntry!);
      renameTag(deps, SPACE, '制度', '规章');
      deleteTag(deps, SPACE, '常用');
      purgeRaw(deps, SPACE, hotel, { withEntries: true });

      // ---- the plan of every statement they ran ----
      const walks: string[] = [];
      for (const [sql, params] of statements) {
        if (!/^\s*(SELECT|UPDATE|DELETE|WITH)\b/i.test(sql)) continue;
        if (WHOLE_SPACE_ON_PURPOSE.some(([pattern]) => pattern.test(sql))) continue;
        const plan = t.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params as never).map((row) => row.detail);
        for (const step of plan) {
          const scanned = /^SCAN (\w+)(?! VIRTUAL TABLE)/.exec(step);
          const scansTable = scanned !== null && !step.includes('VIRTUAL TABLE') && !SMALL_TABLES.has(scanned[1]!);
          // Bound by the space and by nothing else. The partial index of sources waiting to be compiled holds only those.
          const spaceOnly = /\(space_id=\?\)$/.test(step) && !step.includes('raw_pending');
          if (scansTable || spaceOnly) walks.push(`${step}\n      in: ${sql.replace(/\s+/g, ' ').slice(0, 200)}`);
        }
      }
      assert.ok(statements.size > 60, `only ${statements.size} statements were seen: the operations above no longer exercise the code`);
      assert.deepEqual(walks, []);
    } finally {
      t.close();
    }
  });
});
