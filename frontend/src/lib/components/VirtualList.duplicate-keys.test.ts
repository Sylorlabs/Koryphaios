// @vitest-environment happy-dom
import { render } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VirtualList from './VirtualList.svelte';
import { findDuplicateKeys } from '$lib/utils/keyed-identity';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe('findDuplicateKeys', () => {
  it('is empty for unique keys and reports each repeated key once', () => {
    expect(findDuplicateKeys([], (x: { id: string }) => x.id)).toEqual([]);
    expect(findDuplicateKeys([{ id: 'a' }, { id: 'b' }], (x) => x.id)).toEqual([]);
    expect(
      findDuplicateKeys(
        [{ id: 'a' }, { id: 'b' }, { id: 'a' }, { id: 'c' }, { id: 'b' }, { id: 'b' }],
        (x) => x.id,
      ),
    ).toEqual(['a', 'b']);
  });
});

describe('VirtualList dev duplicate-key diagnostic', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(cb, 0));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stays quiet for a transcript with unique row ids', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(VirtualList, {
      props: {
        items: Array.from({ length: 10 }, (_, i) => ({ id: `row-${i}` })),
        estimateHeight: () => 50,
        resetKey: 'unique-keys',
      },
    });
    expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('duplicate item id');
  });

  it('names the duplicated ids before the keyed each can crash', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Mounting duplicate keys may surface Svelte's own each_key_duplicate —
    // the diagnostic must already have fired, so capture rather than assert.
    try {
      render(VirtualList, {
        props: {
          items: [{ id: 'a' }, { id: 'b' }, { id: 'a' }, { id: 'c' }, { id: 'c' }],
          estimateHeight: () => 50,
          resetKey: 'dup-keys',
        },
      });
    } catch {
      // each_key_duplicate is expected in dev; the audit precedes it.
    }
    const output = errorSpy.mock.calls.flat().join(' ');
    expect(output).toContain('duplicate item id');
    expect(output).toContain('a');
    expect(output).toContain('c');
    expect(output).toContain('dup-keys');
  });
});
