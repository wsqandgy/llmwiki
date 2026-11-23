/**
 * The files of the web interface: a page, its scripts and its stylesheet.
 *
 * They are read once at start-up and served from memory by exact name, so no request can
 * make the server read a path of the caller's choosing.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';

import type { Reply, RequestContext } from '../http/listener.ts';

/** `packages/server/web`, resolved from this file so it works from any working directory. */
export const DEFAULT_WEB_DIR = join(import.meta.dirname, '..', '..', 'web');

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

/**
 * Nothing loads from anywhere but this server, nothing runs that is not one of its files,
 * and no other site may put the page in a frame. Entries are written by agents from
 * documents of many hands; this is what stands between such text and the session of the
 * person reading it, should the page ever fail to treat text as text.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  // Checked with the server on every load: the files change with the server version, and are small.
  'cache-control': 'no-cache',
};

export interface WebAsset {
  contentType: string;
  data: Buffer;
  etag: string;
}

export interface WebAssets {
  /** The page itself. */
  index: WebAsset;
  /** Everything in `assets/`, by file name. */
  files: ReadonlyMap<string, WebAsset>;
}

function load(path: string): WebAsset {
  const data = readFileSync(path);
  return {
    contentType: CONTENT_TYPES[extname(path)] ?? 'application/octet-stream',
    data,
    etag: `"${createHash('sha256').update(data).digest('base64url').slice(0, 22)}"`,
  };
}

/** Reads the web files, or returns undefined when this installation has none. */
export function loadWebAssets(dir: string = DEFAULT_WEB_DIR): WebAssets | undefined {
  const index = join(dir, 'index.html');
  if (!existsSync(index)) return undefined;
  const files = new Map<string, WebAsset>();
  const assets = join(dir, 'assets');
  if (existsSync(assets)) {
    for (const entry of readdirSync(assets, { withFileTypes: true })) {
      if (entry.isFile() && extname(entry.name) in CONTENT_TYPES) files.set(entry.name, load(join(assets, entry.name)));
    }
  }
  return { index: load(index), files };
}

const EMPTY = Buffer.alloc(0);

export function serveAsset(context: RequestContext, asset: WebAsset): Reply {
  const headers = { ...PAGE_HEADERS, etag: asset.etag };
  if (context.headers['if-none-match'] === asset.etag) {
    return { status: 304, body: null, headers, raw: { contentType: asset.contentType, data: EMPTY } };
  }
  return { body: null, headers, raw: { contentType: asset.contentType, data: asset.data } };
}
