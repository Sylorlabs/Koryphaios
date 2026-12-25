<script lang="ts">
  import {
    providersStore,
    type ProviderListItem,
    type StoredProviderAccount,
  } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import {
    hasMultipleCliProfiles,
    isAccountSelected,
    isBedrock,
    isCliExecutionProvider,
    isDesktopAppProvider,
    isNotion,
    providerCredentialPlaceholder,
    showTokenInput,
  } from './provider-pane-utils';
  import SettingsSwitch from '../../SettingsSwitch.svelte';
  import SecretVisibilityToggle from '../SecretVisibilityToggle.svelte';
  import Check from 'lucide-svelte/icons/check';
  import Copy from 'lucide-svelte/icons/copy';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import GripVertical from 'lucide-svelte/icons/grip-vertical';
  import Plus from 'lucide-svelte/icons/plus';
  import ShieldCheck from 'lucide-svelte/icons/shield-check';
  import Terminal from 'lucide-svelte/icons/terminal';
  import X from 'lucide-svelte/icons/x';
  import { dndzone } from 'svelte-dnd-action';

  interface Props {
    prov: ProviderListItem;
    status: ReturnType<typeof providersStore.getProviderStatus>;
    caps: ReturnType<typeof providersStore.getProviderCaps>;
    configurationBlocked: boolean;
  }

  let { prov, status, caps, configurationBlocked }: Props = $props();

  let addPanelOpen = $state(false);
  let cliAddMode = $state<'isolated' | 'command'>('isolated');
  let copiedManualCmd = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  const {
    getProviderAccounts,
    activateProviderAccount,
    deleteProviderAccount,
    saveProviderAccount,
    startCliAccountLogin,
    checkCliAccountLogin,
    submitCliAccountLoginInput,
    cancelCliAccountLogin,
    attachCliAccountDirectory,
    openAuthUrl,
    getOrderedFallbackAccounts,
    handleFallbackDndConsider,
    handleFallbackDndFinalize,
    setFallbackEnabled,
  } = providersStore;

  const accounts = $derived(getProviderAccounts(prov.key));
  const cliLoginSession = $derived(providersStore.cliLoginSessions[prov.key] ?? null);
  const isAddPanelVisible = $derived(addPanelOpen || Boolean(cliLoginSession));
  const supportsCliAccounts = $derived(
    !isDesktopAppProvider(prov.key) &&
      (providersStore.supportsCliLoginByProvider[prov.key] === true ||
        isCliExecutionProvider(prov.key)),
  );
  const isOauthProvider = $derived(
    providersStore.usesBrowserAuth(prov.key) && !isCliExecutionProvider(prov.key),
  );
  // Desktop providers have no isolated-profile spec (see
  // backend managed-cli-accounts.ts): they own a single active login.
  const isDesktop = $derived(isDesktopAppProvider(prov.key));
  const canShowAccountsSection = $derived(
    !configurationBlocked &&
      (accounts.length > 0 ||
        Boolean(status?.credentialDetected) ||
        Boolean(status?.authenticated) ||
        status?.connectionState === 'verified' ||
        status?.connectionState === 'detected' ||
        supportsCliAccounts ||
        isDesktop),
  );
  const activeAccountId = $derived(
    accounts.find((account) => account.active)?.id ??
      status?.activeAccountId ??
      accounts[0]?.id,
  );
  const fallbackOn = $derived(providersStore.fallbackEnabled[prov.key] === true);

  function launchCommandPlaceholder(providerKey: string): string {
    if (providerKey === 'antigravity') return 'agy1, HOME=~/.agy1 agy, or ~/.gemini2';
    if (providerKey === 'claude') return 'claude2, CLAUDE_CONFIG_DIR=~/.claude2 claude, or ~/.claude2';
    if (providerKey === 'codex' || providerKey === 'codex-auth')
      return 'codex2, CODEX_HOME=~/.codex2 codex, or ~/.codex2';
    if (providerKey === 'devin') return 'devin2, HOME=~/.devin2 devin, or ~/.local/share/devin';
    if (providerKey === 'freebuff') return 'freebuff2, HOME=~/.freebuff2 freebuff, or ~/.config/manicode2';
    return `${providerKey}2, HOME=~/.${providerKey}2 ${providerKey}, or profile folder`;
  }

  function accountSourceSummary(account: StoredProviderAccount): string {
    if (account.launchCommand) {
      return `Command: ${account.launchCommand}`;
    }
    if (account.source === 'cli-managed') {
      return account.health === 'ready'
        ? 'Isolated CLI profile · ready'
        : 'Isolated CLI profile';
    }
    if (account.source === 'cli-autodetect') {
      return account.profileDir
        ? `Local CLI profile · ${account.profileDir}`
        : 'Local CLI profile';
    }
    if (account.source === 'oauth') {
      return 'Browser sign-in';
    }
    const parts = [
      account.hasApiKey ? 'API key' : null,
      account.hasAuthToken ? 'Auth token' : null,
      account.hasBaseUrl ? 'Endpoint URL' : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : 'Saved credentials';
  }

  function toggleAddPanel() {
    if (isAddPanelVisible) {
      addPanelOpen = false;
      if (cliLoginSession) {
        void cancelCliAccountLogin(prov.key);
      }
      return;
    }
    addPanelOpen = true;
  }

  async function copyManualCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      copiedManualCmd = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copiedManualCmd = false;
        copyTimer = null;
      }, 2000);
    } catch {
      /* clipboard unavailable */
    }
  }

  async function handleAttachCliProfile() {
    const ok = await attachCliAccountDirectory(prov.key);
    if (ok) addPanelOpen = false;
  }

  async function handleAddOauthAccount() {
    const label = providersStore.accountLabelInputs[prov.key]?.trim() || undefined;
    await providersStore.startBrowserAuthFlow(prov.key, { addAccount: true, label });
    providersStore.accountLabelInputs[prov.key] = '';
    addPanelOpen = false;
  }

  async function handleSaveApiAccount(activate: boolean) {
    await saveProviderAccount(prov.key, activate);
    addPanelOpen = false;
  }
</script>

{#if isDesktop && canShowAccountsSection}
  <section class="acct-section" data-testid={`provider-accounts-section-${prov.key}`}>
    <p class="acct-subtitle" data-testid={`desktop-active-login-${prov.key}`}>
      Uses this desktop app's active login.
    </p>
  </section>
{:else if canShowAccountsSection}
  <section class="acct-section" data-testid={`provider-accounts-section-${prov.key}`}>
    <div class="acct-header">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <h4 class="acct-title">Accounts</h4>
          {#if accounts.length > 1}
            <span class="acct-count">{accounts.length}</span>
          {/if}
        </div>
        <p class="acct-subtitle">
          Add logins under this provider and switch them from the model picker.
        </p>
      </div>
      <button
        type="button"
        onclick={toggleAddPanel}
        class="acct-btn acct-btn-soft shrink-0"
        aria-expanded={isAddPanelVisible}
        data-testid={`add-account-toggle-${prov.key}`}
      >
        {#if isAddPanelVisible}
          <X size={13} />
          Close
        {:else}
          <Plus size={13} />
          Add account
        {/if}
      </button>
    </div>

    {#if isAddPanelVisible}
      <div class="acct-panel" data-testid={`add-account-panel-${prov.key}`}>
        {#if supportsCliAccounts}
          <div class="acct-tabs" role="tablist" aria-label="Add CLI account method">
            <button
              type="button"
              role="tab"
              aria-selected={cliAddMode === 'isolated'}
              onclick={() => (cliAddMode = 'isolated')}
              class="acct-tab"
              class:active={cliAddMode === 'isolated'}
            >
              <ShieldCheck size={12} />
              Isolated sign-in
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={cliAddMode === 'command'}
              onclick={() => (cliAddMode = 'command')}
              class="acct-tab"
              class:active={cliAddMode === 'command'}
            >
              <Terminal size={12} />
              Launch command
            </button>
          </div>

          {#if cliAddMode === 'isolated'}
            <div class="acct-inline-form">
              <input
                type="text"
                placeholder={`Account name (e.g. Account ${accounts.length + 1})`}
                bind:value={providersStore.accountLabelInputs[prov.key]}
                class="acct-input flex-1"
              />
              <button
                type="button"
                onclick={() =>
                  void startCliAccountLogin(prov.key, providersStore.accountLabelInputs[prov.key])}
                disabled={providersStore.accountBusy === `${prov.key}:cli-login`}
                class="acct-btn acct-btn-primary shrink-0"
                data-testid={`cli-isolated-login-${prov.key}`}
              >
                {providersStore.accountBusy === `${prov.key}:cli-login`
                  ? 'Starting…'
                  : 'Sign in new account'}
              </button>
            </div>
            <p class="acct-help">
              Signs in with the official CLI in an isolated folder without touching your primary
              setup or keychain.
            </p>

            {#if cliLoginSession}
              <div class="acct-login-status">
                <div class="flex items-center justify-between gap-2">
                  <span class="truncate text-xs font-semibold text-[var(--color-text-primary)]">
                    {cliLoginSession.label}
                  </span>
                  <span
                    class="acct-pill {cliLoginSession.status === 'completed'
                      ? 'pill-success'
                      : cliLoginSession.status === 'failed'
                        ? 'pill-error'
                        : 'pill-neutral'}"
                  >
                    {cliLoginSession.status === 'completed'
                      ? 'Ready'
                      : cliLoginSession.status === 'failed'
                        ? 'Failed'
                        : cliLoginSession.status === 'cancelled'
                          ? 'Cancelled'
                          : 'Waiting for sign-in'}
                  </span>
                </div>

                {#if cliLoginSession.error}
                  <p class="text-xs leading-relaxed text-[var(--color-error)]">
                    {cliLoginSession.error}
                  </p>
                {:else if cliLoginSession.message}
                  <p class="text-xs leading-relaxed text-[var(--color-text-muted)]">
                    {cliLoginSession.message}
                  </p>
                {/if}

                {#if cliLoginSession.status === 'pending' && cliLoginSession.prompt && cliLoginSession.prompt.options.length > 0}
                  <div class="acct-prompt">
                    <div class="flex flex-wrap gap-1.5">
                      {#each cliLoginSession.prompt.options as option (option.value)}
                        <button
                          type="button"
                          onclick={() => void submitCliAccountLoginInput(prov.key, option.value)}
                          disabled={providersStore.accountBusy === `${prov.key}:cli-login-input`}
                          class="acct-btn acct-btn-primary"
                        >
                          {option.label}
                        </button>
                      {/each}
                    </div>
                  </div>
                {/if}

                {#if cliLoginSession.status === 'pending' && cliLoginSession.verificationUrl}
                  <div>
                    <button
                      type="button"
                      onclick={() => void openAuthUrl(cliLoginSession.verificationUrl!)}
                      class="acct-link"
                    >
                      <ExternalLink size={12} />
                      Open sign-in link
                    </button>
                  </div>
                {/if}

                {#if cliLoginSession.manualCommand && cliLoginSession.status !== 'completed'}
                  <details class="acct-manual" open={cliLoginSession.status === 'failed'}>
                    <summary class="acct-manual-summary">Run manually in terminal</summary>
                    <div class="acct-manual-box">
                      <code class="acct-manual-code">{cliLoginSession.manualCommand}</code>
                      <button
                        type="button"
                        onclick={() => void copyManualCommand(cliLoginSession.manualCommand)}
                        class="acct-btn acct-btn-ghost shrink-0"
                        title="Copy command"
                        aria-label="Copy terminal command"
                      >
                        {#if copiedManualCmd}
                          <Check size={12} />
                          Copied
                        {:else}
                          <Copy size={12} />
                          Copy
                        {/if}
                      </button>
                    </div>
                  </details>
                {/if}

                <div class="flex flex-wrap items-center gap-2 pt-0.5">
                  {#if cliLoginSession.status === 'failed'}
                    <button
                      type="button"
                      onclick={() =>
                        void startCliAccountLogin(
                          prov.key,
                          cliLoginSession.label,
                          cliLoginSession.accountId,
                        )}
                      disabled={providersStore.accountBusy === `${prov.key}:cli-login`}
                      class="acct-btn acct-btn-primary"
                    >
                      Try again
                    </button>
                  {/if}
                  {#if cliLoginSession.status !== 'completed'}
                    <button
                      type="button"
                      onclick={() => void checkCliAccountLogin(prov.key)}
                      class="acct-btn acct-btn-soft"
                    >
                      Check login
                    </button>
                  {/if}
                  <button
                    type="button"
                    onclick={() => {
                      if (cliLoginSession.status === 'completed') addPanelOpen = false;
                      void cancelCliAccountLogin(prov.key);
                    }}
                    class="acct-btn acct-btn-ghost"
                  >
                    {cliLoginSession.status === 'completed' ? 'Dismiss' : 'Cancel'}
                  </button>
                </div>
              </div>
            {/if}
          {:else}
            <div class="space-y-2">
              <input
                type="text"
                placeholder={`Account name (e.g. Account ${accounts.length + 1})`}
                bind:value={providersStore.accountLabelInputs[prov.key]}
                class="acct-input w-full"
              />
              <div class="acct-inline-form">
                <input
                  type="text"
                  placeholder={launchCommandPlaceholder(prov.key)}
                  bind:value={providersStore.cliAttachDirInputs[prov.key]}
                  class="acct-input flex-1 font-mono"
                  data-testid={`cli-launch-command-input-${prov.key}`}
                />
                <button
                  type="button"
                  onclick={() => void handleAttachCliProfile()}
                  disabled={providersStore.accountBusy === `${prov.key}:cli-attach`}
                  class="acct-btn acct-btn-primary shrink-0"
                  data-testid={`cli-launch-command-submit-${prov.key}`}
                >
                  {providersStore.accountBusy === `${prov.key}:cli-attach`
                    ? 'Adding…'
                    : 'Add profile'}
                </button>
              </div>
              <p class="acct-help">
                Enter the launch command for this profile (alias, wrapper script, or
                <code class="font-mono">HOME=…</code>) or paste a profile folder path.
              </p>
            </div>
          {/if}
        {:else if isOauthProvider}
          <div class="acct-inline-form">
            <input
              type="text"
              placeholder={`Account name (e.g. Account ${accounts.length + 1})`}
              bind:value={providersStore.accountLabelInputs[prov.key]}
              class="acct-input flex-1"
            />
            <button
              type="button"
              onclick={() => void handleAddOauthAccount()}
              disabled={providersStore.browserAuthBusy === prov.key}
              class="acct-btn acct-btn-primary shrink-0"
            >
              {providersStore.browserAuthBusy === prov.key
                ? 'Opening…'
                : 'Sign in another account'}
            </button>
          </div>
          <p class="acct-help">
            Starts a browser sign-in flow and stores this login alongside your existing accounts.
          </p>
        {:else}
          <div class="space-y-2">
            <input
              type="text"
              placeholder={`Account name (e.g. Account ${accounts.length + 1})`}
              bind:value={providersStore.accountLabelInputs[prov.key]}
              class="acct-input w-full"
            />
            {#if caps.supportsApiKey}
              <div class="relative">
                <input
                  type={providersPane.secretInputType(`account-key-${prov.key}`)}
                  placeholder={isBedrock(prov.key)
                    ? 'AKIA… (access key ID)'
                    : isNotion(prov.key)
                      ? 'ntn_… (personal access token)'
                      : providerCredentialPlaceholder(prov.key, prov.label, 'apiKey')}
                  bind:value={providersStore.accountKeyInputs[prov.key]}
                  class="acct-input w-full pr-10"
                />
                <SecretVisibilityToggle
                  visible={providersPane.visibleSecrets[`account-key-${prov.key}`] === true}
                  label={providersPane.visibleSecrets[`account-key-${prov.key}`]
                    ? 'Hide account API key'
                    : 'Show account API key'}
                  ontoggle={() => providersPane.toggleSecretVisibility(`account-key-${prov.key}`)}
                />
              </div>
            {/if}
            {#if showTokenInput(prov.key, caps)}
              <div class="relative">
                <input
                  type={providersPane.secretInputType(`account-token-${prov.key}`)}
                  placeholder={providerCredentialPlaceholder(prov.key, prov.label, 'authToken')}
                  bind:value={providersStore.accountTokenInputs[prov.key]}
                  class="acct-input w-full pr-10"
                />
                <SecretVisibilityToggle
                  visible={providersPane.visibleSecrets[`account-token-${prov.key}`] === true}
                  label={providersPane.visibleSecrets[`account-token-${prov.key}`]
                    ? 'Hide account auth token'
                    : 'Show account auth token'}
                  ontoggle={() => providersPane.toggleSecretVisibility(`account-token-${prov.key}`)}
                />
              </div>
            {/if}
            {#if caps.requiresBaseUrl}
              <input
                type="text"
                placeholder={caps.baseUrlPlaceholder ?? 'https://...'}
                bind:value={providersStore.accountUrlInputs[prov.key]}
                class="acct-input w-full"
              />
            {/if}
            <div class="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onclick={() => void handleSaveApiAccount(false)}
                disabled={providersStore.accountBusy === `${prov.key}:save`}
                class="acct-btn acct-btn-soft"
              >
                {providersStore.accountBusy === `${prov.key}:save` ? 'Saving…' : 'Save account'}
              </button>
              <button
                type="button"
                onclick={() => void handleSaveApiAccount(true)}
                disabled={providersStore.accountBusy === `${prov.key}:save`}
                class="acct-btn acct-btn-primary"
              >
                {providersStore.accountBusy === `${prov.key}:save` ? 'Saving…' : 'Save & use'}
              </button>
            </div>
          </div>
        {/if}
      </div>
    {/if}

    {#if providersStore.accountsLoading[prov.key]}
      <p class="text-xs text-[var(--color-text-muted)]">Loading accounts…</p>
    {:else if accounts.length > 0}
      <div class="acct-list">
        {#each accounts as account (account.id)}
          {@const isActive = account.id === activeAccountId}
          {@const needsSignIn =
            account.source === 'cli-managed' &&
            !account.launchCommand &&
            account.health !== 'ready'}
          <div class="acct-row">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="truncate text-[13px] font-medium text-[var(--color-text-primary)]">
                  {account.label}
                </span>
                {#if isActive && accounts.length > 1}
                  <span class="acct-pill pill-accent">Active</span>
                {/if}
                {#if needsSignIn}
                  <span class="acct-pill pill-warning">Sign-in needed</span>
                {/if}
              </div>
              <div class="mt-0.5 truncate text-[11px] text-[var(--color-text-muted)]">
                {accountSourceSummary(account)}
              </div>
            </div>
            <div class="acct-row-actions">
              {#if needsSignIn}
                <button
                  type="button"
                  onclick={() => {
                    cliAddMode = 'isolated';
                    addPanelOpen = true;
                    void startCliAccountLogin(prov.key, account.label, account.id);
                  }}
                  disabled={providersStore.accountBusy === `${prov.key}:cli-login`}
                  class="acct-btn acct-btn-primary"
                >
                  Sign in
                </button>
              {:else if !isActive && accounts.length > 1}
                <button
                  type="button"
                  onclick={() => void activateProviderAccount(prov.key, account.id)}
                  disabled={providersStore.accountBusy === `${prov.key}:activate:${account.id}`}
                  class="acct-btn acct-btn-soft"
                >
                  {providersStore.accountBusy === `${prov.key}:activate:${account.id}`
                    ? 'Switching…'
                    : 'Use'}
                </button>
              {/if}
              <button
                type="button"
                onclick={() => providersPane.openAccountManager(prov.key, account)}
                class="acct-btn acct-btn-ghost"
              >
                Rename
              </button>
              {#if account.source !== 'cli-autodetect'}
                <button
                  type="button"
                  onclick={() => void deleteProviderAccount(prov.key, account.id)}
                  disabled={providersStore.accountBusy === `${prov.key}:delete:${account.id}`}
                  class="acct-btn acct-btn-danger"
                >
                  {providersStore.accountBusy === `${prov.key}:delete:${account.id}`
                    ? 'Removing…'
                    : 'Remove'}
                </button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </section>
{/if}

{#if !isDesktop && hasMultipleCliProfiles(prov.key)}
  {@const orderedAccounts = getOrderedFallbackAccounts(prov.key)}
  <section class="acct-section">
    <div class="acct-header">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <h4 class="acct-title">Automatic fallback</h4>
          {#if providersStore.fallbackSaving === prov.key}
            <span class="text-[11px] text-[var(--color-text-muted)]">Saving…</span>
          {/if}
        </div>
        <p class="acct-subtitle">
          Try the next enabled CLI profile when the active one cannot run.
        </p>
      </div>
      <div class="shrink-0">
        <SettingsSwitch
          flat
          minimal
          quiet
          checked={fallbackOn}
          label="Enable automatic fallback"
          description=""
          onchange={() => setFallbackEnabled(prov.key, !fallbackOn)}
        />
      </div>
    </div>

    <div
      class="acct-fallback-list"
      use:dndzone={{
        items: orderedAccounts,
        flipDurationMs: 220,
        dragDisabled: !fallbackOn,
        type: `fallback-order:${prov.key}`,
      }}
      onconsider={(e) => handleFallbackDndConsider(prov.key, e.detail.items)}
      onfinalize={(e) => handleFallbackDndFinalize(prov.key, e.detail.items)}
    >
      {#each orderedAccounts as account, i (account.id)}
        {@const included = isAccountSelected(prov.key, account.id)}
        <div class="acct-fallback-row" class:draggable={fallbackOn} class:excluded={!included}>
          <GripVertical
            size={14}
            class="shrink-0 text-[var(--color-text-muted)] {fallbackOn
              ? 'opacity-70'
              : 'opacity-25'}"
          />
          <span class="acct-fallback-index">{i + 1}</span>
          <span class="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--color-text-primary)]">
            {account.label}
          </span>
          <div
            class="shrink-0"
            role="presentation"
            onpointerdown={(e) => e.stopPropagation()}
            onmousedown={(e) => e.stopPropagation()}
          >
            <SettingsSwitch
              flat
              minimal
              quiet
              checked={included}
              label={`Allow ${account.label} in fallback`}
              description=""
              onchange={() => providersPane.toggleCliAccount(prov.key, account.id, !included)}
            />
          </div>
        </div>
      {/each}
    </div>
  </section>
{/if}

<style>
  .acct-section {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding-top: 14px;
    margin-top: 10px;
    border-top: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
  }

  .acct-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }

  .acct-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--color-text-primary);
    line-height: 1.3;
  }

  .acct-subtitle {
    margin-top: 2px;
    font-size: 11px;
    line-height: 1.45;
    color: var(--color-text-muted);
  }

  .acct-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 6px;
    border-radius: 9999px;
    background: var(--color-surface-3);
    font-size: 10px;
    font-weight: 600;
    color: var(--color-text-secondary);
  }

  .acct-panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--color-surface-2) 72%, transparent);
  }

  .acct-tabs {
    display: inline-flex;
    align-self: flex-start;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--color-surface-3) 65%, transparent);
  }

  .acct-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 500;
    color: var(--color-text-muted);
    transition:
      background-color 150ms ease,
      color 150ms ease;
    cursor: pointer;
  }

  .acct-tab:hover {
    color: var(--color-text-primary);
  }

  .acct-tab.active {
    background: var(--color-surface-0);
    color: var(--color-text-primary);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
  }

  .acct-inline-form {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .acct-inline-form .acct-btn {
    height: 32px;
  }

  .acct-input {
    min-width: 0;
    height: 32px;
    padding: 0 10px;
    border-radius: 7px;
    border: 1px solid color-mix(in srgb, var(--color-border) 80%, transparent);
    background: var(--color-surface-0);
    color: var(--color-text-primary);
    font-size: 12px;
    outline: none;
    transition: border-color 150ms ease;
  }

  .acct-input:focus {
    border-color: var(--color-accent);
  }

  .acct-help {
    font-size: 11px;
    line-height: 1.45;
    color: var(--color-text-muted);
  }

  .acct-login-status {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 2px;
    padding-top: 12px;
    border-top: 1px solid color-mix(in srgb, var(--color-border) 55%, transparent);
  }

  .acct-prompt {
    padding-top: 2px;
  }

  .acct-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    font-weight: 500;
    color: var(--color-accent);
    cursor: pointer;
  }

  .acct-link:hover {
    text-decoration: underline;
  }

  .acct-manual {
    font-size: 11px;
  }

  .acct-manual-summary {
    cursor: pointer;
    color: var(--color-text-muted);
    font-weight: 500;
    user-select: none;
  }

  .acct-manual-summary:hover {
    color: var(--color-text-secondary);
  }

  .acct-manual-box {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin-top: 6px;
    padding: 8px 10px;
    border-radius: 7px;
    background: color-mix(in srgb, var(--color-surface-0) 85%, transparent);
  }

  .acct-manual-code {
    flex: 1;
    min-width: 0;
    overflow-x: auto;
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 11px;
    line-height: 1.45;
    color: var(--color-text-secondary);
    white-space: pre-wrap;
    word-break: break-all;
    user-select: all;
  }

  .acct-list {
    display: flex;
    flex-direction: column;
  }

  .acct-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 0;
    border-bottom: 1px solid color-mix(in srgb, var(--color-border) 45%, transparent);
  }

  .acct-row:last-child {
    border-bottom: none;
    padding-bottom: 2px;
  }

  .acct-row-actions {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 4px;
  }

  .acct-fallback-list {
    display: flex;
    flex-direction: column;
    border-radius: 10px;
    background: color-mix(in srgb, var(--color-surface-2) 60%, transparent);
    overflow: hidden;
  }

  .acct-fallback-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-bottom: 1px solid color-mix(in srgb, var(--color-border) 40%, transparent);
    transition: background-color 150ms ease;
  }

  .acct-fallback-row:last-child {
    border-bottom: none;
  }

  .acct-fallback-row.draggable {
    cursor: grab;
  }

  .acct-fallback-row.draggable:hover {
    background: color-mix(in srgb, var(--color-surface-3) 45%, transparent);
  }

  .acct-fallback-row.draggable:active {
    cursor: grabbing;
  }

  .acct-fallback-row.excluded > span {
    opacity: 0.55;
  }

  .acct-fallback-index {
    width: 16px;
    flex-shrink: 0;
    text-align: center;
    font-size: 11px;
    font-weight: 600;
    color: var(--color-text-muted);
  }

  .acct-pill {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    padding: 1px 7px;
    border-radius: 9999px;
    font-size: 10px;
    font-weight: 600;
    line-height: 1.5;
  }

  .pill-accent {
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
    color: var(--color-accent);
  }

  .pill-success {
    background: var(--color-success-bg);
    color: var(--color-success);
  }

  .pill-warning {
    background: var(--color-warning-bg);
    color: var(--color-warning);
  }

  .pill-error {
    background: var(--color-error-bg);
    color: var(--color-error);
  }

  .pill-neutral {
    background: var(--color-surface-3);
    color: var(--color-text-secondary);
  }

  .acct-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 30px;
    padding: 0 11px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color 150ms ease,
      color 150ms ease,
      opacity 150ms ease;
  }

  .acct-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .acct-btn:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }

  .acct-btn-primary {
    background: var(--color-accent);
    color: var(--color-on-accent);
  }

  .acct-btn-primary:hover:not(:disabled) {
    background: var(--color-accent-hover);
  }

  .acct-btn-soft {
    background: color-mix(in srgb, var(--color-surface-3) 82%, transparent);
    color: var(--color-text-primary);
  }

  .acct-btn-soft:hover:not(:disabled) {
    background: var(--color-surface-4);
  }

  .acct-btn-ghost {
    background: transparent;
    color: var(--color-text-secondary);
  }

  .acct-btn-ghost:hover:not(:disabled) {
    background: color-mix(in srgb, var(--color-surface-3) 65%, transparent);
    color: var(--color-text-primary);
  }

  .acct-btn-danger {
    background: transparent;
    color: var(--color-error);
  }

  .acct-btn-danger:hover:not(:disabled) {
    background: color-mix(in srgb, var(--color-error) 12%, transparent);
  }
</style>
