/**
 * The entries of a space as a graph: what links to what, and how.
 *
 * Nodes are active entries. Edges come from the current revision of each: `[[slug]]` links
 * in the text, weak relations, and typed relations. An edge exists only while both of its
 * ends are active. This module reports facts; grouping and layout are for whoever draws it.
 */
import {
  GRAPH_DEFAULT_LIMIT,
  GRAPH_EDGE_KINDS,
  GRAPH_MAX_DEPTH,
  GRAPH_MAX_LIMIT,
  type GraphEdge,
  type GraphEdgeKind,
  type GraphNode,
  type GraphResponse,
} from '@llmwiki/contracts';

import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import { isId } from '../ids.ts';
import { readTagsOf, tagFilter, type Tag } from '../tags/service.ts';
import { normalizeSlug } from '../text/normalize.ts';

export interface GraphOptions {
  /** Entry id or slug to build a neighbourhood around. Without it: the best-connected entries. */
  focus?: string;
  /** How many steps from the focus to follow. */
  depth?: number;
  limit?: number;
  /** Only entries that carry every one of these tags. The focus itself is always kept. */
  tags?: readonly Tag[];
  /** Only entries of this type. The focus itself is always kept. */
  type?: string;
  kinds?: readonly GraphEdgeKind[];
}

interface NodeRow {
  wikiId: string;
  slug: string;
  title: string;
  type: string;
}

export function parseEdgeKinds(values: readonly string[]): GraphEdgeKind[] | undefined {
  const names = values.flatMap((value) => value.split(',')).map((value) => value.trim()).filter((value) => value !== '');
  if (names.length === 0) return undefined;
  for (const name of names) {
    if (!GRAPH_EDGE_KINDS.includes(name as GraphEdgeKind)) {
      throw new ApiError('invalid_request', `"kind" must be one or more of: ${GRAPH_EDGE_KINDS.join(', ')}`);
    }
  }
  return [...new Set(names)] as GraphEdgeKind[];
}

export function buildGraph(db: Db, spaceId: string, options: GraphOptions = {}): GraphResponse {
  const limit = Math.min(Math.max(options.limit ?? GRAPH_DEFAULT_LIMIT, 1), GRAPH_MAX_LIMIT);
  const depth = Math.min(Math.max(options.depth ?? 1, 1), GRAPH_MAX_DEPTH);
  const kinds = new Set<GraphEdgeKind>(options.kinds ?? GRAPH_EDGE_KINDS);

  // One read transaction: nodes and edges are from the same moment.
  return db.read(() => {
    let focus: string | null = null;
    if (options.focus !== undefined) {
      const byId = isId(options.focus, 'wiki');
      const row = db.get<{ id: string }>(
        `SELECT id FROM wiki WHERE space_id = ? AND ${byId ? 'id' : 'slug'} = ? AND status = 'active'`,
        [spaceId, byId ? options.focus : normalizeSlug(options.focus)],
      );
      if (!row) throw new ApiError('not_found', 'No such wiki entry in this space');
      focus = row.id;
    }

    const tagged = tagFilter('wiki', options.tags ?? [], 'w.space_id', 'w.id');
    const eligible = new Map<string, NodeRow>();
    for (const row of db.all<NodeRow>(
      `SELECT w.id AS wikiId, w.slug AS slug, v.title AS title, v.type AS type
         FROM wiki w
         JOIN wiki_versions v ON v.space_id = w.space_id AND v.wiki_id = w.id AND v.rev = w.current_rev
        WHERE w.space_id = ? AND w.status = 'active'
          AND (w.id = ? OR (1 = 1${options.type === undefined ? '' : ' AND v.type = ?'}${tagged.sql}))`,
      [spaceId, focus ?? '', ...(options.type === undefined ? [] : [options.type]), ...tagged.params],
    )) {
      eligible.set(row.wikiId, row);
    }

    const edges: GraphEdge[] = [];
    const keep = (edge: GraphEdge): void => {
      if (kinds.has(edge.kind) && eligible.has(edge.from) && eligible.has(edge.to)) edges.push(edge);
    };
    if (kinds.has('mention') || kinds.has('related')) {
      for (const row of db.all<{ from: string; to: string; kind: 'mention' | 'related' }>(
        `SELECT f.id AS "from", l.to_wiki_id AS "to", l.link_type AS kind
           FROM wiki f
           CROSS JOIN wiki_links l ON l.space_id = f.space_id AND l.wiki_id = f.id AND l.wiki_rev = f.current_rev
          WHERE f.space_id = ? AND f.status = 'active'
          ORDER BY f.id, l.to_wiki_id, l.link_type`,
        [spaceId],
      )) {
        keep({ from: row.from, to: row.to, kind: row.kind });
      }
    }
    if (kinds.has('relation')) {
      for (const row of db.all<{ from: string; to: string; relationType: string }>(
        `SELECT f.id AS "from", r.to_wiki_id AS "to", r.relation_type AS relationType
           FROM wiki f
           CROSS JOIN wiki_relations r ON r.space_id = f.space_id AND r.wiki_id = f.id AND r.wiki_rev = f.current_rev
          WHERE f.space_id = ? AND f.status = 'active'
          ORDER BY f.id, r.to_wiki_id, r.relation_type`,
        [spaceId],
      )) {
        keep({ from: row.from, to: row.to, kind: 'relation', relationType: row.relationType });
      }
    }

    const degree = new Map<string, number>();
    const neighbours = new Map<string, Set<string>>();
    const touch = (a: string, b: string): void => {
      degree.set(a, (degree.get(a) ?? 0) + 1);
      let set = neighbours.get(a);
      if (!set) neighbours.set(a, (set = new Set()));
      set.add(b);
    };
    for (const edge of edges) {
      touch(edge.from, edge.to);
      touch(edge.to, edge.from);
    }
    const byWeight = (a: string, b: string): number =>
      (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || (eligible.get(a)!.slug < eligible.get(b)!.slug ? -1 : 1);

    // The part of the graph that was asked for, most important first.
    let wanted: string[];
    if (focus === null) {
      wanted = [...eligible.keys()].sort(byWeight);
    } else {
      wanted = [focus];
      const seen = new Set(wanted);
      let frontier = [focus];
      for (let step = 0; step < depth && frontier.length > 0; step += 1) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const other of neighbours.get(id) ?? []) {
            if (seen.has(other)) continue;
            seen.add(other);
            next.push(other);
          }
        }
        // Nearer entries first; among equally near ones, the better connected.
        next.sort(byWeight);
        wanted.push(...next);
        frontier = next;
      }
    }

    const wantedSet = new Set(wanted);
    const shown = new Set(wanted.slice(0, limit));
    const tags = readTagsOf(db, spaceId, 'wiki', [...shown]);
    const nodes: GraphNode[] = [...shown].map((id) => {
      const row = eligible.get(id)!;
      return { wikiId: id, slug: row.slug, title: row.title, type: row.type, tags: tags.get(id) ?? [], degree: degree.get(id) ?? 0 };
    });
    return {
      spaceId,
      focus,
      nodes,
      edges: edges.filter((edge) => shown.has(edge.from) && shown.has(edge.to)),
      truncated: wanted.length > shown.size,
      totals: {
        nodes: wanted.length,
        edges: edges.filter((edge) => wantedSet.has(edge.from) && wantedSet.has(edge.to)).length,
      },
    };
  });
}
