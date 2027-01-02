// Public preview controller for koryphaios.com.
//
// Runs ONLY in the restricted public build (VITE_KORY_PUBLIC_PREVIEW=1). It
// feeds the real Svelte stores and components with typed, scripted sample data
// for three tasks in the fictional "Northstar" project. Nothing here contacts a
// provider, a backend, the disk, or the network. Parent messages are validated
// (source window, origin, message schema, action allowlist) and treated as
// presentation choices only.

import { tick } from 'svelte';
import { authStore } from '$lib/stores/auth.svelte';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { projectStore } from '$lib/stores/project.svelte';
import { feedStore } from '$lib/stores/feed.svelte';
import { providersStore } from '$lib/stores/providers.svelte';
import { wsStore } from '$lib/stores/websocket.svelte';
import { checklistStore } from '$lib/stores/checklists.svelte';
import { fallbackChainStore } from '$lib/stores/fallback-chain.svelte';
import { loadComposerSessionState } from '$lib/stores/composer-session-state';
import { isPreviewPreferenceMode } from '$lib/utils/preview-preference-storage';
import type { FeedEntry, FeedEntryType } from '$lib/types';
import type { ModelSpeedTier, Session } from '@koryphaios/shared';
import {
  createPublicPreviewWorkspaceSnapshot,
  PUBLIC_PREVIEW_PROJECT_PATH,
} from '$lib/public-preview-workspace';
import {
  PREVIEW_PRIMARY_MODEL,
  PREVIEW_PRIMARY_REASONING,
  addPreviewChecklists,
  applyPreviewChartArtifacts,
  applyPreviewExportArtifacts,
  getPreviewFallbackChain,
  registerDemoSessions,
  resetPreviewDemoState,
  resetPreviewScenario,
  seedPreviewChecklists,
  setPreviewActiveSessionId,
  setPreviewChecklistItemStatus,
} from '$lib/demo-api';

export type PreviewScenarioId = 'chart' | 'plan' | 'models';
export type PreviewStatus = 'ready' | 'running' | 'waiting' | 'stopped' | 'complete' | 'error';

export type PreviewGuide =
  | { kind: 'choice'; prompt: string; options: string[] }
  | { kind: 'approval'; prompt: string }
  | { kind: 'declined' };

export const publicPreview = $state({
  scenario: 'chart' as PreviewScenarioId,
  status: 'ready' as PreviewStatus,
  started: false,
  prompt: '',
  promptRevision: 0,
  guide: null as PreviewGuide | null,
  canSkip: false,
  canReplay: false,
  ready: false,
});

const PROJECT = PUBLIC_PREVIEW_PROJECT_PATH;

const META: Record<
  PreviewScenarioId,
  { title: string; sessionId: string; prompt: string; model: string }
> = {
  chart: {
    title: 'Weekly signups',
    sessionId: 'pv-chart',
    prompt:
      'Add a chart showing signups over the last seven days. Include an empty state and a test.',
    model: PREVIEW_PRIMARY_MODEL,
  },
  plan: {
    title: 'Plan a change',
    sessionId: 'pv-plan',
    prompt: 'Plan a CSV export for this dashboard. Wait for my approval before changing files.',
    model: PREVIEW_PRIMARY_MODEL,
  },
  models: {
    title: 'Switch models',
    sessionId: 'pv-models',
    prompt: 'Review the chart for accessibility and suggest a fix.',
    model: PREVIEW_PRIMARY_MODEL,
  },
};

const SCENARIO_LIST: { id: PreviewScenarioId; label: string }[] = [
  { id: 'chart', label: 'Weekly signups' },
  { id: 'plan', label: 'Plan a change' },
  { id: 'models', label: 'Switch models' },
];

const CHART_RESPONSE = `I added a seven-day signup chart. It groups signups by local date and shows “No signups this week” when there’s no data. Both tests passed.

\`\`\`chart
{"type":"bar","title":"Signups over the last seven days","labels":["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"],"datasets":[{"label":"Signups","data":[12,19,15,24,21,28,26]}]}
\`\`\``;

const MODELS_RESPONSE = `The bars show the trend, but the exact numbers are hard to read. Add a table below the chart so anyone can check the daily totals.

| Day | Signups |
| --- | --- |
| Monday | 12 |
| Tuesday | 19 |
| Wednesday | 15 |
| Thursday | 24 |
| Friday | 21 |
| Saturday | 28 |
| Sunday | 26 |`;

type StoredEntry = Omit<FeedEntry, 'id'>;

const initialLogs: Record<PreviewScenarioId, StoredEntry[]> = {
  chart: [],
  plan: [],
  models: [],
};
let logs: Record<PreviewScenarioId, StoredEntry[]> = cloneLogs();
const scenarioStatus: Record<PreviewScenarioId, PreviewStatus> = {
  chart: 'ready',
  plan: 'ready',
  models: 'ready',
};

let runId = 0;
let timers: number[] = [];
let toolCounter = 0;
let bridgeStarted = false;
let bridgeReady = false;
let seeded = false;

type PreviewModelReview = Readonly<{
  primaryLabel: string | null;
  fallbackLabel: string | null;
  error: string | null;
}>;
let activeModelReview: PreviewModelReview | null = null;

function cloneLogs(): Record<PreviewScenarioId, StoredEntry[]> {
  return {
    chart: initialLogs.chart.map((entry) => ({ ...entry })),
    plan: initialLogs.plan.map((entry) => ({ ...entry })),
    models: initialLogs.models.map((entry) => ({ ...entry })),
  };
}

function metaFor(sessionId: string): PreviewScenarioId {
  const found = SCENARIO_LIST.find((item) => META[item.id].sessionId === sessionId);
  return found?.id ?? 'chart';
}

function kory(type: FeedEntryType, text: string, metadata?: Record<string, unknown>): StoredEntry {
  return {
    timestamp: Date.now(),
    type,
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: 'glow-kory',
    text,
    ...(metadata ? { metadata } : {}),
  };
}

function user(text: string): StoredEntry {
  return {
    timestamp: Date.now(),
    type: 'user_message',
    agentId: 'user',
    agentName: 'You',
    glowClass: '',
    text,
  };
}

function tool(name: string, output: string, agentName = 'Kory'): StoredEntry {
  return {
    timestamp: Date.now(),
    type: 'tool_result',
    agentId: 'kory-manager',
    agentName,
    glowClass: 'glow-kory',
    text: '',
    metadata: {
      toolResult: {
        callId: `preview-tool-${++toolCounter}`,
        name,
        output,
        isError: false,
        durationMs: 240,
      },
    },
  };
}

function buildInitialLogs(): void {
  initialLogs.chart = [
    user('The dashboard shows 12 signups for Monday. My teammate sees 11. Why?'),
    kory(
      'content',
      'The dashboard groups signups by UTC. A signup just after midnight can fall on Sunday for your teammate. I’ll use the visitor’s local time, as specified in the project notes.',
    ),
  ];
  initialLogs.plan = [
    kory(
      'content',
      'Plan mode is on. Describe the change you want planned. Files change only after you approve the plan.',
    ),
  ];
  initialLogs.models = [
    kory(
      'content',
      'The Dashboard chart is ready for review. Check the fallback order, then press Send.',
    ),
  ];
}

const CHART_CHECKLISTS = [
  {
    id: 'pv-chart-build',
    sessionId: 'pv-chart',
    title: 'Build the chart',
    items: ['Read the project note', 'Group signups by local date', 'Draw the chart'],
  },
  {
    id: 'pv-chart-check',
    sessionId: 'pv-chart',
    title: 'Check the result',
    items: ['Test an empty week', 'Test a signup near midnight'],
  },
];

const PLAN_CHECKLISTS = [
  {
    id: 'pv-plan-prepare',
    sessionId: 'pv-plan',
    title: 'Prepare the export',
    items: ['Use the selected rows', 'Keep the column order', 'Escape commas and quotes'],
  },
  {
    id: 'pv-plan-verify',
    sessionId: 'pv-plan',
    title: 'Verify the file',
    items: ['Check an empty table', 'Check a name containing a comma'],
  },
];

function previewModel(
  provider: string,
  id: string,
  name: string,
  reasoningLevels: string[],
  speedTiers?: ModelSpeedTier[],
) {
  return {
    id,
    name,
    provider,
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    contextVerified: true,
    canReason: true,
    reasoningLevels,
    ...(speedTiers?.length ? { supportsFastMode: true, speedTiers } : {}),
  };
}

function previewProvider(input: {
  name: string;
  label: string;
  authMode: 'api_key' | 'auth_only';
  models: ReturnType<typeof previewModel>[];
  accounts: Array<{ id: string; label: string; active: boolean; hasApiKey: boolean }>;
}) {
  const ids = input.models.map((model) => model.id);
  return {
    name: input.name,
    label: input.label,
    enabled: true,
    authenticated: true,
    authSource: 'Demo account',
    models: ids,
    selectedModels: ids,
    allAvailableModels: input.models,
    hideModelSelector: false,
    authMode: input.authMode,
    supportsApiKey: input.authMode === 'api_key',
    supportsAuthToken: input.authMode === 'auth_only',
    requiresBaseUrl: false,
    accounts: input.accounts.map((account) => ({
      id: account.id,
      provider: input.name,
      label: account.label,
      source: 'saved',
      active: account.active,
      hasApiKey: account.hasApiKey,
    })),
    activeAccountId: input.accounts.find((account) => account.active)?.id ?? input.accounts[0]?.id,
  };
}

// Scripted sample catalog, never a declaration of live model availability.
// The primary Astra 6.3 label, Medium initial choice, and Fast control are
// illustrative (user-requested, observed UI). The effort ladder reuses the
// existing Astra sample and the 'fast' id/label are the app's real tier schema;
// do not infer a live tier or claim a speed/credit rate for this sample.
const PREVIEW_PROVIDERS = [
  previewProvider({
    name: 'codex',
    label: 'Codex CLI',
    authMode: 'auth_only',
    models: [
      previewModel(
        'codex',
        'gpt-6.3-astra',
        'GPT-6.3 Astra',
        ['low', 'medium', 'high', 'xhigh', 'max'],
        [
          {
            id: 'fast',
            label: 'Fast',
            description: 'Example Fast setting; no provider calls in this preview.',
          },
        ],
      ),
      previewModel('codex', 'gpt-6.2-sol', 'GPT-6.2 Sol', ['low', 'medium', 'high']),
      previewModel('codex', 'gpt-6.2-astra', 'GPT-6.2 Astra', [
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]),
    ],
    accounts: [
      { id: 'codex-personal', label: 'Personal', active: true, hasApiKey: false },
      { id: 'codex-work', label: 'Work', active: false, hasApiKey: false },
    ],
  }),
  previewProvider({
    name: 'claude',
    label: 'Claude Code',
    authMode: 'auth_only',
    models: [
      previewModel('claude', 'claude-fable-5-2', 'Claude Fable 5.2', [
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]),
      previewModel('claude', 'claude-opus-5-5', 'Claude Opus 5.5', [
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]),
      previewModel('claude', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', [
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]),
      previewModel('claude', 'claude-haiku-5-5', 'Claude Haiku 5.5', [
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]),
    ],
    accounts: [{ id: 'claude-personal', label: 'Personal', active: true, hasApiKey: false }],
  }),
  previewProvider({
    name: 'openai',
    label: 'OpenAI',
    authMode: 'api_key',
    models: [
      previewModel('openai', 'gpt-6.2-sol', 'GPT-6.2 Sol', ['low', 'medium', 'high']),
      previewModel('openai', 'gpt-6.2-astra', 'GPT-6.2 Astra', [
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]),
      previewModel('openai', 'gpt-6.1-terra', 'GPT-6.1 Terra', ['low', 'medium', 'high']),
    ],
    accounts: [{ id: 'openai-personal', label: 'Personal', active: true, hasApiKey: true }],
  }),
  previewProvider({
    name: 'deepseek',
    label: 'DeepSeek',
    authMode: 'api_key',
    models: [
      previewModel('deepseek', 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', [
        'low',
        'high',
        'max',
      ]),
    ],
    accounts: [{ id: 'deepseek-personal', label: 'Personal', active: true, hasApiKey: true }],
  }),
];

// Labels and effort claims come exclusively from the fictional sample catalog.
function sampleModelLabel(key: string, effort?: string): string | null {
  for (const provider of PREVIEW_PROVIDERS) {
    const model = provider.allAvailableModels.find((item) => `${provider.name}:${item.id}` === key);
    if (!model) continue;
    const reasoning =
      effort && model.reasoningLevels.includes(effort) ? ` (${effort} reasoning)` : '';
    return `${model.name} via ${provider.label}${reasoning}`;
  }
  return null;
}

function selectSampleModelReview(): PreviewModelReview {
  // A stray call outside the immutable public build must not read desktop preferences.
  const saved = isPreviewPreferenceMode() ? loadComposerSessionState(META.models.sessionId) : {};
  const primary = saved.model ?? PREVIEW_PRIMARY_MODEL;
  const primaryLabel = sampleModelLabel(primary, saved.reasoningLevel ?? PREVIEW_PRIMARY_REASONING);
  if (!primaryLabel) {
    return {
      primaryLabel: null,
      fallbackLabel: null,
      error: 'Choose a supported sample model and replay.',
    };
  }
  const chain = getPreviewFallbackChain(META.models.sessionId);
  if (chain.triggers?.rateLimit !== true) {
    return {
      primaryLabel,
      fallbackLabel: null,
      error:
        'Rate-limit fallback is off for this sample. Enable it and replay to demonstrate a fallback.',
    };
  }
  for (const step of chain.steps) {
    const key = `${step.provider}:${step.model}`;
    if (key === primary) continue;
    const fallbackLabel = sampleModelLabel(key, step.reasoningLevel);
    if (fallbackLabel) return { primaryLabel, fallbackLabel, error: null };
  }
  return {
    primaryLabel,
    fallbackLabel: null,
    error: 'No different sample model is in this fallback order. Add one and replay.',
  };
}

function modelReviewPrelude(review: PreviewModelReview | null): StoredEntry[] {
  const entries: StoredEntry[] = [];
  if (review?.primaryLabel) {
    entries.push(
      kory(
        'thought',
        `Simulated rate limit for ${review.primaryLabel}. Checking this chat's fallback order.`,
      ),
    );
  }
  if (review?.fallbackLabel) {
    entries.push(
      kory('system', 'The next eligible sample model will continue this scripted review.'),
    );
  } else {
    entries.push(
      kory('error', review?.error ?? 'No scripted model review was selected. Replay the sample.'),
    );
  }
  return entries;
}

function modelReviewContinuation(label: string): StoredEntry {
  return kory('thought', `Continuing the sample review with ${label}.`);
}

function modelReviewCompletion(label: string): StoredEntry {
  return kory('system', `Sample review completed with ${label}.`);
}

function mkSession(
  id: string,
  title: string,
  messageCount: number,
  interactionMode: 'act' | 'plan' = 'act',
): Session & { interactionMode: 'act' | 'plan' } {
  const timestamp = Date.now();
  return {
    id,
    title,
    workingDirectory: PROJECT,
    messageCount,
    totalTokensIn: 0,
    totalTokensOut: 0,
    totalCost: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    interactionMode,
  };
}

function clearTimers(): void {
  for (const timer of timers) window.clearTimeout(timer);
  timers = [];
}

type PreviewRun = Readonly<{ id: number; scenario: PreviewScenarioId }>;

function currentRun(scenario: PreviewScenarioId): PreviewRun {
  return { id: runId, scenario };
}

function beginRun(
  scenario: PreviewScenarioId,
  review: PreviewModelReview | null = null,
): PreviewRun {
  clearTimers();
  activeModelReview = review;
  return { id: ++runId, scenario };
}

function ownsRun(run: PreviewRun): boolean {
  return (
    run.id === runId &&
    publicPreview.scenario === run.scenario &&
    sessionStore.activeSessionId === META[run.scenario].sessionId
  );
}

function at(run: PreviewRun, ms: number, fn: () => void): void {
  if (!ownsRun(run)) return;
  const timer = window.setTimeout(() => {
    if (!ownsRun(run)) return;
    fn();
  }, ms);
  timers.push(timer);
}

function plainGuide(): PreviewGuide | null {
  const guide = publicPreview.guide;
  if (!guide) return null;
  if (guide.kind === 'choice') {
    return { kind: 'choice', prompt: guide.prompt, options: [...guide.options] };
  }
  if (guide.kind === 'approval') return { kind: 'approval', prompt: guide.prompt };
  return { kind: 'declined' };
}

function emitState(): void {
  if (typeof window === 'undefined' || window.parent === window) return;
  const payload = {
    source: 'koryphaios-preview',
    type: 'state',
    scenario: publicPreview.scenario,
    status: publicPreview.status,
    started: publicPreview.started,
    guide: plainGuide(),
    canSkip: publicPreview.canSkip,
    canReplay: publicPreview.canReplay,
  };
  try {
    window.parent.postMessage(payload, window.location.origin);
  } catch {
    // A state snapshot must never break the preview. The next transition
    // posts a fresh, clone-safe snapshot.
  }
}

function setStatus(status: PreviewStatus): void {
  scenarioStatus[publicPreview.scenario] = status;
  publicPreview.status = status;
  // A plan's choice or approval must not be bypassed by a 'skip' command.
  publicPreview.canSkip =
    publicPreview.scenario !== 'plan' && (status === 'running' || status === 'waiting');
  publicPreview.canReplay = status === 'complete' || status === 'stopped' || status === 'error';
  emitState();
}

function currentSessionId(): string {
  return META[publicPreview.scenario].sessionId;
}

function appendEntry(scenario: PreviewScenarioId, entry: StoredEntry): void {
  logs[scenario].push(entry);
  const sessionId = META[scenario].sessionId;
  if (sessionId === sessionStore.activeSessionId) {
    feedStore.addFeedEntryForSession(sessionId, { ...entry, timestamp: Date.now() });
  }
}

function pushLiveContent(scenario: PreviewScenarioId, chunk: string): void {
  const sessionId = META[scenario].sessionId;
  if (sessionId === sessionStore.activeSessionId) {
    feedStore.accumulateFeedEntry(sessionId, kory('content', chunk));
  }
}

function tokenize(text: string): string[] {
  return text.match(/\S+\s*/g) ?? [text];
}

/** Stream a response word by word. Logs one final content entry so switching
 *  back to the thread restores the exact full answer. */
function streamContent(
  run: PreviewRun,
  fullText: string,
  onDone: () => void,
  options: { delayMs?: number } = {},
): void {
  if (!ownsRun(run)) return;
  const scenario = run.scenario;
  const placeholder = kory('content', '');
  logs[scenario].push(placeholder);
  const sessionId = META[scenario].sessionId;
  const tokens = tokenize(fullText);
  const delayMs = options.delayMs ?? 90;
  let index = 0;
  const step = () => {
    if (!ownsRun(run)) return;
    if (index >= tokens.length) {
      placeholder.text = fullText;
      onDone();
      return;
    }
    const chunk = tokens[index++];
    placeholder.text += chunk;
    if (sessionId === sessionStore.activeSessionId) {
      feedStore.accumulateFeedEntry(sessionId, kory('content', chunk));
    }
    at(run, delayMs, step);
  };
  step();
}

async function markChecklistItem(
  run: PreviewRun,
  listId: string,
  itemId: string,
  status: 'done' | 'pending' = 'done',
): Promise<boolean> {
  if (!ownsRun(run)) return false;
  if (setPreviewChecklistItemStatus(listId, itemId, status))
    await checklistStore.refresh(META[run.scenario].sessionId);
  return ownsRun(run);
}

function seedChartChecklists(): void {
  seedPreviewChecklists(CHART_CHECKLISTS);
}

function seedPlanChecklistsOnce(): void {
  addPreviewChecklists(PLAN_CHECKLISTS);
}

async function restoreScenarioFeed(run: PreviewRun): Promise<boolean> {
  const scenario = run.scenario;
  const sessionId = META[scenario].sessionId;
  await tick();
  if (!ownsRun(run)) return false;
  // The session sync effect loads an empty history asynchronously. Wait for
  // that handoff, then restore this scenario's own feed rows.
  await new Promise((resolve) => window.setTimeout(resolve, 140));
  if (!ownsRun(run)) return false;
  feedStore.clearFeed(sessionId);
  for (const entry of logs[scenario]) {
    feedStore.addFeedEntryForSession(sessionId, { ...entry });
  }
  await checklistStore.refresh(sessionId);
  return ownsRun(run);
}

function announcePreviewReady(): void {
  if (bridgeReady) return;
  bridgeReady = true;
  if (window.parent !== window) {
    window.parent.postMessage(
      { source: 'koryphaios-preview', type: 'ready' },
      window.location.origin,
    );
  }
  void fallbackChainStore.loadRoleChains();
}

function setPrompt(prompt: string): void {
  publicPreview.prompt = prompt;
  publicPreview.promptRevision = publicPreview.promptRevision + 1;
}

/** Seed the whole preview. Called from the root layout once. */
export function seedPublicPreview(): void {
  if (seeded) return;
  seeded = true;
  buildInitialLogs();
  logs = cloneLogs();

  authStore.setUser({ id: 'preview', email: 'demo@koryphaios.com', name: 'Demo' } as never);
  providersStore.setProviderStatusList(PREVIEW_PROVIDERS as never);
  projectStore.reconcile(createPublicPreviewWorkspaceSnapshot());

  const sessions = [
    mkSession('pv-chart', 'Weekly signups', 2),
    mkSession('pv-plan', 'Plan a change', 1, 'plan'),
    mkSession('pv-models', 'Switch models', 1),
  ];
  resetPreviewDemoState();
  seedChartChecklists();
  registerDemoSessions(sessions as never);
  sessionStore.seedDemoSessions(sessions as never, 'pv-chart');

  setPreviewActiveSessionId('pv-chart');
  publicPreview.scenario = 'chart';
  publicPreview.status = 'ready';
  publicPreview.started = false;
  publicPreview.guide = null;
  publicPreview.canSkip = false;
  publicPreview.canReplay = false;
  setPrompt(META.chart.prompt);
  publicPreview.ready = true;

  const run = beginRun('chart');
  void restoreScenarioFeed(run).then((current) => {
    if (!current || !ownsRun(run)) return;
    emitState();
    announcePreviewReady();
  });
  startPreviewBridge();
}

export async function selectPreviewScenario(scenario: PreviewScenarioId): Promise<void> {
  if (!isScenarioId(scenario)) return;
  const previous = publicPreview.scenario;
  if (previous === scenario && sessionStore.activeSessionId === META[scenario].sessionId) return;
  const run = beginRun(scenario);
  if (scenarioStatus[previous] === 'running' || scenarioStatus[previous] === 'waiting') {
    // A cancelled scripted run cannot leave claims of work whose artifacts
    // were never committed. Reset only this run, not another example.
    resetScenarioArtifacts(previous);
    // Invalidate pending GETs for the departing owner immediately, rather
    // than relying on a later visit to replace that chat's cached checklists.
    void checklistStore.refresh(META[previous].sessionId);
    appendEntry(
      previous,
      kory('system', 'Stopped when you switched examples. Use Replay to start this sample again.'),
    );
    scenarioStatus[previous] = 'stopped';
  }
  publicPreview.scenario = scenario;
  const status = scenarioStatus[scenario];
  publicPreview.started = status !== 'ready';
  publicPreview.guide = null;
  const sessionId = META[scenario].sessionId;
  sessionStore.activeSessionId = sessionId;
  setPreviewActiveSessionId(sessionId);
  setPrompt(status === 'ready' ? META[scenario].prompt : '');
  setStatus(status);
  if (!(await restoreScenarioFeed(run)) || !ownsRun(run)) return;
  emitState();
  announcePreviewReady();
}

/** Route sidebar selection through the same exact three fictional sessions.
 * Unknown IDs must not clear or redirect the current sample. */
export async function selectPreviewSession(sessionId: string): Promise<void> {
  const scenario = SCENARIO_LIST.find((item) => META[item.id].sessionId === sessionId)?.id;
  if (
    !scenario ||
    (publicPreview.scenario === scenario && sessionStore.activeSessionId === sessionId)
  )
    return;
  await selectPreviewScenario(scenario);
}

function initialFeedForScenario(scenario: PreviewScenarioId): void {
  logs[scenario] = initialLogs[scenario].map((entry) => ({ ...entry }));
  scenarioStatus[scenario] = 'ready';
  const sessionId = META[scenario].sessionId;
  if (sessionStore.activeSessionId === sessionId) {
    feedStore.clearFeed(sessionId);
    for (const entry of logs[scenario]) {
      feedStore.addFeedEntryForSession(sessionId, { ...entry });
    }
  }
  wsStore.setDemoSessionChanges(sessionId, []);
}

function resetScenarioArtifacts(scenario: PreviewScenarioId): void {
  resetPreviewScenario(META[scenario].sessionId, scenario === 'chart' ? CHART_CHECKLISTS : []);
  initialFeedForScenario(scenario);
}

export async function resetPreview(): Promise<void> {
  const scenario = publicPreview.scenario;
  if (!ownsRun(currentRun(scenario))) return;
  const run = beginRun(scenario);
  resetScenarioArtifacts(scenario);
  publicPreview.started = false;
  publicPreview.guide = null;
  setPrompt(META[scenario].prompt);
  setStatus('ready');
  await checklistStore.refresh(META[scenario].sessionId);
  if (ownsRun(run)) {
    emitState();
    announcePreviewReady();
  }
}

export async function previewStop(): Promise<void> {
  if (publicPreview.status !== 'running' && publicPreview.status !== 'waiting') return;
  const scenario = publicPreview.scenario;
  if (!ownsRun(currentRun(scenario))) return;
  const run = beginRun(scenario);
  resetScenarioArtifacts(scenario);
  publicPreview.started = true;
  publicPreview.guide = null;
  setPrompt('');
  appendEntry(scenario, kory('system', 'Stopped. Use Replay to run this sample again.'));
  setStatus('stopped');
  await checklistStore.refresh(META[scenario].sessionId);
  if (ownsRun(run)) {
    emitState();
    announcePreviewReady();
  }
}

export function previewSend(): void {
  if (publicPreview.status === 'running' || publicPreview.status === 'waiting') return;
  if (publicPreview.status !== 'ready') {
    void replayPreview();
    return;
  }
  const scenario = publicPreview.scenario;
  if (!ownsRun(currentRun(scenario))) return;
  const run = beginRun(scenario, scenario === 'models' ? selectSampleModelReview() : null);
  initialFeedForScenario(scenario);
  publicPreview.started = true;
  publicPreview.guide = null;
  setPrompt('');
  startScenarioRun(run);
}

export async function replayPreview(): Promise<void> {
  if (publicPreview.status === 'running' || publicPreview.status === 'waiting') return;
  const scenario = publicPreview.scenario;
  if (!ownsRun(currentRun(scenario))) return;
  const run = beginRun(scenario, scenario === 'models' ? selectSampleModelReview() : null);
  // Restore only this example's scripted feed/checklists/artifacts. The
  // visitor's fallback choices and other chats remain intact.
  resetScenarioArtifacts(scenario);
  publicPreview.started = true;
  publicPreview.guide = null;
  setPrompt('');
  setStatus('running');
  await checklistStore.refresh(META[scenario].sessionId);
  if (!ownsRun(run)) return;
  startScenarioRun(run);
}

export function skipPreview(): void {
  if (!publicPreview.canSkip || publicPreview.scenario === 'plan') return;
  if (publicPreview.status !== 'running' && publicPreview.status !== 'waiting') return;
  if (!ownsRun(currentRun(publicPreview.scenario))) return;
  // Skip retains the exact route frozen at Send/Replay, not edited controls.
  const run = beginRun(publicPreview.scenario, activeModelReview);
  finishImmediately(run);
}

function finishImmediately(run: PreviewRun): void {
  if (!ownsRun(run)) return;
  const scenario = run.scenario;
  if (scenario === 'chart') {
    if (!logs.chart.some((entry) => entry.text === CHART_RESPONSE)) {
      // Rebuild the finished feed so skipping at any point, including mid-stream,
      // gives the same result as a full run: project note, file edits, chart,
      // the response and the test output.
      const entries: StoredEntry[] = [
        ...initialLogs.chart.map((entry) => ({ ...entry })),
        user(META.chart.prompt),
        tool(
          'read_note',
          'Read the Northstar project note: Show weekly signups in the visitor’s local time.',
        ),
        tool(
          'edit_file',
          'Updated src/routes/dashboard/WeeklySignups.svelte (+42 -0)\n- groups signups by local date\n- shows “No signups this week” when the week is empty',
        ),
        tool(
          'write_file',
          'Added tests/weekly-signups.test.ts (+24)\n- an empty week shows the empty state\n- a signup near midnight stays on its local day',
        ),
        kory('content', CHART_RESPONSE),
        tool(
          'bun test tests/weekly-signups.test.ts',
          'PASS tests/weekly-signups.test.ts\n  an empty week shows the empty state\n  a signup near midnight stays on its local day\n\n2 pass, 0 fail (scripted preview)',
          'Tests',
        ),
      ];
      logs.chart = entries;
      if (sessionStore.activeSessionId === META.chart.sessionId) {
        feedStore.clearFeed(META.chart.sessionId);
        for (const entry of entries) {
          feedStore.addFeedEntryForSession(META.chart.sessionId, { ...entry });
        }
      }
    }
    void completeChart(run);
  } else if (scenario === 'models') {
    const review = activeModelReview;
    // As with the chart, replace any partial streamed sample on Skip. Preserve
    // the frozen route and render exactly one complete response, or the refusal.
    const entries = [
      ...initialLogs.models.map((entry) => ({ ...entry })),
      user(META.models.prompt),
      ...modelReviewPrelude(review),
    ];
    if (review?.fallbackLabel) {
      entries.push(
        modelReviewContinuation(review.fallbackLabel),
        kory('content', MODELS_RESPONSE),
        modelReviewCompletion(review.fallbackLabel),
      );
    }
    logs.models = entries;
    if (sessionStore.activeSessionId === META.models.sessionId) {
      feedStore.clearFeed(META.models.sessionId);
      for (const entry of entries)
        feedStore.addFeedEntryForSession(META.models.sessionId, { ...entry });
    }
    setStatus(review?.fallbackLabel ? 'complete' : 'error');
  }
}

async function markChecklistItems(
  run: PreviewRun,
  pairs: Array<[listId: string, itemId: string]>,
): Promise<boolean> {
  // Sequential, and every continuation must belong to the same sample run.
  for (const [listId, itemId] of pairs) {
    if (!(await markChecklistItem(run, listId, itemId))) return false;
  }
  return ownsRun(run);
}

async function completeChart(run: PreviewRun): Promise<void> {
  if (
    !(await markChecklistItems(run, [
      ['pv-chart-build', 'pv-chart-build-item-1'],
      ['pv-chart-build', 'pv-chart-build-item-2'],
      ['pv-chart-build', 'pv-chart-build-item-3'],
      ['pv-chart-check', 'pv-chart-check-item-1'],
      ['pv-chart-check', 'pv-chart-check-item-2'],
    ])) ||
    !ownsRun(run)
  )
    return;
  wsStore.setDemoSessionChanges(META.chart.sessionId, applyPreviewChartArtifacts());
  setStatus('complete');
}

function startScenarioRun(run: PreviewRun): void {
  if (!ownsRun(run)) return;
  announcePreviewReady();
  const scenario = run.scenario;
  setStatus('running');
  if (scenario === 'chart') {
    appendEntry('chart', user(META.chart.prompt));
    at(run, 800, () => {
      appendEntry(
        'chart',
        tool(
          'read_note',
          'Read the Northstar project note: Show weekly signups in the visitor’s local time.',
        ),
      );
      void markChecklistItem(run, 'pv-chart-build', 'pv-chart-build-item-1');
    });
    at(run, 1700, () => {
      appendEntry(
        'chart',
        tool(
          'edit_file',
          'Updated src/routes/dashboard/WeeklySignups.svelte (+42 -0)\n- groups signups by local date\n- shows “No signups this week” when the week is empty',
        ),
      );
      void markChecklistItem(run, 'pv-chart-build', 'pv-chart-build-item-2');
    });
    at(run, 2600, () => {
      appendEntry(
        'chart',
        tool(
          'write_file',
          'Added tests/weekly-signups.test.ts (+24)\n- an empty week shows the empty state\n- a signup near midnight stays on its local day',
        ),
      );
      void markChecklistItem(run, 'pv-chart-build', 'pv-chart-build-item-3');
    });
    at(run, 3500, () => {
      streamContent(run, CHART_RESPONSE, () => {
        appendEntry(
          'chart',
          tool(
            'bun test tests/weekly-signups.test.ts',
            'PASS tests/weekly-signups.test.ts\n  an empty week shows the empty state\n  a signup near midnight stays on its local day\n\n2 pass, 0 fail (scripted preview)',
            'Tests',
          ),
        );
        at(run, 500, () => void completeChart(run));
      });
    });
    return;
  }

  if (scenario === 'plan') {
    appendEntry('plan', user(META.plan.prompt));
    at(run, 900, () => {
      appendEntry(
        'plan',
        kory('content', 'I’ll plan the CSV export for the Dashboard view. One question first.'),
      );
    });
    at(run, 1600, () => {
      publicPreview.guide = {
        kind: 'choice',
        prompt: 'Which rows should the export include?',
        options: ['Visible rows', 'All rows'],
      };
      setStatus('waiting');
    });
    return;
  }

  appendEntry('models', user(META.models.prompt));
  const review = activeModelReview;
  at(run, 800, () => {
    for (const entry of modelReviewPrelude(review)) appendEntry('models', entry);
    if (!review?.fallbackLabel) setStatus('error');
  });
  at(run, 1600, () => {
    const label = review?.fallbackLabel;
    if (!label) return;
    appendEntry('models', modelReviewContinuation(label));
    streamContent(run, MODELS_RESPONSE, () => {
      appendEntry('models', modelReviewCompletion(label));
      setStatus('complete');
    });
  });
}

// A Plan decision belongs to its exact fictional run, not the currently selected chat.
let planChoice: { runId: number; value: 'Visible rows' | 'All rows' } | null = null;

export async function choosePreviewOption(value: string): Promise<void> {
  if (publicPreview.scenario !== 'plan' || publicPreview.guide?.kind !== 'choice') return;
  if (value !== 'Visible rows' && value !== 'All rows') return;
  if (!publicPreview.guide.options.includes(value)) return;
  const run = currentRun('plan');
  if (!ownsRun(run)) return;
  planChoice = { runId: run.id, value };
  publicPreview.guide = null;
  setStatus('running');
  appendEntry('plan', user(value));
  appendEntry('plan', kory('thought', `Export scope: ${value}.`));
  seedPlanChecklistsOnce();
  await checklistStore.refresh(META.plan.sessionId);
  if (!ownsRun(run)) return;
  appendEntry(
    'plan',
    kory(
      'content',
      'I’ll keep the current column order and quote fields that contain commas. No files have changed.',
    ),
  );
  publicPreview.guide = { kind: 'approval', prompt: 'Approve the plan to add the CSV export.' };
  setStatus('waiting');
}

export async function approvePreviewPlan(): Promise<void> {
  if (publicPreview.scenario !== 'plan' || publicPreview.guide?.kind !== 'approval') return;
  const run = currentRun('plan');
  if (!ownsRun(run) || planChoice?.runId !== run.id) return;
  const visibleOnly = planChoice.value === 'Visible rows';
  planChoice = null;
  publicPreview.guide = null;
  setStatus('running');
  if (
    !(await markChecklistItems(run, [
      ['pv-plan-prepare', 'pv-plan-prepare-item-1'],
      ['pv-plan-prepare', 'pv-plan-prepare-item-2'],
      ['pv-plan-prepare', 'pv-plan-prepare-item-3'],
      ['pv-plan-verify', 'pv-plan-verify-item-1'],
      ['pv-plan-verify', 'pv-plan-verify-item-2'],
    ])) ||
    !ownsRun(run)
  )
    return;
  wsStore.setDemoSessionChanges(META.plan.sessionId, applyPreviewExportArtifacts(visibleOnly));
  appendEntry(
    'plan',
    tool(
      'edit_file',
      'Added src/lib/exportRows.ts\n+export function escapeCsvField(value: string): string {\n+  return /[",\\n]/.test(value) ? `"${value.replace(/"/g, \'""\')}"` : value;\n+}',
    ),
  );
  appendEntry(
    'plan',
    kory(
      'content',
      'Export helper added. Sample CSV:\n\n```csv\nName,Signups\n"North, Inc.",24\n' +
        (visibleOnly ? '' : 'West,8\n') +
        '```\n\n' +
        (visibleOnly ? 'Scope: visible rows.' : 'Scope: all rows.') +
        ' The current column order is preserved.\n\n',
    ),
  );
  streamContent(run, 'I added the fictional CSV export helper for the selected scope.', () => {
    setStatus('complete');
  });
}

export function declinePreviewPlan(): void {
  if (publicPreview.scenario !== 'plan' || publicPreview.guide?.kind !== 'approval') return;
  const run = currentRun('plan');
  if (!ownsRun(run) || planChoice?.runId !== run.id) return;
  planChoice = null;
  publicPreview.guide = { kind: 'declined' };
  appendEntry('plan', kory('content', 'The plan is saved. No files changed.'));
  setStatus('complete');
}

// ─── Parent bridge ──────────────────────────────────────────────────────────

function isScenarioId(value: unknown): value is PreviewScenarioId {
  return value === 'chart' || value === 'plan' || value === 'models';
}

function onParentMessage(event: MessageEvent): void {
  if (window.parent === window || event.source !== window.parent) return;
  if (event.origin !== window.location.origin) return;
  const data = event.data as Record<string, unknown> | null;
  if (!data || data.source !== 'koryphaios-site' || data.type !== 'command') return;
  const action = data.action;
  if (action === 'select' && isScenarioId(data.scenario)) {
    void selectPreviewScenario(data.scenario);
  } else if (action === 'send') {
    previewSend();
  } else if (action === 'stop') {
    void previewStop();
  } else if (action === 'replay') {
    void replayPreview();
  } else if (action === 'reset') {
    void resetPreview();
  } else if (action === 'skip') {
    skipPreview();
  } else if (action === 'choose' && typeof data.value === 'string') {
    void choosePreviewOption(data.value);
  } else if (action === 'approve') {
    void approvePreviewPlan();
  } else if (action === 'decline') {
    declinePreviewPlan();
  }
  // Unknown actions are ignored (unavailable by default).
}

function escapePreview(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || window.parent === window) return;
  // Close any open menu or dialog first; only a later Escape exits expansion.
  if (
    document.querySelector(
      '[role=dialog], [role=menu], [role=listbox], [aria-haspopup][aria-expanded=true], .model-picker-trigger[aria-expanded=true], .reasoning-picker-trigger[aria-expanded=true]',
    )
  )
    return;
  window.parent.postMessage({ source: 'koryphaios-preview', type: 'exit' }, window.location.origin);
}

export function startPreviewBridge(): void {
  if (bridgeStarted || typeof window === 'undefined') return;
  bridgeStarted = true;
  window.addEventListener('message', onParentMessage);
  window.addEventListener('keydown', escapePreview);
}

export function disposePublicPreview(): void {
  beginRun(publicPreview.scenario);
  if (bridgeStarted && typeof window !== 'undefined') {
    window.removeEventListener('message', onParentMessage);
    window.removeEventListener('keydown', escapePreview);
    bridgeStarted = false;
  }
}
