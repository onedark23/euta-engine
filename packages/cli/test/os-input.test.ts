import { describe, expect, it } from 'vitest';
import { OsInputHeadlessError } from '@euta/core';
import { osInputOption as cliOption } from '../src/os-input.js';
import { osInputOption as mcpOption } from '../../mcp-server/src/os-input.js';

describe.each([
  ['cli', cliOption],
  ['mcp-server', mcpOption],
])('%s: optional OS input wiring', (_name, osInputOption) => {
  it('is disabled by EUTA_OS_INPUT=0', () => {
    expect(osInputOption({ EUTA_OS_INPUT: '0' })).toEqual({});
  });

  it('lazily loads @euta/input-os (its factory rejects a headless page)', async () => {
    const opt = osInputOption({});
    expect(typeof opt.inputDrivers?.os).toBe('function');
    await expect(Promise.resolve(opt.inputDrivers!.os({ page: {} as never, headless: true }))).rejects.toThrow(OsInputHeadlessError);
  });
});
