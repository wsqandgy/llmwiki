/** `GET /admin/spaces/{space}/stats` */
export interface AdminSpaceStatsResponse {
  space: { id: string; name: string };
  storage: {
    raws: { active: number; archived: number; purged: number };
    rawVersions: number;
    wikis: { active: number; hidden: number; archived: number };
    wikiVersions: number;
    /** Logical bytes counted against the quota: every source version and wiki revision body. */
    contentBytes: number;
    quotaBytes: number | null;
  };
  /** One row per agent and UTC day, newest first. Query text is not recorded. */
  queries: Array<{
    agentId: string;
    agentName: string | null;
    day: string;
    queries: number;
    /** Queries that returned nothing from this space. */
    misses: number;
    averageMs: number;
    maxMs: number;
  }>;
}
