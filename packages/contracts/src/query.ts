export const QUERY_MAX_CHARS = 500;
export const QUERY_DEFAULT_LIMIT = 10;
export const QUERY_MAX_LIMIT = 30;
/** Source evidence is returned next to the wiki entries, never competing with them for places. */
export const QUERY_RAW_LIMIT = 5;

/** `POST /spaces/{spaceId}/query` */
export interface QueryRequest {
  query: string;
  /** Maximum number of wiki entries. */
  limit?: number;
  /**
   * Only entries and sources that carry every one of these tags. A tag also stands for
   * everything under it: `policy` finds `policy/hr`.
   */
  tags?: string[];
}

/** `POST /query`: search several spaces at once. */
export interface CrossSpaceQueryRequest extends QueryRequest {
  /**
   * Space ids, or `all` for every space the caller may read. The server intersects the list
   * with the caller's grants; spaces the caller cannot read are reported in `skippedSpaces`.
   */
  spaces: string[] | 'all';
}

export interface Excerpt {
  /** Headings enclosing the excerpt, outermost first. */
  headingPath: string[];
  text: string;
}

export interface QuerySource {
  rawId: string;
  path: string;
  /** Revision the entry was written from. */
  citedRev: number;
  currentRev: number;
  /** True when the source has changed since the entry cited it. */
  updated: boolean;
}

export interface QueryLink {
  wikiId: string;
  slug: string;
  title: string;
  linkType: 'mention' | 'related';
}

export interface QueryRelation {
  wikiId: string;
  slug: string;
  title: string;
  /** One of the relation types the compile rules define, e.g. `depends_on`. */
  type: string;
}

export interface QueryWikiHit {
  kind: 'wiki';
  spaceId: string;
  /** Named like everywhere else an entry is identified: receipts, `wiki get`, links. */
  wikiId: string;
  rev: number;
  slug: string;
  type: string;
  title: string;
  summary: string;
  /** Stable evidence value for entry types that require one, otherwise null. */
  evidence: string | null;
  judgment: string | null;
  excerpt: Excerpt;
  sources: QuerySource[];
  links: QueryLink[];
  /** Typed relations this entry states about other active entries. */
  relations: QueryRelation[];
  tags: string[];
  /**
   * Present when the entry did not match the query itself but is linked with one that did.
   * Such entries are context, listed after everything that matched. `direction` is seen
   * from the matching entry: `out` when it links to this one, `in` when this one links to it.
   * `relationType` names the relation when `linkType` is `relation`.
   */
  via?: {
    wikiId: string;
    slug: string;
    linkType: 'mention' | 'related' | 'relation';
    relationType?: string;
    direction: 'out' | 'in';
  };
}

export interface QueryRawHit {
  kind: 'raw';
  spaceId: string;
  rawId: string;
  rev: number;
  path: string;
  title: string;
  excerpt: Excerpt;
  tags: string[];
}

export interface QueryResponse {
  query: string;
  /** The query after conversational wrapping was removed; this is what was searched. */
  normalizedQuery: string;
  wikis: QueryWikiHit[];
  /** Up to five matching sources, including ones that have not been compiled yet. */
  raws: QueryRawHit[];
  /**
   * Only for a query written as separate terms ("年假 天数", "VPN password"), and only when
   * there are any: the terms that occur nowhere in the searched sources and entries. What
   * was found matches the other terms, so it may be about something else.
   */
  absentTerms?: string[];
  /** Only for cross-space queries: requested spaces that were left out because the caller cannot read them. */
  skippedSpaces?: string[];
}
