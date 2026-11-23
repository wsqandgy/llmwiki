/** What the tests of the two setup scripts share: running a script, and cleaning up after it. */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';

export const REPO = resolve(import.meta.dirname, '../..');

export interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function exec(command: string, args: readonly string[], env: Record<string, string | undefined>, cwd = REPO): Promise<Run> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    let exited: { code: number | null } | undefined;
    let done = false;
    const finish = (): void => {
      if (done || exited === undefined) return;
      done = true;
      resolveRun({ code: exited.code, stdout, stderr });
    };
    child.on('close', (code) => {
      exited ??= { code };
      finish();
    });
    // Not only "close": should a server the script leaves behind hold a pipe open, the test
    // is to fail on what it checks, not to hang.
    child.on('exit', (code) => {
      exited = { code };
      setTimeout(finish, 2000).unref();
    });
  });
}

/** For putting a path into a regular expression. */
export function esc(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stops the process whose id is in the file, and waits until it is gone. */
export async function stopPid(file: string): Promise<void> {
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 100 && alive(pid); i += 1) await new Promise((done) => setTimeout(done, 50));
}

export function executable(path: string, text: string): void {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

/** The node that runs the tests is the one the scripts find. */
export const basePath = `${dirname(process.execPath)}:${process.env['PATH'] ?? ''}`;

/** The environment of whoever runs the tests, without what would steer the scripts or the commands they call. */
export const baseEnv = (extra: Record<string, string> = {}): Record<string, string | undefined> => ({
  ...process.env,
  PATH: basePath,
  SUDO_UID: undefined,
  SUDO_GID: undefined,
  XDG_CONFIG_HOME: undefined,
  LLMWIKI_DATA_DIR: undefined,
  LLMWIKI_CONFIG: undefined,
  LLMWIKI_URL: undefined,
  LLMWIKI_TOKEN: undefined,
  LLMWIKI_SPACE: undefined,
  LLMWIKI_SYSTEMD_DIR: undefined,
  LLMWIKI_HELPER_DIR: undefined,
  ...extra,
});

/** The scripts are for machines with a POSIX shell. */
export const skip = process.platform === 'win32';
