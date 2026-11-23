/**
 * Reads an untrusted compile submission into a checked, normalised form.
 *
 * Two stages, because of retries: `parseStructure` needs no knowledge of the rules, so a
 * request can be recognised as a repeat of an earlier, successful one (and answered with
 * its receipt) even after the rules have changed. `checkAgainstRules` then applies the
 * vocabulary and limits of the rules in force.
 */
import { createHash } from 'node:crypto';

import {
  INPUT_STATUSES,
  canonicalJson,
  normalizeBody,
  type CompileApplyRequest,
  type CompileInput,
  type CompileManifest,
  type CompileOperation,
  type InputStatus,
  type RulesConfig,
} from '@llmwiki/contracts';

import { ApiError } from '../errors.ts';
import { isId } from '../ids.ts';
import { normalizeTagList } from '../tags/service.ts';

const MAX_MANIFEST_ENTRIES = 64;
const MAX_OPERATIONS_HARD = 20;
const MAX_TITLE_CHARS = 200;
const MAX_SUMMARY_CHARS = 500;
const MAX_JUDGMENT_CHARS = 300;
const MAX_REASON_CHARS = 500;
const MAX_ALIASES = 30;
const MAX_ALIAS_CHARS = 100;
const MAX_LIST = 50;

type Plain = Record<string, unknown>;

function invalid(message: string): ApiError {
  return new ApiError('invalid_request', message);
}

function plain(value: unknown, what: string): Plain {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(`${what} must be a JSON object`);
  return value as Plain;
}

function onlyKeys(object: Plain, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw invalid(`${what} has an unknown field "${key}"`);
  }
}

function list(value: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw invalid(`${what} must be a list`);
  if (value.length > max) throw invalid(`${what} may have at most ${max} items`);
  return value;
}

function text(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string') throw invalid(`${what} must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') throw invalid(`${what} must not be empty`);
  if (Array.from(trimmed).length > max) throw invalid(`${what} must be at most ${max} characters`);
  return trimmed;
}

function optionalText(value: unknown, what: string, max: number): string | undefined {
  return value === undefined ? undefined : text(value, what, max);
}

function positiveInt(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid(`${what} must be a positive integer`);
  return value;
}

function id(value: unknown, what: string, kind: 'raw' | 'wiki' | 'space'): string {
  if (typeof value !== 'string' || !isId(value, kind)) throw invalid(`${what} must be a ${kind} id`);
  return value;
}

function parseManifest(spaceId: string, value: unknown): CompileManifest {
  const manifest = plain(value, '"manifest"');
  onlyKeys(manifest, ['spaceId', 'raws', 'wikis', 'rebuildWikiId', 'rulesVersion'], '"manifest"');
  if (manifest['spaceId'] !== spaceId) throw invalid('The manifest belongs to a different space than this request');

  const seenRaws = new Set<string>();
  const raws = list(manifest['raws'], '"manifest.raws"', MAX_MANIFEST_ENTRIES).map((entry, index) => {
    const item = plain(entry, `"manifest.raws[${index}]"`);
    onlyKeys(item, ['rawId', 'rev', 'stateSeq'], `"manifest.raws[${index}]"`);
    const rawId = id(item['rawId'], `"manifest.raws[${index}].rawId"`, 'raw');
    if (seenRaws.has(rawId)) throw invalid(`The manifest lists source ${rawId} twice`);
    seenRaws.add(rawId);
    return { rawId, rev: positiveInt(item['rev'], 'rev'), stateSeq: positiveInt(item['stateSeq'], 'stateSeq') };
  });
  const seenWikis = new Set<string>();
  const wikis = list(manifest['wikis'], '"manifest.wikis"', MAX_MANIFEST_ENTRIES).map((entry, index) => {
    const item = plain(entry, `"manifest.wikis[${index}]"`);
    onlyKeys(item, ['wikiId', 'rev', 'stateSeq'], `"manifest.wikis[${index}]"`);
    const wikiId = id(item['wikiId'], `"manifest.wikis[${index}].wikiId"`, 'wiki');
    if (seenWikis.has(wikiId)) throw invalid(`The manifest lists entry ${wikiId} twice`);
    seenWikis.add(wikiId);
    return { wikiId, rev: positiveInt(item['rev'], 'rev'), stateSeq: positiveInt(item['stateSeq'], 'stateSeq') };
  });
  const rebuildWikiId = manifest['rebuildWikiId'] === null ? null : id(manifest['rebuildWikiId'], '"manifest.rebuildWikiId"', 'wiki');
  if (rebuildWikiId !== null && !seenWikis.has(rebuildWikiId)) throw invalid('The manifest names a rebuild target it does not list');
  return { spaceId, raws, wikis, rebuildWikiId, rulesVersion: text(manifest['rulesVersion'], '"manifest.rulesVersion"', 64) };
}

function parseInputs(value: unknown, manifest: CompileManifest): CompileInput[] {
  const byRaw = new Map<string, CompileInput>();
  for (const [index, entry] of list(value, '"inputs"', MAX_MANIFEST_ENTRIES).entries()) {
    const what = `"inputs[${index}]"`;
    const item = plain(entry, what);
    onlyKeys(item, ['rawId', 'status', 'reason'], what);
    const rawId = id(item['rawId'], `${what}.rawId`, 'raw');
    const status = item['status'];
    if (typeof status !== 'string' || !INPUT_STATUSES.includes(status as InputStatus)) {
      throw invalid(`${what}.status must be one of: ${INPUT_STATUSES.join(', ')}`);
    }
    const reason = optionalText(item['reason'], `${what}.reason`, MAX_REASON_CHARS);
    if (status === 'no_output' && reason === undefined) {
      throw invalid(`${what}: a source marked "no_output" needs a reason`);
    }
    if (byRaw.has(rawId)) throw invalid(`"inputs" lists source ${rawId} twice`);
    byRaw.set(rawId, { rawId, status: status as InputStatus, ...(reason === undefined ? {} : { reason }) });
  }
  // Every source the agent was given must be accounted for, and nothing else.
  const inputs: CompileInput[] = [];
  for (const raw of manifest.raws) {
    const input = byRaw.get(raw.rawId);
    if (!input) throw invalid(`"inputs" says nothing about source ${raw.rawId}; mark it done, partial or no_output`);
    inputs.push(input);
    byRaw.delete(raw.rawId);
  }
  const extra = [...byRaw.keys()][0];
  if (extra !== undefined) throw invalid(`"inputs" names source ${extra}, which is not in the manifest`);
  return inputs;
}

function reasons<K extends string>(value: unknown, what: string, key: K, read: (raw: unknown, what: string) => string) {
  if (value === undefined) return undefined;
  return list(value, what, MAX_LIST).map((entry, index) => {
    const item = plain(entry, `${what}[${index}]`);
    onlyKeys(item, [key, 'reason'], `${what}[${index}]`);
    return {
      [key]: read(item[key], `${what}[${index}].${key}`),
      reason: text(item['reason'], `${what}[${index}].reason`, MAX_REASON_CHARS),
    } as Record<K, string> & { reason: string };
  });
}

const OPERATION_KEYS = [
  'wikiId', 'slug', 'type', 'entityType', 'title', 'summary', 'evidence', 'judgment', 'aliases', 'body',
  'addSources', 'removeSources', 'related', 'removeAliases', 'removeRelated', 'shrinkReason', 'confirmNew',
  'relations', 'removeRelations', 'tags', 'removeTags',
];

function parseRelations(value: unknown, what: string): NonNullable<CompileOperation['relations']> {
  return list(value, what, MAX_LIST).map((entry, index) => {
    const where = `${what}[${index}]`;
    const item = plain(entry, where);
    onlyKeys(item, ['type', 'target', 'sources'], where);
    const sources = list(item['sources'], `${where}.sources`, MAX_LIST).map((raw, at) => id(raw, `${where}.sources[${at}]`, 'raw'));
    if (sources.length === 0) {
      throw invalid(`${where}.sources must name at least one source that says so: a relation without evidence is not recorded`);
    }
    return {
      type: text(item['type'], `${where}.type`, 64),
      target: text(item['target'], `${where}.target`, 200),
      sources: [...new Set(sources)],
    };
  });
}

function parseRemoveRelations(value: unknown, what: string): NonNullable<CompileOperation['removeRelations']> {
  return list(value, what, MAX_LIST).map((entry, index) => {
    const where = `${what}[${index}]`;
    const item = plain(entry, where);
    onlyKeys(item, ['type', 'target', 'reason'], where);
    return {
      type: text(item['type'], `${where}.type`, 64),
      target: text(item['target'], `${where}.target`, 200),
      reason: text(item['reason'], `${where}.reason`, MAX_REASON_CHARS),
    };
  });
}

function parseOperation(value: unknown, index: number): CompileOperation {
  const what = `"operations[${index}]"`;
  const item = plain(value, what);
  onlyKeys(item, OPERATION_KEYS, what);

  const operation: CompileOperation = {
    type: text(item['type'], `${what}.type`, 64),
    title: text(item['title'], `${what}.title`, MAX_TITLE_CHARS),
    summary: text(item['summary'], `${what}.summary`, MAX_SUMMARY_CHARS),
    body: '',
  };
  if (typeof item['body'] !== 'string') throw invalid(`${what}.body must be a string`);
  operation.body = normalizeBody(item['body']).trim();
  if (operation.body === '') throw invalid(`${what}.body must not be empty`);
  if (operation.body.includes('\u0000')) throw invalid(`${what}.body is not text`);

  if (item['wikiId'] !== undefined) operation.wikiId = id(item['wikiId'], `${what}.wikiId`, 'wiki');
  const slug = optionalText(item['slug'], `${what}.slug`, 200);
  if (slug !== undefined) {
    if (operation.wikiId !== undefined) throw invalid(`${what}: an update cannot set "slug"; an entry's slug never changes`);
    operation.slug = slug;
  }
  const entityType = optionalText(item['entityType'], `${what}.entityType`, 64);
  if (entityType !== undefined) operation.entityType = entityType;
  const evidence = optionalText(item['evidence'], `${what}.evidence`, 64);
  if (evidence !== undefined) operation.evidence = evidence;
  const judgment = optionalText(item['judgment'], `${what}.judgment`, MAX_JUDGMENT_CHARS);
  if (judgment !== undefined) operation.judgment = judgment;

  if (item['aliases'] !== undefined) {
    operation.aliases = list(item['aliases'], `${what}.aliases`, MAX_ALIASES).map((alias, at) =>
      text(alias, `${what}.aliases[${at}]`, MAX_ALIAS_CHARS),
    );
  }
  if (item['addSources'] !== undefined) {
    const sources = list(item['addSources'], `${what}.addSources`, MAX_LIST).map((raw, at) =>
      id(raw, `${what}.addSources[${at}]`, 'raw'),
    );
    if (new Set(sources).size !== sources.length) throw invalid(`${what}.addSources lists a source twice`);
    operation.addSources = sources;
  }
  if (item['related'] !== undefined) {
    operation.related = list(item['related'], `${what}.related`, MAX_LIST).map((target, at) =>
      text(target, `${what}.related[${at}]`, 200),
    );
  }
  const removeSources = reasons(item['removeSources'], `${what}.removeSources`, 'rawId', (raw, where) => id(raw, where, 'raw'));
  if (removeSources) operation.removeSources = removeSources;
  const removeAliases = reasons(item['removeAliases'], `${what}.removeAliases`, 'alias', (raw, where) => text(raw, where, MAX_ALIAS_CHARS));
  if (removeAliases) operation.removeAliases = removeAliases;
  const removeRelated = reasons(item['removeRelated'], `${what}.removeRelated`, 'slug', (raw, where) => text(raw, where, 200));
  if (removeRelated) operation.removeRelated = removeRelated;

  const shrinkReason = optionalText(item['shrinkReason'], `${what}.shrinkReason`, MAX_REASON_CHARS);
  if (shrinkReason !== undefined) operation.shrinkReason = shrinkReason;
  if (item['confirmNew'] !== undefined) {
    const confirm = plain(item['confirmNew'], `${what}.confirmNew`);
    onlyKeys(confirm, ['reason'], `${what}.confirmNew`);
    operation.confirmNew = { reason: text(confirm['reason'], `${what}.confirmNew.reason`, MAX_REASON_CHARS) };
  }

  if (item['relations'] !== undefined) operation.relations = parseRelations(item['relations'], `${what}.relations`);
  if (item['removeRelations'] !== undefined) operation.removeRelations = parseRemoveRelations(item['removeRelations'], `${what}.removeRelations`);
  // Stored tidied, so that two spellings of one submission share a request digest.
  if (item['tags'] !== undefined) operation.tags = normalizeTagList(item['tags'], `${what}.tags`).map((tag) => tag.tag);
  if (item['removeTags'] !== undefined) operation.removeTags = normalizeTagList(item['removeTags'], `${what}.removeTags`).map((tag) => tag.tag);

  if (operation.wikiId === undefined) {
    if (!operation.addSources || operation.addSources.length === 0) {
      throw invalid(`${what}: a new entry must name the sources it is written from in "addSources"`);
    }
    for (const field of ['removeSources', 'removeAliases', 'removeRelated', 'removeRelations', 'removeTags', 'shrinkReason'] as const) {
      if (operation[field] !== undefined) throw invalid(`${what}: "${field}" only applies when updating an entry`);
    }
  } else if (operation.confirmNew !== undefined) {
    throw invalid(`${what}: "confirmNew" only applies when creating an entry`);
  }
  return operation;
}

export interface ParsedApply extends CompileApplyRequest {
  /** SHA-256 of the canonical form of everything except `requestId`. */
  digest: string;
}

/** Shape checks that do not depend on the rules in force. */
export function parseStructure(spaceId: string, value: unknown): ParsedApply {
  const body = plain(value, 'request body');
  onlyKeys(body, ['requestId', 'manifest', 'inputs', 'operations'], 'request body');
  const requestId = body['requestId'];
  if (typeof requestId !== 'string' || !/^[0-9a-f]{64}$/.test(requestId)) {
    throw invalid('"requestId" must be 64 lower-case hexadecimal characters');
  }
  const manifest = parseManifest(spaceId, body['manifest']);
  const inputs = parseInputs(body['inputs'], manifest);
  const operations = list(body['operations'], '"operations"', MAX_OPERATIONS_HARD).map(parseOperation);

  const targets = operations.flatMap((operation) => (operation.wikiId === undefined ? [] : [operation.wikiId]));
  if (new Set(targets).size !== targets.length) throw invalid('Two operations update the same entry; merge them into one');

  const digest = createHash('sha256').update(canonicalJson({ manifest, inputs, operations }), 'utf8').digest('hex');
  return { requestId, manifest, inputs, operations, digest };
}

/** Vocabulary and limits that come from the rules. */
export function checkAgainstRules(request: ParsedApply, config: RulesConfig): void {
  if (request.operations.length > config.draft.maxOperations) {
    throw invalid(
      `One submission may write at most ${config.draft.maxOperations} entries; this one has ${request.operations.length}. ` +
        'Submit the most useful ones, mark the source "partial", and compile the rest in another round.',
    );
  }
  request.operations.forEach((operation, index) => {
    const what = `"operations[${index}]"`;
    if (!config.types.includes(operation.type)) {
      throw invalid(`${what}.type must be one of: ${config.types.join(', ')}`);
    }
    if (operation.type === 'entity') {
      if (operation.entityType === undefined || !config.entityTypes.includes(operation.entityType)) {
        throw invalid(`${what}: an entity needs "entityType", one of: ${config.entityTypes.join(', ')}`);
      }
    } else if (operation.entityType !== undefined) {
      throw invalid(`${what}: "entityType" only applies to entries of type "entity"`);
    }
    const evidenceValues = Object.keys(config.evidence.values);
    if (config.evidence.requiredFor.includes(operation.type)) {
      if (operation.evidence === undefined || !evidenceValues.includes(operation.evidence)) {
        throw invalid(`${what}: a "${operation.type}" entry needs "evidence", one of: ${evidenceValues.join(', ')}`);
      }
    } else if (operation.evidence !== undefined) {
      throw invalid(`${what}: "evidence" only applies to: ${config.evidence.requiredFor.join(', ')}`);
    }
    const relationTypes = Object.keys(config.relations.types);
    for (const [at, relation] of [...(operation.relations ?? []), ...(operation.removeRelations ?? [])].entries()) {
      if (!relationTypes.includes(relation.type)) {
        throw invalid(`${what}: relation ${at + 1} has the type "${relation.type}"; it must be one of: ${relationTypes.join(', ')}`);
      }
    }
  });
}
