export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface Route<H> {
  method: Method;
  pattern: string;
  segments: readonly string[];
  handler: H;
}

export interface RouteMatch<H> {
  handler: H;
  /** The pattern that matched, e.g. `/api/v1/spaces/:spaceId/raw/:id`. Safe to log. */
  pattern: string;
  params: Record<string, string>;
}

/**
 * Exact-segment router. Patterns are literal segments and `:name` parameters;
 * there are no wildcards, so a route can never swallow a path it was not written for.
 */
export class Router<H> {
  readonly #routes: Route<H>[] = [];

  on(method: Method, pattern: string, handler: H): this {
    if (!pattern.startsWith('/')) throw new Error(`Route pattern must start with "/": ${pattern}`);
    const segments = pattern.split('/').slice(1);
    const duplicate = this.#routes.some(
      (route) => route.method === method && route.segments.length === segments.length && route.pattern === pattern,
    );
    if (duplicate) throw new Error(`Route registered twice: ${method} ${pattern}`);
    this.#routes.push({ method, pattern, segments, handler });
    return this;
  }

  /**
   * Returns `undefined` when nothing matches, including when a path segment is not valid
   * percent-encoding. Literal segments win over parameters regardless of registration order.
   */
  match(method: string, pathname: string): RouteMatch<H> | undefined {
    if (!pathname.startsWith('/')) return undefined;
    const rawSegments = pathname.split('/').slice(1);
    const segments: string[] = [];
    for (const raw of rawSegments) {
      try {
        segments.push(decodeURIComponent(raw));
      } catch {
        return undefined;
      }
    }

    let best: { route: Route<H>; params: Record<string, string>; literals: number } | undefined;
    for (const route of this.#routes) {
      if (route.method !== method || route.segments.length !== segments.length) continue;
      const params: Record<string, string> = {};
      let literals = 0;
      let matched = true;
      for (let index = 0; index < segments.length; index += 1) {
        const expected = route.segments[index]!;
        const actual = segments[index]!;
        if (expected.startsWith(':')) {
          if (actual === '') {
            matched = false;
            break;
          }
          params[expected.slice(1)] = actual;
        } else if (expected === actual) {
          literals += 1;
        } else {
          matched = false;
          break;
        }
      }
      if (matched && (!best || literals > best.literals)) best = { route, params, literals };
    }
    return best ? { handler: best.route.handler, pattern: best.route.pattern, params: best.params } : undefined;
  }
}
