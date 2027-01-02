/**
 * Providers settings pane state — the feature state that used to live in
 * `SettingsDrawer.svelte`.
 *
 * It is a module singleton (like `providersStore`) for the same reason the
 * state lived on the always-mounted drawer component: a user's half-finished
 * custom-provider form, search query, expanded card, and secret-visibility
 * toggles must survive closing and reopening the drawer. Secrets are still
 * remasked whenever the pane's `visibleSecrets` map is reset on reopen.
 */

import { hasVerifiedProviderAccount } from '$lib/utils/model-config';
import { tick } from 'svelte';
import type { FreebuffAccountSnapshot, ProviderInfo } from '@koryphaios/shared';
import { providersStore } from '$lib/stores/providers.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { settingsShell } from '../settings-shell-state.svelte';
import type { CustomProviderIconSelection } from '../custom-provider-icon';
import {
  contextWindowRangeFor,
  modelSelectorTarget,
  parseCustomHeaders,
  providerCategoryFor,
  providerIconMenuId,
  type ProviderCategory,
  type ProviderSelectorTarget,
} from './provider-pane-utils';
import { formatContextWindowOption } from '$lib/utils/context-window';

export interface ProviderIconContextMenuState {
  id: string;
  providerKey: string;
  providerLabel: string;
  hasCustomIcon: boolean;
  x: number;
  y: number;
  returnFocus: HTMLElement | null;
}

function createProvidersPaneState() {
  let expandedProvider = $state<string | null>(null);
  let providerSearchQuery = $state('');
  let providerCategory = $state<ProviderCategory>('all');
  let providersLoadAttempted = $state(false);
  // The provider catalog arrives over the network, so an empty pane is a
  // loading state rather than a result. Rendering placeholders keeps the
  // drawer from reading as broken for the beat before the data lands.
  let providersLoading = $state(false);

  // ─── Rotate key dialog ────────────────────────────────────────────────
  let showRotateDialog = $state(false);
  let rotateProvider = $state<{ name: string; keyType: 'apiKey' | 'authToken' } | null>(null);
  let newKeyValue = $state('');
  let rotateKeyInput = $state<HTMLInputElement | null>(null);

  // ─── Model selector dialog ────────────────────────────────────────────
  let showModelSelector = $state(false);
  let selectorTarget = $state<ProviderSelectorTarget | null>(null);

  // ─── Saved-account management dialog ─────────────────────────────────
  let showAccountManageDialog = $state(false);
  let managingAccountProvider = $state<string | null>(null);
  let managingAccountId = $state<string | null>(null);
  let managingAccountLabel = $state('');
  let managingAccountSaving = $state(false);

  // ─── Secret visibility toggles ────────────────────────────────────────
  let visibleSecrets = $state<Record<string, boolean>>({});

  // ─── AWS system-credential banner (Bedrock) ───────────────────────────
  let ignoredAwsScans = $state<Record<string, string>>({});

  // ─── Freebuff account-hour snapshots ─────────────────────────────────
  let freebuffAccountRows = $state<
    Array<{ accountId: string; label?: string; snapshot?: FreebuffAccountSnapshot }>
  >([]);

  // ─── Custom provider form ─────────────────────────────────────────────
  let showAddCustom = $state(false);
  let setupRequest = $state<{ kind?: 'openai' | 'anthropic' | 'gemini' } | null>(null);
  let customForm = $state({
    label: '',
    baseUrl: '',
    apiKey: '',
    models: '',
    headers: '',
    adapter: '',
    kind: '' as '' | 'openai' | 'anthropic' | 'gemini',
  });
  let showNewCustomIconEditor = $state(false);
  let showCustomAdvanced = $state(false);
  let newCustomIconSelection = $state.raw<CustomProviderIconSelection | null>(null);
  let customAddError = $state('');
  let customCanSaveUnverified = $state(false);
  let customRequiresManualModels = $state(false);

  // ─── Custom provider icon editor dialog ───────────────────────────────
  let customIconEditorTarget = $state<{ id: string; label: string } | null>(null);
  let customIconDraft = $state.raw<CustomProviderIconSelection | null | undefined>(undefined);
  let customIconSaving = $state(false);
  let customIconDialog = $state<HTMLDivElement | null>(null);
  let customIconPreviouslyFocused = $state<HTMLElement | null>(null);
  let customIconEditorError = $state('');

  // ─── Provider icon context menu ───────────────────────────────────────
  let providerIconContextMenu = $state<ProviderIconContextMenuState | null>(null);

  let pendingDeleteProvider = $state<{ id: string; label: string } | null>(null);

  // Fallback focus target when the icon editor closes without a trigger
  // element still mounted (set by the drawer's container element).
  let drawerEl = $state<HTMLElement | null>(null);

  function secretInputType(id: string): 'text' | 'password' {
    return visibleSecrets[id] ? 'text' : 'password';
  }

  function toggleSecretVisibility(id: string) {
    visibleSecrets = { ...visibleSecrets, [id]: !visibleSecrets[id] };
  }

  function resetSecrets() {
    visibleSecrets = {};
  }

  function ignoreSystemCredentials(name: string): void {
    const scan = providersStore.awsCredentialScans[name];
    if (scan) ignoredAwsScans[name] = scan.description;
  }

  async function connectUsingSystemCredentials(name: string): Promise<void> {
    await handleConnectProvider(name);
  }

  // Freebuff account-hour snapshots shown on the provider card itself — the
  // billing dashboard's cliUsage feed only loads on the billing tab, so the
  // card fetches the dedicated account endpoint when this section opens.
  async function loadFreebuffAccountRows() {
    try {
      const res = await apiFetch(apiUrl('/api/providers/freebuff/account'), {}, 15_000);
      const body = await parseJsonResponse<{ data?: typeof freebuffAccountRows }>(res);
      freebuffAccountRows = Array.isArray(body?.data) ? body.data : [];
    } catch {
      freebuffAccountRows = [];
    }
  }

  async function loadProviderSection() {
    providersLoading = true;
    try {
      if (providersStore.availableProviderTypes.length === 0)
        await providersStore.loadAvailableProviders();
      await providersStore.loadProvidersFromApi();
      await providersStore.loadDetectedClis();
    } finally {
      providersLoading = false;
    }
  }

  async function refreshProviderSection() {
    providersLoading = true;
    try {
      if (providersStore.availableProviderTypes.length === 0)
        await providersStore.loadAvailableProviders();
      await providersStore.loadProvidersFromApi({ forceRefreshModels: true });
      await providersStore.loadDetectedClis();
      await loadFreebuffAccountRows();
    } finally {
      providersLoading = false;
    }
  }

  // ─── Custom provider form ─────────────────────────────────────────────

  // Never retarget a draft. It can contain credentials even while the drawer is closed.
  function prepareCustomProvider(payload: unknown): boolean {
    if (showAddCustom || providersStore.addingCustom || Object.values(customForm).some(Boolean))
      return false;
    if (!payload || typeof payload !== 'object') return false;
    const { label, baseUrl, kind } = payload as Record<string, unknown>;
    if (typeof label !== 'string' || !label.trim() || typeof baseUrl !== 'string') return false;
    if (kind !== undefined && kind !== 'openai' && kind !== 'anthropic' && kind !== 'gemini')
      return false;
    if (!URL.canParse(baseUrl)) return false;
    const url = new URL(baseUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return false;
    resetCustomProviderForm();
    resetSecrets();
    customForm.label = label;
    customForm.baseUrl = baseUrl;
    setupRequest = kind ? { kind } : {};
    showAddCustom = true;
    return true;
  }

  function resetCustomProviderForm() {
    setupRequest = null;
    customForm = {
      label: '',
      baseUrl: '',
      apiKey: '',
      models: '',
      headers: '',
      adapter: '',
      kind: '',
    };
    showNewCustomIconEditor = false;
    newCustomIconSelection = null;
    showCustomAdvanced = false;
    customAddError = '';
    customCanSaveUnverified = false;
    customRequiresManualModels = false;
  }

  function selectCustomProtocol(value: string) {
    if (setupRequest || providersStore.addingCustom) return;
    customForm.kind = value === 'openai' || value === 'anthropic' || value === 'gemini' ? value : '';
    customForm.adapter = value === 'ollama' || value === 'cohere' ? value : '';
    customAddError = '';
    customCanSaveUnverified = false;
    customRequiresManualModels = false;
  }

  async function addCustomProvider(allowUnverified = false) {
    customAddError = '';
    customCanSaveUnverified = false;
    customRequiresManualModels = false;
    const result = await providersStore.addCustomProvider({
      ...customForm,
      headers: parseCustomHeaders(customForm.headers),
      kind: setupRequest ? setupRequest.kind : customForm.kind || undefined,
      allowUnverified: !setupRequest && allowUnverified,
    });
    if (result.normalizedBaseUrl) customForm.baseUrl = result.normalizedBaseUrl;
    if (result.ok) {
      if (result.id && newCustomIconSelection?.blob) {
        await providersStore.saveCustomProviderIcon(result.id, newCustomIconSelection);
      }
      resetCustomProviderForm();
      showAddCustom = false;
      return;
    }
    customAddError = result.error ?? 'Koryphaios could not add this provider.';
    customCanSaveUnverified = !setupRequest && result.canSaveUnverified === true;
    customRequiresManualModels = !setupRequest && result.requiresManualModels === true;
  }

  // ─── Custom provider icon editor dialog ───────────────────────────────

  function openCustomIconEditor(id: string, label: string) {
    customIconPreviouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    customIconEditorTarget = { id, label };
    customIconDraft = undefined;
    customIconEditorError = '';
    void tick().then(() => customIconDialog?.focus());
  }

  function openProviderIconContextMenu(
    event: MouseEvent,
    providerKey: string,
    providerLabel: string,
    returnFocus?: HTMLElement | null,
  ) {
    event.preventDefault();
    event.stopPropagation();
    providerIconContextMenu = {
      id: providerIconMenuId(providerKey),
      providerKey,
      providerLabel,
      hasCustomIcon: Boolean(providersStore.getCustomProviderIcon(providerKey)),
      x: event.clientX,
      y: event.clientY,
      returnFocus: returnFocus ?? (event.currentTarget as HTMLElement | null),
    };
  }

  function openProviderIconContextMenuFromKeyboard(
    event: KeyboardEvent,
    providerKey: string,
    providerLabel: string,
  ) {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget as HTMLElement;
    const rect = trigger.getBoundingClientRect();
    providerIconContextMenu = {
      id: providerIconMenuId(providerKey),
      providerKey,
      providerLabel,
      hasCustomIcon: Boolean(providersStore.getCustomProviderIcon(providerKey)),
      x: rect.left,
      y: rect.bottom + 4,
      returnFocus: trigger,
    };
  }

  function openProviderIconContextMenuAtTrigger(
    trigger: HTMLElement,
    providerKey: string,
    providerLabel: string,
  ) {
    const rect = trigger.getBoundingClientRect();
    providerIconContextMenu = {
      id: providerIconMenuId(providerKey),
      providerKey,
      providerLabel,
      hasCustomIcon: Boolean(providersStore.getCustomProviderIcon(providerKey)),
      x: rect.left,
      y: rect.bottom + 4,
      returnFocus: trigger,
    };
  }

  function closeProviderIconContextMenu() {
    providerIconContextMenu = null;
  }

  function editProviderIconFromContextMenu(providerKey: string, providerLabel: string) {
    openCustomIconEditor(providerKey, providerLabel);
  }

  async function removeProviderIconFromContextMenu(providerKey: string) {
    await providersStore.removeCustomProviderIcon(providerKey);
  }

  function openProviderSettingsFromContextMenu(providerKey: string) {
    settingsShell.selectTab('providers');
    expandedProvider = providerKey;
  }

  function finishCustomIconEditorClose() {
    const focusTarget = customIconPreviouslyFocused;
    customIconEditorTarget = null;
    customIconDraft = undefined;
    customIconEditorError = '';
    customIconPreviouslyFocused = null;
    void tick().then(() => {
      if (focusTarget?.isConnected) focusTarget.focus();
      else drawerEl?.focus();
    });
  }

  function closeCustomIconEditor() {
    if (customIconSaving) return;
    finishCustomIconEditorClose();
  }

  function customIconDialogFocusableElements(): HTMLElement[] {
    if (!customIconDialog) return [];
    return [
      ...customIconDialog.querySelectorAll<HTMLElement>(
        'button, [href], input, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ].filter(
      (element) =>
        element.tabIndex >= 0 &&
        !element.matches(':disabled') &&
        !element.hasAttribute('hidden') &&
        element.getAttribute('aria-hidden') !== 'true',
    );
  }

  function handleCustomIconDialogKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeCustomIconEditor();
      return;
    }
    if (event.key !== 'Tab') return;

    const focusable = customIconDialogFocusableElements();
    if (focusable.length === 0) {
      event.preventDefault();
      customIconDialog?.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable.at(-1)!;
    if (
      event.shiftKey &&
      (document.activeElement === first || document.activeElement === customIconDialog)
    ) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  async function persistCustomIconDraft() {
    if (!customIconEditorTarget || customIconDraft === undefined) return;
    customIconSaving = true;
    try {
      const ok =
        customIconDraft === null
          ? await providersStore.removeCustomProviderIcon(customIconEditorTarget.id)
          : await providersStore.saveCustomProviderIcon(customIconEditorTarget.id, customIconDraft);
      if (ok) {
        finishCustomIconEditorClose();
      }
    } finally {
      customIconSaving = false;
    }
  }

  // ─── Delete custom provider ───────────────────────────────────────────

  async function deleteCustomProvider(id: string) {
    const provider = providersStore.providerList.find((p) => p.key === id);
    pendingDeleteProvider = { id, label: provider?.label ?? id };
  }

  async function confirmDeleteCustomProvider() {
    if (!pendingDeleteProvider) return;
    const ok = await providersStore.deleteCustomProvider(pendingDeleteProvider.id);
    if (ok) expandedProvider = null;
    pendingDeleteProvider = null;
  }

  // ─── Connect / auth flows ─────────────────────────────────────────────

  async function handleConnectProvider(name: string) {
    const result = await providersStore.connectProvider(name);
    if (result.ok) {
      expandedProvider = null;
      if (result.openModelSelector && result.status) {
        setTimeout(() => {
          selectorTarget = result.status ?? null;
          showModelSelector = true;
        }, 100);
      }
    }
  }

  async function handleStartBrowserAuth(name: string, options: { saveAccount?: boolean } = {}) {
    const result = await providersStore.startBrowserAuthFlow(name, options);
    if (result.kind === 'connected') {
      expandedProvider = name;
      if (result.openModelSelector && result.status) {
        selectorTarget = result.status;
        showModelSelector = true;
      }
      return;
    }
    if (result.kind === 'started') {
      expandedProvider = name;
    }
  }

  async function handleFinishBrowserAuth(name: string) {
    await providersStore.finishBrowserAuthFlow(name);
  }

  async function saveSelectedModels(selected: string[], hideSelector: boolean) {
    if (!selectorTarget) return;
    const ok = await providersStore.saveSelectedModels(selectorTarget.name, selected, hideSelector);
    if (ok) {
      showModelSelector = false;
      selectorTarget = null;
    }
  }

  function openModelSelector(status: ProviderInfo) {
    selectorTarget = modelSelectorTarget(status);
    showModelSelector = true;
    if ((selectorTarget.allAvailableModels?.length ?? 0) === 0) {
      void providersStore.refreshProvider(status.name, { silent: true }).then((result) => {
        const latest = result.status;
        if (!latest || !showModelSelector || selectorTarget?.name !== status.name) return;
        selectorTarget = modelSelectorTarget(latest);
      });
    }
  }

  async function handleContextWindowChange(name: string, value: string) {
    const trimmed = value.trim();
    if (!trimmed || trimmed === '0') {
      await providersStore.saveContextWindow(name, 0);
      return;
    }
    const tokens = Number(trimmed);
    if (!Number.isSafeInteger(tokens) || tokens <= 0) {
      toastStore.error('Enter a whole number of tokens.');
      return;
    }
    const range = contextWindowRangeFor(providersStore.getProviderStatus(name));
    if (range && (tokens < range.min || tokens > range.max)) {
      toastStore.error(
        `Context window must be between ${formatContextWindowOption(range.min)} and ${formatContextWindowOption(range.max)} tokens.`,
      );
      return;
    }
    await providersStore.saveContextWindow(name, tokens);
  }

  async function toggleCliAccount(provider: string, accountId: string, enabled: boolean) {
    const current = providersStore.fallbackOrders[provider] ?? [];
    const next = enabled
      ? [...current.filter((id) => id !== accountId), accountId]
      : current.filter((id) => id !== accountId);
    await providersStore.saveFallbackOrder(provider, next);
  }

  // ─── Saved-account management dialog ─────────────────────────────────

  function openAccountManager(provider: string, account: { id: string; label: string }) {
    managingAccountProvider = provider;
    managingAccountId = account.id;
    managingAccountLabel = account.label;
    showAccountManageDialog = true;
  }

  async function saveAccountProfileLabelFromDialog() {
    if (!managingAccountProvider || !managingAccountId) return;
    managingAccountSaving = true;
    try {
      const ok = await providersStore.saveAccountProfileLabel(
        managingAccountProvider,
        managingAccountId,
        managingAccountLabel,
      );
      if (ok) managingAccountLabel = managingAccountLabel.trim();
    } finally {
      managingAccountSaving = false;
    }
  }

  function manageAccountModels() {
    if (!managingAccountProvider) return;
    const status = providersStore.getProviderStatus(managingAccountProvider);
    if (!status) {
      toastStore.error('Provider is not connected');
      return;
    }
    showAccountManageDialog = false;
    openModelSelector(status);
  }

  // ─── Rotate key dialog ────────────────────────────────────────────────

  function requestRotateKey(name: string, keyType: 'apiKey' | 'authToken') {
    rotateProvider = { name, keyType };
    showRotateDialog = true;
  }

  function cancelRotateKey() {
    showRotateDialog = false;
    newKeyValue = '';
  }

  function confirmRotateKey() {
    if (!rotateProvider) return;
    providersStore.rotateProviderKey(rotateProvider.name, newKeyValue, rotateProvider.keyType);
    showRotateDialog = false;
    newKeyValue = '';
  }

  return {
    get expandedProvider() {
      return expandedProvider;
    },
    set expandedProvider(value: string | null) {
      expandedProvider = value;
    },
    get providerSearchQuery() {
      return providerSearchQuery;
    },
    set providerSearchQuery(value: string) {
      providerSearchQuery = value;
    },
    get providerCategory() {
      return providerCategory;
    },
    set providerCategory(value: ProviderCategory) {
      providerCategory = value;
    },
    get providersLoadAttempted() {
      return providersLoadAttempted;
    },
    set providersLoadAttempted(value: boolean) {
      providersLoadAttempted = value;
    },
    get providersLoading() {
      return providersLoading;
    },
    get showRotateDialog() {
      return showRotateDialog;
    },
    set showRotateDialog(value: boolean) {
      showRotateDialog = value;
    },
    get rotateProvider() {
      return rotateProvider;
    },
    get newKeyValue() {
      return newKeyValue;
    },
    set newKeyValue(value: string) {
      newKeyValue = value;
    },
    get rotateKeyInput() {
      return rotateKeyInput;
    },
    set rotateKeyInput(value: HTMLInputElement | null) {
      rotateKeyInput = value;
    },
    get showModelSelector() {
      return showModelSelector;
    },
    set showModelSelector(value: boolean) {
      showModelSelector = value;
    },
    get selectorTarget() {
      return selectorTarget;
    },
    set selectorTarget(value: ProviderSelectorTarget | null) {
      selectorTarget = value;
    },
    get showAccountManageDialog() {
      return showAccountManageDialog;
    },
    set showAccountManageDialog(value: boolean) {
      showAccountManageDialog = value;
    },
    get managingAccountProvider() {
      return managingAccountProvider;
    },
    set managingAccountProvider(value: string | null) {
      managingAccountProvider = value;
    },
    get managingAccountId() {
      return managingAccountId;
    },
    set managingAccountId(value: string | null) {
      managingAccountId = value;
    },
    get managingAccountLabel() {
      return managingAccountLabel;
    },
    set managingAccountLabel(value: string) {
      managingAccountLabel = value;
    },
    get managingAccountSaving() {
      return managingAccountSaving;
    },
    get visibleSecrets() {
      return visibleSecrets;
    },
    get ignoredAwsScans() {
      return ignoredAwsScans;
    },
    get freebuffAccountRows() {
      return freebuffAccountRows;
    },
    get showAddCustom() {
      return showAddCustom;
    },
    set showAddCustom(value: boolean) {
      showAddCustom = value;
    },
    get customForm() {
      return customForm;
    },
    set customForm(value: typeof customForm) {
      customForm = value;
    },
    get showNewCustomIconEditor() {
      return showNewCustomIconEditor;
    },
    set showNewCustomIconEditor(value: boolean) {
      showNewCustomIconEditor = value;
    },
    get showCustomAdvanced() {
      return showCustomAdvanced;
    },
    set showCustomAdvanced(value: boolean) {
      showCustomAdvanced = value;
    },
    get newCustomIconSelection() {
      return newCustomIconSelection;
    },
    set newCustomIconSelection(value: CustomProviderIconSelection | null) {
      newCustomIconSelection = value;
    },
    get customAddError() {
      return customAddError;
    },
    set customAddError(value: string) {
      customAddError = value;
    },
    get customCanSaveUnverified() {
      return customCanSaveUnverified;
    },
    get customRequiresManualModels() {
      return customRequiresManualModels;
    },
    get customIconEditorTarget() {
      return customIconEditorTarget;
    },
    get customIconDraft() {
      return customIconDraft;
    },
    set customIconDraft(value: CustomProviderIconSelection | null | undefined) {
      customIconDraft = value;
    },
    get customIconSaving() {
      return customIconSaving;
    },
    get customIconDialog() {
      return customIconDialog;
    },
    set customIconDialog(value: HTMLDivElement | null) {
      customIconDialog = value;
    },
    get customIconEditorError() {
      return customIconEditorError;
    },
    set customIconEditorError(value: string) {
      customIconEditorError = value;
    },
    get providerIconContextMenu() {
      return providerIconContextMenu;
    },
    set providerIconContextMenu(value: ProviderIconContextMenuState | null) {
      providerIconContextMenu = value;
    },
    get pendingDeleteProvider() {
      return pendingDeleteProvider;
    },
    set pendingDeleteProvider(value: { id: string; label: string } | null) {
      pendingDeleteProvider = value;
    },
    get drawerEl() {
      return drawerEl;
    },
    set drawerEl(value: HTMLElement | null) {
      drawerEl = value;
    },
    // Detection is useful setup detail, but it duplicates the provider cards
    // if shown in the default catalog. Keep it with the CLI subscription
    // filter, the one place where the distinction between installed and
    // connected is actionable.
    get installedClis() {
      return providersStore.detectedClis.filter((c) => c.installed);
    },
    installedCliFor(providerKey: string) {
      return providersStore.detectedClis.find(
        (cli) => cli.provider === providerKey && cli.installed,
      );
    },
    get showDetectedCliSummary() {
      return (
        providerCategory === 'subscriptions' &&
        providersStore.detectedClis.filter((c) => c.installed).length > 0
      );
    },
    get filteredProviderList() {
      const q = providerSearchQuery.trim().toLowerCase();
      return providersStore.providerList
        .filter((provider) => {
          const status = providersStore.getProviderStatus(provider.key);
          if (providerCategory === 'ready') {
            return !!status && hasVerifiedProviderAccount(status);
          }
          if (providerCategory === 'off') return status?.enabled === false;
          return providerCategory === 'all' || providerCategoryFor(provider) === providerCategory;
        })
        .filter(
          (provider) =>
            !q ||
            provider.label.toLowerCase().includes(q) ||
            provider.key.toLowerCase().includes(q),
        )
        .sort((left, right) => {
          const rank = (providerKey: string): number => {
            const status = providersStore.getProviderStatus(providerKey);
            if (status && hasVerifiedProviderAccount(status)) return 0;
            if (status?.credentialDetected ?? status?.authenticated) return 1;
            return 2;
          };
          const leftReady = rank(left.key);
          const rightReady = rank(right.key);
          return leftReady - rightReady || left.label.localeCompare(right.label);
        });
    },
    get providerDialogsCaptureEscape() {
      return (
        showModelSelector ||
        showRotateDialog ||
        showAccountManageDialog ||
        pendingDeleteProvider !== null
      );
    },
    secretInputType,
    toggleSecretVisibility,
    resetSecrets,
    ignoreSystemCredentials,
    connectUsingSystemCredentials,
    loadFreebuffAccountRows,
    loadProviderSection,
    refreshProviderSection,
    prepareCustomProvider,
    get setupRequest() {
      return setupRequest;
    },
    resetCustomProviderForm,
    selectCustomProtocol,
    addCustomProvider,
    openCustomIconEditor,
    openProviderIconContextMenu,
    openProviderIconContextMenuFromKeyboard,
    openProviderIconContextMenuAtTrigger,
    closeProviderIconContextMenu,
    editProviderIconFromContextMenu,
    removeProviderIconFromContextMenu,
    openProviderSettingsFromContextMenu,
    finishCustomIconEditorClose,
    closeCustomIconEditor,
    handleCustomIconDialogKeydown,
    persistCustomIconDraft,
    deleteCustomProvider,
    confirmDeleteCustomProvider,
    handleConnectProvider,
    handleStartBrowserAuth,
    handleFinishBrowserAuth,
    saveSelectedModels,
    openModelSelector,
    handleContextWindowChange,
    toggleCliAccount,
    openAccountManager,
    saveAccountProfileLabelFromDialog,
    manageAccountModels,
    requestRotateKey,
    cancelRotateKey,
    confirmRotateKey,
  };
}

export const providersPane = createProvidersPaneState();
