import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { makeSandbox, run, type Sandbox } from './support.ts';

const SKILL_TEXT = '---\nname: llmwiki-skill\ndescription: Query and maintain the team knowledge base.\n---\n\n# LLMWiki\n\nRun `llmwiki query WORDS` first.\n';
const REFERENCE_TEXT = '# Commands\n\n`llmwiki raw import DIR`\n';

describe('skill install', () => {
  let sandbox: Sandbox;
  let source: string;

  beforeEach(() => {
    sandbox = makeSandbox();
    sandbox.write('bundle/llmwiki-skill/SKILL.md', SKILL_TEXT);
    sandbox.write('bundle/llmwiki-skill/references/commands.md', REFERENCE_TEXT);
    source = sandbox.path('bundle', 'llmwiki-skill');
  });
  afterEach(() => sandbox.remove());

  const install = (argv: string[], from: string = source) => run(sandbox, ['skill', 'install', ...argv], { skillSourceDir: from });

  it('copies the skill into the skills directory of Claude Code or Codex', async () => {
    for (const [agent, home] of [
      ['claude-code', '.claude'],
      ['codex', '.codex'],
    ] as const) {
      const result = await install(['--agent', agent]);
      assert.equal(result.code, 0, result.stderr);
      const installed = join(sandbox.home, home, 'skills', 'llmwiki-skill');
      assert.equal(readFileSync(join(installed, 'SKILL.md'), 'utf8'), SKILL_TEXT);
      assert.equal(readFileSync(join(installed, 'references', 'commands.md'), 'utf8'), REFERENCE_TEXT);
      assert.equal(result.stdout, `Installed the LLMWiki skill for ${agent} in ${installed} (2 files)\n`);
    }
    assert.deepEqual(readdirSync(sandbox.home).sort(), ['.claude', '.codex']);
  });

  it('installs below --dir when one is given', async () => {
    const skills = sandbox.path('project', '.agents', 'skills');
    const result = await install(['--agent', 'codex', '--dir', skills, '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      agent: 'codex',
      path: join(skills, 'llmwiki-skill'),
      files: ['SKILL.md', 'references/commands.md'],
    });
    assert.ok(existsSync(join(skills, 'llmwiki-skill', 'references', 'commands.md')));
    assert.deepEqual(readdirSync(sandbox.home), [], 'the home directory is not touched');
  });

  it('refuses to overwrite an installed skill unless --force is given, and then replaces it whole', async () => {
    const installed = join(sandbox.home, '.claude', 'skills', 'llmwiki-skill');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'SKILL.md'), 'an older skill, edited by hand\n');
    writeFileSync(join(installed, 'obsolete.md'), 'dropped from the new version\n');

    const refused = await install(['--agent', 'claude-code']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /llmwiki-skill already exists; pass --force to replace it \(already_installed\)/);
    assert.equal(readFileSync(join(installed, 'SKILL.md'), 'utf8'), 'an older skill, edited by hand\n');

    const forced = await install(['--agent', 'claude-code', '--force']);
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(readFileSync(join(installed, 'SKILL.md'), 'utf8'), SKILL_TEXT);
    assert.deepEqual(readdirSync(installed).sort(), ['SKILL.md', 'references']);
    assert.deepEqual(readdirSync(join(sandbox.home, '.claude', 'skills')), ['llmwiki-skill'], 'no staging directory is left behind');
  });

  it('prints the skill text for any other agent instead of installing it', async () => {
    const result = await install(['--agent', 'other']);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, SKILL_TEXT);
    assert.match(result.stderr, /^note: the skill refers to more files, which are not printed: references\/commands\.md/);
    assert.deepEqual(readdirSync(sandbox.home), []);

    const asJson = await install(['--agent', 'other', '--json']);
    assert.deepEqual(JSON.parse(asJson.stdout), { agent: 'other', text: SKILL_TEXT, files: ['SKILL.md', 'references/commands.md'] });
    assert.equal(asJson.stderr, '');

    for (const extra of [['--dir', sandbox.path('x')], ['--force']]) {
      const wrong = await install(['--agent', 'other', ...extra]);
      assert.equal(wrong.code, 2);
      assert.match(wrong.stderr, /do not apply to "--agent other"/);
    }
  });

  it('fails clearly when the bundled skill is missing, empty or incomplete', async () => {
    const missing = await install(['--agent', 'codex'], sandbox.path('nowhere'));
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /^error: the skill that ships with this CLI is missing: .*nowhere \(skill_missing\)/);

    mkdirSync(sandbox.path('empty', 'sub'), { recursive: true });
    const empty = await install(['--agent', 'codex'], sandbox.path('empty'));
    assert.match(empty.stderr, /the skill that ships with this CLI is empty: .* \(skill_missing\)/);

    sandbox.write('partial/notes.md', 'no skill file here\n');
    const partial = await install(['--agent', 'other'], sandbox.path('partial'));
    assert.equal(partial.code, 1);
    assert.match(partial.stderr, /has no SKILL\.md: .* \(skill_missing\)/);

    assert.deepEqual(readdirSync(sandbox.home), [], 'nothing was installed');
  });

  it('does not follow symbolic links inside the bundled skill', { skip: process.platform === 'win32' }, async () => {
    const outside = sandbox.write('outside/private.md', 'not part of the skill\n');
    symlinkSync(outside, join(source, 'linked.md'));
    symlinkSync(sandbox.path('outside'), join(source, 'linked-dir'));
    const result = await install(['--agent', 'codex']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(readdirSync(join(sandbox.home, '.codex', 'skills', 'llmwiki-skill')).sort(), ['SKILL.md', 'references']);
  });
});
