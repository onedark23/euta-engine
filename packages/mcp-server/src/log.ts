/** stderr-only logging: stdout is the MCP channel. */
export function log(message: string): void {
  process.stderr.write(`[euta-mcp] ${message}\n`);
}
