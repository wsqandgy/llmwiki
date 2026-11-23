import type { WikiDetail, WikiLinkRef, WikiListResponse, WikiSummary } from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import { CliError } from '../errors.ts';
import type { ApiClient } from '../http.ts';
import { out, printJson, table } from '../io.ts';
import { resolveSpace, spacePath, type Session } from '../session.ts';
import { sourceLabel } from './query.ts';
import { tagOptions } from './tag.ts';

export const WIKI_ID = /^w_[0-9a-z]{16}$/;
const LIST_PAGE_SIZE = 500;

/** Every active entry of a space, following the cursor to the last page. */
export async function listAllWikis(client: ApiClient, spaceId: string, filter: { tags?: readonly string[]; type?: string } = {}): Promise<WikiSummary[]> {
  const items: WikiSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.request<WikiListResponse>('GET', `${spacePath(spaceId)}/wiki`, {
      query: { limit: LIST_PAGE_SIZE, cursor, type: filter.type, tag: filter.tags?.length ? filter.tags.join(',') : undefined },
    });
    items.push(...page.items);
    if (page.nextCursor === null) return items;
    if (seen.has(page.nextCursor)) throw new CliError('bad_response', 'the server repeated a page while listing wiki entries');
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export async function wikiList(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const space = await resolveSpace(session);
  const tags = tagOptions(options.tag);
  const filtered = tags.length > 0 || options.type !== undefined;
  const items = await listAllWikis(session.client, space.id, { tags, ...(options.type === undefined ? {} : { type: options.type }) });

  if (options.json) printJson(io, { items, nextCursor: null } satisfies WikiListResponse);
  else if (items.length === 0) out(io, filtered ? 'No wiki entries in this space match.' : 'No wiki entries in this space.');
  else {
    out(
      io,
      table(
        ['SLUG', 'TYPE', 'TITLE', 'TAGS', 'REV', 'UPDATED', 'ID'],
        items.map((wiki) => [wiki.slug, wiki.type, wiki.title, (wiki.tags ?? []).join(', '), String(wiki.rev), wiki.updatedAt, wiki.wikiId]),
      ),
    );
  }
  return 0;
}

function links(label: string, refs: readonly WikiLinkRef[]): string[] {
  if (refs.length === 0) return [];
  return [label, ...refs.map((ref) => `  ${ref.slug}  ${ref.title}  (${ref.linkType}, ${ref.wikiId})`)];
}

export function renderWiki(wiki: WikiDetail): string {
  const header = [
    `Title:     ${wiki.title}`,
    `Slug:      ${wiki.slug}`,
    `Id:        ${wiki.wikiId}  (rev ${wiki.rev})`,
    `Type:      ${wiki.type}${wiki.entityType === null ? '' : ` (${wiki.entityType})`}`,
    `Summary:   ${wiki.summary}`,
    ...(wiki.aliases.length === 0 ? [] : [`Aliases:   ${wiki.aliases.join(', ')}`]),
    ...((wiki.tags ?? []).length === 0 ? [] : [`Tags:      ${wiki.tags.join(', ')}`]),
    ...(wiki.evidence === null ? [] : [`Evidence:  ${wiki.evidence}`]),
    ...(wiki.judgment === null ? [] : [`Judgment:  ${wiki.judgment}`]),
    `Rules:     ${wiki.rulesVersion}`,
    `Author:    ${wiki.author.name}${wiki.author.ownerNote === '' ? '' : ` (${wiki.author.ownerNote})`}`,
    `Updated:   ${wiki.updatedAt}`,
    'Sources:',
    ...(wiki.sources.length === 0 ? ['  (none)'] : wiki.sources.map((source) => `  ${sourceLabel(source)}  (${source.rawId})`)),
    ...links('Links to:', wiki.outLinks),
    ...links('Linked from:', wiki.inLinks),
    ...((wiki.outRelations ?? []).length === 0
      ? []
      : [
          'Relations:',
          ...wiki.outRelations.map(
            (relation) =>
              `  ${relation.type}  ${relation.slug}  ${relation.title}  (${relation.wikiId}; says so: ${relation.sources.map((source) => `${source.path}@${source.citedRev}`).join(', ') || 'no source in service'})`,
          ),
        ]),
    ...((wiki.inRelations ?? []).length === 0
      ? []
      : ['Related from:', ...wiki.inRelations.map((relation) => `  ${relation.slug}  ${relation.type}  this entry  (${relation.title}, ${relation.wikiId})`)]),
  ];
  return `${header.join('\n')}\n\n${wiki.body}`;
}

export async function wikiGet(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const target = invocation.args[0]!;
  const space = await resolveSpace(session);
  const base = `${spacePath(space.id)}/wiki`;
  const wiki = WIKI_ID.test(target)
    ? await session.client.request<WikiDetail>('GET', `${base}/${target}`)
    : await session.client.request<WikiDetail>('GET', `${base}/by-slug`, { query: { slug: target } });
  if (options.json) printJson(io, wiki);
  else out(io, renderWiki(wiki));
  return 0;
}
