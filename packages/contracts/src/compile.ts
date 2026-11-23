import type { InputStatus, RulesConfig } from './rules.ts';
import type { TagUsage } from './tags.ts';

export const COMPILE_MAX_RAWS = 10;
export const COMPILE_MAX_RAW_BYTES = 10 * 1024 * 1024;
export const COMPILE_APPLY_MAX_BYTES = 2 * 1024 * 1024;

/**
 * What a compile context saw, down to the version. The CLI stores it and sends it back
 * unchanged with the submission; the model never reads or writes it.
 *
 * It grants nothing. It only lets the server detect that something changed between reading
 * and writing, so it needs no signature: a forged manifest is simply checked against the
 * real state and rejected.
 */
export interface CompileManifest {
  spaceId: string;
  raws: Array<{ rawId: string; rev: number; stateSeq: number }>;
  wikis: Array<{ wikiId: string; rev: number; stateSeq: number }>;
  rebuildWikiId: string | null;
  rulesVersion: string;
}

/** `POST /spaces/{spaceId}/compile/context` */
export interface CompileContextRequest {
  /** Sources to compile. May be empty when `wikiIds` or `rebuildWikiId` is given: their sources are used. */
  rawIds?: string[];
  /** Existing entries to update; they are included as candidates in full. */
  wikiIds?: string[];
  /** A hidden entry to rewrite from its remaining valid sources. */
  rebuildWikiId?: string;
}

export interface CompileContextRaw {
  rawId: string;
  path: string;
  title: string;
  rev: number;
  bytes: number;
  body: string;
  /** Entries whose current revision already cites this source, so a later round does not repeat them. */
  builtWikis: Array<{ wikiId: string; slug: string; type: string; title: string }>;
}

export type CandidateReason = 'requested' | 'cites_source' | 'same_content' | 'title_match' | 'body_match';

export interface CompileContextCandidate {
  wikiId: string;
  slug: string;
  rev: number;
  type: string;
  entityType: string | null;
  title: string;
  aliases: string[];
  summary: string;
  evidence: string | null;
  judgment: string | null;
  sources: Array<{ rawId: string; path: string; rev: number }>;
  /** Slugs of the entries this one lists as weakly related. */
  related: string[];
  /** Typed relations the entry states; `target` is a slug, `sources` are source ids. */
  relations: CompileRelation[];
  tags: string[];
  /**
   * The full Markdown, or null when it was left out to keep the context small. An entry
   * must be read in full (`wiki get`) before it is updated.
   */
  body: string | null;
  /** Why the server offers this entry. */
  reason: CandidateReason;
}

/** Identity of the entry being rebuilt. Its old text is deliberately not included. */
export interface CompileRebuildTarget {
  wikiId: string;
  slug: string;
  type: string;
  entityType: string | null;
  /** Sources that are still valid; their text is in `raws`. */
  validSources: Array<{ rawId: string; path: string }>;
  /** Number of cited sources that were withdrawn and will be dropped. */
  withdrawnSources: number;
}

export interface CompileContextResponse {
  manifest: CompileManifest;
  rules: { version: string; text: string; config: RulesConfig };
  raws: CompileContextRaw[];
  candidates: CompileContextCandidate[];
  rebuild: CompileRebuildTarget | null;
  /** The tags most used in the space, to reuse before inventing new ones. */
  tags: TagUsage[];
}

/** "This entry <type> that one", and the sources that say so. */
export interface CompileRelation {
  /** One of the relation types in the rules, e.g. `depends_on`. */
  type: string;
  /** Slug of the other entry: an active entry of the space, or one written in the same submission. */
  target: string;
  /** Ids of the sources that support the relation. Each must be a source of this entry. */
  sources: string[];
}

/** One entry to create or update, as assembled by the CLI from `meta.json` and `body.md`. */
export interface CompileOperation {
  /** Present: update this entry (its slug stays). Absent: create a new entry. */
  wikiId?: string;
  /** New entries only. Defaults to the normalised title. */
  slug?: string;
  type: string;
  entityType?: string;
  title: string;
  summary: string;
  evidence?: string;
  judgment?: string;
  /** Added to the entry's existing aliases; nothing is removed unless listed in `removeAliases`. */
  aliases?: string[];
  body: string;
  /** Sources whose content this entry uses. Must be in the manifest or cited by a candidate. */
  addSources?: string[];
  removeSources?: Array<{ rawId: string; reason: string }>;
  /** Slugs of weakly related entries; merged with the existing ones. */
  related?: string[];
  removeAliases?: Array<{ alias: string; reason: string }>;
  removeRelated?: Array<{ slug: string; reason: string }>;
  /**
   * Typed relations to other entries. Merged with the existing ones: stating a relation
   * again adds its sources to those already recorded.
   */
  relations?: CompileRelation[];
  removeRelations?: Array<{ type: string; target: string; reason: string }>;
  /** Added to the entry's tags; nothing is taken off unless listed in `removeTags`. */
  tags?: string[];
  removeTags?: string[];
  /** Why the body became much shorter. Without it a large shrink is rejected. */
  shrinkReason?: string;
  /** Set after a `possible_duplicate` answer when this really is a different topic. */
  confirmNew?: { reason: string };
}

export interface CompileInput {
  rawId: string;
  /** done: fully compiled. partial: more topics remain. no_output: nothing worth keeping (give a reason). */
  status: InputStatus;
  reason?: string;
}

/** `POST /spaces/{spaceId}/compile/apply` */
export interface CompileApplyRequest {
  /**
   * 64 hexadecimal characters chosen by the client; the CLI uses the SHA-256 of the
   * canonical JSON of `{ manifest, inputs, operations }`. Sending the same id with the same
   * content again returns the original receipt instead of writing twice.
   */
  requestId: string;
  manifest: CompileManifest;
  /** One entry for every source in the manifest. */
  inputs: CompileInput[];
  operations: CompileOperation[];
}

export interface CompileReceiptObject {
  wikiId: string;
  slug: string;
  rev: number;
  stateSeq: number;
  outcome: 'created' | 'updated' | 'rebuilt';
  /** `path` is filled in when the receipt is read, and left out once a source has been purged. */
  sources: Array<{ rawId: string; rev: number; path?: string }>;
  /** Weakly related entries dropped because they are no longer active. */
  droppedRelated?: string[];
  /**
   * Typed relations that were not carried over: the other entry is no longer active
   * (`target_withdrawn`), or none of the sources that supported the relation is a source
   * of the entry any more (`no_source_left`).
   */
  droppedRelations?: Array<{ type: string; target: string; reason: 'target_withdrawn' | 'no_source_left' }>;
}

export interface CompileWarning {
  code: string;
  message: string;
  /** Index into `operations`, when the warning is about one entry. */
  operation?: number;
  /** The source the warning is about, for coverage warnings. */
  rawId?: string;
  /**
   * Headings of the source sections concerned. Only in the answer to the submission itself:
   * a stored receipt leaves them out, so that it never repeats text of a source.
   */
  sections?: string[];
}

/**
 * What `details.check` of a `content_rejected` error can say. Next to it, `details` carries
 * `operation` (index of the entry) or `rawId` (the source), whichever the check is about.
 *
 *   body_too_short      the entry says too little to be an entry
 *   body_template_only  headings and little else
 *   unknown_link        `[[slug]]`, `related` or a relation names no active entry (`details.target`)
 *   self_link           the entry links to itself
 *   scaffold_marker     the body repeats a trace of the reading process (`details.marker`)
 *   placeholder         a line or section holds only a placeholder (`details.term`, `details.line`)
 *   draft_too_thin      a substantial source is marked done but the entries barely say anything
 *   numeric_coverage    almost none of the source's figures made it into the entries
 *                       (`details.sourceFacts`, `details.coveredFacts`)
 *   section_coverage    the overview leaves out a large part of the source (`details.sections`)
 */
export const CONTENT_CHECKS = [
  'body_too_short',
  'body_template_only',
  'unknown_link',
  'self_link',
  'scaffold_marker',
  'placeholder',
  'draft_too_thin',
  'numeric_coverage',
  'section_coverage',
] as const;
export type ContentCheck = (typeof CONTENT_CHECKS)[number];

/** Result of a submission; also `GET /spaces/{spaceId}/compile/receipts/{requestId}`. */
export interface CompileReceipt {
  requestId: string;
  spaceId: string;
  rulesVersion: string;
  objects: CompileReceiptObject[];
  /** What the submission said about each source it was based on. */
  inputs: Array<{ rawId: string; status: InputStatus; path?: string }>;
  /** Sources whose compiled revision advanced (`done` and `no_output` inputs). */
  processed: Array<{ rawId: string; rev: number; path?: string }>;
  warnings: CompileWarning[];
  createdAt: string;
}
