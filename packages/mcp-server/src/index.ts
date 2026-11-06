#!/usr/bin/env node
// euta-mcp: stdio MCP server entry (see main.ts). Logs go to stderr only.
import { main } from './main.js';

await main();
