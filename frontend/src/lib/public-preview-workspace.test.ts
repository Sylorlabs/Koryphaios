import { expect, test, vi } from 'vitest';
import type { Session } from '@koryphaios/shared';

vi.mock('$lib/demo-flags', () => ({
  PUBLIC_PREVIEW_MODEL: 'codex:gpt-6.3-astra',
  PUBLIC_PREVIEW_REASONING: 'medium',
  isPublicPreview: true,
}));

import {
  applyPreviewChartArtifacts,
  applyPreviewExportArtifacts,
  demoFetch,
  getPreviewFallbackChain,
  getPublicPreviewWorkspaceDiffs,
  registerDemoSessions,
  resetPreviewScenario,
  seedPreviewChecklists,
  setPreviewActiveSessionId,
  setPreviewChecklistItemStatus,
  PREVIEW_MODEL_LABELS,
} from './demo-api';
import { createPublicPreviewWorkspaceSnapshot } from './public-preview-workspace';

test('initial and refreshed preview workspace use fresh matching fictional project identities', async () => {
  const first = createPublicPreviewWorkspaceSnapshot();
  const second = createPublicPreviewWorkspaceSnapshot();
  expect(first).toEqual(second);
  expect(first.projects[0]).not.toBe(second.projects[0]);
  expect(first.projects[0]?.identity).not.toBe(second.projects[0]?.identity);
  expect(first.workspaceRoot).toBe('/demo');
  expect(first.selectedProject).toBe('/demo/Northstar');
  expect(first.projects).toHaveLength(1);
  expect(first.projects[0]?.identity?.icon.mode).toBe('monogram');
  for (const endpoint of ['state', 'open', 'select', 'deselect', 'acknowledge-unavailable']) {
    const response = demoFetch('/api/workspace/' + endpoint);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual(second);
  }
});

test('the public sample accepts only its existing in-memory sessions, not new chats or workspaces', async () => {
  const ids = ['pv-chart', 'pv-plan', 'pv-models'];
  const sessions: Session[] = ids.map((id) => ({
    id,
    title: id,
    workingDirectory: '/demo/Northstar',
    messageCount: 0,
    totalTokensIn: 0,
    totalTokensOut: 0,
    totalCost: 0,
    createdAt: 0,
    updatedAt: 0,
  }));
  const network = vi.fn(() => {
    throw new Error('Unexpected network from public preview');
  });
  vi.stubGlobal('fetch', network);
  try {
    registerDemoSessions(sessions);
    const list = async () => (await demoFetch('/api/sessions').json()).data as Session[];
    expect((await list()).map(({ id }) => id).sort()).toEqual([...ids].sort());
    const patch = { method: 'PATCH', body: JSON.stringify({ interactionMode: 'plan' }) };
    expect(demoFetch('/api/sessions/not-a-sample', patch).status).toBe(404);
    expect(demoFetch('/api/sessions/pv-plan', patch).status).toBe(200);
    for (const path of ['/api/sessions', '/api/workspace/open', '/api/workspace/select']) {
      expect(demoFetch(path, { method: 'POST', body: '{}' }).status).toBe(403);
    }
    expect(demoFetch('/api/sessions/pv-chart', { method: 'DELETE' }).status).toBe(403);
    expect((await list()).map(({ id }) => id).sort()).toEqual([...ids].sort());
    expect(PREVIEW_MODEL_LABELS['codex:gpt-6.3-astra']).toBe('GPT-6.3 Astra');
    expect(network).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a sample reset keeps sibling artifacts, scoped checklists and visitor fallback choices intact', async () => {
  const chart = {
    id: 'chart-script',
    sessionId: 'pv-chart',
    title: 'Chart script',
    items: ['chart'],
  };
  const plan = { id: 'plan-script', sessionId: 'pv-plan', title: 'Plan script', items: ['export'] };
  seedPreviewChecklists([chart, plan]);
  setPreviewActiveSessionId('pv-plan');
  const headers = (sessionId: string) => ({ 'X-Koryphaios-Session': sessionId });
  const lists = async (sessionId: string) =>
    (
      await demoFetch('/api/checklists?includeArchived=true', {
        headers: headers(sessionId),
      }).json()
    ).data;
  expect((await lists('pv-chart')).map((list: { id: string }) => list.id)).toEqual([
    'chart-script',
  ]);
  expect((await lists('pv-plan')).map((list: { id: string }) => list.id)).toEqual(['plan-script']);
  expect(
    demoFetch('/api/checklists?sessionId=pv-plan', { headers: headers('pv-chart') }).status,
  ).toBe(404);
  expect(demoFetch('/api/checklists', { headers: headers('other') }).status).toBe(404);
  expect(
    demoFetch('/api/checklists/plan-script', {
      method: 'DELETE',
      headers: headers('pv-chart'),
    }).status,
  ).toBe(404);
  expect(
    demoFetch('/api/checklists', {
      method: 'POST',
      headers: headers('pv-chart'),
      body: JSON.stringify({ sessionId: 'pv-plan', title: 'Wrong owner', items: ['item'] }),
    }).status,
  ).toBe(404);
  const created = await demoFetch('/api/checklists', {
    method: 'POST',
    headers: headers('pv-chart'),
    body: JSON.stringify({ sessionId: 'pv-chart', title: 'Visitor list', items: ['keep'] }),
  }).json();
  expect(created.ok).toBe(true);
  expect(setPreviewChecklistItemStatus('plan-script', 'plan-script-item-1', 'done')).toBe(true);
  expect(applyPreviewChartArtifacts().map(({ path }) => path)).toEqual([
    'src/routes/dashboard/WeeklySignups.svelte',
    'tests/weekly-signups.test.ts',
  ]);
  expect(applyPreviewExportArtifacts(true).map(({ path }) => path)).toEqual([
    'src/lib/exportRows.ts',
  ]);
  const ownChart = getPublicPreviewWorkspaceDiffs('/demo/Northstar', 'pv-chart');
  expect(ownChart.map((row) => row.path)).toEqual([
    'src/routes/dashboard/WeeklySignups.svelte',
    'tests/weekly-signups.test.ts',
  ]);
  expect(ownChart[0]?.diff).toContain('diff --git a/src/routes/dashboard/WeeklySignups.svelte');
  expect(ownChart[0]?.content).toBeTruthy();
  expect(
    getPublicPreviewWorkspaceDiffs('/demo/Northstar', 'pv-plan').map((row) => row.path),
  ).toEqual(['src/lib/exportRows.ts']);
  expect(getPublicPreviewWorkspaceDiffs('/demo/Northstar', 'pv-models')).toEqual([]);
  expect(getPublicPreviewWorkspaceDiffs('/demo/Northstar', 'other')).toEqual([]);
  expect(getPublicPreviewWorkspaceDiffs('/foreign', 'pv-chart')).toEqual([]);
  expect(applyPreviewChartArtifacts().map(({ path }) => path)).toEqual([
    'src/routes/dashboard/WeeklySignups.svelte',
    'tests/weekly-signups.test.ts',
  ]);
  const initialRole = getPreviewFallbackChain();
  const changedRole = {
    ...initialRole,
    steps: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
    triggers: { ...initialRole.triggers, usageLimit: false },
  };
  const roleSaved = await demoFetch('/api/agent/fallback-chain', {
    method: 'PUT',
    body: JSON.stringify({ role: 'default', chain: changedRole }),
  }).json();
  expect(roleSaved.ok).toBe(true);
  expect(getPreviewFallbackChain()).toEqual(changedRole);
  expect(getPreviewFallbackChain()).not.toEqual(initialRole);
  const chain = {
    ...getPreviewFallbackChain(),
    steps: [{ provider: 'codex', model: 'gpt-6.3-astra' }],
  };
  expect(
    demoFetch('/api/sessions/pv-models/fallback-chain', {
      method: 'PUT',
      body: JSON.stringify({ chain }),
    }).status,
  ).toBe(200);
  expect(
    demoFetch('/api/sessions/unknown/fallback-chain', {
      method: 'PUT',
      body: JSON.stringify({ chain }),
    }).status,
  ).toBe(404);
  const roleBefore = getPreviewFallbackChain();
  const sessionBefore = getPreviewFallbackChain('pv-models');

  expect(resetPreviewScenario('unknown')).toBe(false);
  expect(resetPreviewScenario('pv-chart', [chart])).toBe(true);
  expect(getPublicPreviewWorkspaceDiffs('/demo/Northstar', 'pv-chart')).toEqual([]);
  expect(
    getPublicPreviewWorkspaceDiffs('/demo/Northstar', 'pv-plan').map((row) => row.path),
  ).toEqual(['src/lib/exportRows.ts']);
  expect(
    demoFetch('/api/workspace/raw?path=src/routes/dashboard/WeeklySignups.svelte').status,
  ).toBe(404);
  expect(demoFetch('/api/workspace/raw?path=src/lib/exportRows.ts').status).toBe(200);
  const chartRows = await lists('pv-chart');
  expect(chartRows.map((list: { id: string }) => list.id)).toContain(created.data.id);
  expect(chartRows.find((list: { id: string }) => list.id === 'chart-script').items[0].status).toBe(
    'pending',
  );
  expect((await lists('pv-plan'))[0].items[0].status).toBe('done');
  expect(getPreviewFallbackChain()).toEqual(roleBefore);
  expect(getPreviewFallbackChain('pv-models')).toEqual(sessionBefore);
});
