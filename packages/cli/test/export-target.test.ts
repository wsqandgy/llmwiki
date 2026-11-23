import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CliError } from '../src/errors.ts';
import { checkTarget, openTarget } from '../src/export/target.ts';
import { makeSandbox, modeOf, type Sandbox } from './support.ts';

const WINDOWS = process.platform === 'win32';
const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

/** The refusal `run` ends in. Anything else, success included, fails the test. */
function refusal(run: () => void): CliError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof CliError, String(error));
    return error;
  }
  return assert.fail('nothing was refused');
}

describe('export target directory', () => {
  let sandbox: Sandbox;
  let dir: string;

  beforeEach(() => {
    sandbox = makeSandbox();
    dir = sandbox.path('out');
  });
  afterEach(() => sandbox.remove());

  it('accepts a directory that does not exist or is empty, and changes nothing by checking', () => {
    assert.equal(checkTarget(dir), undefined);
    assert.ok(!existsSync(dir));
    mkdirSync(dir);
    assert.ok(checkTarget(dir)?.isDirectory());
    assert.deepEqual(readdirSync(dir), []);
  });

  it('refuses a directory that holds anything, and a file', () => {
    sandbox.write('out/.DS_Store', '');
    const notEmpty = refusal(() => checkTarget(dir));
    assert.equal(notEmpty.code, 'dir_not_empty');
    assert.match(notEmpty.message, /is not empty, and an export never overwrites or adds to what is there/);
    assert.equal(refusal(() => openTarget(dir)).code, 'dir_not_empty');
    assert.deepEqual(readdirSync(dir), ['.DS_Store']);

    const file = sandbox.write('a-file', 'text');
    const notDirectory = refusal(() => checkTarget(file));
    assert.equal(notDirectory.code, 'file_error');
    assert.match(notDirectory.message, /exists and is not a directory/);
    assert.equal(readFileSync(file, 'utf8'), 'text');
  });

  it('refuses a symbolic link, whether it leads to an empty directory or nowhere', { skip: WINDOWS }, () => {
    const elsewhere = sandbox.path('elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, dir);
    for (const run of [() => checkTarget(dir), () => openTarget(dir)]) {
      const error = refusal(run);
      assert.equal(error.code, 'file_error');
      assert.match(error.message, /is a symbolic link, and an export does not follow links/);
    }
    assert.deepEqual(readdirSync(elsewhere), []);

    const dangling = sandbox.path('dangling');
    symlinkSync(sandbox.path('nowhere'), dangling);
    assert.match(refusal(() => openTarget(dangling)).message, /is a symbolic link/);
    assert.ok(!existsSync(sandbox.path('nowhere')));
  });

  it('creates the target, the directories above it, and everything in it for the owner alone', () => {
    const deep = sandbox.path('backups', '2026', 'manual');
    const target = openTarget(deep);
    target.makeDirectory(['wiki']);
    target.write(['raw', '指南', '新员工 入职.md'], bytes('# 入职\n'));
    target.write(['raw', '指南', 'second.md'], bytes('second'));
    target.write(['export.json'], bytes('{}\n'));

    assert.equal(readFileSync(join(deep, 'raw', '指南', '新员工 入职.md'), 'utf8'), '# 入职\n');
    assert.deepEqual(readdirSync(deep).sort(), ['export.json', 'raw', 'wiki']);
    assert.deepEqual(readdirSync(join(deep, 'wiki')), []);
    if (!WINDOWS) {
      for (const directory of [deep, join(deep, 'raw'), join(deep, 'raw', '指南'), join(deep, 'wiki')]) assert.equal(modeOf(directory), 0o700, directory);
      for (const file of [join(deep, 'export.json'), join(deep, 'raw', '指南', 'second.md')]) assert.equal(modeOf(file), 0o600, file);
    }
  });

  it('takes over an empty directory as it is, and still closes what it puts there', () => {
    mkdirSync(dir);
    if (!WINDOWS) chmodSync(dir, 0o755);
    const target = openTarget(dir);
    target.write(['raw', 'a.md'], bytes('a'));
    assert.equal(readFileSync(join(dir, 'raw', 'a.md'), 'utf8'), 'a');
    if (!WINDOWS) {
      assert.equal(modeOf(dir), 0o755, 'the mode of a directory somebody else made is theirs');
      assert.equal(modeOf(join(dir, 'raw')), 0o700);
      assert.equal(modeOf(join(dir, 'raw', 'a.md')), 0o600);
    }
  });

  it('never replaces a file, and never writes into a directory it did not create', () => {
    const target = openTarget(dir);
    target.write(['raw', 'a.md'], bytes('first'));
    const twice = refusal(() => target.write(['raw', 'a.md'], bytes('second')));
    assert.equal(twice.code, 'file_error');
    assert.match(twice.message, /a\.md already exists, and an export never overwrites/);
    assert.equal(readFileSync(join(dir, 'raw', 'a.md'), 'utf8'), 'first');

    // Somebody else puts a file, and a directory, where the export is about to create one.
    writeFileSync(join(dir, 'raw', 'b.md'), 'theirs');
    assert.match(refusal(() => target.write(['raw', 'b.md'], bytes('ours'))).message, /already exists/);
    assert.equal(readFileSync(join(dir, 'raw', 'b.md'), 'utf8'), 'theirs');
    mkdirSync(join(dir, 'wiki'));
    assert.match(refusal(() => target.write(['wiki', 'entry.md'], bytes('ours'))).message, /wiki already exists/);
    assert.match(refusal(() => target.makeDirectory(['wiki'])).message, /wiki already exists/);
    assert.deepEqual(readdirSync(join(dir, 'wiki')), []);

    // A directory that filled up between the check and the start is not taken over either.
    const late = sandbox.path('late');
    assert.equal(checkTarget(late), undefined);
    sandbox.write('late/theirs.txt', 'theirs');
    assert.equal(refusal(() => openTarget(late)).code, 'dir_not_empty');
  });

  it('does not write through a link that appears where a file is about to be created', { skip: WINDOWS }, () => {
    const victim = sandbox.write('outside/victim.md', 'untouched');
    const target = openTarget(dir);
    target.makeDirectory(['raw']);
    symlinkSync(victim, join(dir, 'raw', 'a.md'));
    symlinkSync(sandbox.path('outside', 'created.md'), join(dir, 'raw', 'b.md'));

    assert.match(refusal(() => target.write(['raw', 'a.md'], bytes('overwritten'))).message, /already exists/);
    assert.match(refusal(() => target.write(['raw', 'b.md'], bytes('created'))).message, /already exists/);
    assert.equal(readFileSync(victim, 'utf8'), 'untouched');
    assert.deepEqual(readdirSync(sandbox.path('outside')), ['victim.md']);
  });

  it('does not write into a directory that was swapped for a link or for another directory', { skip: WINDOWS }, () => {
    const outside = sandbox.path('outside');
    mkdirSync(outside);
    const target = openTarget(dir);
    target.write(['raw', 'policy', 'a.md'], bytes('a'));

    // One level up from the file: the directory the next file goes into.
    renameSync(join(dir, 'raw', 'policy'), sandbox.path('moved-away'));
    symlinkSync(outside, join(dir, 'raw', 'policy'));
    const linked = refusal(() => target.write(['raw', 'policy', 'b.md'], bytes('b')));
    assert.equal(linked.code, 'file_error');
    assert.match(linked.message, /policy is no longer the directory this export created/);
    assert.deepEqual(readdirSync(outside), []);

    // Further up, where a link would redirect everything below it.
    renameSync(join(dir, 'raw'), sandbox.path('moved-away-too'));
    mkdirSync(sandbox.path('outside-raw', 'policy'), { recursive: true });
    symlinkSync(sandbox.path('outside-raw'), join(dir, 'raw'));
    assert.match(refusal(() => target.write(['raw', 'policy', 'c.md'], bytes('c'))).message, /raw is no longer the directory this export created/);
    assert.match(refusal(() => target.write(['raw', 'new', 'd.md'], bytes('d'))).message, /raw is no longer the directory/);
    assert.deepEqual(readdirSync(sandbox.path('outside-raw')), ['policy']);
    assert.deepEqual(readdirSync(sandbox.path('outside-raw', 'policy')), []);

    // A real directory in its place is not the export's own either.
    const other = openTarget(sandbox.path('other'));
    other.makeDirectory(['wiki']);
    renameSync(sandbox.path('other', 'wiki'), sandbox.path('other', 'wiki-old'));
    mkdirSync(sandbox.path('other', 'wiki'));
    assert.match(refusal(() => other.write(['wiki', 'entry.md'], bytes('e'))).message, /wiki is no longer the directory this export created/);

    // The same for the target itself.
    renameSync(sandbox.path('other'), sandbox.path('other-old'));
    symlinkSync(outside, sandbox.path('other'));
    assert.match(refusal(() => other.write(['export.json'], bytes('{}'))).message, /other is no longer the directory this export created/);
    assert.deepEqual(readdirSync(outside), []);
  });

  it('refuses a name that could resolve to another place', () => {
    const target = openTarget(dir);
    for (const segments of [['..', 'a.md'], ['raw', '..'], ['.'], ['raw', ''], ['a/b.md'], ['a\\b.md'], [`a${String.fromCharCode(0)}b`], []]) {
      assert.throws(() => target.write(segments, bytes('x')), /cannot be used as a file name|needs a name/, JSON.stringify(segments));
    }
    assert.throws(() => target.makeDirectory(['raw', '..', '..', 'escaped']), /cannot be used as a file name/);
    assert.deepEqual(readdirSync(sandbox.root).sort(), ['home', 'out']);
    assert.deepEqual(readdirSync(dir), ['raw']);
    assert.deepEqual(readdirSync(join(dir, 'raw')), []);
  });
});
