/**
 * `export`: the current state of one space as plain files, so that the knowledge can always
 * be taken elsewhere.
 *
 *   export.json     the manifest, written last
 *   raw/<path>      every active source at its current revision, exactly the stored text
 *   wiki/<slug>.md  every active entry at its current revision: YAML front matter, then the body
 *
 * The manifest is what makes a directory an export: it is written after everything it lists,
 * so a directory without one is an export that did not finish. Within `llmwiki-export/v1`
 * fields are only ever added to it.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import type { RawDetail, WikiDetail } from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import { CliError, UsageError, isApiError } from '../errors.ts';
import { byCodeUnit, planNames, sourceSegments } from '../export/names.ts';
import { checkTarget, openTarget } from '../export/target.ts';
import { withFrontMatter, type YamlMapping } from '../export/yaml.ts';
import { isPlainObject } from '../files.ts';
import type { ApiClient, RequestOptions } from '../http.ts';
import { count, err, out, printJson } from '../io.ts';
import { resolveSpace, spaceName, spacePath, type Session } from '../session.ts';
import { listAllRaws } from './raw.ts';
import { listAllWikis } from './wiki.ts';

export const EXPORT_FORMAT = 'llmwiki-export/v1';

const MANIFEST_FILE = 'export.json';
const RAW_DIR = 'raw';
const WIKI_DIR = 'wiki';

/**
 * - `not_found`: archived, hidden or purged after the export had listed it.
 * - `moved`: served under another path or slug than the one it was listed with.
 */
export type SkipReason = 'not_found' | 'moved';

export type ExportSkipped =
  | { kind: 'raw'; rawId: string; path: string; reason: SkipReason }
  | { kind: 'wiki'; wikiId: string; slug: string; reason: SkipReason };

export interface ExportManifest {
  format: typeof EXPORT_FORMAT;
  exportedAt: string;
  server: { version: string };
  space: { id: string; name: string | null };
  /** `file` is the path inside the export, with forward slashes; it differs from `path` where the path is not a safe file name. */
  raws: Array<{ rawId: string; path: string; rev: number; sha256: string; bytes: number; file: string }>;
  wikis: Array<{ wikiId: string; slug: string; rev: number; type: string; file: string }>;
  /** What the listing named and the export does not contain, because it changed while the export ran. */
  skipped: ExportSkipped[];
}

// ---- Talking to the server ----

/** How many times one request goes through the client's own retries while "too many requests" is the only answer. */
const RATE_LIMIT_ROUNDS = 30;
const MAX_RATE_LIMIT_WAIT_MS = 60_000;

/**
 * An export sends one request for every source and every entry, so a large space meets the
 * limit on requests per minute as a matter of course. The client already waits as long as the
 * server asks and tries again, which is all an export needs while it has the token to itself.
 * It stops after a few attempts, though, and all of them can be lost to something else that
 * uses the same token. Here a request is asked again for as long as the limit is the only
 * thing in its way, instead of giving up on an export that may be thousands of files in.
 */
function patient(client: ApiClient, invocation: Invocation): ApiClient {
  const { io, options } = invocation;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const request = async <T>(method: string, path: string, init?: RequestOptions): Promise<T> => {
    for (let round = 1; ; round += 1) {
      try {
        return await client.request<T>(method, path, init);
      } catch (error) {
        if (!isApiError(error, 'rate_limited') || round === RATE_LIMIT_ROUNDS) throw error;
        const asked = error.details?.['retryAfterSeconds'];
        const delay = Math.min(typeof asked === 'number' && asked > 1 ? asked * 1000 : 1000, MAX_RATE_LIMIT_WAIT_MS);
        // With --json, stderr carries nothing but the final error line.
        if (!options.json) err(io, `still over the request limit; going on in ${delay / 1000} s`);
        await sleep(delay);
      }
    }
  };
  return { request, meta: () => client.meta(), close: () => client.close() };
}

/** Undefined when the server no longer serves what it listed a moment ago. */
async function fetchListed(client: ApiClient, path: string): Promise<unknown> {
  try {
    return await client.request<unknown>('GET', path);
  } catch (error) {
    if (isApiError(error, 'not_found')) return undefined;
    throw error;
  }
}

function unreadable(what: string): CliError {
  return new CliError('bad_response', `the server sent ${what} this CLI cannot read`);
}

/** Ids and names decide where files go, so each item needs both, and an id may appear only once. */
function assertListing(items: readonly unknown[], idKey: string, nameKey: string, what: string): void {
  const ids = new Set<unknown>();
  for (const item of items) {
    if (!isPlainObject(item) || typeof item[idKey] !== 'string' || typeof item[nameKey] !== 'string' || ids.has(item[idKey])) {
      throw unreadable(`a list of ${what}`);
    }
    ids.add(item[idKey]);
  }
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isRawDetail(value: unknown): value is RawDetail {
  return (
    isPlainObject(value) &&
    typeof value['rawId'] === 'string' &&
    typeof value['path'] === 'string' &&
    typeof value['body'] === 'string' &&
    isRevision(value['rev'])
  );
}

function isWikiDetail(value: unknown): value is WikiDetail {
  const isText = (item: unknown): boolean => typeof item === 'string';
  const isOptionalText = (item: unknown): boolean => item === null || typeof item === 'string';
  const isListOf = (list: unknown, check: (item: unknown) => boolean): boolean => Array.isArray(list) && list.every(check);
  return (
    isPlainObject(value) &&
    [value['wikiId'], value['slug'], value['type'], value['title'], value['summary'], value['body']].every(isText) &&
    [value['entityType'], value['evidence'], value['judgment']].every(isOptionalText) &&
    isRevision(value['rev']) &&
    isListOf(value['aliases'], isText) &&
    isListOf(
      value['sources'],
      (source) => isPlainObject(source) && isText(source['rawId']) && isText(source['path']) && isRevision(source['citedRev']),
    ) &&
    isListOf(value['outLinks'], (link) => isPlainObject(link) && isText(link['slug']))
  );
}

// ---- What is written ----

function frontMatter(wiki: WikiDetail): YamlMapping {
  return {
    wikiId: wiki.wikiId,
    rev: wiki.rev,
    slug: wiki.slug,
    type: wiki.type,
    ...(wiki.entityType === null ? {} : { entityType: wiki.entityType }),
    title: wiki.title,
    aliases: wiki.aliases,
    summary: wiki.summary,
    ...(wiki.evidence === null ? {} : { evidence: wiki.evidence }),
    ...(wiki.judgment === null ? {} : { judgment: wiki.judgment }),
    // The relations the author declared. A `[[slug]]` mention is in the body, and stays there.
    related: wiki.outLinks.filter((link) => link.linkType === 'related').map((link) => link.slug),
    // Left out when there are none, and by servers older than typed relations and tags.
    ...((wiki.outRelations ?? []).length === 0
      ? {}
      : {
          // One line for each source that supports a relation, so a relation with two sources is listed twice.
          relations: wiki.outRelations.flatMap((relation) =>
            relation.sources.map((source) => ({ type: relation.type, target: relation.slug, source: source.path })),
          ),
        }),
    ...((wiki.tags ?? []).length === 0 ? {} : { tags: wiki.tags }),
    // The revision the entry was written from, which is older than the exported one once the source has changed.
    sources: wiki.sources.map((source) => ({ path: source.path, rawId: source.rawId, rev: source.citedRev })),
  };
}

/** The same failure, saying what it leaves behind. */
function incomplete(error: unknown, dir: string): unknown {
  if (error instanceof CliError) {
    error.message = `${error.message}. The export in ${dir} is incomplete: it has no ${MANIFEST_FILE}. Delete the directory and run the export again`;
  }
  return error;
}

function describeExport(dir: string, manifest: ExportManifest): string {
  const { space, raws, wikis, skipped } = manifest;
  const renamed =
    raws.filter((raw) => raw.file !== `${RAW_DIR}/${raw.path}`).length +
    wikis.filter((wiki) => wiki.file !== `${WIKI_DIR}/${wiki.slug}.md`).length;
  const lines = [
    `Exported space ${space.name === null ? space.id : `${space.name} (${space.id})`} to ${dir}`,
    `  ${count(raws.length, 'source')} in ${RAW_DIR}/, ${count(wikis.length, 'wiki entry', 'wiki entries')} in ${WIKI_DIR}/`,
  ];
  if (renamed > 0) {
    lines.push(
      `  ${count(renamed, 'file is', 'files are')} named differently from the path or slug, to be safe on every file system; ${MANIFEST_FILE} lists both`,
    );
  }
  if (skipped.length > 0) {
    lines.push(
      `  Skipped ${count(skipped.length, 'item')} that stopped being available while the export ran:`,
      ...skipped.map((item) => (item.kind === 'raw' ? `    source ${item.path} (${item.rawId})` : `    wiki entry ${item.slug} (${item.wikiId})`)),
    );
  }
  return lines.join('\n');
}

export async function exportSpace(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  if (options.out === undefined) throw new UsageError('--out DIR is required');
  // Made absolute first: with a trailing slash, a link would be taken for the directory it points to.
  const dir = resolve(options.out);
  checkTarget(dir);

  // Taken before the first listing: what changes from here on may or may not be in the export.
  const exportedAt = (io.now?.() ?? new Date()).toISOString();
  const space = await resolveSpace(session);
  const client = patient(session.client, invocation);
  const { serverVersion } = await client.meta();
  const raws = await listAllRaws(client, space.id);
  const wikis = await listAllWikis(client, space.id);
  assertListing(raws, 'rawId', 'path', 'sources');
  assertListing(wikis, 'wikiId', 'slug', 'wiki entries');

  // Every name is chosen before the first file is written: whether two names clash depends on all of them.
  const rawFiles = planNames(raws.map((raw) => ({ id: raw.rawId, segments: sourceSegments(raw.path) })));
  const wikiFiles = planNames(wikis.map((wiki) => ({ id: wiki.wikiId, segments: [`${wiki.slug}.md`] })));
  const manifest: ExportManifest = {
    format: EXPORT_FORMAT,
    exportedAt,
    server: { version: serverVersion },
    space: { id: space.id, name: (await spaceName(session, space)) ?? null },
    raws: [],
    wikis: [],
    skipped: [],
  };

  // In an order of the export's own, so that neither the files nor the manifest depend on how the server sorts.
  raws.sort((a, b) => byCodeUnit(a.path, b.path) || byCodeUnit(a.rawId, b.rawId));
  wikis.sort((a, b) => byCodeUnit(a.slug, b.slug) || byCodeUnit(a.wikiId, b.wikiId));

  const target = openTarget(dir);
  try {
    target.makeDirectory([RAW_DIR]);
    target.makeDirectory([WIKI_DIR]);

    for (const { rawId, path } of raws) {
      const detail = await fetchListed(client, `${spacePath(space.id)}/raw/${encodeURIComponent(rawId)}`);
      if (detail !== undefined && (!isRawDetail(detail) || detail.rawId !== rawId)) throw unreadable(`source ${rawId} in a form`);
      if (detail === undefined || detail.path !== path) {
        manifest.skipped.push({ kind: 'raw', rawId, path, reason: detail === undefined ? 'not_found' : 'moved' });
        continue;
      }
      const content = Buffer.from(detail.body, 'utf8');
      const sha256 = createHash('sha256').update(content).digest('hex');
      if (typeof detail.contentHash === 'string' && detail.contentHash !== sha256) {
        throw new CliError('bad_response', `the text of "${path}" does not match the checksum the server gives for it`);
      }
      const segments = [RAW_DIR, ...rawFiles.get(rawId)!];
      target.write(segments, content);
      // The revision that was fetched, which is newer than the listed one when the source changed in between.
      manifest.raws.push({ rawId, path, rev: detail.rev, sha256, bytes: content.length, file: segments.join('/') });
    }

    for (const { wikiId, slug } of wikis) {
      const detail = await fetchListed(client, `${spacePath(space.id)}/wiki/${encodeURIComponent(wikiId)}`);
      if (detail !== undefined && (!isWikiDetail(detail) || detail.wikiId !== wikiId)) throw unreadable(`wiki entry ${wikiId} in a form`);
      if (detail === undefined || detail.slug !== slug) {
        manifest.skipped.push({ kind: 'wiki', wikiId, slug, reason: detail === undefined ? 'not_found' : 'moved' });
        continue;
      }
      const segments = [WIKI_DIR, ...wikiFiles.get(wikiId)!];
      target.write(segments, Buffer.from(withFrontMatter(frontMatter(detail), detail.body), 'utf8'));
      manifest.wikis.push({ wikiId, slug, rev: detail.rev, type: detail.type, file: segments.join('/') });
    }

    target.write([MANIFEST_FILE], Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
  } catch (error) {
    throw incomplete(error, dir);
  }

  if (options.json) printJson(io, { dir, manifest });
  else out(io, describeExport(dir, manifest));
  return 0;
}
