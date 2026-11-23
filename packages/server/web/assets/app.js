// The application shell: who is signed in, which space is open, and which view the
// address asks for. Views live in their own files and only build nodes.

import { ApiError, api, loadSession, session, signOut } from './api.js';
import { h, link, replace, route } from './dom.js';
import { language, setLanguage, t } from './i18n.js';
import { adminViews } from './views-admin.js';
import { browseViews } from './views-browse.js';
import { graphView } from './views-graph.js';
import { loginView } from './views-login.js';

const root = document.getElementById('app');
const state = { spaces: [], info: { adminLogin: false, serverVersion: '' } };
let rendering = 0;

const LAST_SPACE = 'llmwiki.space';

function remembered() {
  try {
    return localStorage.getItem(LAST_SPACE);
  } catch {
    return null;
  }
}

function remember(name) {
  try {
    localStorage.setItem(LAST_SPACE, name);
  } catch {
    // Private browsing: the choice lasts as long as the page.
  }
}

function parseLocation() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const [path, search = ''] = hash.split('?');
  const parts = path
    .split('/')
    .filter((part) => part !== '')
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  return { parts, params: new URLSearchParams(search) };
}

export function navigate(to, { replace: replaceEntry = false } = {}) {
  if (replaceEntry) location.replace(`#${to}`);
  else location.hash = to;
}

function isAdmin() {
  return session.current && session.current.kind === 'admin';
}

const SPACE_VIEWS = ['search', 'entries', 'sources', 'tags', 'graph', 'status'];

function shell(space, active, view) {
  // Outside a space, in the admin pages for instance, the links lead to the space used last.
  const current = space ?? state.spaces.find((item) => item.name === remembered()) ?? state.spaces[0];
  const picker =
    state.spaces.length === 0
      ? null
      : h(
          'select',
          {
            class: 'space-picker',
            'aria-label': t('space'),
            onchange: (event) => navigate(route(['s', event.target.value, SPACE_VIEWS.includes(active) ? active : 'search'])),
          },
          state.spaces.map((item) => h('option', { value: item.name, selected: current && item.name === current.name }, item.name)),
        );
  const item = (name, to) => link(to, { class: active === name ? 'active' : null }, t(`nav.${name}`));
  const canMaintain = current && (isAdmin() || current.role === 'write');
  return [
    h(
      'header',
      { class: 'top' },
      link('/', { class: 'brand' }, 'LLMWiki'),
      picker,
      h(
        'nav',
        null,
        current
          ? [
              item('search', route(['s', current.name, 'search'])),
              item('entries', route(['s', current.name, 'entries'])),
              item('sources', route(['s', current.name, 'sources'])),
              item('tags', route(['s', current.name, 'tags'])),
              item('graph', route(['s', current.name, 'graph'])),
              canMaintain ? item('status', route(['s', current.name, 'status'])) : null,
            ]
          : null,
        isAdmin() ? item('admin', '/admin/spaces') : null,
      ),
      h(
        'div',
        { class: 'who' },
        h('span', { class: 'who-name', title: t(isAdmin() ? 'who.admin' : 'who.agent') }, session.current.name),
        h('button', { class: 'quiet', type: 'button', onclick: toggleLanguage }, language() === 'zh' ? 'English' : '中文'),
        h(
          'button',
          {
            class: 'quiet',
            type: 'button',
            onclick: async () => {
              await signOut().catch(() => {});
              navigate('/login');
            },
          },
          t('signOut'),
        ),
      ),
    ),
    h('main', { id: 'view' }, view),
  ];
}

function toggleLanguage() {
  setLanguage(language() === 'zh' ? 'en' : 'zh');
  void render();
}

function message(kind, title, detail) {
  return h('div', { class: `notice ${kind}` }, h('strong', null, title), detail ? h('p', null, detail) : null);
}

function describeError(error) {
  if (error instanceof ApiError) {
    if (error.code === 'forbidden') return message('error', t('error.forbidden'), error.message);
    if (error.code === 'not_found') return message('error', t('error.notFound'), error.message);
    if (error.code === 'network_error') return message('error', t('error.network'));
    if (error.code === 'rate_limited') return message('error', t('error.rateLimited'), error.message);
    return message('error', t('error.failed'), `${error.message} (${error.code})`);
  }
  console.error(error);
  return message('error', t('error.failed'), String(error?.message ?? error));
}

async function loadSpaces() {
  state.spaces = (await api.get('/api/v1/spaces')).spaces;
}

async function render() {
  const mine = (rendering += 1);
  const stale = () => mine !== rendering;
  document.documentElement.lang = language() === 'zh' ? 'zh-CN' : 'en';

  if (session.current === null) {
    try {
      state.info = await api.get('/web/info');
      await loadSession();
    } catch (error) {
      if (!stale()) replace(root, h('main', { class: 'center' }, describeError(error)));
      return;
    }
  }
  const { parts, params } = parseLocation();

  if (!session.current) {
    if (parts[0] !== 'login') {
      navigate('/login', { replace: true });
      return;
    }
    replace(root, loginView({ info: state.info, onSignedIn: () => navigate('/', { replace: true }), toggleLanguage }));
    return;
  }
  if (parts[0] === 'login') {
    navigate('/', { replace: true });
    return;
  }

  try {
    await loadSpaces();
  } catch (error) {
    if (!stale() && session.current) replace(root, shell(undefined, '', describeError(error)));
    return;
  }
  if (stale() || !session.current) return;

  // "/" opens the space used last, or the first one.
  if (parts.length === 0) {
    const last = state.spaces.find((space) => space.name === remembered()) ?? state.spaces[0];
    if (last) navigate(route(['s', last.name, 'search']), { replace: true });
    else if (isAdmin()) navigate('/admin/spaces', { replace: true });
    else replace(root, shell(undefined, '', message('info', t('noSpaces.title'), t('noSpaces.detail'))));
    return;
  }

  let space;
  let active = '';
  let build;
  const context = { params, parts, navigate, rerender: () => void render(), spaces: state.spaces, isAdmin: isAdmin() };
  if (parts[0] === 's' && parts.length >= 3) {
    space = state.spaces.find((item) => item.name === parts[1]);
    if (!space) {
      replace(root, shell(undefined, '', message('error', t('error.noSuchSpace'), parts[1])));
      return;
    }
    remember(space.name);
    active = { entry: 'entries', source: 'sources' }[parts[2]] ?? parts[2];
    const view = parts[2] === 'graph' ? graphView : browseViews[parts[2]];
    if (view) build = () => view({ ...context, space, canWrite: space.role === 'write' });
  } else if (parts[0] === 'admin' && isAdmin()) {
    active = 'admin';
    const view = adminViews[parts[1]];
    if (view) build = () => view(context);
  }
  if (!build) {
    replace(root, shell(space, active, message('error', t('error.notFound'), location.hash)));
    return;
  }

  replace(root, shell(space, active, h('p', { class: 'loading' }, t('loading'))));
  try {
    const view = await build();
    if (!stale()) replace(root, shell(space, active, view));
  } catch (error) {
    if (!stale() && session.current) replace(root, shell(space, active, describeError(error)));
  }
  if (!stale()) window.scrollTo(0, 0);
}

session.onSignedOut = () => navigate('/login', { replace: true });
window.addEventListener('hashchange', () => void render());
void render();
