/**
 * `npm run --silent mcp` / `fenhao-mcp`: the MCP server over stdio, for clients
 * that start it as a child process (Claude Desktop, Claude Code, Cursor, ...).
 *
 *   --allow-write   register the write tools (propose / confirm / undo).
 *                   Without it the server is read-only.
 *
 * Reads LEDGER_HOME / LEDGER_DB like the CLI. stdout carries protocol messages
 * and nothing else, so console output is pointed at stderr before any other
 * module loads (a migration notice or a legacy-path warning would otherwise
 * corrupt the stream).
 */
console.log = console.error;
console.info = console.error;
console.debug = console.error;

const { runStdio } = await import('./stdio-server.js');
await runStdio(process.argv.slice(2));

export {};
