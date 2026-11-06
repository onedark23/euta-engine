import { OsInputUnavailableError, type InputDriverFactory } from '@euta/core';

/**
 * `inputDrivers` option that loads the optional @euta/input-os package only
 * when a step actually uses `input: os` (ADR-013). EUTA_OS_INPUT=0 disables it.
 */
export function osInputOption(env: NodeJS.ProcessEnv = process.env): { inputDrivers?: { os: InputDriverFactory } } {
  if (env.EUTA_OS_INPUT === '0') return {};
  const os: InputDriverFactory = async (ctx) => {
    let mod: { osInputDriverFactory: InputDriverFactory };
    try {
      mod = await import('@euta/input-os');
    } catch {
      throw new OsInputUnavailableError();
    }
    return mod.osInputDriverFactory(ctx);
  };
  return { inputDrivers: { os } };
}
