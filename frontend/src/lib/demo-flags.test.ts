import { describe, expect, it } from 'vitest';
import { detectDemoVariant } from './demo-flags';

describe('public demo build', () => {
  it.each(['', '?unrelated=1', '?demo=off', '?demo=0', '?demo=1', '?demo='])(
    'keeps %s in guided simulation',
    (search) => {
      expect(detectDemoVariant(search, '', true)).toBe('guided');
    },
  );

  it('allows full interaction only as a separate simulation variant', () => {
    expect(detectDemoVariant('?demo=full', '', true)).toBe('full');
    expect(detectDemoVariant('', '#demo=full', true)).toBe('full');
    expect(detectDemoVariant('?demo=1', '#demo=full', true)).toBe('guided');
  });

  it('does not change normal desktop URL behavior', () => {
    expect(detectDemoVariant('', '', false)).toBe('off');
    expect(detectDemoVariant('?unrelated=1', '', false)).toBe('off');
    expect(detectDemoVariant('?demo=1', '', false)).toBe('guided');
    expect(detectDemoVariant('?demo=full', '', false)).toBe('full');
    expect(detectDemoVariant('', '#demo', false)).toBe('guided');
  });
});
