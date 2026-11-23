import { resolve } from 'node:path';

import { COMPILE_APPLY_MAX_BYTES, normalizeBody, type CompileContextRequest, type CompileContextResponse, type CompileOperation, type CompileReceipt, type CompileReceiptObject, type RawDetail, type WikiDetail, type QueryResponse } from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import {
  checkOutputDir,
  readContextIndex,
  readContextRules,
  writeContextDir,
  type ContextIndex,
  type ContextRawEntry,
} from '../compile/context-dir.ts';
import { buildApplyRequest, readDraft } from '../compile/draft.ts';
import { checkNotes, noteProblems, type SourceNotes } from '../compile/notes.ts';
import { CliError, UsageError } from '../errors.ts';
import { isPlainObject } from '../files.ts';
import { count, describeDetails, err, out, printJson } from '../io.ts';
import { foldName, openSession, resolveSpace, spaceName, spacePath, type Session } from '../session.ts';

// ---- compile context ----

function describeChunks(raw: ContextRawEntry): string[] {
  const chunks = raw.chunks;
  if (chunks === undefined) return [];
  const first = chunks[0]!;
  const reused = chunks.filter((chunk) => chunk.noteStatus === 'reused').length;
  const last = chunks[chunks.length - 1]!.file.split('/').pop();
  const notesDir = first.note.slice(0, first.note.lastIndexOf('/') + 1);
  return [
    `      long (about ${raw.estimatedTokens} tokens): laid out in ${chunks.length} chunks, ${first.file} to ${last}; notes go in ${notesDir} ` +
      (reused === 0 ? '(none written yet)' : `(${reused} of ${chunks.length} kept from the earlier context)`),
  ];
}

function describeContext(dir: string, index: ContextIndex): string {
  const withText = index.candidates.filter((candidate) => candidate.file !== null).length;
  const lines = [
    `Wrote the compile context to ${dir}`,
    `  Space:       ${index.space.name ?? index.space.id}${index.space.name === null ? '' : ` (${index.space.id})`}`,
    `  Rules:       ${index.rulesVersion} (at most ${count(index.limits.maxOperations, 'entry', 'entries')} per submission)`,
    `  Sources:     ${index.raws.length}`,
    ...index.raws.flatMap((raw) => [`    ${raw.file}  ${raw.path}@${raw.rev}  ${raw.bytes} bytes`, ...describeChunks(raw)]),
    `  Candidates:  ${index.candidates.length}${index.candidates.length === 0 ? '' : ` (${withText} with full text)`}`,
    ...index.candidates.map(
      (candidate) =>
        `    ${candidate.file ?? `(summary only; read it with "llmwiki wiki get ${candidate.wikiId}" before updating it)`}  ` +
        `${candidate.slug}  [${candidate.type}]  ${candidate.reason}`,
    ),
  ];
  if (index.rebuild !== null) lines.push(`  Rebuild:     ${index.rebuild.slug} (${index.rebuild.wikiId})`);
  if (index.raws.some((raw) => raw.chunks !== undefined)) {
    lines.push(
      'Read context.json and rules.md first. A source laid out in chunks is too long to take in at once:',
      'read its chunks in order and, after each one, write what it says under the first line of its note file. Then run:',
      `  llmwiki compile notes --context ${dir}`,
      'until it passes. Only then write a draft directory from the notes, and run:',
    );
  } else lines.push('Read context.json and rules.md first. Write a draft directory, then run:');
  lines.push(`  llmwiki compile apply --context ${dir} --draft DRAFT_DIR`);
  return lines.join('\n');
}

export async function compileContext(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const rawIds = options['raw-id'] ?? [];
  const rawPaths = options['raw-path'] ?? [];
  const wikiIds = options['wiki-id'] ?? [];
  const rebuildWikiId = options['rebuild-wiki'];
  if (options.out === undefined) throw new UsageError('--out DIR is required');
  if (rawIds.length + rawPaths.length + wikiIds.length === 0 && rebuildWikiId === undefined) {
    throw new UsageError('name what to compile: --raw-id ID, --raw-path P, --wiki-id ID or --rebuild-wiki ID');
  }
  const dir = options.out;
  // Before anything is fetched: a refusal must not cost a round trip, and must not depend on one.
  checkOutputDir(dir, options.force === true);

  const space = await resolveSpace(session);
  const resolved = [...rawIds];
  for (const path of rawPaths) {
    const raw = await session.client.request<RawDetail>('GET', `${spacePath(space.id)}/raw/by-path`, { query: { path } });
    resolved.push(raw.rawId);
  }
  const uniqueRawIds = [...new Set(resolved)];

  const request: CompileContextRequest = {
    ...(uniqueRawIds.length === 0 ? {} : { rawIds: uniqueRawIds }),
    ...(wikiIds.length === 0 ? {} : { wikiIds: [...new Set(wikiIds)] }),
    ...(rebuildWikiId === undefined ? {} : { rebuildWikiId }),
  };
  const response = await session.client.request<CompileContextResponse>('POST', `${spacePath(space.id)}/compile/context`, {
    body: request,
  });

  const index = writeContextDir(
    dir,
    response,
    { id: space.id, name: (await spaceName(session, space)) ?? null },
    io.now?.() ?? new Date(),
  );
  // The full response repeats every source; the index is what a caller needs to go on.
  if (options.json) printJson(io, { dir: resolve(dir), context: index });
  else out(io, describeContext(dir, index));
  return 0;
}

// ---- compile notes ----

function writtenNotes(source: SourceNotes): string {
  const written = source.chunks.filter((chunk) => chunk.status === 'ok').length;
  return `${source.path}@${source.rev}: ${written} of ${count(source.chunks.length, 'chunk note')} written`;
}

/** The failure of `compile notes`, and of `compile apply` when it finds the notes unfinished. */
function notesIncomplete(contextDir: string, index: ContextIndex, sources: readonly SourceNotes[], sent: string): CliError | undefined {
  const problems = noteProblems(index, sources);
  if (problems.length === 0) return undefined;
  const total = sources.reduce((sum, source) => sum + source.chunks.length, 0);
  const message = `${problems.length} of ${count(total, 'chunk note')} in ${contextDir} ${problems.length === 1 ? 'is' : 'are'} not written${sent}`;
  return new CliError('notes_incomplete', message, {
    details: { problems },
    detailLines: sources.flatMap((source) => [
      writtenNotes(source),
      ...problems.filter((problem) => problem.rawId === source.rawId).map((problem) => `  ${problem.file}: ${problem.message}`),
    ]),
  });
}

/**
 * A submission goes to the space its context was fetched from, so there is nothing for
 * `--space` to choose. An agent told to name the space with every command names it here
 * too, and is right to: the option is accepted when it says the same as the context, and
 * refused when it would send the draft somewhere the context is not from.
 */
function assertContextSpace(given: string | undefined, index: ContextIndex, contextDir: string): void {
  if (given === undefined) return;
  const { id, name } = index.space;
  if (given === id || (name !== null && foldName(given) === foldName(name))) return;
  throw new CliError('space_mismatch', `--space names "${given}", but the context in ${contextDir} was fetched from the space ${name === null ? id : `"${name}" (${id})`}`, {
    hints: [
      'A draft is submitted to the space its context came from. Leave --space out, or fetch a context in the other space with "llmwiki compile context --space …".',
    ],
  });
}

export async function compileNotes(invocation: Invocation): Promise<number> {
  const { io, options } = invocation;
  if (options.context === undefined) throw new UsageError('--context DIR is required');
  const contextDir = options.context;
  const index = readContextIndex(contextDir);
  assertContextSpace(options.space, index, contextDir);
  const sources = checkNotes(contextDir, index);

  const failure = notesIncomplete(contextDir, index, sources, '');
  if (failure) {
    failure.hints.push(`Write the notes listed, then run "llmwiki compile notes --context ${contextDir}" again. Write the draft only when it passes.`);
    throw failure;
  }
  if (options.json) printJson(io, { complete: true, sources });
  else if (sources.length === 0) out(io, 'No source of this context is laid out in chunks, so there are no notes to write.');
  else {
    out(
      io,
      [
        ...sources.map(writtenNotes),
        'Every chunk has its note. Write the draft from the notes, going back to a chunk where a detail is needed, then run:',
        `  llmwiki compile apply --context ${contextDir} --draft DRAFT_DIR`,
      ].join('\n'),
    );
  }
  return 0;
}

// ---- compile apply ----

const MAX_SECTIONS_SHOWN = 20;

/** Headings of a source, as the server names them in a warning or a rejection. */
function sectionLines(sections: readonly string[]): string[] {
  const shown = sections.slice(0, MAX_SECTIONS_SHOWN).map((section) => `- ${section}`);
  return sections.length > shown.length ? [...shown, `and ${sections.length - shown.length} more`] : shown;
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function renderReceipt(receipt: CompileReceipt, names?: readonly string[]): string {
  const lines = [`Applied to space ${receipt.spaceId} under rules ${receipt.rulesVersion} at ${receipt.createdAt}`];
  if (receipt.objects.length === 0) lines.push('No wiki entry was written.');
  else {
    lines.push('Wiki entries:');
    for (const object of receipt.objects) {
      const sources = object.sources.length === 0 ? '(none)' : object.sources.map((source) => `${source.path ?? source.rawId}@${source.rev}`).join(', ');
      lines.push(`  ${object.outcome.padEnd(7)}  ${object.slug}  ${object.wikiId}  rev ${object.rev}  sources: ${sources}`);
      if (object.droppedRelated !== undefined && object.droppedRelated.length > 0) {
        lines.push(`           related entries dropped because they are no longer active: ${object.droppedRelated.join(', ')}`);
      }
    }
  }
  lines.push(
    receipt.processed.length === 0
      ? 'No source was marked as compiled.'
      : `Sources now compiled: ${receipt.processed.map((raw) => `${raw.path ?? raw.rawId}@${raw.rev}`).join(', ')}`,
  );
  if (receipt.warnings.length > 0) {
    const paths = new Map<string, string>();
    for (const source of [...receipt.inputs, ...receipt.processed, ...receipt.objects.flatMap((object) => object.sources)]) {
      if (source.path !== undefined) paths.set(source.rawId, source.path);
    }
    lines.push('Warnings:');
    for (const warning of receipt.warnings) {
      const about = [
        ...(warning.operation === undefined ? [] : [names?.[warning.operation] ?? `entry ${warning.operation + 1}`]),
        ...(warning.rawId === undefined ? [] : [paths.get(warning.rawId) ?? warning.rawId]),
      ];
      lines.push(`  ${about.length === 0 ? '' : `${about.join(', ')}: `}${warning.message} (${warning.code})`);
      if (isTextList(warning.sections)) lines.push(...sectionLines(warning.sections).map((line) => `    ${line}`));
    }
  }
  lines.push(`Request id: ${receipt.requestId}`);
  return lines.join('\n');
}

/** What to do about a `content_rejected`, by the check that failed; undefined for checks whose message says it all. */
function contentAdvice(check: unknown): string | undefined {
  switch (check) {
    case 'numeric_coverage':
    case 'draft_too_thin':
      return 'The entries leave out most of what the source says: add what is missing, or mark the source "partial" in inputs.json if more rounds are planned.';
    case 'section_coverage':
      return (
        'Read the sections listed above again and write what they say into entries, or mark the source "partial" in inputs.json if more rounds are planned. ' +
        'If they hold nothing worth keeping, keep "done" and add a "reason" to the source in inputs.json that says what was left out and why.'
      );
    case 'placeholder':
    case 'scaffold_marker':
      return 'Remove the placeholder or reading trace from body.md; write only what the source supports.';
    default:
      return undefined;
  }
}

function nextSteps(error: CliError, contextDir: string, requestId: string): string[] {
  const refetch = `Fetch a fresh context ("llmwiki compile context ... --out ${contextDir} --force")`;
  switch (error.code) {
    case 'version_conflict':
      return [`A source or entry changed after this context was fetched. ${refetch}, compare the draft with it, and apply again.`];
    case 'rules_changed':
      return [`The compile rules changed after this context was fetched. ${refetch}, read rules.md again, adjust the draft, and apply again.`];
    case 'target_not_in_context':
      return [`The draft updates an entry this context does not contain. ${refetch} naming that entry with --wiki-id, read its current text, and apply again.`];
    case 'slug_conflict':
      return ['Another entry already has this slug. Set a different "slug" (or a more specific title) in meta.json; "confirmNew" does not override this.'];
    case 'possible_duplicate':
      return [
        'Read each candidate with "llmwiki wiki get ID". To update one instead, fetch a context with --wiki-id ID and set "wikiId" in meta.json.',
        'If this really is a different topic, add "confirmNew": {"reason": "..."} to meta.json and apply again.',
      ];
    case 'markdown_shrink_rejected':
      return ['The new text is much shorter than the current one. Restore what was lost, or say why in "shrinkReason" in meta.json.'];
    case 'sources_empty':
      return ['Every entry must keep at least one valid source. Adjust "addSources" and "removeSources" in meta.json.'];
    case 'content_rejected':
      return [contentAdvice(error.details?.['check']) ?? 'Fix the draft as described and apply again.'];
    case 'invalid_request':
      return ['Fix the draft as described and apply again.'];
    case 'idempotency_conflict':
      return ['This request id was already used with other content. Apply again from the draft as it is now; if that fails too, fetch a fresh context.'];
    case 'forbidden':
      return ['Compiling needs the write role in this space; check with "llmwiki spaces list".'];
    case 'not_found':
      return [`Something this context refers to no longer exists or was withdrawn. ${refetch}.`];
    case 'network_error':
      return [
        `It is not known whether the submission was applied. Check with "llmwiki compile receipt ${requestId} --context ${contextDir}".`,
        'Applying the unchanged draft again is safe: it keeps this request id, so nothing is written twice.',
      ];
    case 'busy':
    case 'maintenance':
    case 'rate_limited':
      return ['Nothing was written. Apply the unchanged draft again in a little while; it keeps the same request id.'];
    default:
      return [];
  }
}

/** How far down the results of a title search an entry is looked for. */
const SEARCH_DEPTH = 10;

/** What became of a written entry when it was read back after the submission. */
export interface ReadBack {
  wikiId: string;
  slug: string;
  /** `superseded`: a later revision exists, written by someone else or by a later round. Not a failure. */
  status: 'verified' | 'superseded' | 'unverified';
  reason?: string;
  /**
   * Where the entry stands among the entries a search for its own title returns, counted
   * from 1; null when it is not among the first ten. Left out when the search could not be
   * run or the entry could not be read.
   */
  searchRank?: number | null;
}

/** Compares what the server stores now, or the failure to read it, with what the receipt says and what was sent. */
function compareWritten(
  stored: WikiDetail | CliError,
  object: CompileReceiptObject,
  sent: CompileOperation | undefined,
): Pick<ReadBack, 'status' | 'reason'> {
  if (stored instanceof CliError) return { status: 'unverified', reason: `it could not be read: ${stored.message} (${stored.code})` };
  if (!isPlainObject(stored) || typeof stored.rev !== 'number' || typeof stored.title !== 'string' || typeof stored.body !== 'string') {
    return { status: 'unverified', reason: 'the server sent an entry this CLI cannot read' };
  }
  // Also what an old request finds when it is applied again: the entry has moved on since.
  if (stored.rev > object.rev) return { status: 'superseded', reason: `rev ${stored.rev} was written after this submission, which wrote rev ${object.rev}` };
  if (stored.rev < object.rev) return { status: 'unverified', reason: `the server shows rev ${stored.rev}, and the receipt says rev ${object.rev}` };
  if (sent === undefined) return { status: 'unverified', reason: 'the receipt does not list one entry for each entry sent' };
  // The server stores a title trimmed, and a body trimmed with LF line endings.
  if (stored.title !== sent.title.trim()) return { status: 'unverified', reason: 'the stored title is not the one sent' };
  if (normalizeBody(stored.body).trim() !== normalizeBody(sent.body).trim()) return { status: 'unverified', reason: 'the stored text is not the text sent' };
  return { status: 'verified' };
}

/**
 * Fetches every entry of a receipt and compares it with the operation that wrote it. An
 * entry that cannot be read is a finding, not a failure: the submission has been applied.
 */
async function readBack(session: Session, receipt: CompileReceipt, operations: readonly CompileOperation[]): Promise<ReadBack[]> {
  // The receipt lists one entry per operation, in order: the only way to know a new entry's id.
  const paired = receipt.objects.length === operations.length;
  const entries: ReadBack[] = [];
  let unreachable: CliError | undefined;
  for (const [position, object] of receipt.objects.entries()) {
    // A server that has stopped answering is not waited for once per entry.
    const stored =
      unreachable ??
      (await session.client
        .request<WikiDetail>('GET', `${spacePath(receipt.spaceId)}/wiki/${encodeURIComponent(object.wikiId)}`)
        .catch((error: unknown) => {
          if (error instanceof CliError) return error;
          throw error;
        }));
    if (stored instanceof CliError && stored.code === 'network_error') unreachable = stored;
    const sent = paired ? operations[position] : undefined;
    const matches = sent !== undefined && (sent.wikiId === undefined || sent.wikiId === object.wikiId);
    const entry: ReadBack = { wikiId: object.wikiId, slug: object.slug, ...compareWritten(stored, object, matches ? sent : undefined) };
    // An entry nobody can find is not much use: look for it the way a reader would, by its title.
    if (!(stored instanceof CliError) && typeof stored.title === 'string' && unreachable === undefined) {
      const found = await session.client
        .request<QueryResponse>('POST', `${spacePath(receipt.spaceId)}/query`, { body: { query: stored.title, limit: SEARCH_DEPTH } })
        .catch((error: unknown) => {
          if (error instanceof CliError) return error;
          throw error;
        });
      if (found instanceof CliError) {
        if (found.code === 'network_error') unreachable = found;
      } else if (isPlainObject(found) && Array.isArray(found.wikis)) {
        const place = found.wikis.filter((hit) => hit.via === undefined).findIndex((hit) => hit.wikiId === object.wikiId);
        entry.searchRank = place === -1 ? null : place + 1;
      }
    }
    entries.push(entry);
  }
  return entries;
}

function renderReadBack(entries: readonly ReadBack[]): string[] {
  const verified = entries.filter((entry) => entry.status === 'verified').length;
  const searched = entries.filter((entry) => entry.searchRank !== undefined);
  const lost = searched.filter((entry) => entry.searchRank === null);
  return [
    `Read back: ${verified} of ${entries.length === 1 ? '1 entry matches' : `${entries.length} entries match`} what was sent.`,
    ...entries
      .filter((entry) => entry.status !== 'verified')
      .map((entry) => `  ${entry.status}  ${entry.slug}  ${entry.wikiId}${entry.reason === undefined ? '' : `  ${entry.reason}`}`),
    ...(searched.length === 0
      ? []
      : [`Searched for by title: ${searched.length - lost.length} of ${searched.length} found${lost.length === 0 ? '.' : '; not among the first ten results:'}`]),
    ...lost.map((entry) => `  ${entry.slug}  ${entry.wikiId}`),
  ];
}

export async function compileApply(invocation: Invocation): Promise<number> {
  const { io, options } = invocation;
  if (options.context === undefined) throw new UsageError('--context DIR is required');
  if (options.draft === undefined) throw new UsageError('--draft DIR is required');
  const contextDir = options.context;

  const index = readContextIndex(contextDir);
  assertContextSpace(options.space, index, contextDir);
  const rules = readContextRules(contextDir);
  const paths = new Map(index.raws.map((raw) => [raw.rawId, raw.path]));
  const draft = readDraft(options.draft, index.manifest, rules, (rawId) => {
    const path = paths.get(rawId);
    return path === undefined ? rawId : `${rawId} (${path})`;
  });
  if (draft.problems.length > 0) {
    throw new CliError('draft_invalid', `the draft in ${options.draft} has ${count(draft.problems.length, 'problem')}; nothing was sent`, {
      details: { problems: draft.problems },
      detailLines: draft.problems.map((problem) => `${problem.file}: ${problem.message}`),
      hints: ['Fix the draft and run the same command again.'],
    });
  }

  // Whatever inputs.json says of a long source: not even `no_output` can be judged from its first chunks.
  if (rules.longSource?.requireChunkNotes !== false) {
    const unread = notesIncomplete(contextDir, index, checkNotes(contextDir, index), '; nothing was sent');
    if (unread) {
      unread.hints.push(
        'A long source is read chunk by chunk, with a note for each, before a draft is written from it. ' +
          `Write the notes listed, check them with "llmwiki compile notes --context ${contextDir}", then apply again.`,
      );
      throw unread;
    }
  }

  const request = buildApplyRequest(index.manifest, draft);
  const bytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
  if (bytes > COMPILE_APPLY_MAX_BYTES) {
    throw new CliError('payload_too_large', `the submission is ${bytes} bytes, and the limit is ${COMPILE_APPLY_MAX_BYTES}; nothing was sent`, {
      details: { bytes, limitBytes: COMPILE_APPLY_MAX_BYTES },
      hints: ['Submit fewer entries at a time: mark the source "partial" and compile the rest in another round.'],
    });
  }

  const session = openSession(invocation);
  let receipt: CompileReceipt;
  try {
    receipt = await session.client.request<CompileReceipt>('POST', `${spacePath(index.manifest.spaceId)}/compile/apply`, {
      body: request,
    });
  } catch (error) {
    if (error instanceof CliError) {
      error.hints.push(...nextSteps(error, contextDir, request.requestId));
      // The server speaks of operations by position and of sources by id; the author knows them by directory and by path.
      const position = error.details?.['operation'];
      const concerned = typeof position === 'number' ? draft.names[position] : undefined;
      if (concerned !== undefined) error.hints.push(`operations[${position}] is the entry in ${concerned}/`);
      else if (draft.names.length > 0) {
        error.hints.push(`Entries of this submission: ${draft.names.map((name, index) => `operations[${index}] = ${name}`).join(', ')}`);
      }
      const rawId = error.details?.['rawId'];
      const source = typeof rawId === 'string' ? index.raws.find((raw) => raw.rawId === rawId) : undefined;
      if (source !== undefined) error.hints.push(`Source ${source.rawId} is ${source.path} (${source.file} in the context).`);
      // One heading a line: headings have commas of their own.
      const sections = error.details?.['sections'];
      if (error.details !== undefined && isTextList(sections) && sections.length > 0) {
        const { sections: _listed, ...others } = error.details;
        error.detailLines = [...describeDetails(others), 'sections:', ...sectionLines(sections).map((line) => `  ${line}`)];
      }
    }
    throw error;
  }

  // The write has happened: whatever reading it back finds, the submission succeeded.
  const checked = options['no-read-back'] ? undefined : await readBack(session, receipt, request.operations);
  if (options.json) printJson(io, checked === undefined ? receipt : { ...receipt, readBack: checked });
  else {
    out(io, renderReceipt(receipt, draft.names));
    if (checked !== undefined && checked.length > 0) {
      out(io, renderReadBack(checked).join('\n'));
      for (const entry of checked) {
        if (entry.status === 'unverified') err(io, `warning: ${entry.slug} (${entry.wikiId}) was written but could not be confirmed: ${entry.reason}`);
      }
    }
  }
  return 0;
}

// ---- compile receipt ----

export async function compileReceipt(invocation: Invocation): Promise<number> {
  const { io, options } = invocation;
  const requestId = invocation.args[0]!;
  if (!/^[0-9a-f]{64}$/.test(requestId)) throw new UsageError('REQUEST_ID must be 64 lower-case hexadecimal characters');
  if (options.context !== undefined && options.space !== undefined) {
    throw new UsageError('give at most one of --context DIR or --space S');
  }
  const contextSpaceId = options.context === undefined ? undefined : readContextIndex(options.context).manifest.spaceId;

  const session = openSession(invocation);
  const spaceId = contextSpaceId ?? (await resolveSpace(session)).id;
  let receipt: CompileReceipt;
  try {
    receipt = await session.client.request<CompileReceipt>(
      'GET',
      `${spacePath(spaceId)}/compile/receipts/${encodeURIComponent(requestId)}`,
    );
  } catch (error) {
    if (error instanceof CliError && error.code === 'not_found') {
      error.hints.push('No submission with this id was applied in this space. Applying the unchanged draft again is safe.');
    }
    throw error;
  }
  if (options.json) printJson(io, receipt);
  else out(io, renderReceipt(receipt));
  return 0;
}
