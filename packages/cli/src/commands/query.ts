import {
  QUERY_MAX_LIMIT,
  RESERVED_SPACE_NAME,
  type CrossSpaceQueryRequest,
  type Excerpt,
  type QueryRequest,
  type QueryResponse,
} from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import { indent, out, printJson } from '../io.ts';
import { resolveSpace, spaceName, spacePath, type Session } from '../session.ts';
import { parsePositiveInt } from './raw.ts';
import { tagOptions } from './tag.ts';

function excerptLines(excerpt: Excerpt, pad: number): string[] {
  const heading = excerpt.headingPath.length === 0 ? '' : ` (${excerpt.headingPath.join(' > ')})`;
  return [`${' '.repeat(pad)}Excerpt${heading}:`, ...indent(excerpt.text, pad + 2)];
}

export function sourceLabel(source: { path: string; citedRev: number; currentRev: number; updated: boolean }): string {
  return `${source.path}@${source.citedRev}${source.updated ? ` (source updated, now rev ${source.currentRev})` : ''}`;
}

/** `scope` says where the search ran; `spaceNames` is given for cross-space results only. */
export function renderQuery(response: QueryResponse, scope: string, spaceNames?: ReadonlyMap<string, string>): string {
  const searched = response.normalizedQuery === response.query ? '' : `, searched as "${response.normalizedQuery}"`;
  const inSpace = (spaceId: string): string => (spaceNames ? `  [space ${spaceNames.get(spaceId) ?? spaceId}]` : '');
  const lines: string[] = [];

  const absent = response.absentTerms ?? [];
  if (response.wikis.length === 0 && response.raws.length === 0) {
    lines.push(`Nothing found for "${response.query}"${searched} in ${scope}.`);
    lines.push('Neither a wiki entry nor a source matches. Try two or three key terms instead of a sentence.');
    if (absent.length > 0) lines.push(`These terms occur nowhere in what was searched: ${absent.join(', ')}`);
  } else {
    lines.push(`Results for "${response.query}"${searched} in ${scope}`);
    if (absent.length > 0) {
      lines.push(`These terms occur nowhere in what was searched: ${absent.join(', ')}. The results match the other terms only.`);
    }
    lines.push('');
    if (response.wikis.length === 0) {
      lines.push('Wiki entries: none. No compiled entry matches; only the sources below do.');
    } else {
      lines.push(`Wiki entries (${response.wikis.length})`);
      response.wikis.forEach((hit, index) => {
        lines.push('', `${index + 1}. ${hit.title}  [${hit.type}]${inSpace(hit.spaceId)}`);
        lines.push(`   Slug: ${hit.slug}  Id: ${hit.wikiId}  Rev: ${hit.rev}`);
        if (hit.via !== undefined) {
          // Said first: everything below it is context, not an answer to the question.
          const how =
            hit.via.linkType === 'relation'
              ? hit.via.direction === 'out'
                ? `"${hit.via.slug}" states the relation "${hit.via.relationType ?? 'relation'}" to it`
                : `it states the relation "${hit.via.relationType ?? 'relation'}" to "${hit.via.slug}"`
              : `${hit.via.direction === 'out' ? `"${hit.via.slug}" links to it` : `it links to "${hit.via.slug}"`}${
                  hit.via.linkType === 'related' ? ' as related' : ''
                }`;
          lines.push(`   Did not match the query itself; listed because ${how}`);
        }
        lines.push(`   Summary: ${hit.summary}`);
        // Older servers send neither.
        if ((hit.tags ?? []).length > 0) lines.push(`   Tags: ${hit.tags.join(', ')}`);
        if ((hit.relations ?? []).length > 0) {
          lines.push(`   Relations: ${hit.relations.map((relation) => `${relation.type} ${relation.slug}`).join('; ')}`);
        }
        if (hit.evidence !== null) lines.push(`   Evidence: ${hit.evidence}`);
        if (hit.judgment !== null) lines.push(`   Judgment: ${hit.judgment}`);
        lines.push(`   Sources: ${hit.sources.length === 0 ? '(none)' : hit.sources.map(sourceLabel).join(', ')}`);
        lines.push(...excerptLines(hit.excerpt, 3));
      });
    }
    lines.push('');
    if (response.raws.length === 0) lines.push('Source evidence: none.');
    else {
      lines.push(`Source evidence (${response.raws.length})`);
      response.raws.forEach((hit, index) => {
        lines.push('', `${index + 1}. ${hit.path}@${hit.rev}  ${hit.title}${inSpace(hit.spaceId)}`);
        lines.push(`   Id: ${hit.rawId}`);
        if ((hit.tags ?? []).length > 0) lines.push(`   Tags: ${hit.tags.join(', ')}`);
        lines.push(...excerptLines(hit.excerpt, 3));
      });
    }
  }
  if (response.skippedSpaces !== undefined && response.skippedSpaces.length > 0) {
    lines.push('', `Not searched (no read access): ${response.skippedSpaces.join(', ')}`);
  }
  return lines.join('\n');
}

export async function query(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const text = invocation.args.join(' ');
  const limit = options.limit === undefined ? undefined : parsePositiveInt(options.limit, '--limit', QUERY_MAX_LIMIT);
  const tags = tagOptions(options.tag);
  const request: QueryRequest = { query: text, ...(limit === undefined ? {} : { limit }), ...(tags.length === 0 ? {} : { tags }) };
  const tagged = tags.length === 0 ? '' : `, tagged ${tags.join(' and ')}`;

  if (session.settings.space === RESERVED_SPACE_NAME) {
    const crossSpace: CrossSpaceQueryRequest = { ...request, spaces: 'all' };
    const response = await session.client.request<QueryResponse>('POST', '/query', { body: crossSpace });
    if (options.json) printJson(io, response);
    else {
      const names = new Map((await session.spaces()).map((space) => [space.id, space.name]));
      out(io, renderQuery(response, `all granted spaces${tagged}`, names));
    }
    return 0;
  }

  const space = await resolveSpace(session);
  const response = await session.client.request<QueryResponse>('POST', `${spacePath(space.id)}/query`, { body: request });
  if (options.json) printJson(io, response);
  else out(io, renderQuery(response, `space ${(await spaceName(session, space)) ?? space.id}${tagged}`));
  return 0;
}
