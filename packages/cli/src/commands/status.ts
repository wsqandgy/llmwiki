import {
  STATUS_KINDS,
  type HiddenWiki,
  type PendingRaw,
  type StaleWiki,
  type StatusKind,
  type StatusPage,
  type StatusResponse,
} from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { out, printJson } from '../io.ts';
import { resolveSpace, spaceName, spacePath, type Session } from '../session.ts';

export const FIELD_OF_KIND = {
  pending_raws: 'pendingRaws',
  stale_wikis: 'staleWikis',
  hidden_wikis: 'hiddenWikis',
} as const satisfies Record<StatusKind, keyof StatusResponse>;

function section<T>(title: string, kind: StatusKind, total: number, page: StatusPage<T> | undefined, line: (item: T) => string[]): string[] {
  if (page === undefined) return [];
  const lines = ['', `${title} (${page.items.length === total ? total : `${page.items.length} of ${total}`})`];
  if (page.items.length === 0) lines.push('  (none)');
  for (const item of page.items) lines.push(...line(item));
  if (page.nextCursor !== null) lines.push(`  ... more: llmwiki status --kind ${kind}`);
  return lines;
}

export function renderStatus(status: StatusResponse, spaceLabel: string): string {
  const { counts } = status;
  return [
    `Space ${spaceLabel}: ${counts.pendingRaws} to compile, ${counts.staleWikis} with updated sources, ${counts.hiddenWikis} hidden`,
    ...section<PendingRaw>('Sources waiting to be compiled', 'pending_raws', counts.pendingRaws, status.pendingRaws, (raw) => [
      // "Never compiled" would be wrong for a source that rounds marked partial have already drawn on.
      `  ${raw.path}@${raw.rev}  ${raw.rawId}  ${
        raw.processedRev > 0 ? `compiled at rev ${raw.processedRev}` : raw.entries > 0 ? 'partly compiled' : 'never compiled'
      }${raw.entries > 0 ? `, ${raw.entries} ${raw.entries === 1 ? 'entry' : 'entries'} so far` : ''}  ${raw.title}`,
    ]),
    ...section<StaleWiki>('Entries whose sources changed', 'stale_wikis', counts.staleWikis, status.staleWikis, (wiki) => [
      `  ${wiki.slug}  ${wiki.wikiId}  ${wiki.title}`,
      ...wiki.updatedSources.map((source) => `    ${source.path}: cites rev ${source.citedRev}, now rev ${source.currentRev}  (${source.rawId})`),
    ]),
    ...section<HiddenWiki>('Hidden entries (a source was withdrawn)', 'hidden_wikis', counts.hiddenWikis, status.hiddenWikis, (wiki) => [
      `  ${wiki.slug}  ${wiki.wikiId}  [${wiki.type}]  ${wiki.reason}`,
      `    still valid: ${wiki.validSources.length === 0 ? '(none)' : wiki.validSources.map((source) => `${source.path} (${source.rawId})`).join(', ')}`,
      `    withdrawn: ${wiki.withdrawnSources.map((source) => `${source.rawId} (${source.status})`).join(', ')}`,
    ]),
  ].join('\n');
}

export async function status(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const kind = options.kind;
  if (kind !== undefined && !STATUS_KINDS.includes(kind as StatusKind)) {
    throw new UsageError(`--kind must be one of: ${STATUS_KINDS.join(', ')}`);
  }
  const space = await resolveSpace(session);
  const path = `${spacePath(space.id)}/status`;
  let response = await session.client.request<StatusResponse>('GET', path, { query: { kind } });

  if (kind !== undefined) {
    // One list was asked for: follow it to the end.
    const field = FIELD_OF_KIND[kind as StatusKind];
    const items: unknown[] = [...(response[field]?.items ?? [])];
    const seen = new Set<string>();
    let cursor = response[field]?.nextCursor ?? null;
    while (cursor !== null) {
      if (seen.has(cursor)) throw new CliError('bad_response', 'the server repeated a page of the status view');
      seen.add(cursor);
      const next: StatusResponse = await session.client.request<StatusResponse>('GET', path, { query: { kind, cursor } });
      items.push(...(next[field]?.items ?? []));
      cursor = next[field]?.nextCursor ?? null;
    }
    response = { counts: response.counts, [field]: { items, nextCursor: null } };
  }

  if (options.json) printJson(io, response);
  else {
    const name = await spaceName(session, space);
    out(io, renderStatus(response, name === undefined ? space.id : `${name} (${space.id})`));
  }
  return 0;
}
