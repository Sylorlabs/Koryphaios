import type { Session } from '@koryphaios/shared';
import type { StatusSlice } from '$lib/utils/status-pie';
import type { projectIdentityProjection } from '$lib/stores/project.svelte';

export interface ProjectSessionGroup {
  key: string;
  label: string;
  path: string;
  sessions: Session[];
  runningCount: number;
  failedCount: number;
  compactingCount: number;
  statusSlices: StatusSlice[];
  latestActivity: number;
  projectIdentity?: ReturnType<typeof projectIdentityProjection>;
}

export interface SessionBillingModel {
  model: string;
  spendUsd: number | null;
  hasKnownCost: boolean;
  pricingIncomplete: boolean;
  subscription: boolean;
  apiEquivalentUsd?: number | null;
}

export interface SessionBillingProvider {
  name: string;
  spendUsd: number | null;
  hasKnownCost: boolean;
  pricingIncomplete: boolean;
  subscription: boolean;
  apiEquivalentUsd?: number | null;
  models: SessionBillingModel[];
}

export interface RecentProject {
  id: string;
  title: string;
  path?: string;
  fileName?: string;
}

export interface SessionBillingSummary {
  spendUsd: number;
  spendCents: number;
  hasKnownCost: boolean;
  pricingIncomplete: boolean;
  hasMeteredUsage: boolean;
  hasSubscriptionUsage: boolean;
  providers?: SessionBillingProvider[];
}
