import type { Db } from './db/driver.ts';
import { ApiError } from './errors.ts';

interface Usage {
  quota: number | null;
  used: number;
}

/**
 * Adds `bytes` of stored content to the space's and the agent's usage, or throws
 * `quota_exceeded` and changes nothing.
 *
 * Usage counts logical bytes: the UTF-8 size of every source version and wiki revision
 * body, not indexes or bookkeeping. Call inside the write transaction that stores the
 * content: the check and the content then commit together, so two writers cannot both
 * slip under the limit and a retried request is never charged twice.
 */
export function chargeBytes(db: Db, spaceId: string, agentId: string, bytes: number): void {
  if (bytes === 0) return;
  const space = db.get<Usage>('SELECT quota_bytes AS quota, used_bytes AS used FROM spaces WHERE id = ?', [spaceId]);
  const agent = db.get<Usage>('SELECT quota_bytes AS quota, used_bytes AS used FROM agents WHERE id = ?', [agentId]);
  if (!space || !agent) throw new ApiError('not_found', 'The space or the agent no longer exists');

  for (const [scope, usage] of [['space', space], ['agent', agent]] as const) {
    if (usage.quota !== null && usage.used + bytes > usage.quota) {
      throw new ApiError('quota_exceeded', `This write would exceed the ${scope}'s storage quota`, {
        scope,
        quotaBytes: usage.quota,
        usedBytes: usage.used,
        requestedBytes: bytes,
      });
    }
  }
  db.run('UPDATE spaces SET used_bytes = used_bytes + ? WHERE id = ?', [bytes, spaceId]);
  db.run('UPDATE agents SET used_bytes = used_bytes + ? WHERE id = ?', [bytes, agentId]);
}

/**
 * Gives back `bytes` of usage after content was purged. Call inside the transaction that
 * erases the content. Never goes below zero.
 */
export function releaseBytes(db: Db, spaceId: string, agentId: string, bytes: number): void {
  if (bytes === 0) return;
  db.run('UPDATE spaces SET used_bytes = MAX(used_bytes - ?, 0) WHERE id = ?', [bytes, spaceId]);
  db.run('UPDATE agents SET used_bytes = MAX(used_bytes - ?, 0) WHERE id = ?', [bytes, agentId]);
}
