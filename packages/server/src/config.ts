import { isIP } from 'node:net';
import { join, resolve } from 'node:path';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8787;

/** Environment variable that stands in for `--data`. There is no implicit default directory. */
export const DATA_DIR_ENV = 'LLMWIKI_DATA_DIR';

/**
 * `sockaddr_un.sun_path` holds 104 bytes on macOS and 108 on Linux, including the terminator.
 * Staying at 100 keeps one limit for both.
 */
export const MAX_SOCKET_PATH_BYTES = 100;

/** Everything the server keeps on disk lives in one directory, laid out like this. */
export interface DataLayout {
  /** Absolute path of the data directory. */
  dataDir: string;
  dbPath: string;
  adminSocketPath: string;
  backupsDir: string;
}

export function dataLayout(dataDir: string): DataLayout {
  const root = resolve(dataDir);
  return {
    dataDir: root,
    dbPath: join(root, 'llmwiki.db'),
    adminSocketPath: join(root, 'admin.sock'),
    backupsDir: join(root, 'backups'),
  };
}

/** True when the address can only be reached from this machine. */
export function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  const family = isIP(name);
  if (family === 4) return name.startsWith('127.');
  if (family === 6) return name === '::1' || /^(0+:){7}0*1$/.test(name) || /^::ffff:127\.\d+\.\d+\.\d+$/.test(name);
  return false;
}
