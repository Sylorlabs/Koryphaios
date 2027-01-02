/**
 * App-wide safety-limit state.
 *
 * This store intentionally exposes only backend-wired behavior. Earlier
 * builds placed placeholder feature flags in this pane and persisted them to
 * localStorage even though the runtime never read them.
 */

import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { toastStore } from './toast.svelte';

export interface SpendCapConfig {
  enabled: boolean;
  sessionHourlyCents: number;
  sessionDailyCents: number;
  globalHourlyCents: number;
  globalDailyCents: number;
  perRequestCents: number;
  action: 'pause' | 'warn' | 'block' | 'continue';
  notifyAtPercent: number[];
}

export interface ManagedStorageDirectory {
  name: string;
  bytes: number;
}

export interface ManagedStorageUsage {
  dataRoot: string;
  retentionDays: number;
  totalBytes: number;
  directories: ManagedStorageDirectory[];
  scannedAt: number;
}

export interface ManagedStoragePruneResult {
  removedSessionCliHomes: number;
  removedChatRepositories: number;
  removedRunRoots: number;
  pendingDirectories: number;
  failedDirectories: number;
  skippedUnverifiedDirectories: number;
  skippedUnverifiedRunRoots: number;
  referencesAvailable: boolean;
}

export interface PausedSession {
  sessionId: string;
  pausedAt: number;
  reason: string;
  capType: string;
  currentSpend: number;
  limit: number;
}

/** Every safety limit is off until the user opts in. A 0 window means "no
 *  limit" and `continue` never pauses a turn, so a fresh install cannot stop
 *  work on spend it never agreed to bound. */
export const DEFAULT_SPEND_CAP_CONFIG: SpendCapConfig = {
  enabled: false,
  sessionHourlyCents: 0,
  sessionDailyCents: 0,
  globalHourlyCents: 0,
  globalDailyCents: 0,
  perRequestCents: 0,
  action: 'continue',
  notifyAtPercent: [],
};

function createExperimentalStore() {
  let spendCapConfig = $state<SpendCapConfig>({ ...DEFAULT_SPEND_CAP_CONFIG });
  let pausedSessions = $state<PausedSession[]>([]);
  let isLoading = $state(false);
  let isSaving = $state(false);
  let spendCapError = $state<string | null>(null);
  let storageUsage = $state<ManagedStorageUsage | null>(null);
  let storageError = $state<string | null>(null);
  let storageNotice = $state<string | null>(null);
  let storageRevision = 0;
  let isLoadingStorage = $state(false);
  let isPruningStorage = $state(false);
  let requestRevision = 0;

  async function readJson(response: Response, fallback: string) {
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      throw new Error(data?.error || `${fallback} (${response.status})`);
    }
    return data;
  }

  async function loadSpendCapConfig(): Promise<SpendCapConfig> {
    const response = await apiFetch(apiUrl('/api/spend-caps/config'));
    const data = await readJson(response, 'Could not load spend limits');
    if (!data.config) throw new Error('The spend-limit service returned no configuration');
    return { ...DEFAULT_SPEND_CAP_CONFIG, ...data.config };
  }

  // A settings event can originate in another window or a manager turn. Re-read
  // the authenticated limits for this device, without a storage scan or a PUT.
  async function refreshSpendCaps() {
    if (isSaving) return;
    const revision = ++requestRevision;
    try {
      const config = await loadSpendCapConfig();
      if (revision === requestRevision && !isSaving) {
        spendCapConfig = config;
        spendCapError = null;
      }
    } catch {
      if (revision === requestRevision) spendCapError = 'Could not reload spend limits';
    } finally {
      if (revision === requestRevision) isLoading = false;
    }
  }

  async function loadPausedSessions(): Promise<PausedSession[]> {
    const response = await apiFetch(apiUrl('/api/spend-caps/status'));
    const data = await readJson(response, 'Could not load paused sessions');
    return Array.isArray(data.pausedSessions) ? data.pausedSessions : [];
  }

  async function loadAll(): Promise<void> {
    const revision = ++requestRevision;
    isLoading = true;
    spendCapError = null;
    try {
      const [config, pauses] = await Promise.all([loadSpendCapConfig(), loadPausedSessions()]);
      if (revision !== requestRevision) return;
      spendCapConfig = config;
      pausedSessions = pauses;
    } catch (error) {
      if (revision === requestRevision) {
        spendCapError = error instanceof Error ? error.message : 'Could not load safety limits';
      }
    } finally {
      if (revision === requestRevision) isLoading = false;
    }
    void loadStorage();
  }

  async function loadStorage(force = false): Promise<void> {
    if (isPruningStorage) return;
    const revision = ++storageRevision;
    isLoadingStorage = true;
    storageError = null;
    try {
      const response = await apiFetch(apiUrl(`/api/spend-caps/storage${force ? '?force=1' : ''}`));
      const data = await readJson(response, 'Could not load managed data usage');
      if (!data.storage) throw new Error('The storage endpoint returned no usage report');
      if (revision === storageRevision) storageUsage = data.storage as ManagedStorageUsage;
    } catch (error) {
      if (revision === storageRevision)
        storageError = error instanceof Error ? error.message : 'Could not load managed data usage';
    } finally {
      if (revision === storageRevision) isLoadingStorage = false;
    }
  }

  async function pruneStorage(): Promise<boolean> {
    if (isPruningStorage) return false;
    ++storageRevision; // an older measurement cannot overwrite post-prune usage
    isLoadingStorage = false;
    isPruningStorage = true;
    storageError = null;
    storageNotice = null;
    try {
      const response = await apiFetch(
        apiUrl('/api/spend-caps/storage/prune'),
        {
          method: 'POST',
        },
        120_000,
      );
      const data = await readJson(response, 'Could not prune managed runtime data');
      if (!data.storage)
        throw new Error('Cleanup returned no refreshed usage report. Refresh storage.');
      storageUsage = data.storage as ManagedStorageUsage;
      const pruned = data.pruned as ManagedStoragePruneResult | undefined;
      const fields = [
        'removedSessionCliHomes',
        'removedChatRepositories',
        'removedRunRoots',
        'pendingDirectories',
        'failedDirectories',
        'skippedUnverifiedDirectories',
        'skippedUnverifiedRunRoots',
      ] as const;
      if (
        !pruned ||
        typeof pruned.referencesAvailable !== 'boolean' ||
        fields.some((key) => !Number.isSafeInteger(pruned[key]) || pruned[key] < 0)
      ) {
        throw new Error('Cleanup result did not confirm removal. Refresh storage usage.');
      }
      const removed =
        pruned.removedSessionCliHomes + pruned.removedChatRepositories + pruned.removedRunRoots;
      const notices: string[] = [];
      if (removed)
        notices.push(`Pruned ${removed} stale ${removed === 1 ? 'directory' : 'directories'}.`);
      if (pruned.pendingDirectories)
        notices.push(
          `${pruned.pendingDirectories} removal(s) pending when prune returned. Refresh to measure freed storage.`,
        );
      if (pruned.failedDirectories)
        notices.push(
          `${pruned.failedDirectories} failed to remove fully; remaining data retained.`,
        );
      if (!pruned.referencesAvailable)
        notices.push(
          'Session or process references could not be verified; uncertain data preserved.',
        );
      if (pruned.skippedUnverifiedDirectories)
        notices.push(`${pruned.skippedUnverifiedDirectories} unverified directories preserved.`);
      if (pruned.skippedUnverifiedRunRoots)
        notices.push(
          `${pruned.skippedUnverifiedRunRoots} Freebuff run ${pruned.skippedUnverifiedRunRoots === 1 ? 'root' : 'roots'} preserved; mount ownership not verified.`,
        );
      storageNotice = notices.join(' ') || 'No eligible stale managed data to prune.';
      const incomplete =
        pruned.pendingDirectories > 0 ||
        pruned.failedDirectories > 0 ||
        !pruned.referencesAvailable;
      if (incomplete || pruned.skippedUnverifiedDirectories || pruned.skippedUnverifiedRunRoots)
        toastStore.warning(storageNotice);
      else if (removed) toastStore.success(storageNotice);
      else toastStore.info(storageNotice);
      return !incomplete;
    } catch (error) {
      storageError =
        error instanceof Error ? error.message : 'Could not prune managed runtime data';
      toastStore.error(storageError);
      return false;
    } finally {
      isPruningStorage = false;
    }
  }

  async function saveSpendCapConfig(patch: Partial<SpendCapConfig>): Promise<boolean> {
    const previous = spendCapConfig;
    isSaving = true;
    spendCapError = null;
    spendCapConfig = { ...spendCapConfig, ...patch };
    try {
      const response = await apiFetch(apiUrl('/api/spend-caps/config'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await readJson(response, 'Could not save spend limits');
      if (!data.config) throw new Error('The spend-limit service did not confirm the change');
      spendCapConfig = { ...DEFAULT_SPEND_CAP_CONFIG, ...data.config };
      toastStore.success('Spend limit saved');
      return true;
    } catch (error) {
      spendCapConfig = previous;
      spendCapError = error instanceof Error ? error.message : 'Could not save spend limits';
      toastStore.error(spendCapError);
      return false;
    } finally {
      isSaving = false;
    }
  }

  async function resumeSession(sessionId: string): Promise<boolean> {
    isLoading = true;
    spendCapError = null;
    try {
      const response = await apiFetch(apiUrl(`/api/spend-caps/sessions/${sessionId}/resume`), {
        method: 'POST',
      });
      await readJson(response, 'Could not resume this session');
      pausedSessions = pausedSessions.filter((session) => session.sessionId !== sessionId);
      toastStore.success('Session resumed');
      return true;
    } catch (error) {
      spendCapError = error instanceof Error ? error.message : 'Could not resume this session';
      toastStore.error(spendCapError);
      return false;
    } finally {
      isLoading = false;
    }
  }

  return {
    get spendCapConfig() {
      return spendCapConfig;
    },
    get pausedSessions() {
      return pausedSessions;
    },
    get isLoading() {
      return isLoading;
    },
    get isSaving() {
      return isSaving;
    },
    get spendCapError() {
      return spendCapError;
    },
    get storageUsage() {
      return storageUsage;
    },
    get storageError() {
      return storageError;
    },
    get storageNotice() {
      return storageNotice;
    },
    get isLoadingStorage() {
      return isLoadingStorage;
    },
    get isPruningStorage() {
      return isPruningStorage;
    },
    loadAll,
    refreshSpendCaps,
    loadStorage,
    pruneStorage,
    saveSpendCapConfig,
    resumeSession,
  };
}

export const experimentalStore = createExperimentalStore();
