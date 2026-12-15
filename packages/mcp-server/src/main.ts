import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { createEutaServer } from './server.js';
import { log } from './log.js';

export { loadConfig, SecretGuard, SENSITIVE_ENV_KEY, type ServerConfig, type StepImagePolicy } from './config.js';
export { createEutaServer, SERVER_NAME, type EutaServer } from './server.js';
export { EventForwarder, type ForwardBatch } from './forwarder.js';
export { SessionManager } from './sessions.js';
export { overview, runDetail, verdictSummary, type RunOverview, type RunDetail, type VerdictSummary } from './summary.js';
export {
  createEutaToolHandlers,
  SECRETS_NOTE,
  SERVER_INSTRUCTIONS,
  ToolError,
  type EutaTool,
  type EutaTools,
  type EutaToolsOptions,
  type RunStartedInfo,
  type ToolCallContext,
  type ToolContent,
  type ToolDef,
  type ToolResult,
} from './tools.js';
export { DSL_CHEATSHEET } from './cheatsheet.js';

/** Keep stdout for JSON-RPC only; quiet node:sqlite's ExperimentalWarning. */
function guardProcessOutput(): void {
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  process.removeAllListeners('warning');
  process.on('warning', (w) => {
    if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
    log(`${w.name}: ${w.message}`);
  });
}

/**
 * Start the stdio MCP server. Resolves only after shutdown, which happens on
 * stdin close (client gone), SIGINT, or SIGTERM: all open sessions are closed
 * (evidence finalized) and forwarded events flushed, then the process exits.
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<never> {
  guardProcessOutput();
  const config = loadConfig(argv);
  const app = createEutaServer(config);
  const transport = new StdioServerTransport();
  await app.server.connect(transport);
  log(`ready — runs: ${config.runsDir}; secrets: ${Object.keys(config.secrets).length} configured; app events: ${app.forwarder.enabled ? 'on' : 'off'}`);

  return new Promise<never>(() => {
    let stopping = false;
    const stop = (reason: string): void => {
      if (stopping) return;
      stopping = true;
      log(`shutting down (${reason})`);
      const hardExit = setTimeout(() => process.exit(1), 30_000);
      hardExit.unref();
      void app
        .shutdown()
        .catch((e: Error) => log(`shutdown error: ${e.message}`))
        .finally(async () => {
          await app.server.close().catch(() => undefined);
          process.exit(0);
        });
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.stdin.on('end', () => stop('stdin closed'));
    process.stdin.on('close', () => stop('stdin closed'));
  });
}
