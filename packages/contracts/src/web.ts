/** Prefix of everything the web interface adds to the public port. */
export const WEB_PREFIX = '/web';

/** `GET /web/info`: what the sign-in page needs to know before anybody has signed in. */
export interface WebInfoResponse {
  serverVersion: string;
  /** False until the server's owner has set an administrator password on the server itself. */
  adminLogin: boolean;
}

/** `POST /web/login`: exactly one of the two. */
export interface WebLoginRequest {
  /** An agent's access token: the session then has what the token has. */
  token?: string;
  /** The administrator's password. */
  password?: string;
}

/** `POST /web/login` and `GET /web/session` */
export interface WebSessionResponse {
  kind: 'agent' | 'admin';
  /** The agent's name, or `administrator`. */
  name: string;
  /** To be sent back in the `X-LLMWiki-CSRF` header with every request that changes something. */
  csrf: string;
  /** When the session ends however much it is used. */
  expiresAt: string;
}

// ---- Admin API ----

/** `GET /admin/web` */
export interface AdminWebStatus {
  /** False when the server was started with `--no-web`. */
  enabled: boolean;
  adminPassword: boolean;
  sessions: { agent: number; admin: number };
}

/** `PUT /admin/web/password`. Without a password the server makes one up and returns it, once. */
export interface AdminSetWebPasswordRequest {
  password?: string;
}

export interface AdminSetWebPasswordResponse {
  /** Only when the server generated it. */
  password?: string;
  /** Administrator sessions that were signed out by the change. */
  sessionsEnded: number;
}

/** `DELETE /admin/web/password` */
export interface AdminClearWebPasswordResponse {
  removed: boolean;
  sessionsEnded: number;
}

/** `POST /admin/web/sessions/revoke` */
export interface AdminRevokeWebSessionsRequest {
  kind: 'agent' | 'admin' | 'all';
}

export interface AdminRevokeWebSessionsResponse {
  ended: number;
}

export interface AdminAuditEvent {
  id: number;
  at: string;
  actorKind: 'admin' | 'agent' | 'system';
  /** The agent's name as it was when the event was recorded. */
  actorName: string | null;
  action: string;
  spaceId: string | null;
  spaceName: string | null;
  targetKind: string | null;
  targetId: string | null;
  targetRev: number | null;
  /** Counts and states only; never document content. */
  detail: Record<string, string | number | boolean | null>;
}

/** `GET /admin/audit?space=…&limit=…&before=…`: newest first. */
export interface AdminAuditResponse {
  events: AdminAuditEvent[];
  /** Pass as `before` for the next, older page; null when there is none. */
  nextBefore: number | null;
}

/** `GET /admin/spaces/{space}/withdrawn`: what could be brought back. Purged content is not listed: it is gone. */
export interface AdminWithdrawnResponse {
  raws: Array<{ rawId: string; path: string; status: 'archived'; updatedAt: string }>;
  wikis: Array<{
    wikiId: string;
    slug: string;
    title: string;
    status: 'archived' | 'hidden';
    hiddenReason: 'source_archived' | 'source_purged' | null;
    updatedAt: string;
  }>;
  /** True when there is more than was listed. */
  truncated: boolean;
}
