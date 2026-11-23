export interface WikiSummary {
  wikiId: string;
  slug: string;
  type: string;
  title: string;
  summary: string;
  rev: number;
  stateSeq: number;
  updatedAt: string;
  /** In alphabetical order. */
  tags: string[];
}

/** `GET /spaces/{spaceId}/wiki` */
export interface WikiListResponse {
  items: WikiSummary[];
  nextCursor: string | null;
}

export interface WikiSourceRef {
  rawId: string;
  path: string;
  /** Revision the entry was written from. */
  citedRev: number;
  currentRev: number;
  /** True when the source has changed since the entry cited it. */
  updated: boolean;
}

export interface WikiLinkRef {
  wikiId: string;
  slug: string;
  title: string;
  /** mention: a [[slug]] link in the body. related: a weak relation declared by the author. */
  linkType: 'mention' | 'related';
}

/** The other end of a typed relation. */
export interface WikiRelationRef {
  wikiId: string;
  slug: string;
  title: string;
  /** One of the relation types the compile rules define, e.g. `depends_on`. */
  type: string;
}

/** A typed relation this entry states, with the sources that support it. */
export interface WikiOutRelation extends WikiRelationRef {
  /** Each at the revision this entry cites, so that a relation can be quoted with its source on its own. */
  sources: Array<{ rawId: string; path: string; citedRev: number }>;
}

/** `GET /spaces/{spaceId}/wiki/{wikiId}` and `GET /spaces/{spaceId}/wiki/by-slug?slug=…` */
export interface WikiDetail extends WikiSummary {
  entityType: string | null;
  aliases: string[];
  /** Stable evidence value for entry types that require one, otherwise null. */
  evidence: string | null;
  judgment: string | null;
  body: string;
  rulesVersion: string;
  /** Who wrote the current revision, as recorded at the time. */
  author: { name: string; ownerNote: string };
  sources: WikiSourceRef[];
  /** Links from this entry to other active entries. */
  outLinks: WikiLinkRef[];
  /** Links from other active entries to this one. */
  inLinks: WikiLinkRef[];
  /** Typed relations from this entry to other active entries. */
  outRelations: WikiOutRelation[];
  /** Typed relations other active entries state about this one. */
  inRelations: WikiRelationRef[];
}

// ---- Admin API ----

/** Identifies an entry by id or by slug. Exactly one of the two. */
export interface AdminWikiRef {
  wikiId?: string;
  slug?: string;
}

/** `POST /admin/spaces/{space}/wiki/archive` and `…/restore` */
export interface AdminWikiStateResponse {
  wikiId: string;
  slug: string;
  status: 'active' | 'archived';
  stateSeq: number;
}

/**
 * `POST /admin/spaces/{space}/wiki/purge-revisions`; answers with `AdminPurgedRevisions`.
 * Exactly one of `revs` and `all`.
 */
export interface AdminWikiPurgeRequest extends AdminWikiRef {
  revs?: number[];
  all?: boolean;
}
