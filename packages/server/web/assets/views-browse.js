// Reading the knowledge base: search, entries, sources, tags and the maintenance view.
// Each view is an async function that fetches what it shows and returns a node.

import { api, query, spacePath } from './api.js';
import { formatDate, h, link, replace, route } from './dom.js';
import { labelOf, t } from './i18n.js';
import { renderMarkdown } from './markdown.js';

const PAGE = 100;

// ---- Small pieces shared by the views ----

export function typeBadge(type, entityType) {
  return h('span', { class: `badge type-${type}` }, labelOf('type', type), entityType ? ` · ${labelOf('entityType', entityType)}` : '');
}

export function tagChips(space, tags, target) {
  if (!tags || tags.length === 0) return null;
  return h(
    'span',
    { class: 'tags' },
    tags.map((tag) => link(route(['s', space.name, target ?? 'entries'], { tag }), { class: 'tag' }, tag)),
  );
}

function entryLink(space, wiki, text) {
  return link(route(['s', space.name, 'entry', wiki.wikiId]), null, text ?? wiki.title ?? wiki.slug);
}

function sourceLink(space, source, rev) {
  return link(route(['s', space.name, 'source', source.rawId], { rev }), { class: 'path' }, source.path);
}

function wikiLinkFor(space) {
  // `[[slug]]`: opened by slug, since that is all the text gives.
  return (target, label) => link(route(['s', space.name, 'entry', target]), { class: 'wikilink' }, label);
}

function empty(text) {
  return h('p', { class: 'empty' }, text);
}

function heading(title, ...aside) {
  return h('div', { class: 'heading' }, h('h1', null, title), aside.length > 0 ? h('div', { class: 'aside' }, aside) : null);
}

/** A list that fetches its next page when asked. `load(cursor)` returns `{ items, nextCursor }`. */
async function pagedTable(load, columns, row, nothing) {
  const body = h('tbody');
  const more = h('p', { class: 'more' });
  const fill = async (cursor) => {
    const page = await load(cursor);
    for (const item of page.items) body.append(h('tr', null, row(item).map((cell) => h('td', null, cell))));
    replace(
      more,
      page.nextCursor === null
        ? null
        : h(
            'button',
            {
              type: 'button',
              onclick: async (event) => {
                event.target.disabled = true;
                await fill(page.nextCursor);
              },
            },
            t('loadMore'),
          ),
    );
    return page.items.length;
  };
  const count = await fill(undefined);
  if (count === 0) return empty(nothing);
  return h('div', null, h('div', { class: 'table-wrap' }, h('table', { class: 'list' }, h('thead', null, h('tr', null, columns.map((name) => h('th', null, name)))), body)), more);
}

async function tagFilter(context, view) {
  const { space, params } = context;
  const { tags } = await api.get(spacePath(space.id, '/tags'));
  const active = params.get('tag') ?? '';
  if (tags.length === 0 && active === '') return null;
  return h(
    'select',
    {
      'aria-label': t('filter.tag'),
      onchange: (event) => context.navigate(route(['s', space.name, view], { ...Object.fromEntries(params), tag: event.target.value })),
    },
    h('option', { value: '' }, t('filter.anyTag')),
    // A tag that is filtered by but no longer in use still has to show as the choice.
    [...new Set([...tags.map((usage) => usage.tag), ...(active ? [active] : [])])].map((tag) => h('option', { value: tag, selected: tag === active }, tag)),
  );
}

// ---- Search ----

/** A passage of a document: formatted like the document, since that is what it is cut from. */
function excerpt(space, hit) {
  const path = hit.excerpt.headingPath;
  return h(
    'div',
    { class: 'excerpt' },
    path.length > 0 ? h('div', { class: 'excerpt-path' }, path.join(' › ')) : null,
    renderMarkdown(hit.excerpt.text, { wikiLink: wikiLinkFor(space), imageLabel: t('markdown.image') }),
  );
}

function sourceList(space, sources) {
  if (sources.length === 0) return null;
  return h(
    'div',
    { class: 'sources' },
    t('sources'),
    ' ',
    sources.map((source, index) => [
      index > 0 ? '，' : null,
      sourceLink(space, source, source.citedRev),
      h('span', { class: 'rev' }, `@${source.citedRev}`),
      source.updated ? h('span', { class: 'badge warn', title: t('source.updated.title', { rev: source.currentRev }) }, t('source.updated')) : null,
    ]),
  );
}

function wikiHit(spaceOf, hit) {
  const space = spaceOf(hit.spaceId);
  const via = hit.via;
  return h(
    'article',
    { class: `hit${via ? ' via' : ''}` },
    h('h2', null, entryLink(space, hit), ' ', typeBadge(hit.type), spaceOf.many ? h('span', { class: 'badge' }, space.name) : null),
    via
      ? h(
          'p',
          { class: 'via-note' },
          t(via.linkType === 'relation' ? (via.direction === 'out' ? 'via.relationOut' : 'via.relationIn') : via.direction === 'out' ? 'via.linkOut' : 'via.linkIn', {
            slug: via.slug,
            relation: via.relationType ? labelOf('relation', via.relationType) : '',
          }),
        )
      : null,
    h('p', { class: 'summary' }, hit.summary),
    hit.judgment ? h('p', { class: 'judgment' }, hit.evidence ? h('span', { class: 'badge' }, labelOf('evidence', hit.evidence)) : null, ' ', hit.judgment) : null,
    excerpt(space, hit),
    hit.relations && hit.relations.length > 0
      ? h(
          'div',
          { class: 'relations-line' },
          hit.relations.map((relation) => h('span', { class: 'relation' }, labelOf('relation', relation.type), ' ', entryLink(space, relation))),
        )
      : null,
    h('div', { class: 'hit-foot' }, sourceList(space, hit.sources), tagChips(space, hit.tags)),
  );
}

function rawHit(spaceOf, hit) {
  const space = spaceOf(hit.spaceId);
  return h(
    'article',
    { class: 'hit raw' },
    h('h3', null, sourceLink(space, hit), h('span', { class: 'rev' }, `@${hit.rev}`), ' ', h('span', { class: 'muted' }, hit.title), spaceOf.many ? h('span', { class: 'badge' }, space.name) : null),
    excerpt(space, hit),
    tagChips(space, hit.tags, 'sources'),
  );
}

async function search(context) {
  const { space, params, spaces } = context;
  const text = params.get('q') ?? '';
  const tag = params.get('tag') ?? '';
  const everywhere = params.get('all') === '1';
  const input = h('input', { type: 'search', name: 'q', value: text, placeholder: t('search.placeholder'), autofocus: true, 'aria-label': t('nav.search') });
  const all = h('input', { type: 'checkbox', checked: everywhere });
  const filter = await tagFilter(context, 'search');
  const form = h(
    'form',
    {
      class: 'searchbar',
      onsubmit: (event) => {
        event.preventDefault();
        context.navigate(route(['s', space.name, 'search'], { q: input.value.trim(), tag, all: all.checked ? '1' : '' }));
      },
    },
    input,
    h('button', { type: 'submit', class: 'primary' }, t('nav.search')),
    filter,
    spaces.length > 1 ? h('label', { class: 'check' }, all, t('search.allSpaces')) : null,
  );
  if (text === '') return h('div', null, form, empty(t('search.intro')));

  const body = { query: text, limit: 15, ...(tag ? { tags: [tag] } : {}) };
  const result = everywhere ? await api.post('/api/v1/query', { ...body, spaces: 'all' }) : await api.post(spacePath(space.id, '/query'), body);
  const spaceOf = Object.assign((id) => spaces.find((item) => item.id === id) ?? space, { many: everywhere });

  const notes = [];
  if (result.normalizedQuery !== result.query) notes.push(h('p', { class: 'muted' }, t('search.searchedAs', { query: result.normalizedQuery })));
  if (result.absentTerms && result.absentTerms.length > 0) notes.push(h('div', { class: 'notice warn' }, t('search.absent', { terms: result.absentTerms.join('、') })));
  if (result.wikis.length === 0 && result.raws.length === 0) {
    return h('div', null, form, notes, h('div', { class: 'notice info' }, h('strong', null, t('search.nothing.title')), h('p', null, t('search.nothing.detail'))));
  }
  return h(
    'div',
    null,
    form,
    notes,
    h('section', null, h('h2', { class: 'section' }, t('search.entries', { n: result.wikis.length })), result.wikis.length === 0 ? empty(t('search.noEntries')) : result.wikis.map((hit) => wikiHit(spaceOf, hit))),
    result.raws.length === 0 ? null : h('section', null, h('h2', { class: 'section' }, t('search.evidence', { n: result.raws.length })), result.raws.map((hit) => rawHit(spaceOf, hit))),
  );
}

// ---- Entries ----

const ENTRY_TYPES = ['source_summary', 'concept', 'entity', 'comparison', 'strategy', 'manual'];

async function entries(context) {
  const { space, params } = context;
  const tag = params.get('tag') ?? '';
  const type = params.get('type') ?? '';
  const typeFilter = h(
    'select',
    { 'aria-label': t('filter.type'), onchange: (event) => context.navigate(route(['s', space.name, 'entries'], { tag, type: event.target.value })) },
    h('option', { value: '' }, t('filter.anyType')),
    [...new Set([...ENTRY_TYPES, ...(type ? [type] : [])])].map((name) => h('option', { value: name, selected: name === type }, labelOf('type', name))),
  );
  const table = await pagedTable(
    (cursor) => api.get(spacePath(space.id, `/wiki${query({ limit: PAGE, cursor, tag, type })}`)),
    [t('col.title'), t('col.type'), t('col.summary'), t('col.tags'), t('col.updated')],
    (wiki) => [entryLink(space, wiki), typeBadge(wiki.type), wiki.summary, tagChips(space, wiki.tags), h('time', null, formatDate(wiki.updatedAt))],
    tag || type ? t('entries.noneMatch') : t('entries.none'),
  );
  return h('div', null, heading(t('nav.entries'), await tagFilter(context, 'entries'), typeFilter), table);
}

/** Tags of one object, with the controls to change them for whoever may. */
function tagEditor(context, kind, id, tags) {
  const { space, canWrite } = context;
  const box = h('div', { class: 'tag-editor' });
  const show = (current, failure) => {
    const change = async (body) => {
      try {
        show((await api.post(spacePath(space.id, '/tags'), { kind, id, ...body })).tags);
      } catch (error) {
        show(current, error.message);
      }
    };
    const input = h('input', { type: 'text', placeholder: t('tags.add.placeholder'), maxlength: 40, 'aria-label': t('tags.add') });
    replace(
      box,
      current.length === 0 && !canWrite ? h('span', { class: 'muted' }, t('tags.none')) : null,
      current.map((tag) =>
        h(
          'span',
          { class: 'tag' },
          link(route(['s', space.name, kind === 'wiki' ? 'entries' : 'sources'], { tag }), null, tag),
          canWrite ? h('button', { type: 'button', class: 'remove', title: t('tags.remove', { tag }), 'aria-label': t('tags.remove', { tag }), onclick: () => change({ remove: [tag] }) }, '×') : null,
        ),
      ),
      canWrite
        ? h(
            'form',
            {
              class: 'inline',
              onsubmit: (event) => {
                event.preventDefault();
                const value = input.value.trim();
                if (value !== '') void change({ add: [value] });
              },
            },
            input,
            h('button', { type: 'submit' }, t('tags.add')),
          )
        : null,
      failure ? h('p', { class: 'form-error' }, failure) : null,
    );
  };
  show(tags);
  return box;
}

function facts(pairs) {
  return h(
    'dl',
    { class: 'facts' },
    pairs.filter((pair) => pair && pair[1] !== null && pair[1] !== undefined && pair[1] !== '').map(([name, value]) => [h('dt', null, name), h('dd', null, value)]),
  );
}

function refList(items, render) {
  return items.length === 0 ? null : h('ul', { class: 'refs' }, items.map((item) => h('li', null, render(item))));
}

async function adminAction(context, label, confirmText, path, body, after) {
  if (!window.confirm(confirmText)) return;
  try {
    await api.post(path, body);
    context.navigate(after);
  } catch (error) {
    window.alert(`${label}: ${error.message}`);
  }
}

async function entry(context) {
  const { space, parts } = context;
  const key = parts[3] ?? '';
  const wiki = /^w_[0-9a-z]{16}$/.test(key)
    ? await api.get(spacePath(space.id, `/wiki/${encodeURIComponent(key)}`))
    : await api.get(spacePath(space.id, `/wiki/by-slug${query({ slug: key })}`));

  const side = h(
    'aside',
    { class: 'side' },
    h('section', null, h('h2', null, t('col.tags')), tagEditor(context, 'wiki', wiki.wikiId, wiki.tags)),
    h(
      'section',
      null,
      h('h2', null, t('entry.sources')),
      refList(wiki.sources, (source) => [
        sourceLink(space, source, source.citedRev),
        h('span', { class: 'rev' }, `@${source.citedRev}`),
        source.updated ? h('span', { class: 'badge warn', title: t('source.updated.title', { rev: source.currentRev }) }, t('source.updated')) : null,
      ]) ?? h('p', { class: 'muted' }, t('entry.noSources')),
    ),
    wiki.outRelations.length + wiki.inRelations.length === 0
      ? null
      : h(
          'section',
          null,
          h('h2', null, t('entry.relations')),
          refList(wiki.outRelations, (relation) => [
            h('span', { class: 'relation-type' }, labelOf('relation', relation.type)),
            ' ',
            entryLink(space, relation),
            relation.sources.length > 0 ? h('div', { class: 'because' }, t('entry.saysSo'), ' ', relation.sources.map((source, index) => [index > 0 ? '，' : null, sourceLink(space, source, source.citedRev), h('span', { class: 'rev' }, `@${source.citedRev}`)])) : null,
          ]),
          refList(wiki.inRelations, (relation) => [entryLink(space, relation), ' ', h('span', { class: 'relation-type' }, labelOf('relation', relation.type)), ' ', t('entry.thisEntry')]),
        ),
    wiki.outLinks.length + wiki.inLinks.length === 0
      ? null
      : h(
          'section',
          null,
          h('h2', null, t('entry.links')),
          wiki.outLinks.length > 0 ? [h('h3', null, t('entry.linksOut')), refList(wiki.outLinks, (ref) => [entryLink(space, ref), ref.linkType === 'related' ? h('span', { class: 'muted' }, ` · ${t('entry.related')}`) : null])] : null,
          wiki.inLinks.length > 0 ? [h('h3', null, t('entry.linksIn')), refList(wiki.inLinks, (ref) => [entryLink(space, ref), ref.linkType === 'related' ? h('span', { class: 'muted' }, ` · ${t('entry.related')}`) : null])] : null,
        ),
    h(
      'section',
      null,
      h('h2', null, t('entry.about')),
      facts([
        [t('entry.slug'), h('code', null, wiki.slug)],
        [t('entry.rev'), String(wiki.rev)],
        [t('col.updated'), formatDate(wiki.updatedAt)],
        [t('entry.author'), wiki.author.ownerNote ? `${wiki.author.name} (${wiki.author.ownerNote})` : wiki.author.name],
        [t('entry.rules'), wiki.rulesVersion],
        ['ID', h('code', null, wiki.wikiId)],
      ]),
      link(route(['s', space.name, 'graph'], { focus: wiki.wikiId }), { class: 'button' }, t('entry.showInGraph')),
      context.isAdmin
        ? h(
            'button',
            {
              type: 'button',
              class: 'danger',
              onclick: () =>
                adminAction(context, t('admin.archive'), t('admin.archive.entry.confirm', { title: wiki.title }), `/web/admin/spaces/${encodeURIComponent(space.name)}/wiki/archive`, { wikiId: wiki.wikiId }, route(['s', space.name, 'entries'])),
            },
            t('admin.archive'),
          )
        : null,
    ),
  );

  return h(
    'div',
    { class: 'reading' },
    h(
      'article',
      { class: 'document' },
      h('h1', null, wiki.title),
      h('p', { class: 'doc-meta' }, typeBadge(wiki.type, wiki.entityType), wiki.evidence ? h('span', { class: 'badge' }, labelOf('evidence', wiki.evidence)) : null),
      h('p', { class: 'summary lead' }, wiki.summary),
      wiki.judgment ? h('p', { class: 'judgment' }, wiki.judgment) : null,
      wiki.aliases.length > 0 ? h('p', { class: 'muted' }, t('entry.aliases'), ' ', wiki.aliases.join('、')) : null,
      renderMarkdown(wiki.body, { wikiLink: wikiLinkFor(space), imageLabel: t('markdown.image') }),
    ),
    side,
  );
}

// ---- Sources ----

async function sources(context) {
  const { space, params } = context;
  const tag = params.get('tag') ?? '';
  const table = await pagedTable(
    (cursor) => api.get(spacePath(space.id, `/raw${query({ limit: PAGE, cursor, tag })}`)),
    [t('col.path'), t('col.title'), t('col.compiled'), t('col.tags'), t('col.updated')],
    (raw) => [
      sourceLink(space, raw),
      raw.title,
      raw.compiled ? h('span', { class: 'badge ok' }, t('yes')) : h('span', { class: 'badge warn' }, t('source.pending')),
      tagChips(space, raw.tags, 'sources'),
      h('time', null, formatDate(raw.updatedAt)),
    ],
    tag ? t('sources.noneMatch') : t('sources.none'),
  );
  return h('div', null, heading(t('nav.sources'), await tagFilter(context, 'sources')), table);
}

async function source(context) {
  const { space, parts, params } = context;
  const rev = params.get('rev');
  const raw = await api.get(spacePath(space.id, `/raw/${encodeURIComponent(parts[3] ?? '')}${query({ rev: rev && /^[1-9]\d*$/.test(rev) ? rev : undefined })}`));
  const older = raw.bodyRev !== raw.rev;
  const body = h('div');
  let rendered = true;
  const toggle = h('button', { type: 'button', class: 'quiet' });
  const show = () => {
    replace(body, rendered ? renderMarkdown(raw.body, { wikiLink: wikiLinkFor(space), imageLabel: t('markdown.image') }) : h('pre', { class: 'plain' }, raw.body));
    toggle.textContent = t(rendered ? 'source.showText' : 'source.showRendered');
  };
  toggle.addEventListener('click', () => {
    rendered = !rendered;
    show();
  });
  show();

  return h(
    'div',
    { class: 'reading' },
    h(
      'article',
      { class: 'document' },
      h('p', { class: 'path crumb' }, raw.path),
      h('h1', null, raw.title),
      older
        ? h('div', { class: 'notice warn' }, t('source.olderRev', { rev: raw.bodyRev, current: raw.rev }), ' ', link(route(['s', space.name, 'source', raw.rawId]), null, t('source.openCurrent')))
        : null,
      h('p', { class: 'doc-meta' }, toggle),
      body,
    ),
    h(
      'aside',
      { class: 'side' },
      h('section', null, h('h2', null, t('col.tags')), tagEditor(context, 'raw', raw.rawId, raw.tags)),
      h(
        'section',
        null,
        h('h2', null, t('entry.about')),
        facts([
          [t('entry.rev'), older ? `${raw.bodyRev} / ${raw.rev}` : String(raw.rev)],
          [t('col.compiled'), raw.compiled ? t('yes') : t('source.pending')],
          [t('col.updated'), formatDate(raw.updatedAt)],
          [t('source.size'), `${raw.bytes} B`],
          ['ID', h('code', null, raw.rawId)],
        ]),
        context.isAdmin
          ? h(
              'button',
              {
                type: 'button',
                class: 'danger',
                onclick: () =>
                  adminAction(context, t('admin.archive'), t('admin.archive.source.confirm', { path: raw.path }), `/web/admin/spaces/${encodeURIComponent(space.name)}/raw/archive`, { rawId: raw.rawId }, route(['s', space.name, 'sources'])),
              },
              t('admin.archive'),
            )
          : null,
      ),
    ),
  );
}

// ---- Tags ----

async function tags(context) {
  const { space } = context;
  const list = (await api.get(spacePath(space.id, '/tags'))).tags;
  if (list.length === 0) return h('div', null, heading(t('nav.tags')), empty(t('tags.empty')));
  const admin = `/web/admin/spaces/${encodeURIComponent(space.name)}/tags`;
  const act = async (run) => {
    try {
      await run();
      context.rerender();
    } catch (error) {
      window.alert(error.message);
    }
  };
  return h(
    'div',
    null,
    heading(t('nav.tags')),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'list' },
        h('thead', null, h('tr', null, [t('col.tag'), t('nav.entries'), t('nav.sources'), context.isAdmin ? '' : null].filter((name) => name !== null).map((name) => h('th', null, name)))),
        h(
          'tbody',
          null,
          list.map((usage) =>
            h(
              'tr',
              null,
              // Indented by depth, so that "policy/hr" sits under "policy".
              h('td', null, ['　'.repeat(usage.tag.split('/').length - 1), h('span', { class: 'tag' }, usage.tag)]),
              h('td', null, usage.wikis > 0 ? link(route(['s', space.name, 'entries'], { tag: usage.tag }), null, String(usage.wikis)) : '0'),
              h('td', null, usage.raws > 0 ? link(route(['s', space.name, 'sources'], { tag: usage.tag }), null, String(usage.raws)) : '0'),
              context.isAdmin
                ? h(
                    'td',
                    { class: 'actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        onclick: () => {
                          const to = window.prompt(t('admin.tag.rename.prompt', { tag: usage.tag }), usage.tag);
                          if (to && to.trim() !== '') void act(() => api.post(`${admin}/rename`, { from: usage.tag, to: to.trim() }));
                        },
                      },
                      t('admin.rename'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'danger',
                        onclick: () => {
                          if (window.confirm(t('admin.tag.delete.confirm', { tag: usage.tag }))) void act(() => api.post(`${admin}/delete`, { tag: usage.tag }));
                        },
                      },
                      t('admin.delete'),
                    ),
                  )
                : null,
            ),
          ),
        ),
      ),
    ),
  );
}

// ---- Maintenance ----

async function status(context) {
  const { space } = context;
  const view = await api.get(spacePath(space.id, '/status'));
  const count = (n) => h('span', { class: `count${n > 0 ? ' some' : ''}` }, String(n));
  const section = (title, hint, n, page, render) =>
    h(
      'section',
      { class: 'status' },
      h('h2', null, title, ' ', count(n)),
      h('p', { class: 'muted' }, hint),
      page && page.items.length > 0 ? h('ul', { class: 'refs' }, page.items.map((item) => h('li', null, render(item)))) : null,
      page && page.nextCursor !== null ? h('p', { class: 'muted' }, t('status.more')) : null,
    );
  return h(
    'div',
    null,
    heading(t('nav.status')),
    section(t('status.pending'), t('status.pending.hint'), view.counts.pendingRaws, view.pendingRaws, (raw) => [
      sourceLink(space, raw),
      h('span', { class: 'rev' }, `@${raw.rev}`),
      raw.entries > 0 ? h('span', { class: 'muted' }, ` · ${t('status.pending.entries', { n: raw.entries })}`) : null,
    ]),
    section(t('status.stale'), t('status.stale.hint'), view.counts.staleWikis, view.staleWikis, (wiki) => [
      entryLink(space, wiki),
      h('span', { class: 'muted' }, ' ← '),
      wiki.updatedSources.map((updated, index) => [index > 0 ? '，' : null, sourceLink(space, updated), h('span', { class: 'rev' }, `@${updated.citedRev}→${updated.currentRev}`)]),
    ]),
    section(t('status.hidden'), t('status.hidden.hint'), view.counts.hiddenWikis, view.hiddenWikis, (wiki) => [
      h('code', null, wiki.slug),
      ' ',
      typeBadge(wiki.type),
      h('span', { class: 'muted' }, ` · ${t(`status.hidden.${wiki.reason}`)}`),
    ]),
  );
}

export const browseViews = { search, entries, entry, sources, source, tags, status };
