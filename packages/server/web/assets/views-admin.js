// Managing the server, for the administrator's session: spaces, agents and their tokens,
// grants, what was withdrawn, and the audit trail. Erasing content, replacing the compile
// rules and the administrator's own password are not here: those are done on the server.

import { api, query } from './api.js';
import { formatBytes, formatDate, h, link, replace, route } from './dom.js';
import { t } from './i18n.js';
import { renderMarkdown } from './markdown.js';

const ADMIN = '/web/admin';
const seg = encodeURIComponent;

function subnav(active) {
  const item = (name, to) => link(to, { class: active === name ? 'active' : null }, t(`admin.nav.${name}`));
  return h('nav', { class: 'subnav' }, item('spaces', '/admin/spaces'), item('agents', '/admin/agents'), item('audit', '/admin/audit'), item('rules', '/admin/rules'));
}

function page(active, title, ...content) {
  return h('div', null, subnav(active), h('div', { class: 'heading' }, h('h1', null, title)), content);
}

function table(columns, rows) {
  return h(
    'div',
    { class: 'table-wrap' },
    h('table', { class: 'list' }, h('thead', null, h('tr', null, columns.map((name) => h('th', null, name)))), h('tbody', null, rows.map((cells) => h('tr', null, cells.map((cell) => h('td', null, cell)))))),
  );
}

/** Runs a change, then draws the view again; a failure is shown where the person is looking. */
function doing(context, run) {
  return async (event) => {
    const button = event?.currentTarget;
    if (button) button.disabled = true;
    try {
      await run();
      context.rerender();
    } catch (error) {
      if (button) button.disabled = false;
      window.alert(error.message);
    }
  };
}

/** A token is shown once, here, and is in no list afterwards. */
function tokenBox(token, agentName) {
  const field = h('input', { type: 'text', readonly: true, value: token, class: 'token', 'aria-label': t('admin.token') });
  const copied = h('span', { class: 'muted' });
  return h(
    'div',
    { class: 'notice warn token-box' },
    h('strong', null, t('admin.token.title', { agent: agentName })),
    h('p', null, t('admin.token.once')),
    h(
      'div',
      { class: 'inline' },
      field,
      h(
        'button',
        {
          type: 'button',
          onclick: async () => {
            field.select();
            try {
              await navigator.clipboard.writeText(token);
              copied.textContent = t('admin.token.copied');
            } catch {
              copied.textContent = t('admin.token.copyByHand');
            }
          },
        },
        t('admin.token.copy'),
      ),
      copied,
    ),
  );
}

// ---- Spaces ----

async function spaces(context) {
  const list = (await api.get(`${ADMIN}/spaces`)).spaces;
  const name = h('input', { type: 'text', required: true, maxlength: 64, placeholder: t('admin.space.name') });
  const failure = h('p', { class: 'form-error' });
  const create = h(
    'form',
    {
      class: 'inline card',
      onsubmit: async (event) => {
        event.preventDefault();
        failure.textContent = '';
        try {
          await api.post(`${ADMIN}/spaces`, { name: name.value.trim() });
          context.rerender();
        } catch (error) {
          failure.textContent = error.message;
        }
      },
    },
    h('strong', null, t('admin.space.create')),
    name,
    h('button', { type: 'submit', class: 'primary' }, t('admin.create')),
    failure,
  );
  const rows = list.map((space) => [
    link(route(['admin', 'space', space.name]), null, space.name),
    h('code', null, space.id),
    `${formatBytes(space.usedBytes)} / ${space.quotaBytes === null ? t('admin.unlimited') : formatBytes(space.quotaBytes)}`,
    formatDate(space.createdAt),
    h(
      'span',
      { class: 'actions' },
      link(route(['s', space.name, 'search']), { class: 'button' }, t('admin.open')),
      h(
        'button',
        {
          type: 'button',
          onclick: () => {
            const to = window.prompt(t('admin.space.rename.prompt', { name: space.name }), space.name);
            if (to && to.trim() !== '' && to.trim() !== space.name) void doing(context, () => api.patch(`${ADMIN}/spaces/${seg(space.name)}`, { name: to.trim() }))();
          },
        },
        t('admin.rename'),
      ),
      h(
        'button',
        {
          type: 'button',
          onclick: () => {
            const answer = window.prompt(t('admin.space.quota.prompt'), space.quotaBytes === null ? '' : String(Math.round(space.quotaBytes / 1048576)));
            if (answer === null) return;
            const megabytes = answer.trim() === '' ? null : Number(answer);
            if (megabytes !== null && (!Number.isFinite(megabytes) || megabytes < 0)) return;
            void doing(context, () => api.patch(`${ADMIN}/spaces/${seg(space.name)}`, { quotaBytes: megabytes === null ? null : Math.round(megabytes * 1048576) }))();
          },
        },
        t('admin.space.quota'),
      ),
    ),
  ]);
  return page('spaces', t('admin.nav.spaces'), create, list.length === 0 ? h('p', { class: 'empty' }, t('admin.space.none')) : table([t('admin.space.name'), 'ID', t('admin.space.usage'), t('admin.created'), ''], rows));
}

async function space(context) {
  const name = context.parts[2] ?? '';
  const [stats, withdrawn] = await Promise.all([api.get(`${ADMIN}/spaces/${seg(name)}/stats${query({ days: 30 })}`), api.get(`${ADMIN}/spaces/${seg(name)}/withdrawn`)]);
  const { storage } = stats;
  const restore = (kind, body) => doing(context, () => api.post(`${ADMIN}/spaces/${seg(name)}/${kind}/restore`, body));
  return page(
    'spaces',
    name,
    h(
      'section',
      null,
      h('h2', { class: 'section' }, t('admin.stats.storage')),
      h(
        'dl',
        { class: 'facts wide' },
        [
          [t('nav.sources'), t('admin.stats.raws', storage.raws)],
          [t('nav.entries'), t('admin.stats.wikis', storage.wikis)],
          [t('admin.stats.versions'), t('admin.stats.versionCounts', { raws: storage.rawVersions, wikis: storage.wikiVersions })],
          [t('admin.space.usage'), `${formatBytes(storage.contentBytes)} / ${storage.quotaBytes === null ? t('admin.unlimited') : formatBytes(storage.quotaBytes)}`],
        ].map(([label, value]) => [h('dt', null, label), h('dd', null, value)]),
      ),
      h('p', null, link(route(['s', name, 'tags']), { class: 'button' }, t('admin.manageTags'))),
    ),
    h(
      'section',
      null,
      h('h2', { class: 'section' }, t('admin.withdrawn')),
      h('p', { class: 'muted' }, t('admin.withdrawn.hint')),
      withdrawn.raws.length + withdrawn.wikis.length === 0 ? h('p', { class: 'empty' }, t('admin.withdrawn.none')) : null,
      withdrawn.raws.length > 0
        ? table(
            [t('col.path'), t('admin.since'), ''],
            withdrawn.raws.map((raw) => [h('span', { class: 'path' }, raw.path), formatDate(raw.updatedAt), h('button', { type: 'button', onclick: restore('raw', { rawId: raw.rawId }) }, t('admin.restore'))]),
          )
        : null,
      withdrawn.wikis.length > 0
        ? table(
            [t('col.title'), t('admin.why'), t('admin.since'), ''],
            withdrawn.wikis.map((wiki) => [
              wiki.title,
              t(`admin.withdrawn.${wiki.hiddenReason ?? 'archived'}`),
              formatDate(wiki.updatedAt),
              h('button', { type: 'button', onclick: restore('wiki', { wikiId: wiki.wikiId }) }, t('admin.restore')),
            ]),
          )
        : null,
      withdrawn.truncated ? h('p', { class: 'muted' }, t('status.more')) : null,
    ),
    h(
      'section',
      null,
      h('h2', { class: 'section' }, t('admin.stats.queries')),
      stats.queries.length === 0
        ? h('p', { class: 'empty' }, t('admin.stats.noQueries'))
        : table(
            [t('admin.stats.day'), 'Agent', t('admin.stats.count'), t('admin.stats.misses'), t('admin.stats.average'), t('admin.stats.max')],
            stats.queries.map((row) => [row.day, row.agentName ?? row.agentId, String(row.queries), String(row.misses), `${row.averageMs} ms`, `${row.maxMs} ms`]),
          ),
    ),
  );
}

// ---- Agents ----

function roleSelect(current, onchange) {
  return h(
    'select',
    { onchange },
    ['none', 'read', 'write'].map((role) => h('option', { value: role, selected: role === (current ?? 'none') }, t(`role.${role}`))),
  );
}

async function agents(context) {
  const [{ agents: list }, { spaces: spaceList }] = await Promise.all([api.get(`${ADMIN}/agents`), api.get(`${ADMIN}/spaces`)]);
  const issued = h('div');
  const name = h('input', { type: 'text', required: true, maxlength: 64, placeholder: t('admin.agent.name') });
  const owner = h('input', { type: 'text', maxlength: 200, placeholder: t('admin.agent.owner') });
  const grantSpace = h('select', null, h('option', { value: '' }, t('admin.agent.noGrant')), spaceList.map((item) => h('option', { value: item.name }, item.name)));
  const grantRole = h('select', null, ['read', 'write'].map((role) => h('option', { value: role }, t(`role.${role}`))));
  const failure = h('p', { class: 'form-error' });
  const tableBox = h('div');
  const show = (items) =>
    replace(
      tableBox,
      items.length === 0
        ? h('p', { class: 'empty' }, t('admin.agent.none'))
        : table(
            [t('admin.agent.name'), t('admin.agent.owner'), t('admin.agent.grants'), t('admin.agent.tokens'), t('admin.agent.lastUsed')],
            items.map((agent) => {
              const live = agent.credentials.filter((credential) => credential.revokedAt === null);
              const used = live.map((credential) => credential.lastUsedAt).filter(Boolean).sort().at(-1);
              return [
                link(route(['admin', 'agent', agent.name]), null, agent.name),
                agent.ownerNote,
                agent.grants.length === 0 ? h('span', { class: 'muted' }, '—') : agent.grants.map((grant) => h('span', { class: 'badge' }, `${grant.spaceName}: ${t(`role.${grant.role}`)}`)),
                String(live.length),
                used ? formatDate(used) : h('span', { class: 'muted' }, t('admin.never')),
              ];
            }),
          ),
    );
  show(list);
  const create = h(
    'form',
    {
      class: 'inline card',
      onsubmit: async (event) => {
        event.preventDefault();
        failure.textContent = '';
        try {
          const created = await api.post(`${ADMIN}/agents`, {
            name: name.value.trim(),
            ...(owner.value.trim() === '' ? {} : { ownerNote: owner.value.trim() }),
            ...(grantSpace.value === '' ? {} : { grant: { space: grantSpace.value, role: grantRole.value } }),
          });
          // Shown in place: drawing the view again would lose the token for good.
          replace(issued, tokenBox(created.token.token, created.agent.name));
          name.value = '';
          owner.value = '';
          show((await api.get(`${ADMIN}/agents`)).agents);
        } catch (error) {
          failure.textContent = error.message;
        }
      },
    },
    h('strong', null, t('admin.agent.create')),
    name,
    owner,
    grantSpace,
    grantRole,
    h('button', { type: 'submit', class: 'primary' }, t('admin.create')),
    failure,
  );
  return page('agents', t('admin.nav.agents'), h('p', { class: 'muted' }, t('admin.agent.hint')), create, issued, tableBox);
}

async function agent(context) {
  const name = context.parts[2] ?? '';
  const [detail, { spaces: spaceList }] = await Promise.all([api.get(`${ADMIN}/agents/${seg(name)}`), api.get(`${ADMIN}/spaces`)]);
  const issued = h('div');
  const roleOf = new Map(detail.grants.map((grant) => [grant.spaceId, grant.role]));
  const base = `${ADMIN}/agents/${seg(name)}`;
  const live = detail.credentials.filter((credential) => credential.revokedAt === null);
  return page(
    'agents',
    detail.name,
    h(
      'dl',
      { class: 'facts wide' },
      h('dt', null, t('admin.agent.owner')),
      h(
        'dd',
        null,
        detail.ownerNote || h('span', { class: 'muted' }, '—'),
        ' ',
        h(
          'button',
          {
            type: 'button',
            class: 'quiet',
            onclick: () => {
              const note = window.prompt(t('admin.agent.owner.prompt'), detail.ownerNote);
              if (note !== null) void doing(context, () => api.patch(base, { ownerNote: note.trim() }))();
            },
          },
          t('admin.edit'),
        ),
      ),
      h('dt', null, t('admin.space.usage')),
      h('dd', null, `${formatBytes(detail.usedBytes)} / ${detail.quotaBytes === null ? t('admin.unlimited') : formatBytes(detail.quotaBytes)}`),
      h('dt', null, t('admin.created')),
      h('dd', null, formatDate(detail.createdAt)),
    ),
    h(
      'section',
      null,
      h('h2', { class: 'section' }, t('admin.agent.grants')),
      spaceList.length === 0
        ? h('p', { class: 'empty' }, t('admin.space.none'))
        : table(
            [t('admin.space.name'), t('admin.agent.role')],
            spaceList.map((item) => [
              item.name,
              roleSelect(roleOf.get(item.id), (event) => void doing(context, () => api.put(`${base}/grants`, { space: item.name, role: event.target.value === 'none' ? null : event.target.value }))()),
            ]),
          ),
    ),
    h(
      'section',
      null,
      h('h2', { class: 'section' }, t('admin.agent.tokens')),
      h(
        'p',
        { class: 'actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'primary',
            onclick: async (event) => {
              const button = event.currentTarget;
              button.disabled = true;
              try {
                const token = await api.post(`${base}/tokens`);
                // Shown in place: drawing the view again would lose the token for good.
                replace(issued, tokenBox(token.token, detail.name));
              } catch (error) {
                window.alert(error.message);
              }
              button.disabled = false;
            },
          },
          t('admin.token.issue'),
        ),
        live.length > 0
          ? h(
              'button',
              {
                type: 'button',
                class: 'danger',
                onclick: () => {
                  if (window.confirm(t('admin.token.revokeAll.confirm', { agent: detail.name }))) void doing(context, () => api.post(`${base}/tokens/revoke`, { all: true }))();
                },
              },
              t('admin.token.revokeAll'),
            )
          : null,
      ),
      issued,
      detail.credentials.length === 0
        ? h('p', { class: 'empty' }, t('admin.token.none'))
        : table(
            ['ID', t('admin.created'), t('admin.agent.lastUsed'), t('admin.token.state'), ''],
            detail.credentials.map((credential) => [
              h('code', null, credential.id),
              formatDate(credential.createdAt),
              credential.lastUsedAt ? formatDate(credential.lastUsedAt) : h('span', { class: 'muted' }, t('admin.never')),
              credential.revokedAt === null ? h('span', { class: 'badge ok' }, t('admin.token.valid')) : h('span', { class: 'badge' }, t('admin.token.revoked', { at: formatDate(credential.revokedAt) })),
              credential.revokedAt === null
                ? h(
                    'button',
                    {
                      type: 'button',
                      class: 'danger',
                      onclick: () => {
                        if (window.confirm(t('admin.token.revoke.confirm'))) void doing(context, () => api.post(`${base}/tokens/revoke`, { credentialId: credential.id }))();
                      },
                    },
                    t('admin.token.revoke'),
                  )
                : null,
            ]),
          ),
    ),
  );
}

// ---- Audit ----

async function audit(context) {
  const { params } = context;
  const spaceName = params.get('space') ?? '';
  const before = params.get('before') ?? '';
  const [{ spaces: spaceList }, result] = await Promise.all([api.get(`${ADMIN}/spaces`), api.get(`${ADMIN}/audit${query({ space: spaceName, before, limit: 100 })}`)]);
  const filter = h(
    'select',
    { 'aria-label': t('space'), onchange: (event) => context.navigate(route(['admin', 'audit'], { space: event.target.value })) },
    h('option', { value: '' }, t('admin.audit.allSpaces')),
    spaceList.map((item) => h('option', { value: item.name, selected: item.name === spaceName }, item.name)),
  );
  const who = (event) => (event.actorKind === 'agent' ? (event.actorName ?? 'agent') : t(`admin.audit.${event.actorKind}`));
  return page(
    'audit',
    t('admin.nav.audit'),
    h('p', { class: 'muted' }, t('admin.audit.hint')),
    h('p', null, filter, before ? [' ', link(route(['admin', 'audit'], { space: spaceName }), { class: 'button' }, t('admin.audit.newest'))] : null),
    result.events.length === 0
      ? h('p', { class: 'empty' }, t('admin.audit.none'))
      : table(
          [t('admin.audit.at'), t('admin.audit.who'), t('admin.audit.action'), t('space'), t('admin.audit.target'), t('admin.audit.detail')],
          result.events.map((event) => [
            h('time', null, formatDate(event.at)),
            who(event),
            h('code', null, event.action),
            event.spaceName ?? '',
            event.targetId === null ? '' : h('code', null, `${event.targetId}${event.targetRev === null ? '' : `@${event.targetRev}`}`),
            Object.entries(event.detail)
              .map(([key, value]) => `${key}=${value}`)
              .join('  '),
          ]),
        ),
    result.nextBefore === null ? null : h('p', { class: 'more' }, link(route(['admin', 'audit'], { space: spaceName, before: result.nextBefore }), { class: 'button' }, t('admin.audit.older'))),
  );
}

// ---- Rules ----

async function rules(context) {
  const current = await api.get(`${ADMIN}/rules`);
  return page(
    'rules',
    t('admin.nav.rules'),
    h('p', { class: 'muted' }, t('admin.rules.hint')),
    h(
      'dl',
      { class: 'facts wide' },
      h('dt', null, t('admin.rules.version')),
      h('dd', null, h('code', null, current.version)),
      h('dt', null, t('admin.rules.origin')),
      h('dd', null, t(`admin.rules.${current.origin}`)),
    ),
    h('article', { class: 'document' }, renderMarkdown(current.text, { wikiLink: (target, label) => h('code', null, `[[${label}]]`), imageLabel: t('markdown.image') })),
  );
}

export const adminViews = { spaces, space, agents, agent, audit, rules };
