// The graph of a space: entries as dots, what connects them as lines.
//
// The server gives nodes and edges and nothing about where to draw them. Positions are
// worked out here, by letting connected entries pull together and all entries push apart
// until the picture settles. The same graph always settles the same way: nothing is random.

import { api, query, spacePath } from './api.js';
import { h, link, replace, route } from './dom.js';
import { labelOf, t } from './i18n.js';
import { tagChips, typeBadge } from './views-browse.js';

const WIDTH = 1000;
const HEIGHT = 680;
const EDGE_KINDS = ['mention', 'related', 'relation'];
const LIMITS = [50, 100, 200, 500];
const LABELLED_EDGES = 80;

function radius(node) {
  return 6 + Math.sqrt(node.degree) * 2.5;
}

/** Starting places on a spiral, best-connected entries in the middle. */
function seed(nodes) {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const spread = Math.min(WIDTH, HEIGHT) / (2.4 * Math.sqrt(Math.max(nodes.length, 1)));
  return nodes.map((node, index) => ({
    node,
    x: WIDTH / 2 + Math.cos(index * golden) * Math.sqrt(index) * spread,
    y: HEIGHT / 2 + Math.sin(index * golden) * Math.sqrt(index) * spread,
    dx: 0,
    dy: 0,
  }));
}

/**
 * Moves the points a little towards rest and returns whether there is more to do. Entries
 * near each other push apart; the two ends of an edge pull together; all are drawn to the
 * middle, so that an entry nothing connects to stays in sight. How large the picture gets
 * does not matter: it is fitted to the frame once it has settled.
 */
function settle(points, pairs, step, steps) {
  // The distance connected entries come to rest at: wide enough for a label, and no wider
  // however few entries there are.
  const ideal = Math.max(60, Math.min(110, Math.sqrt((WIDTH * HEIGHT) / Math.max(points.length, 1)) * 0.75));
  const reach = ideal * 2.5;
  const heat = (WIDTH / 10) * (1 - step / steps);
  for (const point of points) {
    point.dx = (WIDTH / 2 - point.x) * 0.03;
    point.dy = (HEIGHT / 2 - point.y) * 0.03;
  }
  for (let a = 0; a < points.length; a += 1) {
    for (let b = a + 1; b < points.length; b += 1) {
      let dx = points[a].x - points[b].x;
      let dy = points[a].y - points[b].y;
      let distance = Math.hypot(dx, dy);
      if (distance < 0.01) {
        // Two entries on one spot: nudged apart in a direction that depends on which two they are.
        dx = ((a * 7 + b * 13) % 11) - 5 || 1;
        dy = ((a * 3 + b * 5) % 7) - 3 || 1;
        distance = Math.hypot(dx, dy);
      }
      // Entries far apart leave each other alone, or the unconnected would be driven out for ever.
      if (distance > reach) continue;
      const force = (ideal * ideal) / distance / distance;
      points[a].dx += dx * force;
      points[a].dy += dy * force;
      points[b].dx -= dx * force;
      points[b].dy -= dy * force;
    }
  }
  for (const [a, b] of pairs) {
    const dx = points[a].x - points[b].x;
    const dy = points[a].y - points[b].y;
    const force = Math.hypot(dx, dy) / ideal;
    points[a].dx -= dx * force;
    points[a].dy -= dy * force;
    points[b].dx += dx * force;
    points[b].dy += dy * force;
  }
  for (const point of points) {
    const length = Math.hypot(point.dx, point.dy);
    if (length === 0) continue;
    const move = Math.min(length, heat);
    point.x += (point.dx / length) * move;
    point.y += (point.dy / length) * move;
  }
  return step + 1 < steps;
}

function draw(graph, context, onSelect) {
  const { space } = context;
  const points = seed(graph.nodes);
  const indexOf = new Map(points.map((point, index) => [point.node.wikiId, index]));
  const pairs = [...new Set(graph.edges.map((edge) => [indexOf.get(edge.from), indexOf.get(edge.to)].sort((a, b) => a - b).join(' ')))].map((key) => key.split(' ').map(Number));
  // Two edges between the same pair are drawn side by side, not on top of each other.
  const seen = new Map();
  const edges = graph.edges.map((edge) => {
    const key = [edge.from, edge.to].sort().join(' ');
    const lane = seen.get(key) ?? 0;
    seen.set(key, lane + 1);
    return { edge, lane, from: points[indexOf.get(edge.from)], to: points[indexOf.get(edge.to)] };
  });

  const edgeLayer = h('g', { class: 'edges' });
  const nodeLayer = h('g', { class: 'nodes' });
  const world = h('g', null, edgeLayer, nodeLayer);
  const svg = h(
    'svg',
    { class: 'graph', viewBox: `0 0 ${WIDTH} ${HEIGHT}`, role: 'img', 'aria-label': t('nav.graph') },
    h('defs', null, h('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 10, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, h('path', { d: 'M 0 1 L 10 5 L 0 9 z', class: 'arrow' }))),
    world,
  );

  const labelled = edges.length <= LABELLED_EDGES;
  const edgeNodes = edges.map(({ edge }) => {
    const text = edge.kind === 'relation' ? labelOf('relation', edge.relationType) : t(`graph.edge.${edge.kind}`);
    return {
      line: h('line', { class: `edge ${edge.kind}`, 'marker-end': edge.kind === 'related' ? null : 'url(#arrow)' }, h('title', null, text)),
      label: labelled && edge.kind === 'relation' ? h('text', { class: 'edge-label' }, text) : null,
    };
  });
  for (const item of edgeNodes) edgeLayer.append(item.line, ...(item.label ? [item.label] : []));

  let selected;
  const nodeNodes = points.map((point) => {
    const { node } = point;
    const group = h(
      'g',
      {
        class: `node type-${node.type}${node.wikiId === graph.focus ? ' focus' : ''}`,
        tabindex: 0,
        role: 'button',
        'aria-label': node.title,
        onclick: () => select(point, group),
        onkeydown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            select(point, group);
          }
        },
      },
      h('circle', { r: radius(node) }),
      h('text', { x: radius(node) + 4, y: 4.5 }, node.title.length > 16 ? `${node.title.slice(0, 15)}…` : node.title),
      h('title', null, `${node.title} · ${labelOf('type', node.type)}`),
    );
    nodeLayer.append(group);
    return group;
  });
  const select = (point, group) => {
    selected?.classList.remove('selected');
    selected = group;
    group.classList.add('selected');
    onSelect(point.node);
  };

  const place = () => {
    points.forEach((point, index) => nodeNodes[index].setAttribute('transform', `translate(${point.x.toFixed(1)} ${point.y.toFixed(1)})`));
    edges.forEach(({ lane, from, to }, index) => {
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const length = Math.hypot(dx, dy) || 1;
      // Shifted sideways by its lane, and stopped at the rim of the circles so the arrow shows.
      const ox = (-dy / length) * lane * 5;
      const oy = (dx / length) * lane * 5;
      const start = radius(from.node) / length;
      const end = 1 - (radius(to.node) + 1) / length;
      const { line, label } = edgeNodes[index];
      line.setAttribute('x1', (from.x + dx * start + ox).toFixed(1));
      line.setAttribute('y1', (from.y + dy * start + oy).toFixed(1));
      line.setAttribute('x2', (from.x + dx * end + ox).toFixed(1));
      line.setAttribute('y2', (from.y + dy * end + oy).toFixed(1));
      if (label) {
        label.setAttribute('x', (from.x + dx / 2 + ox).toFixed(1));
        label.setAttribute('y', (from.y + dy / 2 + oy - 3).toFixed(1));
      }
    });
  };

  // Fewer rounds for a large graph: each one compares every pair of entries.
  const steps = Math.max(40, Math.min(320, Math.round(24000 / Math.max(points.length, 1))));
  let step = 0;
  // Worked out in slices of a few dozen milliseconds, so a large graph does not freeze the
  // page. Timers and not animation frames: a browser stops those for a tab that is not in
  // front, and the picture would be found half settled.
  const work = () => {
    const until = performance.now() + 40;
    while (step < steps && performance.now() < until) {
      settle(points, pairs, step, steps);
      step += 1;
    }
    place();
    fit();
    if (step < steps) setTimeout(work, 0);
  };

  // Looking around: the wheel zooms about the pointer, dragging the background moves the picture.
  const view = { x: 0, y: 0, k: 1 };
  const apply = () => world.setAttribute('transform', `translate(${view.x.toFixed(1)} ${view.y.toFixed(1)}) scale(${view.k.toFixed(3)})`);
  const fit = () => {
    if (points.length === 0) return;
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const [left, right, top, bottom] = [Math.min(...xs) - 40, Math.max(...xs) + 120, Math.min(...ys) - 30, Math.max(...ys) + 30];
    view.k = Math.min(2.4, WIDTH / Math.max(right - left, 1), HEIGHT / Math.max(bottom - top, 1));
    view.x = (WIDTH - (left + right) * view.k) / 2;
    view.y = (HEIGHT - (top + bottom) * view.k) / 2;
    apply();
  };
  const toWorld = (event) => {
    const box = svg.getBoundingClientRect();
    return { x: ((event.clientX - box.left) / box.width) * WIDTH, y: ((event.clientY - box.top) / box.height) * HEIGHT };
  };
  svg.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const at = toWorld(event);
      const k = Math.max(0.2, Math.min(6, view.k * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
      view.x = at.x - ((at.x - view.x) / view.k) * k;
      view.y = at.y - ((at.y - view.y) / view.k) * k;
      view.k = k;
      apply();
    },
    { passive: false },
  );
  let drag;
  svg.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.node')) return;
    drag = { at: toWorld(event), x: view.x, y: view.y };
    svg.setPointerCapture(event.pointerId);
    svg.classList.add('dragging');
  });
  svg.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const at = toWorld(event);
    view.x = drag.x + at.x - drag.at.x;
    view.y = drag.y + at.y - drag.at.y;
    apply();
  });
  const release = () => {
    drag = undefined;
    svg.classList.remove('dragging');
  };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);

  work();
  return { svg, fit };
}

export async function graphView(context) {
  const { space, params } = context;
  const current = {
    focus: params.get('focus') ?? '',
    depth: params.get('depth') ?? '1',
    limit: params.get('limit') ?? '200',
    tag: params.get('tag') ?? '',
    type: params.get('type') ?? '',
    kind: params.get('kind') ?? '',
  };
  const go = (change) => context.navigate(route(['s', space.name, 'graph'], { ...current, ...change }));
  const kinds = current.kind === '' ? EDGE_KINDS : current.kind.split(',');

  const [graph, tagList] = await Promise.all([
    api.get(spacePath(space.id, `/graph${query({ ...current, depth: current.focus ? current.depth : undefined })}`)),
    api.get(spacePath(space.id, '/tags')),
  ]);
  const focusNode = graph.nodes.find((node) => node.wikiId === graph.focus);

  const focusInput = h('input', { type: 'text', value: focusNode ? focusNode.slug : current.focus, placeholder: t('graph.focus.placeholder'), 'aria-label': t('graph.focus') });
  const controls = h(
    'form',
    {
      class: 'graph-controls',
      onsubmit: (event) => {
        event.preventDefault();
        go({ focus: focusInput.value.trim() });
      },
    },
    h('label', null, t('graph.focus'), focusInput),
    h('button', { type: 'submit' }, t('graph.apply')),
    current.focus ? h('button', { type: 'button', class: 'quiet', onclick: () => go({ focus: '' }) }, t('graph.wholeSpace')) : null,
    current.focus
      ? h(
          'label',
          null,
          t('graph.depth'),
          h('select', { onchange: (event) => go({ depth: event.target.value }) }, ['1', '2', '3'].map((depth) => h('option', { value: depth, selected: depth === current.depth }, depth))),
        )
      : null,
    h(
      'label',
      null,
      t('graph.limit'),
      h('select', { onchange: (event) => go({ limit: event.target.value }) }, LIMITS.map((limit) => h('option', { value: String(limit), selected: String(limit) === current.limit }, String(limit)))),
    ),
    tagList.tags.length > 0 || current.tag
      ? h(
          'select',
          { 'aria-label': t('filter.tag'), onchange: (event) => go({ tag: event.target.value }) },
          h('option', { value: '' }, t('filter.anyTag')),
          [...new Set([...tagList.tags.filter((usage) => usage.wikis > 0).map((usage) => usage.tag), ...(current.tag ? [current.tag] : [])])].map((tag) => h('option', { value: tag, selected: tag === current.tag }, tag)),
        )
      : null,
    h(
      'span',
      { class: 'checks' },
      EDGE_KINDS.map((kind) =>
        h(
          'label',
          { class: 'check' },
          h('input', {
            type: 'checkbox',
            checked: kinds.includes(kind),
            onchange: (event) => {
              const next = EDGE_KINDS.filter((name) => (name === kind ? event.target.checked : kinds.includes(name)));
              // None ticked would show nothing; it is taken to mean all.
              go({ kind: next.length === 0 || next.length === EDGE_KINDS.length ? '' : next.join(',') });
            },
          }),
          t(`graph.edge.${kind}`),
        ),
      ),
    ),
  );

  const panel = h('aside', { class: 'side graph-panel' });
  const showNode = (node) =>
    replace(
      panel,
      node
        ? [
            h('h2', null, node.title),
            h('p', null, typeBadge(node.type)),
            tagChips(space, node.tags),
            h('p', { class: 'muted' }, t('graph.degree', { n: node.degree })),
            link(route(['s', space.name, 'entry', node.wikiId]), { class: 'button' }, t('graph.openEntry')),
            node.wikiId === graph.focus ? null : h('button', { type: 'button', onclick: () => go({ focus: node.wikiId }) }, t('graph.focusHere')),
          ]
        : [
            h('h2', null, t('graph.legend')),
            h(
              'ul',
              { class: 'legend' },
              [...new Set(graph.nodes.map((node) => node.type))].map((type) => h('li', null, h('span', { class: `dot type-${type}` }), labelOf('type', type))),
              EDGE_KINDS.filter((kind) => graph.edges.some((edge) => edge.kind === kind)).map((kind) => h('li', null, h('span', { class: `stroke ${kind}` }), t(`graph.edge.${kind}`))),
            ),
            h('p', { class: 'muted' }, t('graph.help')),
          ],
    );
  showNode(focusNode);

  const summary = h(
    'p',
    { class: 'muted' },
    t('graph.summary', { nodes: graph.nodes.length, edges: graph.edges.length }),
    graph.truncated ? h('span', { class: 'badge warn' }, t('graph.truncated', { shown: graph.nodes.length, total: graph.totals.nodes })) : null,
  );
  if (graph.nodes.length === 0) {
    return h('div', null, h('div', { class: 'heading' }, h('h1', null, t('nav.graph'))), controls, h('p', { class: 'empty' }, t('graph.empty')));
  }
  const picture = draw(graph, context, showNode);
  return h(
    'div',
    null,
    h('div', { class: 'heading' }, h('h1', null, t('nav.graph')), h('div', { class: 'aside' }, h('button', { type: 'button', class: 'quiet', onclick: picture.fit }, t('graph.fit')))),
    controls,
    summary,
    h('div', { class: 'reading graph-layout' }, h('div', { class: 'graph-frame' }, picture.svg), panel),
  );
}
