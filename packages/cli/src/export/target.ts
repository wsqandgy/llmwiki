/**
 * The directory an export is written into.
 *
 * An export is a copy of a whole knowledge base, and it is written where a person pointed:
 * it must never replace a file, never mix with what is already there, and never be led out
 * of its directory by a link. So the target has to be absent or empty, every directory and
 * file below it is created here and only if its name is free, and before anything is created
 * the directories above it are checked to be the ones made by this export, not something
 * that took their place since.
 */
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';

import { CliError, errnoOf, reasonOf } from '../errors.ts';

// The umask can narrow these and never widens them, so nothing created here is open to anyone
// but its owner. They are not set a second time: a file system without modes, as on most
// removable disks, would refuse that, and has nothing to protect a file with anyway.
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

function inspect(path: string): BigIntStats | undefined {
  try {
    // lstat, so that a link is seen as a link.
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw new CliError('file_error', `cannot inspect ${path}: ${reasonOf(error)}`);
  }
}

/**
 * Fails unless `dir` is absent or an empty directory, and changes nothing, so that it can run
 * before the first request: a refusal must not cost a round trip, and must not depend on one.
 */
export function checkTarget(dir: string): BigIntStats | undefined {
  const stats = inspect(dir);
  if (stats === undefined) return undefined;
  if (stats.isSymbolicLink()) {
    throw new CliError('file_error', `${dir} is a symbolic link, and an export does not follow links; name the directory it should be written into`);
  }
  if (!stats.isDirectory()) throw new CliError('file_error', `${dir} exists and is not a directory`);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    throw new CliError('file_error', `cannot read ${dir}: ${reasonOf(error)}`);
  }
  if (names.length > 0) {
    throw new CliError(
      'dir_not_empty',
      `${dir} is not empty, and an export never overwrites or adds to what is there; choose a directory that is empty or does not exist yet`,
    );
  }
  return stats;
}

export interface ExportTarget {
  /** Creates the file, and the directories above it that this export has not made yet. */
  write(segments: readonly string[], content: Uint8Array): void;
  /** Creates a directory that stays even when nothing is written into it. */
  makeDirectory(segments: readonly string[]): void;
}

/** A name that `join` could resolve to somewhere else is a mistake of the caller, not of the server. */
function assertPlainName(name: string): void {
  if (name === '' || name === '.' || name === '..' || /[/\\\u0000]/.test(name)) {
    throw new Error(`"${name}" cannot be used as a file name in an export`);
  }
}

/**
 * Takes `root` as the place of one export: creates it, or adopts it when it is an empty
 * directory. An adopted directory keeps its mode; everything put into it is closed on its own.
 */
export function openTarget(root: string): ExportTarget {
  /** Every directory this export may write into, with what it was when it was created or adopted. */
  const own = new Map<string, BigIntStats>();

  const taken = (path: string): CliError =>
    new CliError(
      'file_error',
      `${path} already exists, and an export never overwrites: something else is writing into ${root}, or this file system takes two different names for one`,
    );
  const replaced = (path: string): CliError =>
    new CliError('file_error', `${path} is no longer the directory this export created; something else is changing ${root}`);

  const create = (path: string): void => {
    try {
      // Not recursive: a name that is already taken fails instead of being reused.
      mkdirSync(path, { mode: DIRECTORY_MODE });
    } catch (error) {
      if (errnoOf(error) === 'EEXIST') throw taken(path);
      throw new CliError('file_error', `cannot create the directory ${path}: ${reasonOf(error)}`);
    }
    const stats = inspect(path);
    if (stats === undefined || !stats.isDirectory()) throw replaced(path);
    own.set(path, stats);
  };

  /** The directory for `segments`, after checking that it and everything above it are still this export's own. */
  const directory = (segments: readonly string[]): string => {
    let path = root;
    for (let depth = 0; ; depth += 1) {
      const known = own.get(path);
      if (known === undefined) create(path);
      else {
        // A directory swapped for a link, or for another directory, has a different identity.
        const now = inspect(path);
        if (now === undefined || !now.isDirectory() || now.dev !== known.dev || now.ino !== known.ino) throw replaced(path);
      }
      const name = segments[depth];
      if (name === undefined) return path;
      assertPlainName(name);
      path = join(path, name);
    }
  };

  try {
    // What lies above the target is not part of the export; it is made the way `mkdir -p` makes it.
    mkdirSync(dirname(root), { recursive: true });
  } catch (error) {
    throw new CliError('file_error', `cannot create the directory ${dirname(root)}: ${reasonOf(error)}`);
  }
  // Looked at again, now that the export is about to start: the first check was several requests ago.
  const existing = checkTarget(root);
  if (existing === undefined) create(root);
  else own.set(root, existing);

  return {
    makeDirectory: (segments) => void directory(segments),
    write(segments, content) {
      const name = segments[segments.length - 1];
      if (name === undefined) throw new Error('a file in an export needs a name');
      assertPlainName(name);
      const path = join(directory(segments.slice(0, -1)), name);
      let fd: number;
      try {
        // `wx` creates the file or fails: an existing file is not opened, and a link is not followed.
        fd = openSync(path, 'wx', FILE_MODE);
      } catch (error) {
        if (errnoOf(error) === 'EEXIST') throw taken(path);
        throw new CliError('file_error', `cannot create ${path}: ${reasonOf(error)}`);
      }
      try {
        writeFileSync(fd, content);
      } catch (error) {
        throw new CliError('file_error', `cannot write ${path}: ${reasonOf(error)}`);
      } finally {
        closeSync(fd);
      }
    },
  };
}
