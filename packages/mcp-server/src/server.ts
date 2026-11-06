import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { EUTA_VERSION, getJsonSchema } from '@euta/core';
import { type SecretGuard, type ServerConfig } from './config.js';
import { EventForwarder } from './forwarder.js';
import { type SessionManager } from './sessions.js';
import { createEutaToolHandlers, SERVER_INSTRUCTIONS, type ToolCallContext } from './tools.js';
import { DSL_CHEATSHEET } from './cheatsheet.js';
import { log } from './log.js';

export const SERVER_NAME = 'euta';
const EXAMPLES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../examples');

export interface EutaServer {
  server: McpServer;
  sessions: SessionManager;
  forwarder: EventForwarder;
  guard: SecretGuard;
  /** Close all sessions and flush forwarded events. */
  shutdown(): Promise<void>;
}

/** stdio MCP adapter over the transport-neutral tool handlers (tools.ts). */
export function createEutaServer(config: ServerConfig): EutaServer {
  let forwarder: EventForwarder | undefined;
  const handlers = createEutaToolHandlers(config, {
    workDir: process.cwd(),
    onRunStarted: (bus) => forwarder?.attach(bus),
  });
  forwarder = new EventForwarder(config.appEvents, handlers.guard.redactor);
  const server = new McpServer({ name: SERVER_NAME, version: EUTA_VERSION }, { instructions: SERVER_INSTRUCTIONS });

  for (const tool of handlers.tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: z.object(tool.inputShape),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      async (args, ctx): Promise<CallToolResult> => {
        const progressToken = ctx.mcpReq._meta?.progressToken;
        const callCtx: ToolCallContext =
          progressToken === undefined
            ? {}
            : {
                onProgress: (message, progress) =>
                  void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress, message } }).catch(() => undefined),
              };
        const r = await tool.handler(args, callCtx);
        return { ...r };
      },
    );
  }

  // ---- resources -------------------------------------------------------------

  server.registerResource('script-schema', 'euta://schema/script.json', { title: 'euta script JSON Schema', mimeType: 'application/schema+json' }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: 'application/schema+json', text: JSON.stringify(getJsonSchema(), null, 2) }],
  }));
  server.registerResource('dsl-cheatsheet', 'euta://docs/dsl-cheatsheet', { title: 'euta DSL cheat sheet', mimeType: 'text/markdown' }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: 'text/markdown', text: DSL_CHEATSHEET }],
  }));
  if (existsSync(EXAMPLES_DIR)) {
    for (const f of readdirSync(EXAMPLES_DIR).filter((n) => /\.ya?ml$/.test(n)).sort()) {
      const file = join(EXAMPLES_DIR, f);
      server.registerResource(`example-${basename(f, extname(f))}`, `euta://examples/${f}`, { title: `Example script: ${f}`, mimeType: 'application/yaml' }, async (uri) => ({
        contents: [{ uri: uri.href, mimeType: 'application/yaml', text: readFileSync(file, 'utf8') }],
      }));
    }
  }

  return {
    server,
    sessions: handlers.sessions,
    forwarder,
    guard: handlers.guard,
    async shutdown() {
      if (handlers.sessions.size) log(`closing ${handlers.sessions.size} open session(s)`);
      await handlers.shutdown();
      await forwarder!.close();
    },
  };
}
