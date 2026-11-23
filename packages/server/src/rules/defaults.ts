import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RulesConfig } from '@llmwiki/contracts';

export const DEFAULT_RULES_VERSION = 'default-v1';

const RULES_DIR = join(import.meta.dirname, '..', '..', 'rules');

/**
 * The built-in rules exist in two languages that say the same thing and share one version.
 * The language of the rules does not decide the language of entries; it is the language the
 * people who maintain the knowledge base want to read the rules in.
 */
export const RULES_LANGUAGES = ['zh', 'en'] as const;
export type RulesLanguage = (typeof RULES_LANGUAGES)[number];
export const DEFAULT_RULES_LANGUAGE: RulesLanguage = 'zh';

const cachedText = new Map<RulesLanguage, string>();

/** The rules text shipped with this build. Read once: it is delivered with every compile context. */
export function defaultRulesText(language: RulesLanguage = DEFAULT_RULES_LANGUAGE): string {
  let text = cachedText.get(language);
  if (text === undefined) {
    text = readFileSync(join(RULES_DIR, `${DEFAULT_RULES_VERSION}.${language}.md`), 'utf8');
    cachedText.set(language, text);
  }
  return text;
}

/**
 * Thresholds and vocabularies the server enforces. They belong to the rules: changing any
 * of them changes what a draft has to look like, so it needs a new rules version.
 */
export const DEFAULT_RULES_CONFIG: RulesConfig = {
  rulesVersion: DEFAULT_RULES_VERSION,
  types: ['source_summary', 'concept', 'entity', 'comparison', 'strategy', 'manual'],
  entityTypes: ['system', 'module', 'api', 'metric', 'table', 'role', 'workflow', 'document'],
  evidence: {
    requiredFor: ['strategy'],
    values: {
      verified: { zh: '已验证', en: 'Verified' },
      in_use: { zh: '在用', en: 'In use' },
      trial: { zh: '试行中', en: 'On trial' },
      proposed: { zh: '建议（未验证）', en: 'Proposed' },
      pitfall: { zh: '踩坑', en: 'Pitfall' },
      deprecated: { zh: '已废弃', en: 'Deprecated' },
    },
  },
  relations: {
    types: {
      depends_on: { zh: '依赖', en: 'depends on' },
      part_of: { zh: '属于', en: 'is part of' },
      uses: { zh: '使用', en: 'uses' },
      causes: { zh: '导致', en: 'causes' },
      owned_by: { zh: '归属', en: 'is owned by' },
      similar_to: { zh: '相似', en: 'is similar to' },
      conflicts_with: { zh: '冲突', en: 'conflicts with' },
    },
    symmetric: ['similar_to', 'conflicts_with'],
    maxPerEntry: 20,
  },
  draft: { maxOperations: 5, maxSourceSummary: 1 },
  longSource: { singleModeMaxTokens: 24000, chunkTokenTarget: 12000, requireChunkNotes: true },
  checks: {
    shrink: { minPreviousChars: 400, ratio: 0.5, skipOnRebuild: true },
    operationBodyMinChars: { hard: 20, withTemplateOnly: 40 },
    placeholderBody: { sourceMinChars: 800, draftBodyMinChars: 200 },
    scaffoldMarkers: ['<!-- llmwiki-source-chunk', 'source_chunk_sha256:'],
    numericFactCoverage: { minSourceFacts: 20, errorRatio: 0.05, errorMaxCovered: 10, warningRatio: 0.15 },
    sectionCoverage: {
      minOwnTerms: 10,
      minCoveredShare: 0.25,
      errorMinSections: 4,
      errorMissingSections: 2,
      errorMissingShare: 0.3,
      errorAppliesTo: 'source_summary',
    },
    placeholders: { terms: ['待补充', '待完善', '此处填写', 'TODO', 'TBD'], skipCode: true, standaloneOnly: true },
    duplicate: { exactFields: ['title', 'aliases'], similarSameType: 0.7 },
    titleSummaryLimits: { titleMaxChars: 60, summaryMaxChars: 80 },
  },
};
