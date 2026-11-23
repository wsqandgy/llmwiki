export const GRAPH_DEFAULT_LIMIT = 200;
export const GRAPH_MAX_LIMIT = 1000;
export const GRAPH_MAX_DEPTH = 3;

export const GRAPH_EDGE_KINDS = ['mention', 'related', 'relation'] as const;
/** mention: a [[slug]] link in the body. related: a weak relation. relation: a typed relation. */
export type GraphEdgeKind = (typeof GRAPH_EDGE_KINDS)[number];

export interface GraphNode {
  wikiId: string;
  slug: string;
  title: string;
  type: string;
  tags: string[];
  /** Edges to or from this entry in the whole space, counted after the edge-kind filter. */
  degree: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: GraphEdgeKind;
  /** The relation type, for edges of kind `relation`. */
  relationType?: string;
}

/**
 * `GET /spaces/{spaceId}/graph`
 *
 * Query parameters: `focus` (entry id or slug) with `depth` for a neighbourhood, otherwise
 * the best-connected entries; `limit`; `tag`, `type` and `kind` to filter.
 */
export interface GraphResponse {
  spaceId: string;
  /** Id of the entry the neighbourhood was built around, or null for an overview. */
  focus: string | null;
  nodes: GraphNode[];
  /** Only edges whose two ends are both in `nodes`. */
  edges: GraphEdge[];
  /** True when the graph asked for has more entries than were returned. */
  truncated: boolean;
  /** Size of the graph asked for before the limit: after the filters, around the focus when there is one. */
  totals: { nodes: number; edges: number };
}
