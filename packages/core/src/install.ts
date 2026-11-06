import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

/** Path to the Playwright CLI bundled with the engine's playwright version. */
export function playwrightCliPath(): string {
  return join(dirname(require.resolve('playwright/package.json')), 'cli.js');
}

/**
 * Install Playwright browsers (wraps `playwright install`).
 * Resolves with the process exit code; output is inherited unless `stdio: 'pipe'`.
 */
export function installBrowsers(
  browsers: string[] = ['chromium'],
  opts: { withDeps?: boolean; stdio?: 'inherit' | 'pipe' } = {},
): Promise<number> {
  const args = [playwrightCliPath(), 'install', ...(opts.withDeps ? ['--with-deps'] : []), ...browsers];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: opts.stdio ?? 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}
