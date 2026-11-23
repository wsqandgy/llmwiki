/** Largest source accepted, measured on the stored form (UTF-8, no BOM, LF line endings). */
export const RAW_MAX_BYTES = 5 * 1024 * 1024;

/** `PUT /spaces/{spaceId}/raw/by-path` */
export interface RawImportRequest {
  /** Path relative to the import root, with forward slashes. */
  path: string;
  /** The Markdown text. */
  body: string;
  /**
   * Version the client saw before it started this import: 0 and 0 for a path it believes
   * is new. Fixed once per file and reused on every retry, so a retry can never overwrite
   * a version that somebody else wrote in between.
   */
  expectedRev: number;
  expectedStateSeq: number;
}

/**
 * - `created`: first version of a new path.
 * - `updated`: new version of an existing path.
 * - `skipped`: the stored content is already identical to this file.
 */
export type RawImportOutcome = 'created' | 'updated' | 'skipped';

export interface RawImportResponse {
  outcome: RawImportOutcome;
  rawId: string;
  path: string;
  title: string;
  rev: number;
  stateSeq: number;
  contentHash: string;
}

export interface RawSummary {
  rawId: string;
  path: string;
  title: string;
  /** Current revision. Grows only when the content changes. */
  rev: number;
  /** Grows on every change to the source, including archive and restore. */
  stateSeq: number;
  /** SHA-256 of the stored body, so a client can skip files that have not changed. */
  contentHash: string;
  bytes: number;
  updatedAt: string;
  /** False while the current revision has not been compiled yet. */
  compiled: boolean;
  /** In alphabetical order. */
  tags: string[];
}

/** `GET /spaces/{spaceId}/raw/{id}` and `GET /spaces/{spaceId}/raw/by-path` */
export interface RawDetail extends RawSummary {
  /** Revision of the returned body: the current one unless an older, still-cited revision was requested. */
  bodyRev: number;
  body: string;
}

/** `GET /spaces/{spaceId}/raw` */
export interface RawListResponse {
  items: RawSummary[];
  /** Pass as `cursor` to get the next page; null on the last page. */
  nextCursor: string | null;
}

// ---- Admin API ----

/** Identifies a source by id or by path. Exactly one of the two. */
export interface AdminRawRef {
  rawId?: string;
  path?: string;
}

/** `POST /admin/spaces/{space}/raw/archive` */
export interface AdminRawArchiveResponse {
  rawId: string;
  status: 'archived';
  stateSeq: number;
  /** Entries taken out of service because their current revision cites this source. */
  hiddenWikis: Array<{ wikiId: string; slug: string; stateSeq: number }>;
}

/** `POST /admin/spaces/{space}/raw/restore` */
export interface AdminRawRestoreResponse {
  rawId: string;
  status: 'active';
  stateSeq: number;
}

/** `POST /admin/spaces/{space}/raw/purge` */
export interface AdminRawPurgeRequest extends AdminRawRef {
  /** Also erase every wiki revision written from this source. */
  withEntries?: boolean;
}

/** Revisions of one entry erased by a purge. */
export interface AdminPurgedRevisions {
  wikiId: string;
  /** The slug after the purge: `purged-<wikiId>` once the current revision is gone. */
  slug: string;
  status: 'active' | 'hidden' | 'archived';
  stateSeq: number;
  /** Revisions erased by this call; empty when they had been erased before. */
  revs: number[];
  /** True when the current revision was erased: the entry is archived for good and its slug replaced. */
  retired: boolean;
}

export interface AdminRawPurgeResponse {
  rawId: string;
  status: 'purged';
  stateSeq: number;
  /** Versions erased by this call; 0 when the source had been purged before. */
  versions: number;
  /** Entries taken out of service because their current revision cites the source. */
  hiddenWikis: Array<{ wikiId: string; slug: string; stateSeq: number }>;
  /** Entries with revisions written from the source that still hold their text, which may repeat what was purged. */
  citingWikis: Array<{ wikiId: string; slug: string; status: 'active' | 'hidden' | 'archived'; revs: number[] }>;
  /** Filled when `withEntries` was given. */
  purgedWikis: AdminPurgedRevisions[];
}
