import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Invocation } from '../args.ts';
import { CliError, UsageError, errnoOf, reasonOf } from '../errors.ts';
import { err, out, printJson } from '../io.ts';

const SKILL_NAME = 'llmwiki-skill';
const SKILL_FILE = 'SKILL.md';

/** Where each supported agent keeps its skills, below the home directory. */
const AGENT_HOME = { 'claude-code': '.claude', codex: '.codex' } as const;
const AGENTS = [...Object.keys(AGENT_HOME), 'other'];

/**
 * The skill ships with the CLI so that the two always match. A published package carries it
 * in its own `skills` directory; in this repository it lives at `skills/llmwiki-skill`, two
 * levels above the package.
 */
function bundledSkillDir(): string {
  const packageRoot = join(import.meta.dirname, '..', '..');
  const packaged = join(packageRoot, 'skills', SKILL_NAME);
  return exists(packaged) ? packaged : join(packageRoot, '..', '..', 'skills', SKILL_NAME);
}

/** Regular files below `root`, as forward-slash relative paths. Links are not followed. */
function listFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const stats = lstatSync(join(dir, name));
      if (stats.isDirectory()) walk(join(dir, name), `${prefix}${name}/`);
      else if (stats.isFile()) files.push(`${prefix}${name}`);
    }
  };
  walk(root, '');
  return files;
}

function readBundledSkill(source: string): string[] {
  let files: string[];
  try {
    files = listFiles(source);
  } catch (error) {
    const missing = errnoOf(error) === 'ENOENT' || errnoOf(error) === 'ENOTDIR';
    throw new CliError('skill_missing', `the skill that ships with this CLI ${missing ? 'is missing' : `cannot be read (${reasonOf(error)})`}: ${source}`);
  }
  if (files.length === 0) throw new CliError('skill_missing', `the skill that ships with this CLI is empty: ${source}`);
  if (!files.includes(SKILL_FILE)) throw new CliError('skill_missing', `the skill that ships with this CLI has no ${SKILL_FILE}: ${source}`);
  return files;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export async function skillInstall(invocation: Invocation): Promise<number> {
  const { io, options } = invocation;
  const agent = options.agent;
  if (agent === undefined || !AGENTS.includes(agent)) throw new UsageError(`--agent must be one of: ${AGENTS.join(', ')}`);

  const source = io.skillSourceDir ?? bundledSkillDir();
  const files = readBundledSkill(source);

  if (agent === 'other') {
    if (options.dir !== undefined || options.force === true) {
      throw new UsageError('--dir and --force do not apply to "--agent other", which only prints the skill');
    }
    const text = readFileSync(join(source, SKILL_FILE), 'utf8');
    if (options.json) printJson(io, { agent, text, files });
    else {
      io.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
      const others = files.filter((file) => file !== SKILL_FILE);
      if (others.length > 0) err(io, `note: the skill refers to more files, which are not printed: ${others.join(', ')} (in ${source})`);
    }
    return 0;
  }

  const parent = options.dir ?? join(io.homeDir ?? homedir(), AGENT_HOME[agent as keyof typeof AGENT_HOME], 'skills');
  const destination = join(parent, SKILL_NAME);
  if (exists(destination) && options.force !== true) {
    throw new CliError('already_installed', `${destination} already exists; pass --force to replace it`);
  }

  // Copied next to the destination and swapped in, so a failed copy never leaves half a skill.
  const staging = `${destination}.tmp-${process.pid}`;
  try {
    rmSync(staging, { recursive: true, force: true });
    for (const file of files) {
      const target = join(staging, ...file.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(source, ...file.split('/')), target);
    }
    rmSync(destination, { recursive: true, force: true });
    renameSync(staging, destination);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw new CliError('file_error', `cannot install the skill into ${destination}: ${reasonOf(error)}`);
  }

  if (options.json) printJson(io, { agent, path: destination, files });
  else out(io, `Installed the LLMWiki skill for ${agent} in ${destination} (${files.length} ${files.length === 1 ? 'file' : 'files'})`);
  return 0;
}
