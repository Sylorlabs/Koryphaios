import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ScopedBoundaryHarness from './__fixtures__/ScopedBoundaryHarness.svelte';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ScopedErrorBoundary', () => {
  it('contains a lane failure without taking down sibling lanes', async () => {
    render(ScopedBoundaryHarness, { props: { message: 'lane exploded' } });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Workspace hit a rendering error');
    expect(alert.textContent).toContain('lane exploded');

    // The sibling lane is outside the boundary and stays mounted and live.
    expect(screen.getByTestId('outside-lane')).toBeVisible();
    expect(screen.queryByTestId('lane-content')).toBeNull();
  });

  it('reports the caught error to the console so the error monitor sees it', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(ScopedBoundaryHarness, { props: { label: 'Sidebar', message: 'lane exploded' } });
    await screen.findByRole('alert');

    const laneReport = consoleError.mock.calls.find((call) =>
      String(call[0]).includes('Sidebar lane'),
    );
    expect(laneReport).toBeTruthy();
    expect(laneReport?.[1]).toBeInstanceOf(Error);
  });

  it('recovers the lane when the retry button resets the boundary', async () => {
    const { rerender } = render(ScopedBoundaryHarness, {
      props: { shouldThrow: true, message: 'lane exploded' },
    });
    expect(await screen.findByRole('alert')).toBeTruthy();

    // Clear the failure cause, then the user's retry re-mounts the lane.
    await rerender({ shouldThrow: false, message: 'lane exploded' });
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('lane-content')).toBeVisible();
  });
});
