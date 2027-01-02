import type { ModelDef } from '@koryphaios/shared';

export interface FreebuffCatalogRead {
  models: ModelDef[];
  prices?: Record<string, number>;
  refreshAt?: number;
  notice?: string;
  degraded?: boolean;
}

interface ProfileSnapshot extends FreebuffCatalogRead {
  generation: number;
  revision: string;
  multipleAccounts: boolean;
  expiresAt: number;
}

/** The picker remembers display metadata only, never the credentials or model
 * handles held by an in-progress turn. Order reads by start, since background
 * discovery can still be waiting on billing when a turn gets a fresher list. */
export class FreebuffPicker {
  private readonly profiles = new Map<string, ProfileSnapshot>();
  private generation = 0;

  begin(): number {
    return ++this.generation;
  }

  previous(id: string, revision: string | null, multipleAccounts: boolean) {
    const snapshot = this.profiles.get(id);
    return snapshot?.revision === revision && snapshot.multipleAccounts === multipleAccounts
      ? snapshot
      : undefined;
  }

  /** A pinned turn updates just the selected profile. Preserve the order of all
   * other active profiles and let their own refresh deadlines stand. */
  project(
    accounts: { id: string; revision: string | null }[],
    observations: Map<string, FreebuffCatalogRead>,
    generation: number,
    now = Date.now(),
  ) {
    const ids = new Set(accounts.map((entry) => entry.id));
    for (const id of this.profiles.keys()) {
      if (!ids.has(id)) this.profiles.delete(id);
    }
    const multipleAccounts = accounts.length > 1;
    const models: ModelDef[] = [];
    const notices: string[] = [];
    let refreshAt = now + 300_000;
    for (const { id, revision } of accounts) {
      let snapshot = this.previous(id, revision, multipleAccounts);
      const read = observations.get(id);
      if (read && revision && (!snapshot || generation > snapshot.generation)) {
        const expiresAt =
          read.degraded || read.notice
            ? now + 30_000
            : Math.min(now + 300_000, Math.max(now + 10_000, read.refreshAt ?? Infinity));
        // Select fields explicitly. The original also has an account and, on
        // recent Freebuff versions, private model handles.
        snapshot = {
          revision,
          multipleAccounts,
          generation,
          expiresAt,
          models: read.models,
          prices: read.prices,
          notice: read.notice,
          degraded: read.degraded,
        };
        this.profiles.set(id, snapshot);
      }
      if (!snapshot) {
        this.profiles.delete(id);
        refreshAt = 0;
        continue;
      }
      refreshAt = Math.min(refreshAt, snapshot.expiresAt);
      if (snapshot.notice) notices.push(snapshot.notice);
      for (const model of snapshot.models) {
        models.push(
          snapshot.degraded ? { ...model, name: `${model.name} · access unverified` } : model,
        );
      }
    }
    return { models, notices, refreshAt };
  }

  clear(): void {
    this.profiles.clear();
  }
}
