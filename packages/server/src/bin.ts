#!/usr/bin/env node
// Node 22 prints an ExperimentalWarning the first time `node:sqlite` is loaded. An operator
// cannot act on it, so that one warning is dropped; every other warning still gets through.
// This has to be in place before anything imports the database driver, hence the dynamic
// import below.
const emitWarning = process.emitWarning;
process.emitWarning = function filteredEmitWarning(warning: string | Error, ...rest: unknown[]): void {
  const first = rest[0];
  const type =
    typeof first === 'string'
      ? first
      : ((first as { type?: unknown } | undefined)?.type ?? (warning instanceof Error ? warning.name : undefined));
  const message = typeof warning === 'string' ? warning : warning.message;
  if (type === 'ExperimentalWarning' && message.includes('SQLite')) return;
  Reflect.apply(emitWarning, process, [warning, ...rest]);
} as typeof process.emitWarning;

try {
  const { main } = await import('./cli/main.ts');
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
}
