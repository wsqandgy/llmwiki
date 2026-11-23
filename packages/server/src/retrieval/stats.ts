import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';

export interface QueryStatsRow {
  spaceId: string;
  agentId: string;
  day: string;
  queries: number;
  misses: number;
  totalMs: number;
  maxMs: number;
}

const DEFAULT_FLUSH_INTERVAL_MS = 10_000;

/**
 * Counts queries per space, agent and UTC day: how many, how many found nothing, and how
 * long they took. The query text is never recorded here.
 *
 * Counts are buffered in memory and written in batches, so a read-only request never has
 * to wait for a write. A crash loses at most the last interval of statistics.
 */
export class QueryStatsRecorder {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #buckets = new Map<string, QueryStatsRow>();
  readonly #timer: NodeJS.Timeout | undefined;

  constructor(db: Db, clock: Clock, options: { flushIntervalMs?: number } = {}) {
    this.#db = db;
    this.#clock = clock;
    const interval = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    if (interval > 0) {
      this.#timer = setInterval(() => this.flush(), interval);
      // Statistics must never keep the process alive.
      this.#timer.unref();
    }
  }

  /** `spacesWithHits` are the searched spaces that contributed at least one result. */
  record(agentId: string, spaceIds: readonly string[], spacesWithHits: ReadonlySet<string>, elapsedMs: number): void {
    const day = this.#clock().slice(0, 10);
    const ms = Math.max(0, Math.round(elapsedMs));
    for (const spaceId of new Set(spaceIds)) {
      const key = `${spaceId}\u0000${agentId}\u0000${day}`;
      let bucket = this.#buckets.get(key);
      if (!bucket) {
        bucket = { spaceId, agentId, day, queries: 0, misses: 0, totalMs: 0, maxMs: 0 };
        this.#buckets.set(key, bucket);
      }
      bucket.queries += 1;
      if (!spacesWithHits.has(spaceId)) bucket.misses += 1;
      bucket.totalMs += ms;
      bucket.maxMs = Math.max(bucket.maxMs, ms);
    }
  }

  /** Writes buffered counts. On failure they stay buffered and go out with the next flush. */
  flush(): void {
    if (this.#buckets.size === 0) return;
    const pending = [...this.#buckets.values()];
    try {
      this.#db.write(() => {
        for (const bucket of pending) {
          this.#db.run(
            `INSERT INTO query_stats (space_id, agent_id, day, queries, misses, total_ms, max_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (space_id, agent_id, day) DO UPDATE SET
               queries = queries + excluded.queries,
               misses = misses + excluded.misses,
               total_ms = total_ms + excluded.total_ms,
               max_ms = max(max_ms, excluded.max_ms)`,
            [bucket.spaceId, bucket.agentId, bucket.day, bucket.queries, bucket.misses, bucket.totalMs, bucket.maxMs],
          );
        }
      });
      this.#buckets.clear();
    } catch {
      // Statistics are best-effort; never fail a caller because they could not be saved.
    }
  }

  /** Stored statistics for one space, newest day first. Flushes first so the answer is current. */
  read(spaceId: string, sinceDay = '0000-00-00'): QueryStatsRow[] {
    this.flush();
    return this.#db
      .all<QueryStatsRow>(
        `SELECT space_id AS spaceId, agent_id AS agentId, day, queries, misses, total_ms AS totalMs, max_ms AS maxMs
           FROM query_stats WHERE space_id = ? AND day >= ?
          ORDER BY day DESC, agent_id`,
        [spaceId, sinceDay],
      )
      .map((row) => ({ ...row }));
  }

  close(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.flush();
  }
}
