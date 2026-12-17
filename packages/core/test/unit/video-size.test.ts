import { describe, expect, it } from 'vitest';
import { videoSize } from '../../src/session.js';

describe('videoSize (ADR-056)', () => {
  it('scales wide viewports to 720 wide with even sizes, keeps small ones', () => {
    expect(videoSize({ width: 1440, height: 900 })).toEqual({ width: 720, height: 450 });
    expect(videoSize({ width: 1280, height: 721 })).toEqual({ width: 720, height: 406 });
    expect(videoSize({ width: 390, height: 844 })).toEqual({ width: 390, height: 844 });
  });
});
