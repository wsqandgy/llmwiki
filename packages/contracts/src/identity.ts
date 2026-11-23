/** What an agent may do in one space. `write` implies `read`. */
export const SPACE_ROLES = ['read', 'write'] as const;
export type SpaceRole = (typeof SPACE_ROLES)[number];

/** Short name reserved for cross-space queries; it can never be a space name. */
export const RESERVED_SPACE_NAME = 'all';

/** One entry of `GET /api/v1/spaces`: only spaces the caller is granted. */
export interface SpaceSummary {
  id: string;
  name: string;
  role: SpaceRole;
}

export interface SpacesListResponse {
  spaces: SpaceSummary[];
}

// ---- Admin API (served only on the Unix socket inside the data directory) ----

export interface AdminCreateSpaceRequest {
  name: string;
  /** Logical-byte quota; omitted or null means unlimited. */
  quotaBytes?: number | null;
}

export interface AdminSpace {
  id: string;
  name: string;
  quotaBytes: number | null;
  usedBytes: number;
  createdAt: string;
}

export interface AdminSpacesListResponse {
  spaces: AdminSpace[];
}

/** `PATCH /admin/spaces/:space`. At least one field must be present. */
export interface AdminUpdateSpaceRequest {
  name?: string;
  /** null removes the quota. */
  quotaBytes?: number | null;
}

export interface AdminCreateAgentRequest {
  name: string;
  /** Who this agent belongs to (a name or contact). Shown next to the agent in audit records. */
  ownerNote?: string;
  /** Optional grant issued together with the agent. */
  grant?: { space: string; role: SpaceRole };
  quotaBytes?: number | null;
}

export interface AdminAgent {
  id: string;
  name: string;
  ownerNote: string;
  quotaBytes: number | null;
  usedBytes: number;
  createdAt: string;
  grants: Array<{ spaceId: string; spaceName: string; role: SpaceRole }>;
  credentials: Array<{ id: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }>;
}

export interface AdminAgentsListResponse {
  agents: AdminAgent[];
}

/** `PATCH /admin/agents/:agent`. At least one field must be present. */
export interface AdminUpdateAgentRequest {
  ownerNote?: string;
  /** null removes the quota. */
  quotaBytes?: number | null;
}

/** The plaintext token appears only here, once. The server stores a digest. */
export interface AdminIssuedToken {
  agentId: string;
  credentialId: string;
  token: string;
}

export interface AdminCreateAgentResponse {
  agent: AdminAgent;
  token: AdminIssuedToken;
}

export interface AdminSetGrantRequest {
  space: string;
  /** null removes the grant. */
  role: SpaceRole | null;
}

/** `POST /admin/agents/:agent/tokens/revoke`: one credential, or every credential of the agent. */
export type AdminRevokeTokensRequest = { credentialId: string } | { all: true };

export interface AdminRevokeTokensResponse {
  /** Credentials that changed state. Revoking an already revoked credential counts as 0. */
  revoked: number;
}
