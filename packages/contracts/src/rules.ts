/**
 * Machine-readable half of the compile rules. The server enforces it; the CLI reads it from
 * the compile context to catch mistakes in a draft before anything is sent.
 */
export const INPUT_STATUSES = ['done', 'partial', 'no_output'] as const;
export type InputStatus = (typeof INPUT_STATUSES)[number];

export interface RulesConfig {
  rulesVersion: string;
  /** Entry types. `source_summary` is special: at most one per source, found by content only. */
  types: string[];
  /** Allowed `entityType` values for entries of type `entity`. */
  entityTypes: string[];
  evidence: {
    /** Entry types that must state how well-founded they are. */
    requiredFor: string[];
    /** Stable value → label per language. Entries store the value. */
    values: Record<string, { zh: string; en: string }>;
  };
  relations: {
    /** Relation type → label per language. Entries store the type. */
    types: Record<string, { zh: string; en: string }>;
    /** Types that read the same in both directions, such as "similar to". */
    symmetric: string[];
    /** Most typed relations one entry may state. */
    maxPerEntry: number;
  };
  draft: {
    /** Most entries one submission may write. */
    maxOperations: number;
    /** Most `source_summary` entries per source. */
    maxSourceSummary: number;
  };
  longSource: {
    /** Sources estimated above this many tokens are read in chunks. */
    singleModeMaxTokens: number;
    chunkTokenTarget: number;
    requireChunkNotes: boolean;
  };
  checks: {
    shrink: { minPreviousChars: number; ratio: number; skipOnRebuild: boolean };
    operationBodyMinChars: { hard: number; withTemplateOnly: number };
    placeholderBody: { sourceMinChars: number; draftBodyMinChars: number };
    scaffoldMarkers: string[];
    numericFactCoverage: { minSourceFacts: number; errorRatio: number; errorMaxCovered: number; warningRatio: number };
    sectionCoverage: {
      /** A section is judged when it has at least this many words of its own. */
      minOwnTerms: number;
      /** It counts as covered when at least this share of them occurs in the entries. */
      minCoveredShare: number;
      errorMinSections: number;
      errorMissingSections: number;
      errorMissingShare: number;
      errorAppliesTo: string;
    };
    placeholders: { terms: string[]; skipCode: boolean; standaloneOnly: boolean };
    duplicate: { exactFields: string[]; similarSameType: number };
    titleSummaryLimits: { titleMaxChars: number; summaryMaxChars: number };
  };
}

// ---- Admin API ----

/** `GET /admin/rules` */
export interface AdminRulesResponse {
  version: string;
  /** `builtin`: shipped with the server. `custom`: installed by the administrator. */
  origin: 'builtin' | 'custom';
  /** Language of the built-in text in use; null for custom rules. */
  language: 'zh' | 'en' | null;
  text: string;
  config: RulesConfig;
}

/** `PUT /admin/rules` */
export interface AdminReplaceRulesRequest {
  /** Must be new whenever the content changes: agents holding an older version are told to refetch. */
  version: string;
  text: string;
  /** Settings to change; everything else keeps the built-in value. */
  config?: Record<string, unknown>;
}
