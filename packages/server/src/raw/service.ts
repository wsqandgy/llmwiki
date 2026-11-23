import {
  RAW_MAX_BYTES,
  type RawDetail,
  type RawImportResponse,
  type RawListResponse,
  type RawSummary,
} from '@llmwiki/contracts';

import { recordAudit, type AuditActor } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { newId } from '../ids.ts';
import { chargeBytes } from '../quota.ts';
import { dropRawIndex, prepareRawIndex, putRawIndex, type PreparedRawIndex } from '../retrieval/index-writer.ts';
import { readTags, readTagsOf, tagFilter, type Tag } from '../tags/service.ts';
import { contentHash, extractTitle, normalizeBody, normalizeRawPath, utf8Bytes } from '../text/normalize.ts';
import { hideWikisCiting, type HiddenWiki } from '../wiki/visibility.ts';

export interface ServiceDeps {
  db: Db;
  clock: Clock;
}

/** The agent on whose behalf a write happens. Name and owner note are snapshotted into history. */
export interface Actor {
  agentId: string;
  agentName: string;
  ownerNote: string;
}

function agentActor(actor: Actor): AuditActor {
  return { kind: 'agent', id: actor.agentId, name: actor.agentName, ownerNote: actor.ownerNote };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface PreparedImport {
  path: string;
  body: string;
  title: string;
  contentHash: string;
  bytes: number;
  index: PreparedRawIndex;
}

/**
 * Validates, normalises and tokenizes one source. Pure and possibly slow for large files,
 * so it runs before the write transaction is opened.
 */
export function prepareImport(path: unknown, body: unknown): PreparedImport {
  const normalizedPath = normalizeRawPath(path);
  if (typeof body !== 'string') throw new ApiError('invalid_request', '"body" must be a string');
  if (body.includes('\u0000')) {
    throw new ApiError('invalid_request', `"${normalizedPath}" is not a text file`);
  }

  const normalized = normalizeBody(body);
  if (normalized.trim() === '') throw new ApiError('invalid_request', `"${normalizedPath}" is empty`);
  const bytes = utf8Bytes(normalized);
  if (bytes > RAW_MAX_BYTES) {
    throw new ApiError(
      'payload_too_large',
      `"${normalizedPath}" is ${bytes} bytes; one source may be at most ${RAW_MAX_BYTES} bytes`,
      { path: normalizedPath, bytes, limitBytes: RAW_MAX_BYTES },
    );
  }

  const title = extractTitle(normalized, normalizedPath);
  return {
    path: normalizedPath,
    body: normalized,
    title,
    contentHash: contentHash(normalized),
    bytes,
    index: prepareRawIndex({ title, path: normalizedPath, body: normalized }),
  };
}

export interface ExpectedVersion {
  rev: number;
  stateSeq: number;
}

interface HeadRow {
  id: string;
  status: 'active' | 'archived' | 'purged';
  rev: number;
  stateSeq: number;
}

/**
 * Stores a source at a path. `guard` runs first inside the transaction; callers use it to
 * re-check the credential and the grant against the state the write will actually see.
 *
 * Order matters and is part of the contract:
 * 1. the path must be writable (not archived);
 * 2. identical content is `skipped`, whatever version the client expected — the store
 *    already holds this file, which is what a retry after a lost response needs to hear;
 * 3. only then is the expected version compared, so different content written on top of a
 *    version the client has not seen is a conflict, never an overwrite.
 */
export function importRaw(
  deps: ServiceDeps,
  spaceId: string,
  actor: Actor,
  prepared: PreparedImport,
  expected: ExpectedVersion,
  guard?: () => void,
): RawImportResponse {
  const { db, clock } = deps;
  return db.write(() => {
    guard?.();
    const head = db.get<HeadRow>(
      'SELECT id, status, current_rev AS rev, state_seq AS stateSeq FROM raw WHERE space_id = ? AND path = ?',
      [spaceId, prepared.path],
    );
    const now = clock();

    if (!head) {
      if (expected.rev !== 0 || expected.stateSeq !== 0) {
        throw new ApiError('version_conflict', `"${prepared.path}" no longer exists; fetch the current state and retry`, {
          path: prepared.path,
          currentRev: 0,
          currentStateSeq: 0,
        });
      }
      const rawId = newId('raw');
      chargeBytes(db, spaceId, actor.agentId, prepared.bytes);
      db.run(
        `INSERT INTO raw (space_id, id, path, status, current_rev, state_seq, created_at, updated_at)
         VALUES (?, ?, ?, 'active', 1, 1, ?, ?)`,
        [spaceId, rawId, prepared.path, now, now],
      );
      insertVersion(db, spaceId, rawId, 1, prepared, actor, now);
      putRawIndex(db, spaceId, rawId, 1, prepared.index);
      recordAudit(db, clock, {
        actor: agentActor(actor),
        action: 'raw.import',
        spaceId,
        targetKind: 'raw',
        targetId: rawId,
        targetRev: 1,
        detail: { outcome: 'created', bytes: prepared.bytes },
      });
      return response('created', rawId, prepared, 1, 1);
    }

    if (head.status !== 'active') {
      throw new ApiError(
        'conflict',
        `"${prepared.path}" is archived; an administrator must restore it before it can be updated`,
        { rawId: head.id, status: head.status },
      );
    }

    const current = db.get<{ contentHash: string; title: string }>(
      'SELECT content_hash AS contentHash, title FROM raw_versions WHERE space_id = ? AND raw_id = ? AND rev = ?',
      [spaceId, head.id, head.rev],
    )!;
    if (current.contentHash === prepared.contentHash) {
      return response('skipped', head.id, prepared, head.rev, head.stateSeq);
    }

    if (expected.rev !== head.rev || expected.stateSeq !== head.stateSeq) {
      throw new ApiError(
        'version_conflict',
        `"${prepared.path}" changed since this import started; fetch the current version and decide which content to keep`,
        { path: prepared.path, rawId: head.id, currentRev: head.rev, currentStateSeq: head.stateSeq },
      );
    }

    const rev = head.rev + 1;
    const stateSeq = head.stateSeq + 1;
    chargeBytes(db, spaceId, actor.agentId, prepared.bytes);
    insertVersion(db, spaceId, head.id, rev, prepared, actor, now);
    db.run('UPDATE raw SET current_rev = ?, state_seq = ?, updated_at = ? WHERE space_id = ? AND id = ?', [
      rev,
      stateSeq,
      now,
      spaceId,
      head.id,
    ]);
    putRawIndex(db, spaceId, head.id, rev, prepared.index);
    recordAudit(db, clock, {
      actor: agentActor(actor),
      action: 'raw.import',
      spaceId,
      targetKind: 'raw',
      targetId: head.id,
      targetRev: rev,
      detail: { outcome: 'updated', bytes: prepared.bytes },
    });
    return response('updated', head.id, prepared, rev, stateSeq);
  });
}

function insertVersion(
  db: Db,
  spaceId: string,
  rawId: string,
  rev: number,
  prepared: PreparedImport,
  actor: Actor,
  now: string,
): void {
  db.run(
    `INSERT INTO raw_versions
       (space_id, raw_id, rev, title, body, content_hash, bytes, imported_by, imported_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      spaceId,
      rawId,
      rev,
      prepared.title,
      prepared.body,
      prepared.contentHash,
      prepared.bytes,
      actor.agentId,
      actor.agentName,
      now,
    ],
  );
}

function response(
  outcome: RawImportResponse['outcome'],
  rawId: string,
  prepared: PreparedImport,
  rev: number,
  stateSeq: number,
): RawImportResponse {
  return {
    outcome,
    rawId,
    path: prepared.path,
    title: prepared.title,
    rev,
    stateSeq,
    contentHash: prepared.contentHash,
  };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

interface SummaryRow {
  rawId: string;
  path: string;
  title: string;
  rev: number;
  stateSeq: number;
  contentHash: string;
  bytes: number;
  updatedAt: string;
  processedRev: number;
}

const SUMMARY_COLUMNS = `r.id AS rawId, r.path AS path, v.title AS title, r.current_rev AS rev,
  r.state_seq AS stateSeq, v.content_hash AS contentHash, v.bytes AS bytes,
  r.updated_at AS updatedAt, r.processed_rev AS processedRev`;

const CURRENT_VERSION_JOIN = `JOIN raw_versions v
  ON v.space_id = r.space_id AND v.raw_id = r.id AND v.rev = r.current_rev`;

function toSummary(row: SummaryRow, tags: string[]): RawSummary {
  return {
    rawId: row.rawId,
    path: row.path,
    title: row.title,
    rev: row.rev,
    stateSeq: row.stateSeq,
    contentHash: row.contentHash,
    bytes: row.bytes,
    updatedAt: row.updatedAt,
    compiled: row.processedRev >= row.rev,
    tags,
  };
}

function notFound(): ApiError {
  // One message for "never existed", "archived" and "not visible to you".
  return new ApiError('not_found', 'No such source in this space');
}

function readBody(db: Db, spaceId: string, rawId: string, rev: number): string | undefined {
  return db.get<{ body: string }>(
    'SELECT body FROM raw_versions WHERE space_id = ? AND raw_id = ? AND rev = ? AND purged_at IS NULL',
    [spaceId, rawId, rev],
  )?.body;
}

/** The current version of the active source at `path`. */
export function getRawByPath(db: Db, spaceId: string, path: unknown): RawDetail {
  const normalizedPath = normalizeRawPath(path);
  return db.read(() => {
    const row = db.get<SummaryRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM raw r ${CURRENT_VERSION_JOIN}
        WHERE r.space_id = ? AND r.path = ? AND r.status = 'active'`,
      [spaceId, normalizedPath],
    );
    if (!row) throw notFound();
    return { ...toSummary(row, readTags(db, spaceId, 'raw', row.rawId)), bodyRev: row.rev, body: readBody(db, spaceId, row.rawId, row.rev)! };
  });
}

/**
 * An active source by id. Without `rev`, the current version. An older revision is served
 * only while the current revision of some active wiki entry cites it: readers may follow a
 * citation to exactly what was cited, but may not browse history.
 */
export function getRawById(db: Db, spaceId: string, rawId: string, rev?: number): RawDetail {
  return db.read(() => {
    const row = db.get<SummaryRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM raw r ${CURRENT_VERSION_JOIN}
        WHERE r.space_id = ? AND r.id = ? AND r.status = 'active'`,
      [spaceId, rawId],
    );
    if (!row) throw notFound();

    const bodyRev = rev ?? row.rev;
    if (bodyRev !== row.rev) {
      const cited = db.get(
        `SELECT 1 FROM wiki_sources s
           JOIN wiki w ON w.space_id = s.space_id AND w.id = s.wiki_id AND w.current_rev = s.wiki_rev
          WHERE s.space_id = ? AND s.raw_id = ? AND s.raw_rev = ? AND w.status = 'active'
          LIMIT 1`,
        [spaceId, rawId, bodyRev],
      );
      if (!cited) throw notFound();
    }
    const body = readBody(db, spaceId, rawId, bodyRev);
    if (body === undefined) throw notFound();
    return { ...toSummary(row, readTags(db, spaceId, 'raw', rawId)), bodyRev, body };
  });
}

export const RAW_LIST_DEFAULT_LIMIT = 100;
export const RAW_LIST_MAX_LIMIT = 500;

function encodeCursor(path: string): string {
  return Buffer.from(path, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): string {
  const path = Buffer.from(cursor, 'base64url').toString('utf8');
  if (path === '' || encodeCursor(path) !== cursor) throw new ApiError('invalid_request', '"cursor" is not valid');
  return path;
}

export interface RawListOptions {
  cursor?: string;
  limit?: number;
  /** Only sources that carry every one of these tags. */
  tags?: readonly Tag[];
}

/** Active sources ordered by path, one page at a time. */
export function listRaw(db: Db, spaceId: string, options: RawListOptions = {}): RawListResponse {
  const limit = Math.min(Math.max(options.limit ?? RAW_LIST_DEFAULT_LIMIT, 1), RAW_LIST_MAX_LIMIT);
  const after = options.cursor === undefined ? '' : decodeCursor(options.cursor);
  const tagged = tagFilter('raw', options.tags ?? [], 'r.space_id', 'r.id');
  const rows = db.all<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS} FROM raw r ${CURRENT_VERSION_JOIN}
      WHERE r.space_id = ? AND r.status = 'active' AND r.path > ?${tagged.sql}
      ORDER BY r.path LIMIT ?`,
    [spaceId, after, ...tagged.params, limit + 1],
  );
  const page = rows.slice(0, limit);
  const tags = readTagsOf(db, spaceId, 'raw', page.map((row) => row.rawId));
  return {
    items: page.map((row) => toSummary(row, tags.get(row.rawId) ?? [])),
    nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.path) : null,
  };
}

// ---------------------------------------------------------------------------
// Archive and restore (administrator)
// ---------------------------------------------------------------------------

export interface RawArchiveResult {
  rawId: string;
  status: 'archived';
  stateSeq: number;
  /** Entries taken out of service because their current revision cites this source. */
  hiddenWikis: HiddenWiki[];
}

export interface RawRestoreResult {
  rawId: string;
  status: 'active';
  stateSeq: number;
}

const ADMIN: AuditActor = { kind: 'admin' };

function adminHead(db: Db, spaceId: string, rawId: string): HeadRow {
  const head = db.get<HeadRow>(
    'SELECT id, status, current_rev AS rev, state_seq AS stateSeq FROM raw WHERE space_id = ? AND id = ?',
    [spaceId, rawId],
  );
  if (!head || head.status === 'purged') throw notFound();
  return head;
}

/**
 * Resolves an administrator's reference to a source id. Unlike agent lookups this also
 * finds archived sources, because restoring them is the administrator's job.
 */
export function resolveRawRef(db: Db, spaceId: string, ref: { rawId?: string; path?: string }): string {
  if ((ref.rawId === undefined) === (ref.path === undefined)) {
    throw new ApiError('invalid_request', 'Give exactly one of "rawId" or "path"');
  }
  if (ref.rawId !== undefined) return adminHead(db, spaceId, ref.rawId).id;
  const row = db.get<{ id: string }>(`SELECT id FROM raw WHERE space_id = ? AND path = ? AND status <> 'purged'`, [
    spaceId,
    normalizeRawPath(ref.path),
  ]);
  if (!row) throw notFound();
  return row.id;
}

/**
 * Withdraws a source: it leaves search, can no longer be read or updated by agents, and
 * every active entry citing it is hidden — all in one transaction. Archiving twice is a no-op.
 */
export function archiveRaw(deps: ServiceDeps, spaceId: string, rawId: string): RawArchiveResult {
  const { db, clock } = deps;
  return db.write(() => {
    const head = adminHead(db, spaceId, rawId);
    if (head.status === 'archived') {
      return { rawId, status: 'archived', stateSeq: head.stateSeq, hiddenWikis: [] };
    }
    const stateSeq = head.stateSeq + 1;
    db.run(`UPDATE raw SET status = 'archived', state_seq = ?, updated_at = ? WHERE space_id = ? AND id = ?`, [
      stateSeq,
      clock(),
      spaceId,
      rawId,
    ]);
    dropRawIndex(db, spaceId, rawId);
    const hiddenWikis = hideWikisCiting(db, clock, ADMIN, spaceId, rawId, 'source_archived');
    recordAudit(db, clock, {
      actor: ADMIN,
      action: 'raw.archive',
      spaceId,
      targetKind: 'raw',
      targetId: rawId,
      targetRev: head.rev,
      detail: { hiddenWikis: hiddenWikis.length },
    });
    return { rawId, status: 'archived', stateSeq, hiddenWikis };
  });
}

/**
 * Makes an archived source readable and searchable again. Entries that were hidden when it
 * was archived stay hidden: restoring them is a separate, deliberate step.
 */
export function restoreRaw(deps: ServiceDeps, spaceId: string, rawId: string): RawRestoreResult {
  const { db, clock } = deps;

  // Tokenizing happens outside the write transaction, so read the content first and make
  // sure inside the transaction that it is still the content being restored.
  const seen = db.read(() => {
    const head = adminHead(db, spaceId, rawId);
    if (head.status === 'active') return { head, prepared: undefined };
    const version = db.get<{ title: string; body: string; path: string }>(
      `SELECT v.title AS title, v.body AS body, r.path AS path
         FROM raw r ${CURRENT_VERSION_JOIN}
        WHERE r.space_id = ? AND r.id = ?`,
      [spaceId, rawId],
    )!;
    return { head, prepared: prepareRawIndex(version) };
  });
  if (seen.prepared === undefined) {
    return { rawId, status: 'active', stateSeq: seen.head.stateSeq };
  }
  const prepared = seen.prepared;

  return db.write(() => {
    const head = adminHead(db, spaceId, rawId);
    if (head.status !== 'archived' || head.stateSeq !== seen.head.stateSeq) {
      throw new ApiError('conflict', 'The source changed while it was being restored; try again');
    }
    const stateSeq = head.stateSeq + 1;
    db.run(`UPDATE raw SET status = 'active', state_seq = ?, updated_at = ? WHERE space_id = ? AND id = ?`, [
      stateSeq,
      clock(),
      spaceId,
      rawId,
    ]);
    putRawIndex(db, spaceId, rawId, head.rev, prepared);
    recordAudit(db, clock, {
      actor: ADMIN,
      action: 'raw.restore',
      spaceId,
      targetKind: 'raw',
      targetId: rawId,
      targetRev: head.rev,
    });
    return { rawId, status: 'active', stateSeq };
  });
}
