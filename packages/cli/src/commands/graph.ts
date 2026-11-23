import { GRAPH_EDGE_KINDS, GRAPH_MAX_DEPTH, GRAPH_MAX_LIMIT, type GraphEdge, type GraphNode, type GraphResponse } from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import { UsageError } from '../errors.ts';
import { count, out, printJson } from '../io.ts';
import { resolveSpace, spacePath, type Session } from '../session.ts';
import { parsePositiveInt } from './raw.ts';
import { tagOptions } from './tag.ts';

const FORMATS = ['text', 'mermaid', 'dot'] as const;
type Format = (typeof FORMATS)[number];

function edgeLabel(edge: GraphEdge): string {
  return edge.kind === 'relation' ? (edge.relationType ?? 'relation') : edge.kind === 'related' ? 'related' : 'links to';
}

function truncation(graph: GraphResponse): string {
  return graph.truncated
    ? `Showing ${count(graph.nodes.length, 'entry', 'entries')} of ${graph.totals.nodes}; raise --limit, or narrow it with --focus, --tag or --type.`
    : '';
}

export function renderGraphText(graph: GraphResponse): string {
  const byId = new Map(graph.nodes.map((node) => [node.wikiId, node]));
  const name = (id: string): string => byId.get(id)?.slug ?? id;
  const lines = [`${count(graph.nodes.length, 'entry', 'entries')}, ${count(graph.edges.length, 'edge')}`];
  if (graph.truncated) lines.push(truncation(graph));
  if (graph.nodes.length > 0) {
    lines.push('', 'Entries (links in and out)');
    for (const node of graph.nodes) {
      lines.push(`  ${node.slug}  [${node.type}]  ${node.degree}${node.tags.length > 0 ? `  #${node.tags.join(' #')}` : ''}`);
    }
  }
  if (graph.edges.length > 0) {
    lines.push('', 'Edges');
    for (const edge of graph.edges) lines.push(`  ${name(edge.from)}  --${edgeLabel(edge)}-->  ${name(edge.to)}`);
  }
  return lines.join('\n');
}

/** Text inside a quoted label: neither Mermaid nor DOT may see a quote or a line break in it. */
function label(text: string, quote: string): string {
  return text.replace(/["\\\r\n]/g, (character) => (character === '"' ? quote : ' '));
}

export function renderMermaid(graph: GraphResponse): string {
  const ids = new Map(graph.nodes.map((node, index) => [node.wikiId, `n${index + 1}`]));
  const lines = ['graph LR'];
  for (const node of graph.nodes) lines.push(`  ${ids.get(node.wikiId)}["${label(node.title, '#quot;')}"]`);
  for (const edge of graph.edges) {
    const from = ids.get(edge.from);
    const to = ids.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (edge.kind === 'relation') lines.push(`  ${from} -->|${label(edge.relationType ?? 'relation', "'")}| ${to}`);
    else lines.push(`  ${from} ${edge.kind === 'related' ? '-.->' : '-->'} ${to}`);
  }
  if (graph.truncated) lines.push(`  %% ${truncation(graph)}`);
  return lines.join('\n');
}

export function renderDot(graph: GraphResponse): string {
  const node = (entry: GraphNode): string => `  "${entry.wikiId}" [label="${label(entry.title, '\\"')}"];`;
  const lines = ['digraph llmwiki {', '  rankdir=LR;', '  node [shape=box];', ...graph.nodes.map(node)];
  for (const edge of graph.edges) {
    const attributes =
      edge.kind === 'relation' ? ` [label="${label(edge.relationType ?? 'relation', '\\"')}"]` : edge.kind === 'related' ? ' [style=dashed]' : '';
    lines.push(`  "${edge.from}" -> "${edge.to}"${attributes};`);
  }
  if (graph.truncated) lines.push(`  // ${truncation(graph)}`);
  lines.push('}');
  return lines.join('\n');
}

export async function graph(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const format = (options.format ?? 'text') as Format;
  if (!FORMATS.includes(format)) throw new UsageError(`--format must be one of: ${FORMATS.join(', ')}`);
  const depth = options.depth === undefined ? undefined : parsePositiveInt(options.depth, '--depth', GRAPH_MAX_DEPTH);
  if (depth !== undefined && options.focus === undefined) throw new UsageError('--depth needs --focus: it is how far to go from one entry');
  const limit = options.limit === undefined ? undefined : parsePositiveInt(options.limit, '--limit', GRAPH_MAX_LIMIT);
  const kinds = tagOptions(options.edges === undefined ? undefined : [options.edges]);
  for (const kind of kinds) {
    if (!(GRAPH_EDGE_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--edges takes one or more of: ${GRAPH_EDGE_KINDS.join(', ')}`);
  }
  const tags = tagOptions(options.tag);

  const space = await resolveSpace(session);
  const response = await session.client.request<GraphResponse>('GET', `${spacePath(space.id)}/graph`, {
    query: {
      focus: options.focus,
      depth,
      limit,
      type: options.type,
      tag: tags.length > 0 ? tags.join(',') : undefined,
      kind: kinds.length > 0 ? kinds.join(',') : undefined,
    },
  });
  const drawn = format === 'mermaid' ? renderMermaid(response) : format === 'dot' ? renderDot(response) : undefined;
  // With --json the answer is the graph as data. A diagram that was asked for as well comes
  // along inside it, so that neither option silently wins over the other.
  if (options.json) printJson(io, drawn === undefined ? response : { ...response, rendering: { format, text: drawn } });
  else out(io, drawn ?? renderGraphText(response));
  return 0;
}
