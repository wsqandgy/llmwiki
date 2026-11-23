import type { Clock } from './clock.ts';
import { DbError, type Db } from './db/driver.ts';

export type AuditActor =
  /** The server owner, acting through the admin socket. */
  | { kind: 'admin' }
  /** The server itself, e.g. a cascade or a restore. */
  | { kind: 'system' }
  /** An agent. Name and owner note are copied in so later edits do not rewrite history. */
  | { kind: 'agent'; id: string; name: string; ownerNote: string };

export type AuditTargetKind = 'space' | 'agent' | 'credential' | 'grant' | 'raw' | 'wiki' | 'rules' | 'index';

export interface AuditEvent {
  actor: AuditActor;
  /** `<object>.<verb>`, for example `raw.import`, `token.revoke`, `wiki.hide`. */
  action: string;
  spaceId?: string;
  targetKind?: AuditTargetKind;
  targetId?: string;
  targetRev?: number;
  /** Compile request that caused the event, when there is one. */
  requestId?: string;
  /**
   * Small facts about the event: counts, roles, old and new state.
   *
   * Never document content, document paths or titles, tokens or token digests. Purging a
   * document must not require scrubbing the audit trail, and the trail must be safe to show
   * to the server owner in full.
   */
  detail?: Record<string, string | number | boolean | null>;
}

/**
 * Appends one audit row. Must be called inside the write transaction that performs the
 * action, so that the record and the change commit or roll back together.
 */
export function recordAudit(db: Db, clock: Clock, event: AuditEvent): void {
  if (!db.inTransaction) {
    throw new DbError('misuse', `Audit event "${event.action}" must be recorded inside the transaction that performs it`);
  }
  const actor = event.actor;
  db.run(
    `INSERT INTO audit_events
       (at, actor_kind, actor_id, actor_name, actor_owner_note, action,
        space_id, target_kind, target_id, target_rev, request_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      clock(),
      actor.kind,
      actor.kind === 'agent' ? actor.id : null,
      actor.kind === 'agent' ? actor.name : null,
      actor.kind === 'agent' ? actor.ownerNote : null,
      event.action,
      event.spaceId ?? null,
      event.targetKind ?? null,
      event.targetId ?? null,
      event.targetRev ?? null,
      event.requestId ?? null,
      JSON.stringify(event.detail ?? {}),
    ],
  );
}
