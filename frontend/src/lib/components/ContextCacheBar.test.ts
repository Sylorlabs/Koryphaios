// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';

vi.mock('$lib/demo.svelte', () => ({ isDemoMode: false }));
vi.mock('$lib/stores/auth.svelte', () => ({ authStore: { isAuthenticated: false } }));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    contextUsage: { used: 100, max: 1_000, percent: 10, isReliable: true },
  },
}));

import ContextCacheBar from './ContextCacheBar.svelte';

it('starts manual compaction from the context meter and waits for it to finish', async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const onCompact = vi.fn(() => promise);
  const { rerender } = render(ContextCacheBar, { onCompact });
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Compact context' });

  await fireEvent.click(button);
  expect(onCompact).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
  expect(button.textContent).toContain('Compacting');

  resolve();
  await waitFor(() => expect(button.disabled).toBe(false));
  await rerender({ onCompact, compactDisabled: true });
  expect(button.disabled).toBe(true);
});
