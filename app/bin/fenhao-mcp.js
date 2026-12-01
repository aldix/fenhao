#!/usr/bin/env node
// Fenhao MCP server over stdio. Usage: fenhao-mcp [--allow-write]
// Runs the TypeScript entry point through tsx, as `npm start` does.
import { register } from 'tsx/esm/api';

register();
await import('../src/mcp/stdio.ts');
