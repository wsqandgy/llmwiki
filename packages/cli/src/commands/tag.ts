import type { RawDetail, TagChangeRequest, TagChangeResponse, TagListResponse, WikiDetail } from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import { UsageError } from '../errors.ts';
import { out, printJson, table } from '../io.ts';
import { resolveSpace, spacePath, type Session } from '../session.ts';

const WIKI_ID = /^w_[0-9a-z]{16}$/;

/** `--tag a --tag b` and `--tag a,b` both name two tags. */
export function tagOptions(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).flatMap((value) => value.split(',')).map((value) => value.trim()).filter((value) => value !== ''))];
}

export async function tagList(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const space = await resolveSpace(session);
  const response = await session.client.request<TagListResponse>('GET', `${spacePath(space.id)}/tags`);
  if (options.json) printJson(io, response);
  else if (response.tags.length === 0) out(io, 'No tags in this space.');
  else out(io, table(['TAG', 'ENTRIES', 'SOURCES'], response.tags.map((usage) => [usage.tag, String(usage.wikis), String(usage.raws)])));
  return 0;
}

/** The entry or source a tag command is about: exactly one of `--wiki`, `--path` and `--id`. */
async function target(invocation: Invocation, session: Session, spaceId: string): Promise<{ kind: 'wiki' | 'raw'; id: string; name: string }> {
  const { wiki, path, id } = invocation.options;
  if ([wiki, path, id].filter((value) => value !== undefined).length !== 1) {
    throw new UsageError('say what to tag with exactly one of --wiki ID_OR_SLUG, --path SOURCE_PATH or --id RAW_ID');
  }
  const base = spacePath(spaceId);
  if (wiki !== undefined) {
    if (WIKI_ID.test(wiki)) return { kind: 'wiki', id: wiki, name: wiki };
    const found = await session.client.request<WikiDetail>('GET', `${base}/wiki/by-slug`, { query: { slug: wiki } });
    return { kind: 'wiki', id: found.wikiId, name: found.slug };
  }
  if (path !== undefined) {
    const found = await session.client.request<RawDetail>('GET', `${base}/raw/by-path`, { query: { path } });
    return { kind: 'raw', id: found.rawId, name: found.path };
  }
  return { kind: 'raw', id: id!, name: id! };
}

async function change(invocation: Invocation, session: Session, action: 'add' | 'remove'): Promise<number> {
  const { io, options } = invocation;
  const tags = tagOptions(invocation.args);
  if (tags.length === 0) throw new UsageError('name at least one tag');
  const space = await resolveSpace(session);
  const object = await target(invocation, session, space.id);
  const request: TagChangeRequest = { kind: object.kind, id: object.id, [action]: tags };
  const response = await session.client.request<TagChangeResponse>('POST', `${spacePath(space.id)}/tags`, { body: request });
  if (options.json) printJson(io, response);
  else out(io, `${object.kind === 'wiki' ? 'Entry' : 'Source'} ${object.name} now carries: ${response.tags.length === 0 ? '(no tags)' : response.tags.join(', ')}`);
  return 0;
}

export function tagAdd(invocation: Invocation, session: Session): Promise<number> {
  return change(invocation, session, 'add');
}

export function tagRemove(invocation: Invocation, session: Session): Promise<number> {
  return change(invocation, session, 'remove');
}
