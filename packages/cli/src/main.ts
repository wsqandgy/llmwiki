import { homedir } from 'node:os';
import { parseArgs } from 'node:util';

import { OPTIONS, SERVER_OPTIONS, SPACE_OPTIONS, type CommandSpec, type Invocation, type OptionName, type OptionValues } from './args.ts';
import { compileApply, compileContext, compileNotes, compileReceipt } from './commands/compile.ts';
import { exportSpace } from './commands/export.ts';
import { graph } from './commands/graph.ts';
import { login, spacesList } from './commands/login.ts';
import { mcp } from './commands/mcp.ts';
import { query } from './commands/query.ts';
import { rawGet, rawImport, rawList } from './commands/raw.ts';
import { skillInstall } from './commands/skill.ts';
import { status } from './commands/status.ts';
import { tagAdd, tagList, tagRemove } from './commands/tag.ts';
import { wikiGet, wikiList } from './commands/wiki.ts';
import { CONFIG_ENV, SPACE_ENV, TOKEN_ENV, URL_ENV } from './config.ts';
import { CliError, UsageError, toErrorJson } from './errors.ts';
import { describeDetails, err, out, type CliIo } from './io.ts';
import { openSession, type Session } from './session.ts';
import { CLI_VERSION } from './version.ts';

export type { CliIo, CliStdin } from './io.ts';

const USAGE = `Usage: llmwiki <command> [options]

Setup
  login --url URL [--token-file FILE | --token-stdin] [--space NAME] [--insecure-http]
  spaces list
  skill install --agent claude-code|codex|other [--dir SKILLS_DIR] [--force]

Sources
  raw import FILE_OR_DIR [--tag TAG]...
  raw list [--tag TAG]...
  raw get (--path P | --id RAW_ID) [--rev N] [--out FILE]

Reading
  query [--space all] [--limit N] [--tag TAG]... [--] WORDS...
  wiki list [--tag TAG]... [--type TYPE]
  wiki get ID_OR_SLUG
  graph [--focus ID_OR_SLUG [--depth N]] [--limit N] [--tag TAG]... [--type TYPE]
        [--edges mention,related,relation] [--format text|mermaid|dot]
  status [--kind pending_raws|stale_wikis|hidden_wikis]

Tags
  tag list
  tag add TAG... (--wiki ID_OR_SLUG | --path SOURCE_PATH | --id RAW_ID)
  tag remove TAG... (--wiki ID_OR_SLUG | --path SOURCE_PATH | --id RAW_ID)

Compiling
  compile context [--raw-id ID]... [--raw-path P]... [--wiki-id ID]... [--rebuild-wiki ID] --out DIR [--force]
  compile notes --context DIR
  compile apply --context DIR --draft DIR [--no-read-back]
  compile receipt REQUEST_ID [--context DIR]

Export
  export --out DIR

MCP
  mcp              Run as a read-only Model Context Protocol server on standard input and output,
                   for clients such as Claude Desktop, Claude Code, Codex and Cursor

Options
  --space S        Space name or id, for every command under Sources, Reading, Tags, Compiling, Export
                   and MCP. Default: ${SPACE_ENV}, then the space saved by login, then the only space
                   this token is granted. "compile notes" and "compile apply" work in the space of
                   their context, and take --space only to have it checked against that
  --url URL        Server URL. Default: ${URL_ENV}, then the server saved by login
  --tag TAG        A tag; repeat it, or separate several with commas. A filter keeps what carries
                   all of them, and "policy" also stands for "policy/hr"
  --insecure-http  Allow sending the token over plain http:// to a host other than this machine
  --json           Print the result as JSON; an error becomes one JSON line on stderr
  -h, --help       Show this help
  --version        Show the CLI version

The access token is read from ${TOKEN_ENV} or from the login saved in the config file
(${CONFIG_ENV}, or the per-user config directory). It is never accepted as an argument.
Exit status: 0 success, 1 the operation failed, 2 the command line was wrong.
`;

function withSession(run: (invocation: Invocation, session: Session) => Promise<number>): CommandSpec['run'] {
  return (invocation) => run(invocation, openSession(invocation));
}

const COMMANDS: readonly CommandSpec[] = [
  {
    path: ['login'],
    args: [],
    options: [...SPACE_OPTIONS, 'token-file', 'token-stdin'],
    run: login,
  },
  { path: ['spaces', 'list'], args: [], options: SERVER_OPTIONS, run: withSession(spacesList) },
  { path: ['skill', 'install'], args: [], options: ['agent', 'dir', 'force'], run: skillInstall },
  { path: ['raw', 'import'], args: ['FILE_OR_DIR'], options: [...SPACE_OPTIONS, 'tag'], run: withSession(rawImport) },
  { path: ['raw', 'list'], args: [], options: [...SPACE_OPTIONS, 'tag'], run: withSession(rawList) },
  { path: ['raw', 'get'], args: [], options: [...SPACE_OPTIONS, 'path', 'id', 'rev', 'out'], run: withSession(rawGet) },
  { path: ['query'], args: [], rest: 'WORDS', options: [...SPACE_OPTIONS, 'limit', 'tag'], run: withSession(query) },
  { path: ['wiki', 'list'], args: [], options: [...SPACE_OPTIONS, 'tag', 'type'], run: withSession(wikiList) },
  { path: ['wiki', 'get'], args: ['ID_OR_SLUG'], options: SPACE_OPTIONS, run: withSession(wikiGet) },
  {
    path: ['graph'],
    args: [],
    options: [...SPACE_OPTIONS, 'focus', 'depth', 'limit', 'tag', 'type', 'edges', 'format'],
    run: withSession(graph),
  },
  { path: ['status'], args: [], options: [...SPACE_OPTIONS, 'kind'], run: withSession(status) },
  { path: ['tag', 'list'], args: [], options: SPACE_OPTIONS, run: withSession(tagList) },
  { path: ['tag', 'add'], args: [], rest: 'TAG', options: [...SPACE_OPTIONS, 'wiki', 'path', 'id'], run: withSession(tagAdd) },
  { path: ['tag', 'remove'], args: [], rest: 'TAG', options: [...SPACE_OPTIONS, 'wiki', 'path', 'id'], run: withSession(tagRemove) },
  {
    path: ['compile', 'context'],
    args: [],
    options: [...SPACE_OPTIONS, 'raw-id', 'raw-path', 'wiki-id', 'rebuild-wiki', 'out', 'force'],
    run: withSession(compileContext),
  },
  // Looks at the context directory and nowhere else. `--space` is only checked against it.
  { path: ['compile', 'notes'], args: [], options: ['context', 'space'], run: compileNotes },
  // The space of a submission is the one its context was fetched from: `--space` chooses
  // nothing here, and is accepted when it names that same space.
  { path: ['compile', 'apply'], args: [], options: [...SPACE_OPTIONS, 'context', 'draft', 'no-read-back'], run: compileApply },
  { path: ['compile', 'receipt'], args: ['REQUEST_ID'], options: [...SPACE_OPTIONS, 'context'], run: compileReceipt },
  { path: ['export'], args: [], options: [...SPACE_OPTIONS, 'out'], run: withSession(exportSpace) },
  // Opens its session itself: it starts without a login, and takes up a new one while it runs.
  { path: ['mcp'], args: [], options: SPACE_OPTIONS, run: mcp },
];

// ---- Entry point ----

/** Arguments up to a literal `--`, after which everything is a positional. */
function beforeTerminator(argv: readonly string[]): readonly string[] {
  const end = argv.indexOf('--');
  return end === -1 ? argv : argv.slice(0, end);
}

/** A value that looks like an access token is never repeated on the terminal. */
function shown(argument: string): string {
  return /^lwk_/.test(argument) ? '(a value that looks like an access token; never pass tokens as arguments)' : `"${argument}"`;
}

function findCommand(positionals: readonly string[]): CommandSpec {
  const command = COMMANDS.find((spec) => spec.path.every((word, index) => positionals[index] === word));
  if (command) return command;
  const [first] = positionals;
  if (first === undefined) throw new UsageError('a command is required');
  const group = COMMANDS.filter((spec) => spec.path.length > 1 && spec.path[0] === first).map((spec) => spec.path[1]);
  if (group.length > 0) throw new UsageError(`"${first}" needs one of: ${group.join(', ')}`);
  throw new UsageError(`unknown command ${shown(first)}`);
}

function prepare(argv: readonly string[]): { command: CommandSpec; invocation: Pick<Invocation, 'args' | 'options'> } | 'help' | 'version' {
  if (beforeTerminator(argv).some((argument) => argument === '--token' || argument.startsWith('--token='))) {
    throw new UsageError(
      'the access token is never accepted on the command line, where it would end up in shell history and process lists; ' +
        'use "llmwiki login" with --token-file FILE or --token-stdin',
    );
  }
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    // Keep the first sentence: the rest of Node's message is advice about `--` that does not apply here.
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(message.split('. ')[0] ?? message);
  }
  const options: OptionValues = parsed.values;
  if (options.help) return 'help';
  if (options.version) return 'version';

  const command = findCommand(parsed.positionals);
  const name = command.path.join(' ');
  const args = parsed.positionals.slice(command.path.length);
  if (args.length < command.args.length) throw new UsageError(`"${name}" needs ${command.args[args.length]}`);
  if (command.rest === undefined) {
    if (args.length > command.args.length) {
      throw new UsageError(`"${name}" got an unexpected argument ${shown(args[command.args.length]!)}`);
    }
  } else if (args.length === command.args.length) {
    throw new UsageError(`"${name}" needs ${command.rest}`);
  }
  for (const key of Object.keys(options) as OptionName[]) {
    if (key !== 'json' && !command.options.includes(key)) {
      throw new UsageError(`--${key} cannot be used with "${name}"`);
    }
  }
  return { command, invocation: { args, options } };
}

/** What to do about a failure, when the command that hit it had nothing more specific to say. */
const DEFAULT_HINTS: Readonly<Record<string, string>> = {
  unauthenticated: `Run "llmwiki login" with a valid token, or correct ${TOKEN_ENV}.`,
  forbidden: 'Check the space and your role with "llmwiki spaces list"; writing and "status" need the write role.',
};

function describeFailure(error: unknown): string {
  const { code, message } = toErrorJson(error);
  const lines = [`error: ${message} (${code})`];
  if (error instanceof CliError) {
    const details = error.detailLines ?? (error.details === undefined ? [] : describeDetails(error.details));
    lines.push(...details.map((line) => `  ${line}`));
    const fallback = DEFAULT_HINTS[code];
    const hints = error.hints.length > 0 || fallback === undefined ? error.hints : [fallback];
    lines.push(...hints.map((hint) => `  ${hint}`));
  }
  return lines.join('\n');
}

function defaultIo(): CliIo {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    // Opened only when a command reads it: no other command should depend on what stdin is attached to.
    get stdin() {
      return process.stdin;
    },
    platform: process.platform,
    homeDir: homedir(),
  };
}

/**
 * Runs one command and returns the process exit code:
 * 0 success, 1 the operation failed, 2 the command line was wrong.
 */
export async function main(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  // Decided from the raw arguments, so that a command line that fails to parse is reported the same way.
  const json = beforeTerminator(argv).includes('--json');
  const cleanup: Array<() => void> = [];
  try {
    const prepared = prepare(argv);
    if (prepared === 'help') {
      out(io, USAGE);
      return 0;
    }
    if (prepared === 'version') {
      out(io, CLI_VERSION);
      return 0;
    }
    return await prepared.command.run({ ...prepared.invocation, io, cleanup });
  } catch (error) {
    const usage = error instanceof UsageError;
    if (json) err(io, JSON.stringify(toErrorJson(error)));
    else if (usage) err(io, `error: ${error.message}\n\n${USAGE}`);
    else err(io, describeFailure(error));
    return usage ? 2 : 1;
  } finally {
    for (const close of cleanup) close();
  }
}
