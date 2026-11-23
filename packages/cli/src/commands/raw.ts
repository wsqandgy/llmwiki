import { lstatSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import {
  RAW_MAX_BYTES,
  normalizeBody,
  type RawDetail,
  type RawImportRequest,
  type RawImportResponse,
  type RawListResponse,
  type RawSummary,
  type TagChangeRequest,
  type TagChangeResponse,
} from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import { CliError, UsageError, reasonOf, toErrorJson, type ErrorJson } from '../errors.ts';
import { decodeUtf8, sha256Hex } from '../files.ts';
import type { ApiClient } from '../http.ts';
import { count, out, printJson, table } from '../io.ts';
import { resolveSpace, spacePath, type Session } from '../session.ts';
import { tagOptions } from './tag.ts';

const LIST_PAGE_SIZE = 500;
const MARKDOWN_FILE = /\.(md|markdown)$/i;

/** Line endings can only shrink a file by half, so anything above this can never fit. */
const MAX_FILE_BYTES_ON_DISK = RAW_MAX_BYTES * 2 + 3;

/**
 * Failures that every remaining file would hit as well. Going on would only repeat them,
 * slowly in the case of an unreachable server.
 */
const RUN_STOPPING_CODES: ReadonlySet<string> = new Set(['unauthenticated', 'forbidden', 'network_error']);

/** Every active source of a space, following the cursor to the last page. */
export async function listAllRaws(client: ApiClient, spaceId: string, tags: readonly string[] = []): Promise<RawSummary[]> {
  const items: RawSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.request<RawListResponse>('GET', `${spacePath(spaceId)}/raw`, {
      query: { limit: LIST_PAGE_SIZE, cursor, tag: tags.length > 0 ? tags.join(',') : undefined },
    });
    items.push(...page.items);
    if (page.nextCursor === null) return items;
    if (seen.has(page.nextCursor)) throw new CliError('bad_response', 'the server repeated a page while listing sources');
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

// ---- Import ----

interface LocalFile {
  /** Path inside the space: relative to the import root, forward slashes, NFC. */
  path: string;
  file: string;
}

export type ImportOutcome = 'created' | 'updated' | 'skipped' | 'unchanged' | 'failed';

export interface ImportFileReport {
  path: string;
  outcome: ImportOutcome;
  rawId?: string;
  rev?: number;
  stateSeq?: number;
  contentHash?: string;
  /** The tags the source carries after the import, when `--tag` was given. */
  tags?: string[];
  error?: ErrorJson;
}

export interface ImportReport {
  spaceId: string;
  files: ImportFileReport[];
  summary: Record<ImportOutcome, number> & { total: number };
  /** Symbolic links found under the root; they are never followed. */
  ignoredSymlinks: number;
}

function logicalPath(segments: readonly string[]): string {
  // A backslash in a POSIX file name would be read as a separator by the server; say so up front.
  return segments.join('/').replace(/\\/g, '/').normalize('NFC');
}

interface Scan {
  files: LocalFile[];
  failures: ImportFileReport[];
  ignoredSymlinks: number;
}

function failed(path: string, error: unknown): ImportFileReport {
  return { path, outcome: 'failed', error: toErrorJson(error) };
}

function scan(root: string): Scan {
  const result: Scan = { files: [], failures: [], ignoredSymlinks: 0 };
  const walk = (dir: string, segments: readonly string[]): void => {
    let names: string[];
    try {
      // Sorted, so that the outcome does not depend on the order the file system lists names in.
      names = readdirSync(dir).sort();
    } catch (error) {
      const shown = segments.length === 0 ? '.' : `${logicalPath(segments)}/`;
      result.failures.push(failed(shown, new CliError('file_error', `cannot read the directory: ${reasonOf(error)}`)));
      return;
    }
    for (const name of names) {
      const file = join(dir, name);
      const here = [...segments, name];
      let stats;
      try {
        // lstat, so that a link is seen as a link and never followed out of the root.
        stats = lstatSync(file);
      } catch (error) {
        result.failures.push(failed(logicalPath(here), new CliError('file_error', `cannot inspect the file: ${reasonOf(error)}`)));
        continue;
      }
      if (stats.isSymbolicLink()) result.ignoredSymlinks += 1;
      else if (stats.isDirectory()) {
        if (!name.startsWith('.') && name !== 'node_modules') walk(file, here);
      } else if (stats.isFile() && MARKDOWN_FILE.test(name)) {
        result.files.push({ path: logicalPath(here), file });
      }
    }
  };
  walk(root, []);

  // Two names that differ only in Unicode normalisation (or "\" against "/") are one path in the space.
  const byPath = new Map<string, LocalFile>();
  for (const entry of result.files) {
    const first = byPath.get(entry.path);
    if (first) {
      result.failures.push(
        failed(entry.path, new CliError('file_error', `${entry.file} and ${first.file} map to the same path; rename one of them`)),
      );
    } else byPath.set(entry.path, entry);
  }
  result.files = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return result;
}

interface PreparedSource {
  body: string;
  contentHash: string;
}

/** Reads one file into the form the server stores, or throws what is wrong with it. */
function prepare(entry: LocalFile): PreparedSource {
  let bytes: Buffer;
  try {
    const size = statSync(entry.file).size;
    if (size > MAX_FILE_BYTES_ON_DISK) throw tooLarge(entry.path, size);
    bytes = readFileSync(entry.file);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('file_error', `cannot read the file: ${reasonOf(error)}`);
  }
  const text = decodeUtf8(bytes);
  if (text === undefined) {
    throw new CliError('invalid_utf8', `"${entry.path}" is not valid UTF-8; convert it to UTF-8 and import it again`);
  }
  const body = normalizeBody(text);
  const size = Buffer.byteLength(body, 'utf8');
  if (size > RAW_MAX_BYTES) throw tooLarge(entry.path, size);
  return { body, contentHash: sha256Hex(body) };
}

function tooLarge(path: string, bytes: number): CliError {
  return new CliError('payload_too_large', `"${path}" is ${bytes} bytes; one source may be at most ${RAW_MAX_BYTES} bytes. Split it and import the parts`, {
    details: { path, bytes, limitBytes: RAW_MAX_BYTES },
  });
}

function summarize(spaceId: string, files: ImportFileReport[], ignoredSymlinks: number): ImportReport {
  const summary = { total: files.length, created: 0, updated: 0, skipped: 0, unchanged: 0, failed: 0 };
  for (const file of files) summary[file.outcome] += 1;
  return { spaceId, files, summary, ignoredSymlinks };
}

function describeFile(file: ImportFileReport): string {
  const label = file.outcome.padEnd(9);
  switch (file.outcome) {
    case 'failed': {
      const error = file.error!;
      const next =
        error.code === 'version_conflict'
          ? '\n           Someone else changed this source after the import started. Run the import again: it starts from the current version' +
            `\n           and adds this file as a new revision. To see what they wrote first: llmwiki raw get --path ${JSON.stringify(file.path)}`
          : '';
      return `${label}  ${file.path}: ${error.message} (${error.code})${next}`;
    }
    case 'skipped':
      return `${label}  ${file.path} (rev ${file.rev}, the server already has this content)`;
    case 'unchanged':
      return `${label}  ${file.path} (rev ${file.rev})`;
    default:
      return `${label}  ${file.path} (rev ${file.rev}, ${file.rawId})`;
  }
}

export async function rawImport(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const target = invocation.args[0]!;

  let scanned: Scan;
  try {
    // The argument itself may be a link: the user named it. Links below it are not followed.
    const stats = statSync(target);
    if (stats.isDirectory()) scanned = scan(target);
    else if (stats.isFile()) {
      scanned = { files: [{ path: logicalPath([basename(target)]), file: target }], failures: [], ignoredSymlinks: 0 };
    } else throw new CliError('file_error', `${target} is neither a file nor a directory`);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('file_error', `cannot read ${target}: ${reasonOf(error)}`);
  }

  const space = await resolveSpace(session);
  const reports: ImportFileReport[] = [...scanned.failures];
  const tags = tagOptions(options.tag);
  /** Tags every file of this import with `--tag`; a file that carries them already costs no request. */
  const tagged = async (rawId: string, carried: readonly string[] | undefined): Promise<{ tags?: string[] }> => {
    if (tags.length === 0) return {};
    const have = new Set((carried ?? []).map((tag) => tag.toLowerCase()));
    if (carried !== undefined && tags.every((tag) => have.has(tag.toLowerCase()))) return { tags: [...carried] };
    const change: TagChangeRequest = { kind: 'raw', id: rawId, add: tags };
    return { tags: (await session.client.request<TagChangeResponse>('POST', `${spacePath(space.id)}/tags`, { body: change })).tags };
  };

  if (scanned.files.length > 0) {
    // The versions each file expects are taken from this one listing and never looked up
    // again, so no retry can overwrite a version that somebody else wrote in between.
    const known = new Map((await listAllRaws(session.client, space.id)).map((raw) => [raw.path, raw]));
    let stopped: ErrorJson | undefined;

    for (const entry of scanned.files) {
      try {
        const source = prepare(entry);
        const current = known.get(entry.path);
        if (current?.contentHash === source.contentHash) {
          if (stopped && tags.length > 0) {
            reports.push({ path: entry.path, outcome: 'failed', error: { ...stopped, message: `not attempted: ${stopped.message}` } });
            continue;
          }
          reports.push({
            path: entry.path,
            outcome: 'unchanged',
            rawId: current.rawId,
            rev: current.rev,
            stateSeq: current.stateSeq,
            contentHash: current.contentHash,
            ...(await tagged(current.rawId, current.tags ?? [])),
          });
          continue;
        }
        if (stopped) {
          reports.push({ path: entry.path, outcome: 'failed', error: { ...stopped, message: `not attempted: ${stopped.message}` } });
          continue;
        }
        const request: RawImportRequest = {
          path: entry.path,
          body: source.body,
          expectedRev: current?.rev ?? 0,
          expectedStateSeq: current?.stateSeq ?? 0,
        };
        const stored = await session.client.request<RawImportResponse>('PUT', `${spacePath(space.id)}/raw/by-path`, {
          body: request,
        });
        reports.push({
          path: stored.path,
          outcome: stored.outcome,
          rawId: stored.rawId,
          rev: stored.rev,
          stateSeq: stored.stateSeq,
          contentHash: stored.contentHash,
          ...(await tagged(stored.rawId, stored.outcome === 'created' ? undefined : current?.tags)),
        });
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        reports.push(failed(entry.path, error));
        if (RUN_STOPPING_CODES.has(error.code)) stopped = toErrorJson(error);
      }
    }
  }

  const report = summarize(space.id, reports, scanned.ignoredSymlinks);
  if (options.json) printJson(io, report);
  else {
    const { summary } = report;
    const lines = reports.map(describeFile);
    lines.push(
      summary.total === 0
        ? `No Markdown files (.md, .markdown) found in ${target}.`
        : `${count(summary.total, 'file')}: ${summary.created} created, ${summary.updated} updated, ${summary.unchanged} unchanged, ` +
            `${summary.skipped} skipped, ${summary.failed} failed`,
    );
    if (report.ignoredSymlinks > 0) lines.push(`Ignored ${count(report.ignoredSymlinks, 'symbolic link')}.`);
    out(io, lines.join('\n'));
  }
  if (report.summary.failed > 0) {
    throw new CliError('import_failed', `${report.summary.failed} of ${count(report.summary.total, 'file')} could not be imported`);
  }
  return 0;
}

// ---- List and get ----

export async function rawList(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const space = await resolveSpace(session);
  const tags = tagOptions(options.tag);
  const items = await listAllRaws(session.client, space.id, tags);
  if (options.json) printJson(io, { items, nextCursor: null } satisfies RawListResponse);
  else if (items.length === 0) out(io, tags.length > 0 ? 'No sources in this space match.' : 'No sources in this space.');
  else {
    out(
      io,
      table(
        ['PATH', 'REV', 'BYTES', 'COMPILED', 'TAGS', 'UPDATED', 'ID'],
        items.map((raw) => [raw.path, String(raw.rev), String(raw.bytes), raw.compiled ? 'yes' : 'no', (raw.tags ?? []).join(', '), raw.updatedAt, raw.rawId]),
      ),
    );
  }
  return 0;
}

export function parsePositiveInt(value: string, flag: string, max: number = Number.MAX_SAFE_INTEGER): number {
  const parsed = /^[1-9]\d{0,8}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new UsageError(`${flag} must be a whole number from 1${max === Number.MAX_SAFE_INTEGER ? '' : ` to ${max}`}`);
  }
  return parsed;
}

export async function rawGet(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const { id, path } = options;
  if ((id === undefined) === (path === undefined)) throw new UsageError('give exactly one of --path P or --id RAW_ID');
  const rev = options.rev === undefined ? undefined : parsePositiveInt(options.rev, '--rev');

  const space = await resolveSpace(session);
  const base = `${spacePath(space.id)}/raw`;
  let detail: RawDetail;
  if (id !== undefined) {
    detail = await session.client.request<RawDetail>('GET', `${base}/${encodeURIComponent(id)}`, { query: { rev } });
  } else {
    detail = await session.client.request<RawDetail>('GET', `${base}/by-path`, { query: { path } });
    // The by-path endpoint only serves the current revision; an older one is fetched by id.
    if (rev !== undefined && rev !== detail.bodyRev) {
      detail = await session.client.request<RawDetail>('GET', `${base}/${encodeURIComponent(detail.rawId)}`, { query: { rev } });
    }
  }

  if (options.out !== undefined) {
    try {
      writeFileSync(options.out, detail.body, 'utf8');
    } catch (error) {
      throw new CliError('file_error', `cannot write ${options.out}: ${reasonOf(error)}`);
    }
  }
  if (options.json) printJson(io, detail);
  else if (options.out !== undefined) out(io, `Wrote ${detail.path} (rev ${detail.bodyRev}, ${detail.rawId}) to ${options.out}`);
  // Exactly the stored text: no line is added, so the output can be hashed or diffed.
  else io.stdout.write(detail.body);
  return 0;
}
