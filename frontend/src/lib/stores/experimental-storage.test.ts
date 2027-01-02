import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.api }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./toast.svelte', () => ({ toastStore: mocks }));
import { experimentalStore } from './experimental.svelte';

const storage = (totalBytes: number) => ({
  dataRoot: '/fixture',
  retentionDays: 30,
  totalBytes,
  directories: [],
  scannedAt: 1,
});
const pruned = (override: object = {}) => ({
  removedSessionCliHomes: 0,
  removedChatRepositories: 0,
  removedRunRoots: 0,
  pendingDirectories: 0,
  failedDirectories: 0,
  skippedUnverifiedDirectories: 0,
  skippedUnverifiedRunRoots: 0,
  referencesAvailable: true,
  ...override,
});
const result = (counts: object, bytes = 0) =>
  Response.json({ ok: true, pruned: pruned(counts), storage: storage(bytes) });
beforeEach(() => {
  vi.clearAllMocks();
});

it('reports confirmed removal and replaces storage usage from the backend response', async () => {
  mocks.api.mockResolvedValueOnce(Response.json({ ok: true, storage: storage(4096) }));
  await experimentalStore.loadStorage();
  mocks.api.mockResolvedValueOnce(result({ removedSessionCliHomes: 1 }, 0));
  expect(await experimentalStore.pruneStorage()).toBe(true);
  expect(experimentalStore.storageUsage?.totalBytes).toBe(0);
  expect(mocks.success).toHaveBeenCalledWith('Pruned 1 stale directory.');
  expect(experimentalStore.storageNotice).toBe('Pruned 1 stale directory.');
  expect(mocks.api).toHaveBeenLastCalledWith(
    '/api/spend-caps/storage/prune',
    { method: 'POST' },
    120_000,
  );
});

it('pending and failed removal is not claimed as success; preserved data stays in usage', async () => {
  mocks.api.mockResolvedValueOnce(
    result({ pendingDirectories: 1, failedDirectories: 1, skippedUnverifiedRunRoots: 2 }, 4096),
  );
  expect(await experimentalStore.pruneStorage()).toBe(false);
  expect(experimentalStore.storageUsage?.totalBytes).toBe(4096);
  expect(mocks.success).not.toHaveBeenCalled();
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('1 removal(s) pending'));
  expect(experimentalStore.storageNotice).toContain('1 failed to remove');
  expect(experimentalStore.storageNotice).toContain('2 Freebuff run roots preserved');
});

it('uncertain references and missing result cannot produce a false no-stale success', async () => {
  mocks.api.mockResolvedValueOnce(result({ referencesAvailable: false }, 100));
  expect(await experimentalStore.pruneStorage()).toBe(false);
  expect(mocks.warning).toHaveBeenCalledWith(
    expect.stringContaining('references could not be verified'),
  );
  expect(mocks.success).not.toHaveBeenCalled();
  mocks.api.mockResolvedValueOnce(Response.json({ ok: true, storage: storage(100) }));
  expect(await experimentalStore.pruneStorage()).toBe(false);
  expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('did not confirm removal'));
});

it('older refresh cannot overwrite newer post-prune measurement and duplicate prune is refused', async () => {
  let release!: (response: Response) => void;
  mocks.api.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        release = done;
      }),
  );
  const reading = experimentalStore.loadStorage(true);
  let complete!: (response: Response) => void;
  mocks.api.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        complete = done;
      }),
  );
  const wiping = experimentalStore.pruneStorage();
  expect(await experimentalStore.pruneStorage()).toBe(false);
  expect(experimentalStore.isPruningStorage).toBe(true);
  complete(result({ removedSessionCliHomes: 1 }, 4));
  expect(await wiping).toBe(true);
  release(Response.json({ ok: true, storage: storage(4096) }));
  await reading;
  expect(experimentalStore.storageUsage?.totalBytes).toBe(4);
  expect(experimentalStore.isPruningStorage).toBe(false);
});
