#!/usr/bin/env node
/**
 * Looks at everything that would leave this machine in a release, in the three ways it can
 * leave, and fails when something is there that should not be:
 *
 *   git      every file Git would track (tracked, or untracked and not ignored), and of
 *            every commit, who made it and what its message says
 *   npm      every file of the three packages in build/ (run scripts/build-packages.mjs first)
 *   docker   every file .dockerignore lets into the image build context
 *
 * A file is refused for its name (working documents, local databases, tokens, key files),
 * or for its content: the name or home directory of whoever runs the check, and any term
 * listed in .release-denylist. That file is local and never published; put one term per
 * line there for names that must not appear in public, such as an employer or an internal
 * system. Lines starting with # are comments.
 *
 * A commit is refused when its author or committer address was made up by Git from the name
 * of this machine (no user.name and user.email were set), or names a term of the deny list,
 * and when its message contains any of the terms looked for in files.
 *
 *   node scripts/release-check.mjs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DENYLIST = '.release-denylist';

const FORBIDDEN_NAMES = [
  [/^LLMWiki [^/]*$/u, 'working document'],
  [/^research\//, 'working document'],
  [/\.(docx?|xlsx?|pptx?|pdf)$/i, 'office document'],
  [/\.(db|db-wal|db-shm|sqlite3?)$/i, 'database file'],
  [/\.(token|pem|key|p12|pfx)$/i, 'credential file'],
  [/(^|\/)\.env(\.|$)/, 'environment file'],
  [/(^|\/)\.release-denylist$/, 'the deny list itself'],
  [/(^|\/)(ctx|draft|notes)\/.*\.(md|json)$/, 'agent working file'],
];

const terms = [
  { term: userInfo().username, why: 'user name of this machine' },
  { term: homedir(), why: 'home directory of this machine' },
];
if (existsSync(join(root, DENYLIST))) {
  for (const line of readFileSync(join(root, DENYLIST), 'utf8').split('\n')) {
    const term = line.trim();
    if (term !== '' && !term.startsWith('#')) terms.push({ term, why: `listed in ${DENYLIST}` });
  }
}
const needles = terms.filter(({ term }) => term.length >= 3).map(({ term, why }) => ({ needle: term.toLowerCase(), term, why }));

const problems = [];
const seen = new Map();

/** Checks one file of one channel. `path` is how the channel names it; `file` is where it is on disk. */
function inspect(channel, path, file) {
  for (const [pattern, why] of FORBIDDEN_NAMES) {
    if (pattern.test(path)) problems.push(`${channel}: ${path}  (${why})`);
  }
  let hits = seen.get(file);
  if (hits === undefined) {
    hits = [];
    const bytes = readFileSync(file);
    // Binary files are judged by their name alone.
    if (!bytes.subarray(0, 8192).includes(0)) {
      const text = bytes.toString('utf8').toLowerCase();
      for (const { needle, term, why } of needles) if (text.includes(needle)) hits.push(`contains "${term}" (${why})`);
    }
    seen.set(file, hits);
  }
  for (const hit of hits) problems.push(`${channel}: ${path}  ${hit}`);
}

function filesUnder(dir, prefix = '') {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) files.push(...filesUnder(join(dir, entry.name), `${relative}/`));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

// ---- git ----
const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter((path) => path !== '' && existsSync(join(root, path)) && lstatSync(join(root, path)).isFile());
for (const path of tracked) inspect('git', path, join(root, path));

// ---- git history ----
// A push sends more than files: every commit says who made it, on which machine if Git had
// to guess, and carries a message.
let commits = 0;
let history = '';
try {
  history = execFileSync('git', ['log', '--all', '--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%B%x01'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
} catch {
  // A repository without a commit has no history to look at.
}
const listed = needles.filter(({ why }) => why.startsWith('listed in'));
for (const record of history.split('\x01')) {
  const [hash, author, committer, message = ''] = record.replace(/^\s+/, '').split('\0');
  if (hash === undefined || hash === '' || author === undefined || committer === undefined) continue;
  commits += 1;
  const commit = `git history: commit ${hash.slice(0, 8)}`;
  for (const [role, identity] of [['author', author], ['committer', committer]]) {
    // user@host.local and the like: what Git writes when nobody told it who is committing.
    if (/@(?:[^.>]*|[^>]*\.(?:local|localdomain|lan|internal|home|corp))>$/i.test(identity)) {
      problems.push(`${commit}: ${role} ${identity}  (address made up from the name of this machine; set user.name and user.email, then rewrite the commit, for one commit with "git commit --amend --reset-author --no-edit")`);
    }
    // A person's public name may well be their user name here, so only the deny list counts.
    for (const { needle, why } of listed) {
      if (identity.toLowerCase().includes(needle)) problems.push(`${commit}: ${role} ${identity}  (${why})`);
    }
  }
  for (const { needle, term, why } of needles) {
    if (message.toLowerCase().includes(needle)) problems.push(`${commit}: the message contains "${term}"  (${why})`);
  }
}

// ---- npm ----
let packed = 0;
for (const name of ['contracts', 'server', 'cli']) {
  const dir = join(root, 'build', name);
  if (!existsSync(join(dir, 'package.json'))) {
    problems.push(`npm: build/${name} is missing. Run "node scripts/build-packages.mjs" first.`);
    continue;
  }
  const [report] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  for (const { path } of report.files) {
    packed += 1;
    const modelAsset = name === 'server' && /^models\/(zh-words\.bin|zh-nouns\.gz|README\.md|LICENSE-FlagEmbedding|LICENSE-jieba)$/.test(path);
    if (!modelAsset && !/^(dist|migrations|rules|skills|web)\/|^(package\.json|README\.md|LICENSE)$/.test(path)) problems.push(`npm: ${name}/${path}  (not one of the directories a package is made of)`);
    if (path.endsWith('.ts')) problems.push(`npm: ${name}/${path}  (TypeScript source: Node will not load it from node_modules)`);
    inspect(`npm ${name}`, path, join(dir, path));
  }
}

// ---- docker ----
// The ignore file is expected in one shape: refuse everything, re-admit named entries, then take parts of those out again.
const ALLOWED_IN_CONTEXT = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'packages', 'scripts', 'skills', 'docker']);
const rules = readFileSync(join(root, '.dockerignore'), 'utf8').split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
const admitted = [];
const excluded = [];
if (rules[0] !== '*') problems.push('docker: .dockerignore must start by refusing everything ("*")');
for (const rule of rules.slice(1)) {
  if (rule.startsWith('!')) {
    if (ALLOWED_IN_CONTEXT.has(rule.slice(1))) admitted.push(rule.slice(1));
    else problems.push(`docker: .dockerignore admits "${rule.slice(1)}", which the image does not need`);
  } else excluded.push(new RegExp(`^${rule.split('/').map((part) => (part === '**' ? '(?:.*)' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))).join('/')}(/|$)`));
}
let inContext = 0;
for (const entry of admitted) {
  const path = join(root, entry);
  if (!existsSync(path)) continue;
  const files = lstatSync(path).isDirectory() ? filesUnder(path, `${entry}/`) : [entry];
  for (const file of files) {
    if (excluded.some((pattern) => pattern.test(file))) continue;
    inContext += 1;
    inspect('docker', file, join(root, file));
  }
}

console.log(`git: ${tracked.length} files, ${commits} commit${commits === 1 ? '' : 's'}; npm: ${packed} files in 3 packages; docker build context: ${inContext} files; ${needles.length} terms looked for`);
if (!existsSync(join(root, DENYLIST))) console.log(`note: there is no ${DENYLIST}; only this machine's user name and home directory were looked for`);
// One file can reach a reader through several channels, and one commit can match several terms.
const distinct = [...new Set(problems)];
if (distinct.length > 0) {
  console.error(`\n${distinct.length} problem${distinct.length === 1 ? '' : 's'}:\n  ${distinct.join('\n  ')}`);
  process.exit(1);
}
console.log('Nothing that should stay private was found.');
