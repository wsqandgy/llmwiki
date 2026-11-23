/**
 * `GET /spaces/{spaceId}/status`: what needs attention in a space.
 *
 * Without `kind`, the first page of every list. With `kind` (and optionally `cursor`),
 * one list only. Needs write access, because hidden entries are listed.
 */
export const STATUS_KINDS = ['pending_raws', 'stale_wikis', 'hidden_wikis'] as const;
export type StatusKind = (typeof STATUS_KINDS)[number];

export interface StatusPage<T> {
  items: T[];
  /** Pass as `cursor` together with `kind` for the next page; null on the last page. */
  nextCursor: string | null;
}

/** A source whose current revision has not been compiled yet. */
export interface PendingRaw {
  rawId: string;
  path: string;
  title: string;
  rev: number;
  /** Last compiled revision; 0 when the source was never compiled. */
  processedRev: number;
  /**
   * Active entries already built from this source. Above zero, the source is not untouched:
   * an earlier round was marked partial, or the source changed after it was compiled.
   */
  entries: number;
  updatedAt: string;
}

/** An active entry that cites an older revision of a source than the current one. */
export interface StaleWiki {
  wikiId: string;
  slug: string;
  title: string;
  rev: number;
  updatedSources: Array<{ rawId: string; path: string; citedRev: number; currentRev: number }>;
}

/**
 * An entry taken out of service because a source it cites was withdrawn. Only its identity
 * is listed: its text may repeat withdrawn content.
 */
export interface HiddenWiki {
  wikiId: string;
  slug: string;
  type: string;
  reason: 'source_archived' | 'source_purged';
  /** Sources that are still valid; a recompile can be based on these. */
  validSources: Array<{ rawId: string; path: string }>;
  /** Sources that were archived or purged. */
  withdrawnSources: Array<{ rawId: string; status: 'archived' | 'purged' }>;
}

export interface StatusResponse {
  counts: { pendingRaws: number; staleWikis: number; hiddenWikis: number };
  pendingRaws?: StatusPage<PendingRaw>;
  staleWikis?: StatusPage<StaleWiki>;
  hiddenWikis?: StatusPage<HiddenWiki>;
}
