import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
const setup = vi.hoisted(() => {
  const local = {
    id: 'local', name: 'Synthetic localhost', is_local: true, online: true,
    manifest: { host_os_name: 'macOS', capacity: {
      total: { cpus: 8, ram_mb: 8192 }, reserved: { cpus: 2, ram_mb: 2048 },
      allocated: { cpus: 0, ram_mb: 0 }, available: { cpus: 6, ram_mb: 6144 },
    }, targets: [] },
  };
  return { local, store: {
    nodes: [local], selectedNodeId: 'local', pairedNodes: () => [], localNode: () => local,
    load: vi.fn(async () => {}), discover: vi.fn(), discovered: [],
    createInvite: vi.fn(), pair: vi.fn(),
  } };
});
vi.mock('$lib/stores/compute-nodes.svelte', () => ({ computeNodesStore: setup.store }));
import ComputeNodesSettings from './ComputeNodesSettings.svelte';
afterEach(cleanup);

it('describes local capacity as estimated and does not promise per-agent allocation', async () => {
  render(ComputeNodesSettings);
  expect(screen.getByText('This Machine estimated capacity')).toBeVisible();
  expect(screen.getByText(/not pooled CPU or RAM/)).toBeVisible();
  expect(screen.getByText(/current resource use and hard per-agent quotas are not tracked/)).toBeVisible();
  expect(screen.queryByText(/GB free/)).toBeNull();
  expect(screen.getByText(/6 CPUs · 6 GB allocatable/)).toBeVisible();
  const target = screen.getByRole('combobox', { name: 'Target OS' });
  expect(target.querySelector('svg')).not.toBeNull();
  await fireEvent.click(target);
  expect(screen.getByRole('option', { name: /Linux/ })).toHaveTextContent('Host-specific cgroup / KVM detection');
  expect(screen.getByRole('option', { name: /macOS/ })).toHaveTextContent('no hard quota');
  expect(screen.getByRole('option', { name: /Windows/ })).toHaveTextContent('no hard quota');
  expect(screen.getByText(/Linux distro icons are identification/)).toBeVisible();
  expect(setup.store.discover).not.toHaveBeenCalled();
  expect(setup.store.createInvite).not.toHaveBeenCalled();
  expect(setup.store.pair).not.toHaveBeenCalled();
});
