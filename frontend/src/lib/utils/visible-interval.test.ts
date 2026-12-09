import { afterEach, describe, expect, test, vi } from 'vitest';
import { visibleInterval } from './visible-interval';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function stubDocument(state: { value: 'visible' | 'hidden' }) {
  const target = new EventTarget();
  vi.stubGlobal('document', {
    get visibilityState() {
      return state.value;
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  });
  return () => target.dispatchEvent(new Event('visibilitychange'));
}

describe('visibleInterval', () => {
  test('never overlaps a slow tick', async () => {
    vi.useFakeTimers();
    stubDocument({ value: 'visible' });
    let finish!: () => void;
    const task = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const stop = visibleInterval(task, 100);
    await vi.advanceTimersByTimeAsync(500);
    expect(task).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(task).toHaveBeenCalledTimes(2);
    stop();
  });

  test('pauses while hidden and catches up once on return', async () => {
    vi.useFakeTimers();
    const state = { value: 'hidden' as 'visible' | 'hidden' };
    const changed = stubDocument(state);
    const task = vi.fn();
    const stop = visibleInterval(task, 100);
    await vi.advanceTimersByTimeAsync(500);
    expect(task).not.toHaveBeenCalled();
    state.value = 'visible';
    changed();
    expect(task).toHaveBeenCalledTimes(1);
    stop();
  });
});
