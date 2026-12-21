import type { Session } from '@koryphaios/shared';
import type { StatusSlice } from '$lib/utils/status-pie';
import type { projectIdentityProjection } from '$lib/stores/project.svelte';

export interface ProjectSessionGroup {
  key: string;
  label: string;
  path: string;
  sessions: Session[];
  /** The workspace node itself: its chats render without a project header. */
  isWorkspaceRoot?: boolean;
  runningCount: number;
  failedCount: number;
  compactingCount: number;
  statusSlices: StatusSlice[];
  latestActivity: number;
  projectIdentity?: ReturnType<typeof projectIdentityProjection>;
}

export interface SessionBillingModel {
  model: string;
  displayName?: string;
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

export interface ProjectIconMenuState {
  id: string;
  projectName: string;
  projectPath: string;
  x: number;
  y: number;
  returnFocus: HTMLElement | null;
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
  apiEquivalentUsd?: number;
  hasApiEquivalent?: boolean;
  hasKnownCost: boolean;
  pricingIncomplete: boolean;
  hasMeteredUsage: boolean;
  hasSubscriptionUsage: boolean;
  providers?: SessionBillingProvider[];
}
