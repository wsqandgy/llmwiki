import {
  ADMIN_PREFIX,
  SPACE_ROLES,
  type AdminAgentsListResponse,
  type AdminAuditEvent,
  type AdminAuditResponse,
  type AdminClearWebPasswordResponse,
  type AdminCreateAgentRequest,
  type AdminPurgedRevisions,
  type AdminRawArchiveResponse,
  type AdminRawPurgeResponse,
  type AdminRawRestoreResponse,
  type AdminRulesResponse,
  type AdminWikiStateResponse,
  type AdminSpaceStatsResponse,
  type AdminRevokeTokensResponse,
  type AdminRevokeWebSessionsResponse,
  type AdminSetWebPasswordResponse,
  type AdminSpacesListResponse,
  type AdminUpdateAgentRequest,
  type AdminUpdateSpaceRequest,
  type AdminWebStatus,
  type AdminWithdrawnResponse,
  type SpaceRole,
} from '@llmwiki/contracts';

import { recordAudit } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import type { Handler } from '../http/listener.ts';
import { Router, type Method } from '../http/router.ts';
import { IdentityService } from '../identity/service.ts';
import { expectObject, expectOnlyKeys, readEnum, readOptionalInteger, readOptionalString, readString } from '../input.ts';
import { purgeRaw, purgeWikiRevisions, resolvePurgeTarget } from '../purge/service.ts';
import { archiveRaw, resolveRawRef, restoreRaw } from '../raw/service.ts';
import type { QueryStatsRecorder } from '../retrieval/stats.ts';
import { RULES_LANGUAGES } from '../rules/defaults.ts';
import { loadRules, replaceRules, resetRules, type Rules } from '../rules/store.ts';
import { deleteTag, listTags, renameTag } from '../tags/service.ts';
import { assertAcceptablePassword, clearAdminPassword, generatePassword, hasAdminPassword, hashPassword, storeAdminPasswordHash } from '../web/password.ts';
import { countSessions, deleteSessions } from '../web/sessions.ts';
import { archiveWiki, resolveWikiRef, restoreWiki } from '../wiki/admin.ts';

export interface AdminDeps {
  db: Db;
  clock: Clock;
  queryStats: QueryStatsRecorder;
  /** Whether this server serves the web interface. Reported to the administrator, nothing more. */
  webEnabled?: boolean;
}

/** Where admin routes are registered: the router of the admin socket, or a filter in front of the public one. */
export interface AdminRoutes {
  on(method: Method, pattern: string, handler: Handler): unknown;
}

const AUDIT_DEFAULT_LIMIT = 100;
const AUDIT_MAX_LIMIT = 500;
const WITHDRAWN_LIMIT = 500;

function readAudit(db: Db, options: { spaceId?: string; limit: number; before?: number }): AdminAuditResponse {
  const rows = db.all<Omit<AdminAuditEvent, 'detail'> & { detail: string }>(
    `SELECT e.id AS id, e.at AS at, e.actor_kind AS actorKind, e.actor_name AS actorName, e.action AS action,
            e.space_id AS spaceId, s.name AS spaceName, e.target_kind AS targetKind, e.target_id AS targetId,
            e.target_rev AS targetRev, e.detail AS detail
       FROM audit_events e LEFT JOIN spaces s ON s.id = e.space_id
      WHERE e.id < ?${options.spaceId === undefined ? '' : ' AND e.space_id = ?'}
      ORDER BY e.id DESC LIMIT ?`,
    [options.before ?? Number.MAX_SAFE_INTEGER, ...(options.spaceId === undefined ? [] : [options.spaceId]), options.limit + 1],
  );
  const page = rows.slice(0, options.limit);
  return {
    events: page.map((row) => ({ ...row, detail: JSON.parse(row.detail) as AdminAuditEvent['detail'] })),
    nextBefore: rows.length > options.limit ? page[page.length - 1]!.id : null,
  };
}

function readWithdrawn(db: Db, spaceId: string): AdminWithdrawnResponse {
  const raws = db.all<AdminWithdrawnResponse['raws'][number]>(
    `SELECT id AS rawId, path, status, updated_at AS updatedAt FROM raw
      WHERE space_id = ? AND status = 'archived' ORDER BY path LIMIT ?`,
    [spaceId, WITHDRAWN_LIMIT + 1],
  );
  const wikis = db.all<AdminWithdrawnResponse['wikis'][number]>(
    `SELECT w.id AS wikiId, w.slug AS slug, v.title AS title, w.status AS status, w.hidden_reason AS hiddenReason, w.updated_at AS updatedAt
       FROM wiki w
       JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
      WHERE w.space_id = ? AND w.status IN ('archived', 'hidden') AND v.purged_at IS NULL
      ORDER BY w.slug LIMIT ?`,
    [spaceId, WITHDRAWN_LIMIT + 1],
  );
  return {
    raws: raws.slice(0, WITHDRAWN_LIMIT).map((row) => ({ ...row })),
    wikis: wikis.slice(0, WITHDRAWN_LIMIT).map((row) => ({ ...row })),
    truncated: raws.length > WITHDRAWN_LIMIT || wikis.length > WITHDRAWN_LIMIT,
  };
}

const STATS_DEFAULT_DAYS = 30;
const STATS_MAX_DAYS = 366;

function spaceStats(deps: AdminDeps, space: { id: string; name: string; quotaBytes: number | null; usedBytes: number }, days: number): AdminSpaceStatsResponse {
  const { db } = deps;
  const byStatus = (table: 'raw' | 'wiki'): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const row of db.all<{ status: string; n: number }>(
      `SELECT status, COUNT(*) AS n FROM ${table} WHERE space_id = ? GROUP BY status`,
      [space.id],
    )) {
      counts[row.status] = row.n;
    }
    return counts;
  };
  const count = (table: 'raw_versions' | 'wiki_versions'): number =>
    db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE space_id = ?`, [space.id])!.n;
  const raws = byStatus('raw');
  const wikis = byStatus('wiki');

  const since = new Date(Date.parse(deps.clock()) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const agentNames = new Map(db.all<{ id: string; name: string }>('SELECT id, name FROM agents').map((row) => [row.id, row.name]));
  return {
    space: { id: space.id, name: space.name },
    storage: {
      raws: { active: raws['active'] ?? 0, archived: raws['archived'] ?? 0, purged: raws['purged'] ?? 0 },
      rawVersions: count('raw_versions'),
      wikis: { active: wikis['active'] ?? 0, hidden: wikis['hidden'] ?? 0, archived: wikis['archived'] ?? 0 },
      wikiVersions: count('wiki_versions'),
      contentBytes: space.usedBytes,
      quotaBytes: space.quotaBytes,
    },
    queries: deps.queryStats.read(space.id, since).map((row) => ({
      agentId: row.agentId,
      agentName: agentNames.get(row.agentId) ?? null,
      day: row.day,
      queries: row.queries,
      misses: row.misses,
      averageMs: row.queries === 0 ? 0 : Math.round(row.totalMs / row.queries),
      maxMs: row.maxMs,
    })),
  };
}

function readWikiRef(body: Record<string, unknown>): { wikiId?: string; slug?: string } {
  expectOnlyKeys(body, ['wikiId', 'slug']);
  const wikiId = readOptionalString(body, 'wikiId', { min: 1 });
  const slug = readOptionalString(body, 'slug', { min: 1 });
  return { ...(wikiId === undefined ? {} : { wikiId }), ...(slug === undefined ? {} : { slug }) };
}

function rulesView(rules: Rules): AdminRulesResponse {
  return { version: rules.version, origin: rules.origin, language: rules.language, text: rules.text, config: rules.config };
}

/** The rules text may be long; the admin socket is local, so the usual body limit is raised for it. */
const RULES_BODY_LIMIT_BYTES = 1024 * 1024;

function readRawRef(body: Record<string, unknown>): { rawId?: string; path?: string } {
  expectOnlyKeys(body, ['rawId', 'path']);
  const rawId = readOptionalString(body, 'rawId', { min: 1 });
  const path = readOptionalString(body, 'path', { min: 1 });
  return { ...(rawId === undefined ? {} : { rawId }), ...(path === undefined ? {} : { path }) };
}

function param(params: Readonly<Record<string, string>>, name: string): string {
  const value = params[name];
  if (value === undefined) throw new Error(`Route is missing the :${name} parameter`);
  return value;
}

function requireAnyField(body: Record<string, unknown>, keys: readonly string[]): void {
  if (!keys.some((key) => body[key] !== undefined)) {
    throw new ApiError('invalid_request', `request body must set at least one of: ${keys.join(', ')}`);
  }
}

/**
 * The admin API. It is served only on the Unix socket inside the data directory and has no
 * login of its own: whoever can open that socket can already read the database file.
 */
export function buildAdminRouter(deps: AdminDeps): Router<Handler> {
  const router = new Router<Handler>();
  registerAdminRoutes(router, deps);
  return router;
}

/**
 * Registers every admin route on `router`. The web interface passes a filter that lets a
 * chosen part of them through to the public port, behind the administrator's session; the
 * handlers are the same ones either way.
 */
export function registerAdminRoutes(router: AdminRoutes, deps: AdminDeps): void {
  const identity = new IdentityService(deps.db, deps.clock);

  // ---- Spaces ----

  router.on('POST', `${ADMIN_PREFIX}/spaces`, async (context) => {
    const body = expectObject(await context.json());
    expectOnlyKeys(body, ['name', 'quotaBytes']);
    const name = readString(body, 'name', { trim: true, min: 1 });
    const quotaBytes = readOptionalInteger(body, 'quotaBytes', { min: 0 });
    return { status: 201, body: identity.createSpace({ name, ...(quotaBytes === undefined ? {} : { quotaBytes }) }) };
  });

  router.on('GET', `${ADMIN_PREFIX}/spaces`, () => {
    const body: AdminSpacesListResponse = { spaces: identity.listSpaces() };
    return { body };
  });

  router.on('PATCH', `${ADMIN_PREFIX}/spaces/:space`, async (context) => {
    const body = expectObject(await context.json());
    expectOnlyKeys(body, ['name', 'quotaBytes']);
    requireAnyField(body, ['name', 'quotaBytes']);
    const name = readOptionalString(body, 'name', { trim: true, min: 1 });
    const quotaBytes = readOptionalInteger(body, 'quotaBytes', { min: 0 });
    const patch: AdminUpdateSpaceRequest = {
      ...(name === undefined ? {} : { name }),
      ...(quotaBytes === undefined ? {} : { quotaBytes }),
    };
    return { body: identity.updateSpace(param(context.params, 'space'), patch) };
  });

  router.on('GET', `${ADMIN_PREFIX}/spaces/:space/stats`, (context) => {
    const space = identity.getSpace(param(context.params, 'space'));
    const raw = context.query.get('days');
    if (raw !== null && !/^[1-9]\d{0,2}$/.test(raw)) throw new ApiError('invalid_request', '"days" must be a whole number of days');
    const days = Math.min(raw === null ? STATS_DEFAULT_DAYS : Number(raw), STATS_MAX_DAYS);
    return { body: spaceStats(deps, space, days) };
  });

  // ---- Sources ----

  // Archiving withdraws a source and hides the entries built on it, in one transaction.
  router.on('POST', `${ADMIN_PREFIX}/spaces/:space/raw/archive`, async (context) => {
    const ref = readRawRef(expectObject(await context.json()));
    const space = identity.getSpace(param(context.params, 'space'));
    const body: AdminRawArchiveResponse = archiveRaw(deps, space.id, resolveRawRef(deps.db, space.id, ref));
    return { body };
  });

  // Restoring brings the source back; entries hidden with it stay hidden until restored or recompiled.
  router.on('POST', `${ADMIN_PREFIX}/spaces/:space/raw/restore`, async (context) => {
    const ref = readRawRef(expectObject(await context.json()));
    const space = identity.getSpace(param(context.params, 'space'));
    const body: AdminRawRestoreResponse = restoreRaw(deps, space.id, resolveRawRef(deps.db, space.id, ref));
    return { body };
  });

  // Erases a source for good; with `withEntries`, the entries written from it as well.
  router.on('POST', `${ADMIN_PREFIX}/spaces/:space/raw/purge`, async (context) => {
    const request = expectObject(await context.json());
    expectOnlyKeys(request, ['rawId', 'path', 'withEntries']);
    const withEntries = request['withEntries'];
    if (withEntries !== undefined && typeof withEntries !== 'boolean') throw new ApiError('invalid_request', '"withEntries" must be true or false');
    const { withEntries: _flag, ...ref } = request;
    const space = identity.getSpace(param(context.params, 'space'));
    const rawId = resolvePurgeTarget(deps.db, space.id, readRawRef(ref));
    const body: AdminRawPurgeResponse = purgeRaw(deps, space.id, rawId, { withEntries: withEntries === true });
    return { body };
  });

  // ---- Wiki entries ----

  router.on('POST', `${ADMIN_PREFIX}/spaces/:space/wiki/purge-revisions`, async (context) => {
    const request = expectObject(await context.json());
    expectOnlyKeys(request, ['wikiId', 'slug', 'revs', 'all']);
    const { revs, all, ...ref } = request;
    if (all !== undefined && typeof all !== 'boolean') throw new ApiError('invalid_request', '"all" must be true or false');
    if ((revs === undefined) === (all !== true)) throw new ApiError('invalid_request', 'Give exactly one of "revs" or "all": true');
    if (revs !== undefined && !(Array.isArray(revs) && revs.length > 0 && revs.every((rev) => Number.isSafeInteger(rev) && rev >= 1))) {
      throw new ApiError('invalid_request', '"revs" must be a list of revision numbers');
    }
    const space = identity.getSpace(param(context.params, 'space'));
    const wikiId = resolveWikiRef(deps.db, space.id, readWikiRef(ref));
    const body: AdminPurgedRevisions = purgeWikiRevisions(deps, space.id, wikiId, all === true ? 'all' : (revs as number[]));
    return { body };
  });

  router.on('POST', `${ADMIN_PREFIX}/spaces/:space/wiki/archive`, async (context) => {
    const ref = readWikiRef(expectObject(await context.json()));
    const space = identity.getSpace(param(context.params, 'space'));
    const body: AdminWikiStateResponse = archiveWiki(deps, space.id, resolveWikiRef(deps.db, space.id, ref));
    return { body };
  });

  // Only possible while every cited source is valid; otherwise the entry has to be rebuilt by an agent.
  router.on('POST', `${ADMIN_PREFIX}/spaces/:space/wiki/restore`, async (context) => {
    const ref = readWikiRef(expectObject(await context.json()));
    const space = identity.getSpace(param(context.params, 'space'));
    const body: AdminWikiStateResponse = restoreWiki(deps, space.id, resolveWikiRef(deps.db, space.id, ref));
    return { body };
  });

  // ---- Tags ----

  router.on('GET', `${ADMIN_PREFIX}/spaces/:space/tags`, (context) => ({
    body: listTags(deps.db, identity.getSpace(param(context.params, 'space')).id),
  }));

  router.on('POST', `${ADMIN_PREFIX}/spaces/:space/tags/rename`, async (context) => {
    const body = expectObject(await context.json());
    expectOnlyKeys(body, ['from', 'to']);
    const space = identity.getSpace(param(context.params, 'space'));
    return { body: renameTag(deps, space.id, body['from'], body['to']) };
  });

  router.on('POST', `${ADMIN_PREFIX}/spaces/:space/tags/delete`, async (context) => {
    const body = expectObject(await context.json());
    expectOnlyKeys(body, ['tag']);
    const space = identity.getSpace(param(context.params, 'space'));
    return { body: deleteTag(deps, space.id, body['tag']) };
  });

  // ---- Compile rules ----

  router.on('GET', `${ADMIN_PREFIX}/rules`, () => ({ body: rulesView(loadRules(deps.db)) }));

  router.on('PUT', `${ADMIN_PREFIX}/rules`, async (context) => {
    const body = expectObject(await context.json(RULES_BODY_LIMIT_BYTES));
    expectOnlyKeys(body, ['version', 'text', 'config']);
    const rules = replaceRules(deps.db, deps.clock, {
      version: readString(body, 'version', { trim: true, min: 1 }),
      text: readString(body, 'text', { min: 1 }),
      ...(body['config'] === undefined ? {} : { config: body['config'] }),
    });
    return { body: rulesView(rules) };
  });

  router.on('POST', `${ADMIN_PREFIX}/rules/reset`, async (context) => {
    // The body is optional: without one the built-in rules come back in the language last used.
    const hasBody = Number(context.headers['content-length'] ?? 0) > 0;
    const body = hasBody ? expectObject(await context.json()) : {};
    expectOnlyKeys(body, ['language']);
    const language = body['language'] === undefined ? undefined : readEnum(body, 'language', RULES_LANGUAGES);
    return { body: rulesView(resetRules(deps.db, deps.clock, language)) };
  });

  // ---- Agents ----

  router.on('POST', `${ADMIN_PREFIX}/agents`, async (context) => {
    const body = expectObject(await context.json());
    expectOnlyKeys(body, ['name', 'ownerNote', 'grant', 'quotaBytes']);
    const name = readString(body, 'name', { trim: true, min: 1 });
    const ownerNote = readOptionalString(body, 'ownerNote', { trim: true });
    const quotaBytes = readOptionalInteger(body, 'quotaBytes', { min: 0 });
    let grant: AdminCreateAgentRequest['grant'];
    if (body.grant !== undefined) {
      const raw = expectObject(body.grant, '"grant"');
      expectOnlyKeys(raw, ['space', 'role'], '"grant"');
      grant = { space: readString(raw, 'space', { trim: true, min: 1 }), role: readEnum(raw, 'role', SPACE_ROLES) };
    }
    const request: AdminCreateAgentRequest = {
      name,
      ...(ownerNote === undefined ? {} : { ownerNote }),
      ...(quotaBytes === undefined ? {} : { quotaBytes }),
      ...(grant === undefined ? {} : { grant }),
    };
    return { status: 201, body: identity.createAgent(request) };
  });

  router.on('GET', `${ADMIN_PREFIX}/agents`, () => {
    const body: AdminAgentsListResponse = { agents: identity.listAgents() };
    return { body };
  });

  router.on('GET', `${ADMIN_PREFIX}/agents/:agent`, (context) => ({
    body: identity.getAgent(param(context.params, 'agent')),
  }));

  router.on('PATCH', `${ADMIN_PREFIX}/agents/:agent`, async (context) => {
    const body = expectObject(await context.json());
    expectOnlyKeys(body, ['ownerNote', 'quotaBytes']);
    requireAnyField(body, ['ownerNote', 'quotaBytes']);
    const ownerNote = readOptionalString(body, 'ownerNote', { trim: true });
    const quotaBytes = readOptionalInteger(body, 'quotaBytes', { min: 0 });
    const patch: AdminUpdateAgentRequest = {
      ...(ownerNote === undefined ? {} : { ownerNote }),
      ...(quotaBytes === undefined ? {} : { quotaBytes }),
    };
    return { body: identity.updateAgent(param(context.params, 'agent'), patch) };
  });

  // ---- Credentials ----

  // Takes no body. The response is the only place the plaintext token ever appears.
  router.on('POST', `${ADMIN_PREFIX}/agents/:agent/tokens`, (context) => ({
    status: 201,
    body: identity.issueToken(param(context.params, 'agent')),
  }));

  router.on('POST', `${ADMIN_PREFIX}/agents/:agent/tokens/revoke`, async (context) => {
    const body = expectObject(await context.json());
    expectOnlyKeys(body, ['credentialId', 'all']);
    const credentialId = readOptionalString(body, 'credentialId', { min: 1 });
    if (body.all !== undefined && body.all !== true) throw new ApiError('invalid_request', '"all" must be true when present');
    if ((credentialId === undefined) === (body.all === undefined)) {
      throw new ApiError('invalid_request', 'request body must set exactly one of: credentialId, all');
    }
    const agent = param(context.params, 'agent');
    const revoked =
      credentialId === undefined ? identity.revokeAllCredentials(agent) : identity.revokeCredential(agent, credentialId);
    const reply: AdminRevokeTokensResponse = { revoked };
    return { body: reply };
  });

  // ---- Grants ----

  router.on('PUT', `${ADMIN_PREFIX}/agents/:agent/grants`, async (context) => {
    const body = expectObject(await context.json());
    expectOnlyKeys(body, ['space', 'role']);
    const space = readString(body, 'space', { trim: true, min: 1 });
    if (body.role === undefined) throw new ApiError('invalid_request', '"role" is required; use null to remove the grant');
    const role: SpaceRole | null = body.role === null ? null : readEnum(body, 'role', SPACE_ROLES);
    return { body: identity.setGrant(param(context.params, 'agent'), space, role) };
  });

  // ---- What happened, and what could be brought back ----

  router.on('GET', `${ADMIN_PREFIX}/audit`, (context) => {
    const { query } = context;
    const number = (name: string, max: number): number | undefined => {
      const raw = query.get(name);
      if (raw === null) return undefined;
      if (!/^[1-9]\d{0,15}$/.test(raw)) throw new ApiError('invalid_request', `"${name}" must be a positive whole number`);
      return Math.min(Number(raw), max);
    };
    const space = query.get('space');
    const before = number('before', Number.MAX_SAFE_INTEGER);
    const body: AdminAuditResponse = readAudit(deps.db, {
      limit: number('limit', AUDIT_MAX_LIMIT) ?? AUDIT_DEFAULT_LIMIT,
      ...(before === undefined ? {} : { before }),
      ...(space === null || space === '' ? {} : { spaceId: identity.getSpace(space).id }),
    });
    return { body };
  });

  router.on('GET', `${ADMIN_PREFIX}/spaces/:space/withdrawn`, (context) => ({
    body: readWithdrawn(deps.db, identity.getSpace(param(context.params, 'space')).id),
  }));

  // ---- The web interface ----

  router.on('GET', `${ADMIN_PREFIX}/web`, () => {
    const body: AdminWebStatus = { enabled: deps.webEnabled === true, adminPassword: hasAdminPassword(deps.db), sessions: countSessions(deps.db) };
    return { body };
  });

  // Setting a password is what makes signing in as administrator over the network possible at all.
  router.on('PUT', `${ADMIN_PREFIX}/web/password`, async (context) => {
    const hasBody = Number(context.headers['content-length'] ?? 0) > 0;
    const request = hasBody ? expectObject(await context.json()) : {};
    expectOnlyKeys(request, ['password']);
    const given = request['password'];
    if (given !== undefined) assertAcceptablePassword(given);
    const password = given ?? generatePassword();
    const hash = await hashPassword(password);
    const sessionsEnded = deps.db.write(() => {
      storeAdminPasswordHash(deps.db, hash);
      const ended = deleteSessions(deps.db, 'admin');
      recordAudit(deps.db, deps.clock, { actor: { kind: 'admin' }, action: 'web.password_set', detail: { sessionsEnded: ended } });
      return ended;
    });
    const body: AdminSetWebPasswordResponse = { ...(given === undefined ? { password } : {}), sessionsEnded };
    return { body };
  });

  router.on('DELETE', `${ADMIN_PREFIX}/web/password`, () => {
    const body: AdminClearWebPasswordResponse = deps.db.write(() => {
      const removed = clearAdminPassword(deps.db);
      const sessionsEnded = deleteSessions(deps.db, 'admin');
      if (removed || sessionsEnded > 0) {
        recordAudit(deps.db, deps.clock, { actor: { kind: 'admin' }, action: 'web.password_removed', detail: { sessionsEnded } });
      }
      return { removed, sessionsEnded };
    });
    return { body };
  });

  router.on('POST', `${ADMIN_PREFIX}/web/sessions/revoke`, async (context) => {
    const request = expectObject(await context.json());
    expectOnlyKeys(request, ['kind']);
    const kind = readEnum(request, 'kind', ['agent', 'admin', 'all'] as const);
    const body: AdminRevokeWebSessionsResponse = deps.db.write(() => {
      const ended = deleteSessions(deps.db, kind);
      if (ended > 0) recordAudit(deps.db, deps.clock, { actor: { kind: 'admin' }, action: 'web.sessions_revoked', detail: { kind, ended } });
      return { ended };
    });
    return { body };
  });
}
