/**
 * Canonical stored form of a document body: no byte-order mark, LF line endings, and no
 * unpaired surrogates (they cannot be stored as UTF-8).
 *
 * The server hashes this form, and the CLI uses the same function to hash local files, so
 * a file that only differs in line endings is recognised as unchanged without uploading it.
 */
export function normalizeBody(input: string): string {
  const withoutBom = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  return withoutBom.replace(/\r\n?/g, '\n').toWellFormed();
}

/**
 * JSON with object keys sorted at every level and no insignificant whitespace.
 * Two values that are equal as data produce the same string, which makes it a stable input
 * for hashing a request.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  const object = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(object).sort()) {
    if (object[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  }
  return `{${parts.join(',')}}`;
}
