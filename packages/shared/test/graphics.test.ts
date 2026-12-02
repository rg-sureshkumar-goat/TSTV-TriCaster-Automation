import { describe, expect, it } from 'vitest';
import { isAttachable } from '../src/graphics.ts';

describe('an episode’s graphics (RG, Nov 17, 2026)', () => {
  it('can be attached to every graphic and clip, but not music or permanent graphics', () => {
    for (const t of ['L3', 'OTSL', 'OTSR', 'FSG', 'TEASE', 'LITES', 'VO', 'SOT', 'PKG']) expect(isAttachable(t)).toBe(true);
    expect(isAttachable('MUSIC')).toBe(false);
    expect(isAttachable('PERM')).toBe(false);
  });
});
