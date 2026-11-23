import {
  SPACE_ROLES,
  type AdminAgent,
  type AdminCreateAgentRequest,
  type AdminCreateAgentResponse,
  type AdminCreateSpaceRequest,
  type AdminIssuedToken,
  type AdminSpace,
  type AdminUpdateAgentRequest,
  type AdminUpdateSpaceRequest,
  type SpaceRole,
} from '@llmwiki/contracts';

import { recordAudit, type AuditActor } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { isId, newId } from '../ids.ts';
import { foldName, normalizeName } from './names.ts';
import { generateToken } from './tokens.ts';

export const OWNER_NOTE_MAX_LENGTH = 200;

const ADMIN: AuditActor = { kind: 'admin' };

const SPACE_COLUMNS = 'id, name, quota_bytes AS quotaBytes, used_bytes AS usedBytes, created_at AS createdAt';
const AGENT_COLUMNS =
  'id, name, owner_note AS ownerNote, quota_bytes AS quotaBytes, used_bytes AS usedBytes, created_at AS createdAt';

interface SpaceRow {
  id: string;
  name: string;
  quotaBytes: number | null;
  usedBytes: number;
  createdAt: string;
}

interface AgentRow extends SpaceRow {
  ownerNote: string;
}

interface GrantRow {
  spaceId: string;
  spaceName: string;
  role: SpaceRole;
}

interface CredentialRow {
  id: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

function checkQuota(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ApiError('invalid_request', '"quotaBytes" must be a non-negative integer or null');
  }
  return value;
}

function checkRole(value: unknown): SpaceRole {
  if (typeof value !== 'string' || !SPACE_ROLES.includes(value as SpaceRole)) {
    throw new ApiError('invalid_request', `"role" must be one of: ${SPACE_ROLES.join(', ')}`);
  }
  return value as SpaceRole;
}

function normalizeOwnerNote(raw: string): string {
  const note = raw.trim();
  if ([...note].length > OWNER_NOTE_MAX_LENGTH) {
    throw new ApiError('invalid_request', `"ownerNote" must be at most ${OWNER_NOTE_MAX_LENGTH} characters`);
  }
  // The note is printed in tables and copied into audit rows; a line break would forge a row.
  if (/[\u0000-\u001f\u007f]/.test(note)) {
    throw new ApiError('invalid_request', '"ownerNote" must not contain control characters');
  }
  return note;
}

/**
 * Spaces, agents, credentials and grants, as the admin sees them.
 *
 * Every mutation and its audit row share one transaction. Lookups take an id or a name.
 */
export class IdentityService {
  readonly #db: Db;
  readonly #clock: Clock;

  constructor(db: Db, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  // ---- Spaces ----

  createSpace(input: AdminCreateSpaceRequest): AdminSpace {
    const name = normalizeName(input.name, 'space');
    const quotaBytes = checkQuota(input.quotaBytes);
    return this.#db.write(() => {
      this.#assertNameFree('spaces', 'space', name);
      const id = newId('space');
      this.#db.run('INSERT INTO spaces (id, name, quota_bytes, created_at) VALUES (?, ?, ?, ?)', [
        id,
        name,
        quotaBytes,
        this.#clock(),
      ]);
      recordAudit(this.#db, this.#clock, {
        actor: ADMIN,
        action: 'space.create',
        spaceId: id,
        targetKind: 'space',
        targetId: id,
        detail: { name, quotaBytes },
      });
      return toSpace(this.#requireSpace(id));
    });
  }

  listSpaces(): AdminSpace[] {
    return this.#db.all<SpaceRow>(`SELECT ${SPACE_COLUMNS} FROM spaces ORDER BY name`).map(toSpace);
  }

  getSpace(ref: string): AdminSpace {
    return toSpace(this.#requireSpace(ref));
  }

  /** Renames and/or changes the quota. A field that already has the requested value is left alone. */
  updateSpace(ref: string, patch: AdminUpdateSpaceRequest): AdminSpace {
    const name = patch.name === undefined ? undefined : normalizeName(patch.name, 'space');
    const quotaBytes = patch.quotaBytes === undefined ? undefined : checkQuota(patch.quotaBytes);
    return this.#db.write(() => {
      const space = this.#requireSpace(ref);
      if (name !== undefined && name !== space.name) {
        this.#assertNameFree('spaces', 'space', name);
        this.#db.run('UPDATE spaces SET name = ? WHERE id = ?', [name, space.id]);
        recordAudit(this.#db, this.#clock, {
          actor: ADMIN,
          action: 'space.rename',
          spaceId: space.id,
          targetKind: 'space',
          targetId: space.id,
          detail: { from: space.name, to: name },
        });
      }
      if (quotaBytes !== undefined && quotaBytes !== space.quotaBytes) {
        this.#db.run('UPDATE spaces SET quota_bytes = ? WHERE id = ?', [quotaBytes, space.id]);
        recordAudit(this.#db, this.#clock, {
          actor: ADMIN,
          action: 'space.quota',
          spaceId: space.id,
          targetKind: 'space',
          targetId: space.id,
          detail: { from: space.quotaBytes, to: quotaBytes },
        });
      }
      return toSpace(this.#requireSpace(space.id));
    });
  }

  renameSpace(ref: string, name: string): AdminSpace {
    return this.updateSpace(ref, { name });
  }

  setSpaceQuota(ref: string, quotaBytes: number | null): AdminSpace {
    return this.updateSpace(ref, { quotaBytes });
  }

  // ---- Agents ----

  /** Creates the agent, its optional first grant and its first token together, or nothing at all. */
  createAgent(input: AdminCreateAgentRequest): AdminCreateAgentResponse {
    const name = normalizeName(input.name, 'agent');
    const ownerNote = normalizeOwnerNote(input.ownerNote ?? '');
    const quotaBytes = checkQuota(input.quotaBytes);
    const grant = input.grant ? { space: input.grant.space, role: checkRole(input.grant.role) } : undefined;
    const secret = generateToken();
    return this.#db.write(() => {
      this.#assertNameFree('agents', 'agent', name);
      const space = grant ? this.#requireSpace(grant.space) : undefined;
      const id = newId('agent');
      this.#db.run('INSERT INTO agents (id, name, owner_note, quota_bytes, created_at) VALUES (?, ?, ?, ?, ?)', [
        id,
        name,
        ownerNote,
        quotaBytes,
        this.#clock(),
      ]);
      recordAudit(this.#db, this.#clock, {
        actor: ADMIN,
        action: 'agent.create',
        targetKind: 'agent',
        targetId: id,
        detail: { name, ownerNote, quotaBytes },
      });
      const agent = this.#requireAgent(id);
      if (space && grant) this.#writeGrant(agent, space, grant.role);
      const credentialId = this.#insertCredential(agent, secret.hash);
      return {
        agent: this.#agentView(agent),
        token: { agentId: id, credentialId, token: secret.token },
      };
    });
  }

  listAgents(): AdminAgent[] {
    return this.#db.read(() =>
      this.#db.all<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents ORDER BY name`).map((row) => this.#agentView(row)),
    );
  }

  getAgent(ref: string): AdminAgent {
    return this.#db.read(() => this.#agentView(this.#requireAgent(ref)));
  }

  updateAgent(ref: string, patch: AdminUpdateAgentRequest): AdminAgent {
    const ownerNote = patch.ownerNote === undefined ? undefined : normalizeOwnerNote(patch.ownerNote);
    const quotaBytes = patch.quotaBytes === undefined ? undefined : checkQuota(patch.quotaBytes);
    return this.#db.write(() => {
      const agent = this.#requireAgent(ref);
      const detail: Record<string, string | number | null> = {};
      if (ownerNote !== undefined && ownerNote !== agent.ownerNote) {
        this.#db.run('UPDATE agents SET owner_note = ? WHERE id = ?', [ownerNote, agent.id]);
        detail.previousOwnerNote = agent.ownerNote;
        detail.ownerNote = ownerNote;
      }
      if (quotaBytes !== undefined && quotaBytes !== agent.quotaBytes) {
        this.#db.run('UPDATE agents SET quota_bytes = ? WHERE id = ?', [quotaBytes, agent.id]);
        detail.previousQuotaBytes = agent.quotaBytes;
        detail.quotaBytes = quotaBytes;
      }
      if (Object.keys(detail).length > 0) {
        recordAudit(this.#db, this.#clock, {
          actor: ADMIN,
          action: 'agent.update',
          targetKind: 'agent',
          targetId: agent.id,
          detail: { name: agent.name, ...detail },
        });
      }
      return this.#agentView(this.#requireAgent(agent.id));
    });
  }

  // ---- Credentials ----

  /** Adds a token to an agent. Rotation is: issue a new one, switch over, revoke the old one. */
  issueToken(agentRef: string): AdminIssuedToken {
    const secret = generateToken();
    return this.#db.write(() => {
      const agent = this.#requireAgent(agentRef);
      const credentialId = this.#insertCredential(agent, secret.hash);
      return { agentId: agent.id, credentialId, token: secret.token };
    });
  }

  /** Returns how many credentials changed state: 0 when it was already revoked. */
  revokeCredential(agentRef: string, credentialId: string): number {
    return this.#db.write(() => {
      const agent = this.#requireAgent(agentRef);
      const credential = this.#db.get<{ revokedAt: string | null }>(
        'SELECT revoked_at AS revokedAt FROM credentials WHERE id = ? AND agent_id = ?',
        [credentialId, agent.id],
      );
      if (!credential) throw new ApiError('not_found', `Agent "${agent.name}" has no credential ${credentialId}`);
      if (credential.revokedAt !== null) return 0;
      this.#revoke(agent, credentialId, false);
      return 1;
    });
  }

  revokeAllCredentials(agentRef: string): number {
    return this.#db.write(() => {
      const agent = this.#requireAgent(agentRef);
      const active = this.#db.all<{ id: string }>(
        'SELECT id FROM credentials WHERE agent_id = ? AND revoked_at IS NULL ORDER BY created_at, id',
        [agent.id],
      );
      for (const credential of active) this.#revoke(agent, credential.id, true);
      return active.length;
    });
  }

  // ---- Grants ----

  /** Sets the agent's role in a space; `null` removes the grant. */
  setGrant(agentRef: string, spaceRef: string, role: SpaceRole | null): AdminAgent {
    const wanted = role === null ? null : checkRole(role);
    return this.#db.write(() => {
      const agent = this.#requireAgent(agentRef);
      const space = this.#requireSpace(spaceRef);
      this.#writeGrant(agent, space, wanted);
      return this.#agentView(agent);
    });
  }

  // ---- Internals: all of these expect to run inside the caller's transaction ----

  #writeGrant(agent: AgentRow, space: SpaceRow, role: SpaceRole | null): void {
    const existing = this.#db.get<{ role: SpaceRole }>(
      'SELECT role FROM space_grants WHERE agent_id = ? AND space_id = ?',
      [agent.id, space.id],
    );
    const previousRole = existing?.role ?? null;
    if (previousRole === role) return;

    const at = this.#clock();
    if (role === null) {
      this.#db.run('DELETE FROM space_grants WHERE agent_id = ? AND space_id = ?', [agent.id, space.id]);
    } else if (existing) {
      this.#db.run('UPDATE space_grants SET role = ?, updated_at = ? WHERE agent_id = ? AND space_id = ?', [
        role,
        at,
        agent.id,
        space.id,
      ]);
    } else {
      this.#db.run(
        'INSERT INTO space_grants (agent_id, space_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        [agent.id, space.id, role, at, at],
      );
    }
    recordAudit(this.#db, this.#clock, {
      actor: ADMIN,
      action: role === null ? 'grant.remove' : 'grant.set',
      spaceId: space.id,
      targetKind: 'grant',
      targetId: agent.id,
      detail: { agentName: agent.name, spaceName: space.name, role, previousRole },
    });
  }

  #insertCredential(agent: AgentRow, tokenHash: string): string {
    const id = newId('credential');
    this.#db.run('INSERT INTO credentials (id, agent_id, token_hash, created_at) VALUES (?, ?, ?, ?)', [
      id,
      agent.id,
      tokenHash,
      this.#clock(),
    ]);
    recordAudit(this.#db, this.#clock, {
      actor: ADMIN,
      action: 'token.issue',
      targetKind: 'credential',
      targetId: id,
      detail: { agentId: agent.id, agentName: agent.name },
    });
    return id;
  }

  #revoke(agent: AgentRow, credentialId: string, all: boolean): void {
    this.#db.run('UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [
      this.#clock(),
      credentialId,
    ]);
    recordAudit(this.#db, this.#clock, {
      actor: ADMIN,
      action: 'token.revoke',
      targetKind: 'credential',
      targetId: credentialId,
      detail: { agentId: agent.id, agentName: agent.name, all },
    });
  }

  #assertNameFree(table: 'spaces' | 'agents', kind: 'space' | 'agent', name: string): void {
    if (this.#db.get(`SELECT 1 AS taken FROM ${table} WHERE name = ?`, [name])) {
      throw new ApiError('conflict', `${kind === 'space' ? 'A space' : 'An agent'} named "${name}" already exists`);
    }
  }

  #requireSpace(ref: string): SpaceRow {
    const row = this.#find<SpaceRow>('spaces', SPACE_COLUMNS, 'space', ref);
    if (!row) throw new ApiError('not_found', `No such space: ${ref}`);
    return row;
  }

  #requireAgent(ref: string): AgentRow {
    const row = this.#find<AgentRow>('agents', AGENT_COLUMNS, 'agent', ref);
    if (!row) throw new ApiError('not_found', `No such agent: ${ref}`);
    return row;
  }

  #find<T extends object>(table: 'spaces' | 'agents', columns: string, kind: 'space' | 'agent', ref: string): T | undefined {
    if (isId(ref, kind)) {
      const byId = this.#db.get<T>(`SELECT ${columns} FROM ${table} WHERE id = ?`, [ref]);
      if (byId) return byId;
    }
    return this.#db.get<T>(`SELECT ${columns} FROM ${table} WHERE name = ?`, [foldName(ref)]);
  }

  #agentView(agent: AgentRow): AdminAgent {
    const grants = this.#db.all<GrantRow>(
      `SELECT g.space_id AS spaceId, s.name AS spaceName, g.role AS role
         FROM space_grants g JOIN spaces s ON s.id = g.space_id
        WHERE g.agent_id = ?
        ORDER BY s.name`,
      [agent.id],
    );
    const credentials = this.#db.all<CredentialRow>(
      `SELECT id, created_at AS createdAt, last_used_at AS lastUsedAt, revoked_at AS revokedAt
         FROM credentials
        WHERE agent_id = ?
        ORDER BY created_at, id`,
      [agent.id],
    );
    return {
      id: agent.id,
      name: agent.name,
      ownerNote: agent.ownerNote,
      quotaBytes: agent.quotaBytes,
      usedBytes: agent.usedBytes,
      createdAt: agent.createdAt,
      grants: grants.map((row) => ({ spaceId: row.spaceId, spaceName: row.spaceName, role: row.role })),
      credentials: credentials.map((row) => ({
        id: row.id,
        createdAt: row.createdAt,
        lastUsedAt: row.lastUsedAt,
        revokedAt: row.revokedAt,
      })),
    };
  }
}

// Rows come back from the driver with a null prototype; hand out plain objects instead.
function toSpace(row: SpaceRow): AdminSpace {
  return {
    id: row.id,
    name: row.name,
    quotaBytes: row.quotaBytes,
    usedBytes: row.usedBytes,
    createdAt: row.createdAt,
  };
}
