import type { Invocation } from '../args.ts';
import { urlFromFlag } from '../config.ts';
import { err } from '../io.ts';
import { readLines, serve, type McpHost } from '../mcp/server.ts';
import { INSTRUCTIONS, TOOLS, callTool } from '../mcp/tools.ts';
import { openSession } from '../session.ts';
import { CLI_VERSION } from '../version.ts';

/**
 * `llmwiki mcp`: a Model Context Protocol server on standard input and output, for clients
 * that call tools instead of running commands. It reads with the login that `llmwiki login`
 * saved, changes nothing, and runs until standard input closes.
 */
export async function mcp(invocation: Invocation): Promise<number> {
  const { io, options } = invocation;
  // A mistyped URL is reported now, as for any command, and not by the first tool call.
  if (options.url !== undefined) urlFromFlag(options.url);

  const host: McpHost = {
    info: { name: 'llmwiki', version: CLI_VERSION },
    instructions: INSTRUCTIONS,
    tools: TOOLS,
    // One call is one command: it reads the saved login, connects, and lets go again. This
    // process runs for days, and that way it starts before anybody has logged in, follows a
    // new login or grant from the next call on, and keeps nothing from a call that failed.
    async call(name, args) {
      const cleanup: Array<() => void> = [];
      // The switch that keeps retry notices off standard error: they quote what the server said.
      const session = openSession({ ...invocation, cleanup, options: { ...options, json: true } });
      try {
        return await callTool(name, args, session);
      } finally {
        for (const close of cleanup) close();
      }
    },
    log: (text) => err(io, text),
  };

  const { stdin } = io;
  if (stdin === undefined) return 0;
  if (stdin.isTTY === true) {
    err(io, 'llmwiki mcp speaks the Model Context Protocol on standard input and output. An MCP client starts it; press Ctrl-D to stop.');
  }
  // Standard output carries protocol messages and nothing else. Everything meant for people goes to standard error.
  await serve(readLines(stdin), (line) => void io.stdout.write(`${line}\n`), host);
  return 0;
}
