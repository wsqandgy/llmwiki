/**
 * The draft directory: what the model writes and `compile apply` submits.
 *
 *   <NN-title>/meta.json   one entry: type, title, summary, sources, ...
 *   <NN-title>/body.md     its Markdown text
 *   inputs.json            what became of every source of the context
 *
 * Everything that can be checked without the server is checked here, and every problem is
 * collected, so one run tells the author all that has to be fixed.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

import { CliError, errnoOf, reasonOf } from '../errors.ts';
import { decodeUtf8, isPlainObject, sha256Hex } from '../files.ts';

const META_FILE = 'meta.json';
const BODY_FILE = 'body.md';
const INPUTS_FILE = 'inputs.json';

/** Keys of `meta.json`. With `body`, in this order, they are the fields of an operation. */
const META_KEYS = [
  'wikiId',
  'slug',
  'type',
  'entityType',
  'title',
  'summary',
  'evidence',
  'judgment',
  'aliases',
  'addSources',
  'removeSources',
  'related',
  'removeAliases',
  'removeRelated',
  'shrinkReason',
  'confirmNew',
  'relations',
  'removeRelations',
  'tags',
  'removeTags',
] as const;

export interface DraftProblem {
  /** Relative to the draft directory, with forward slashes. */
  file: string;
  message: string;
}

export interface Draft {
  /** Directory of each operation, in submission order. */
  names: string[];
  operations: CompileOperation[];
  inputs: CompileInput[];
  problems: DraftProblem[];
}

type Report = (message: string) => void;
type Json = Record<string, unknown>;

function quoted(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(', ');
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Reads a JSON object, reporting instead of throwing. */
function readObject(path: string, report: Report): Json | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    report(`cannot be read: ${reasonOf(error)}`);
    return undefined;
  }
  const text = decodeUtf8(bytes);
  if (text === undefined) {
    report('is not valid UTF-8');
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    report(`is not valid JSON: ${reasonOf(error)}`);
    return undefined;
  }
  if (!isPlainObject(value)) {
    report('must contain a JSON object');
    return undefined;
  }
  return value;
}

function checkTextList(meta: Json, key: string, report: Report): void {
  const value = meta[key];
  if (value !== undefined && !(Array.isArray(value) && value.every(isText))) {
    report(`"${key}" must be a list of non-empty strings`);
  }
}

function checkReasonList(meta: Json, key: string, subject: string, report: Report): void {
  const value = meta[key];
  if (value === undefined) return;
  const wellFormed =
    Array.isArray(value) &&
    value.every(
      (item) =>
        isPlainObject(item) &&
        Object.keys(item).every((name) => name === subject || name === 'reason') &&
        isText(item[subject]) &&
        isText(item['reason']),
    );
  if (!wellFormed) report(`"${key}" must be a list of {"${subject}": "...", "reason": "..."}`);
}

/** `relations` and `removeRelations`: the type must be one the rules define. */
function checkRelations(meta: Json, rules: RulesConfig, report: Report): void {
  // Rules fetched from a server that does not know typed relations have no such section.
  const types = Object.keys(rules.relations?.types ?? {});
  const known = (item: Json): boolean => typeof item['type'] === 'string' && types.includes(item['type']);
  const shape = (key: string, last: string, example: string, valid: (item: Json) => boolean): void => {
    const value = meta[key];
    if (value === undefined) return;
    const wellFormed =
      Array.isArray(value) &&
      value.every((item) => isPlainObject(item) && Object.keys(item).every((name) => ['type', 'target', last].includes(name)) && isText(item['target']) && valid(item));
    if (!wellFormed) {
      report(`"${key}" must be a list of ${example}`);
      return;
    }
    if (types.length === 0) report(`"${key}" cannot be used: the rules of this server define no relation types`);
    else if (!(value as Json[]).every(known)) report(`"${key}": "type" must be one of: ${types.join(', ')}`);
  };
  shape(
    'relations',
    'sources',
    '{"type": "...", "target": "<slug>", "sources": ["<rawId>"]}, each with at least one source that says so',
    (item) => Array.isArray(item['sources']) && item['sources'].length > 0 && item['sources'].every(isText),
  );
  shape('removeRelations', 'reason', '{"type": "...", "target": "<slug>", "reason": "..."}', (item) => isText(item['reason']));
}

function checkMeta(meta: Json, rules: RulesConfig, report: Report): void {
  const unknown = Object.keys(meta).filter((key) => !(META_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) {
    report(
      `unknown ${unknown.length === 1 ? 'key' : 'keys'} ${quoted(unknown)}` +
        `${unknown.includes('body') ? ' (the text belongs in body.md)' : ''}; allowed: ${META_KEYS.join(', ')}`,
    );
  }

  const type = meta['type'];
  if (typeof type !== 'string' || !rules.types.includes(type)) report(`"type" must be one of: ${rules.types.join(', ')}`);
  for (const key of ['title', 'summary']) {
    if (!isText(meta[key])) report(`"${key}" must be a non-empty string`);
  }

  const entityType = meta['entityType'];
  if (type === 'entity') {
    if (typeof entityType !== 'string' || !rules.entityTypes.includes(entityType)) {
      report(`an entry of type "entity" needs "entityType", one of: ${rules.entityTypes.join(', ')}`);
    }
  } else if (entityType !== undefined && !isText(entityType)) {
    report('"entityType" must be a non-empty string; leave the key out when it does not apply');
  }

  const evidence = meta['evidence'];
  const evidenceValues = Object.keys(rules.evidence.values);
  if (typeof type === 'string' && rules.evidence.requiredFor.includes(type)) {
    if (typeof evidence !== 'string' || !evidenceValues.includes(evidence)) {
      report(`an entry of type "${type}" needs "evidence", one of: ${evidenceValues.join(', ')}`);
    }
  } else if (evidence !== undefined && !isText(evidence)) {
    report('"evidence" must be a non-empty string; leave the key out when it does not apply');
  }

  for (const key of ['wikiId', 'slug', 'judgment', 'shrinkReason']) {
    if (meta[key] !== undefined && !isText(meta[key])) {
      report(`"${key}" must be a non-empty string; leave the key out when it does not apply`);
    }
  }
  for (const key of ['aliases', 'addSources', 'related', 'tags', 'removeTags']) checkTextList(meta, key, report);
  checkRelations(meta, rules, report);
  checkReasonList(meta, 'removeSources', 'rawId', report);
  checkReasonList(meta, 'removeAliases', 'alias', report);
  checkReasonList(meta, 'removeRelated', 'slug', report);

  const confirmNew = meta['confirmNew'];
  if (
    confirmNew !== undefined &&
    !(isPlainObject(confirmNew) && Object.keys(confirmNew).every((name) => name === 'reason') && isText(confirmNew['reason']))
  ) {
    report('"confirmNew" must be {"reason": "..."}');
  }

  const addSources = meta['addSources'];
  if (meta['wikiId'] === undefined && !(Array.isArray(addSources) && addSources.length > 0)) {
    report('a new entry (no "wikiId") must name the sources it is written from in "addSources"');
  }
}

/** Only what the draft set: an absent key stays absent, so the server applies its own defaults. */
function toOperation(meta: Json, body: string): CompileOperation {
  const operation: Json = {};
  for (const key of META_KEYS) {
    if (meta[key] !== undefined) operation[key] = meta[key];
    // `body` sits after `aliases`, as in the contract; the order has no meaning beyond stable bytes.
    if (key === 'aliases') operation['body'] = body;
  }
  return operation as unknown as CompileOperation;
}

function readBody(path: string, report: Report): string | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    report(`cannot be read: ${reasonOf(error)}`);
    return undefined;
  }
  const text = decodeUtf8(bytes);
  if (text === undefined) {
    report('is not valid UTF-8');
    return undefined;
  }
  const body = normalizeBody(text);
  if (body.trim() === '') {
    report('must not be empty');
    return undefined;
  }
  return body;
}

function readInputs(draftDir: string, manifest: CompileManifest, describeSource: (rawId: string) => string, report: Report): CompileInput[] {
  const path = join(draftDir, INPUTS_FILE);
  if (!isFile(path)) {
    report('is missing; it must mark every source of the context as done, partial or no_output');
    return [];
  }
  const entries = readObject(path, report);
  if (entries === undefined) return [];

  const inputs: CompileInput[] = [];
  const expected = new Set(manifest.raws.map((raw) => raw.rawId));
  // Manifest order, not file order: the same draft always assembles into the same request.
  for (const rawId of expected) {
    const entry = entries[rawId];
    if (entry === undefined) {
      report(`has no entry for source ${describeSource(rawId)}; mark it done, partial or no_output`);
      continue;
    }
    if (!isPlainObject(entry)) {
      report(`the entry for ${rawId} must be an object such as {"status": "done"}`);
      continue;
    }
    const unknown = Object.keys(entry).filter((key) => key !== 'status' && key !== 'reason');
    if (unknown.length > 0) report(`the entry for ${rawId} has unknown ${unknown.length === 1 ? 'key' : 'keys'} ${quoted(unknown)}; allowed: status, reason`);

    const status = entry['status'];
    const reason = entry['reason'];
    const statusValid = typeof status === 'string' && (INPUT_STATUSES as readonly string[]).includes(status);
    if (!statusValid) report(`the entry for ${rawId} needs "status", one of: ${INPUT_STATUSES.join(', ')}`);
    if (reason !== undefined && !isText(reason)) report(`the entry for ${rawId} has a "reason" that is not a non-empty string`);
    else if (status === 'no_output' && reason === undefined) report(`the entry for ${rawId} is "no_output" and needs a "reason"`);
    if (statusValid) inputs.push({ rawId, status: status as InputStatus, ...(isText(reason) ? { reason } : {}) });
  }
  for (const rawId of Object.keys(entries)) {
    if (!expected.has(rawId)) report(`names source ${rawId}, which is not part of this context`);
  }
  return inputs;
}

/**
 * Reads and checks a draft against the context it was written for. `describeSource` turns a
 * source id into something a person recognises.
 */
export function readDraft(
  draftDir: string,
  manifest: CompileManifest,
  rules: RulesConfig,
  describeSource: (rawId: string) => string = (rawId) => rawId,
): Draft {
  let entries;
  try {
    entries = readdirSync(draftDir, { withFileTypes: true });
  } catch (error) {
    const hint = errnoOf(error) === 'ENOENT' ? 'no such directory' : reasonOf(error);
    throw new CliError('file_error', `cannot read the draft directory ${draftDir}: ${hint}`);
  }

  const problems: DraftProblem[] = [];
  const reporter =
    (file: string): Report =>
    (message) =>
      void problems.push({ file, message });

  for (const stray of [META_FILE, BODY_FILE]) {
    if (isFile(join(draftDir, stray))) {
      reporter(stray)(`belongs inside a sub-directory of the draft, one per entry, such as 01-title/${stray}`);
    }
  }

  const names: string[] = [];
  const operations: CompileOperation[] = [];
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    // Code-unit order: the same on every platform and in every locale.
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const name of directories) {
    const metaPath = join(draftDir, name, META_FILE);
    const bodyPath = join(draftDir, name, BODY_FILE);
    const hasMeta = isFile(metaPath);
    const hasBody = isFile(bodyPath);
    if (!hasMeta && !hasBody) continue;
    if (!hasMeta || !hasBody) {
      reporter(`${name}/`)(`has ${hasMeta ? META_FILE : BODY_FILE} but no ${hasMeta ? BODY_FILE : META_FILE}; an entry needs both`);
      if (hasMeta) names.push(name);
      continue;
    }

    names.push(name);
    const before = problems.length;
    const meta = readObject(metaPath, reporter(`${name}/${META_FILE}`));
    if (meta !== undefined) checkMeta(meta, rules, reporter(`${name}/${META_FILE}`));
    const body = readBody(bodyPath, reporter(`${name}/${BODY_FILE}`));
    if (problems.length === before && meta !== undefined && body !== undefined) operations.push(toOperation(meta, body));
  }

  if (names.length > rules.draft.maxOperations) {
    reporter('.')(
      `has ${names.length} entries, and one submission may write at most ${rules.draft.maxOperations}. ` +
        'Keep the most useful ones, mark their source "partial" and compile the rest in another round',
    );
  }

  const inputs = readInputs(draftDir, manifest, describeSource, reporter(INPUTS_FILE));
  return { names, operations, inputs, problems };
}

/** The same content always gets the same id, so repeating a submission can never write twice. */
export function requestIdOf(manifest: CompileManifest, inputs: readonly CompileInput[], operations: readonly CompileOperation[]): string {
  return sha256Hex(canonicalJson({ manifest, inputs, operations }));
}

export function buildApplyRequest(manifest: CompileManifest, draft: Draft): CompileApplyRequest {
  return {
    requestId: requestIdOf(manifest, draft.inputs, draft.operations),
    manifest,
    inputs: draft.inputs,
    operations: draft.operations,
  };
}
