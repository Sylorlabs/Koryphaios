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
    isNotion,
    providerCredentialPlaceholder,
    showTokenInput,
  } from './provider-pane-utils';
  import SettingsSwitch from '../../SettingsSwitch.svelte';
  import SecretVisibilityToggle from '../SecretVisibilityToggle.svelte';
  import GripVertical from 'lucide-svelte/icons/grip-vertical';
  import Plus from 'lucide-svelte/icons/plus';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import Terminal from 'lucide-svelte/icons/terminal';
  import ShieldCheck from 'lucide-svelte/icons/shield-check';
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

  const {
    getProviderAccounts,
    loadProviderAccounts,
    activateProviderAccount,
    deleteProviderAccount,
    saveProviderAccount,
    startCliAccountLogin,
    checkCliAccountLogin,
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
  const supportsCliAccounts = $derived(
    providersStore.supportsCliLoginByProvider[prov.key] === true ||
      isCliExecutionProvider(prov.key),
  );
  const isOauthProvider = $derived(
    providersStore.usesBrowserAuth(prov.key) && !isCliExecutionProvider(prov.key),
  );
  const canShowAccountsSection = $derived(
    !configurationBlocked &&
      (accounts.length > 0 ||
        Boolean(status?.credentialDetected) ||
        Boolean(status?.authenticated) ||
        status?.connectionState === 'verified' ||
        status?.connectionState === 'detected' ||
        supportsCliAccounts),
  );
  const activeAccountId = $derived(
    accounts.find((account) => account.active)?.id ??
      status?.activeAccountId ??
      accounts[0]?.id,
  );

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
        : 'Isolated CLI profile · sign-in needed';
    }
    if (account.source === 'cli-autodetect') {
      return account.profileDir
        ? `Local CLI profile · ${account.profileDir}`
        : 'Local CLI profile';
    }
    if (account.source === 'oauth') {
      return 'Browser sign-in account';
    }
    const parts = [
      account.hasApiKey ? 'API key' : null,
      account.hasAuthToken ? 'Auth token' : null,
      account.hasBaseUrl ? 'Endpoint URL' : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : 'Saved credentials';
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

{#if canShowAccountsSection}
  <div
    class="space-y-3 border-t border-[var(--color-border)] pt-3"
    data-testid={`provider-accounts-section-${prov.key}`}
  >
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <p class="text-xs font-medium text-[var(--color-text-secondary)]">Accounts</p>
          {#if accounts.length > 1}
            <span
              class="inline-flex items-center rounded-full bg-[var(--color-surface-3)] px-1.5 py-px text-[10px] font-medium text-[var(--color-text-secondary)]"
            >
              {accounts.length}
            </span>
          {/if}
        </div>
        <p class="text-[11px] text-[var(--color-text-muted)]">
          Add multiple logins under this provider and switch them from the model picker.
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onclick={() => (addPanelOpen = !addPanelOpen)}
          class="btn btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
          aria-expanded={addPanelOpen || Boolean(cliLoginSession)}
          data-testid={`add-account-toggle-${prov.key}`}
        >
          <Plus size={12} />
          {addPanelOpen ? 'Close' : 'Add account'}
        </button>
        <button
          type="button"
          onclick={() => loadProviderAccounts(prov.key, true)}
          class="text-[11px] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
          >Refresh</button
        >
      </div>
    </div>

    {#if addPanelOpen || cliLoginSession}
      <div
        class="space-y-2.5 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-0)]/70 p-3"
        data-testid={`add-account-panel-${prov.key}`}
      >
        <input
          type="text"
          placeholder={`Account name (e.g. Account ${accounts.length + 1})`}
          bind:value={providersStore.accountLabelInputs[prov.key]}
          class="input w-full text-xs"
        />

        {#if supportsCliAccounts}
          <div
            class="grid grid-cols-2 gap-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] p-1"
            role="tablist"
            aria-label="Add CLI account method"
          >
            <button
              type="button"
              role="tab"
              aria-selected={cliAddMode === 'isolated'}
              onclick={() => (cliAddMode = 'isolated')}
              class="inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-medium transition-colors {cliAddMode ===
              'isolated'
                ? 'bg-[var(--color-surface-3)] text-[var(--color-text-primary)]'
                : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]'}"
            >
              <ShieldCheck size={12} />
              Isolated sign-in
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={cliAddMode === 'command'}
              onclick={() => (cliAddMode = 'command')}
              class="inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-medium transition-colors {cliAddMode ===
              'command'
                ? 'bg-[var(--color-surface-3)] text-[var(--color-text-primary)]'
                : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]'}"
            >
              <Terminal size={12} />
              Launch command
            </button>
          </div>

          {#if cliAddMode === 'isolated'}
            <p class="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
              Signs in with the official CLI inside a separate Koryphaios-owned folder. Uses the
              official login flow without touching your primary CLI setup or system keychain.
            </p>
            <button
              type="button"
              onclick={() =>
                void startCliAccountLogin(prov.key, providersStore.accountLabelInputs[prov.key])}
              disabled={providersStore.accountBusy === `${prov.key}:cli-login`}
              class="btn btn-primary w-full py-2 text-[11px]"
              data-testid={`cli-isolated-login-${prov.key}`}
            >
              {providersStore.accountBusy === `${prov.key}:cli-login`
                ? 'Starting isolated sign-in…'
                : 'Sign in new account'}
            </button>

            {#if cliLoginSession}
              <div
                class="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] p-2.5 text-[11px]"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="font-semibold text-[var(--color-text-primary)]">
                    {cliLoginSession.label}
                  </span>
                  <span
                    class="rounded-full px-2 py-0.5 text-[10px] font-medium {cliLoginSession.status ===
                    'completed'
                      ? 'bg-[var(--color-success-bg)] text-[var(--color-success)]'
                      : cliLoginSession.status === 'failed'
                        ? 'bg-[var(--color-error-bg)] text-[var(--color-error)]'
                        : 'bg-[var(--color-surface-3)] text-[var(--color-text-secondary)]'}"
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
                  <p class="text-[var(--color-error)]">{cliLoginSession.error}</p>
                {:else if cliLoginSession.message}
                  <p class="text-[var(--color-text-muted)]">{cliLoginSession.message}</p>
                {/if}
                {#if cliLoginSession.verificationUrl}
                  <button
                    type="button"
                    onclick={() => void openAuthUrl(cliLoginSession.verificationUrl!)}
                    class="inline-flex items-center gap-1 font-medium text-[var(--color-accent)] hover:underline"
                  >
                    <ExternalLink size={11} />
                    Open sign-in link
                  </button>
                {/if}
                {#if cliLoginSession.manualCommand && cliLoginSession.status !== 'completed'}
                  <div class="space-y-1">
                    <span class="block text-[10px] text-[var(--color-text-muted)]">
                      Terminal fallback command:
                    </span>
                    <code
                      class="block overflow-x-auto rounded border border-[var(--color-border)] bg-[var(--color-surface-0)] px-2 py-1.5 font-mono text-[10px] text-[var(--color-text-secondary)] select-all"
                    >
                      {cliLoginSession.manualCommand}
                    </code>
                  </div>
                {/if}
                <div class="flex items-center gap-2 pt-0.5">
                  {#if cliLoginSession.status !== 'completed'}
                    <button
                      type="button"
                      onclick={() => void checkCliAccountLogin(prov.key)}
                      class="btn btn-secondary px-2.5 py-1 text-[11px]"
                    >
                      Check login
                    </button>
                  {/if}
                  <button
                    type="button"
                    onclick={() => void cancelCliAccountLogin(prov.key)}
                    class="text-[11px] text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]"
                  >
                    {cliLoginSession.status === 'completed' ? 'Dismiss' : 'Cancel'}
                  </button>
                </div>
              </div>
            {/if}
          {:else}
            <input
              type="text"
              placeholder={launchCommandPlaceholder(prov.key)}
              bind:value={providersStore.cliAttachDirInputs[prov.key]}
              class="input w-full font-mono text-xs"
              data-testid={`cli-launch-command-input-${prov.key}`}
            />
            <p class="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
              Enter the command you type to launch this profile (alias, wrapper script, or
              <code class="font-mono">HOME=…</code> command) or paste a profile folder path.
            </p>
            <button
              type="button"
              onclick={() => void handleAttachCliProfile()}
              disabled={providersStore.accountBusy === `${prov.key}:cli-attach`}
              class="btn btn-primary w-full py-2 text-[11px]"
              data-testid={`cli-launch-command-submit-${prov.key}`}
            >
              {providersStore.accountBusy === `${prov.key}:cli-attach`
                ? 'Adding profile…'
                : 'Add profile'}
            </button>
          {/if}
        {:else if isOauthProvider}
          <p class="text-[11px] text-[var(--color-text-muted)]">
            Starts a browser sign-in flow and stores this login alongside your existing accounts.
          </p>
          <button
            type="button"
            onclick={() => void handleAddOauthAccount()}
            disabled={providersStore.browserAuthBusy === prov.key}
            class="btn btn-primary w-full py-2 text-[11px]"
          >
            {providersStore.browserAuthBusy === prov.key
              ? 'Opening sign-in…'
              : 'Sign in another account'}
          </button>
        {:else}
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
                class="input w-full pr-11 text-xs"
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
                class="input w-full pr-11 text-xs"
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
              class="input w-full text-xs"
            />
          {/if}
          <div class="flex gap-2">
            <button
              type="button"
              onclick={() => void handleSaveApiAccount(false)}
              disabled={providersStore.accountBusy === `${prov.key}:save`}
              class="btn btn-secondary flex-1 py-2 text-[11px]"
            >
              {providersStore.accountBusy === `${prov.key}:save` ? 'Saving…' : 'Save account'}
            </button>
            <button
              type="button"
              onclick={() => void handleSaveApiAccount(true)}
              disabled={providersStore.accountBusy === `${prov.key}:save`}
              class="btn btn-primary flex-1 py-2 text-[11px]"
            >
              {providersStore.accountBusy === `${prov.key}:save`
                ? 'Saving…'
                : 'Save + Use'}
            </button>
          </div>
        {/if}
      </div>
    {/if}

    {#if providersStore.accountsLoading[prov.key]}
      <p class="text-[11px] text-[var(--color-text-muted)]">Loading accounts…</p>
    {:else if accounts.length > 0}
      <div class="space-y-1.5">
        {#each accounts as account (account.id)}
          {@const isActive = account.id === activeAccountId}
          {@const isCli =
            account.source === 'cli-autodetect' || account.source === 'cli-managed'}
          <div
            class="flex items-start justify-between gap-3 border-b border-[var(--color-border)] py-2 last:border-b-0"
          >
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="truncate text-xs font-semibold text-[var(--color-text-primary)]">
                  {account.label}
                </span>
                {#if isActive && accounts.length > 1}
                  <span
                    class="inline-flex shrink-0 items-center rounded-full bg-[var(--color-accent)]/12 px-1.5 py-px text-[10px] font-medium text-[var(--color-accent)]"
                  >
                    Active
                  </span>
                {/if}
              </div>
              <div class="mt-0.5 truncate text-[11px] text-[var(--color-text-muted)]">
                {accountSourceSummary(account)}
              </div>
              {#if isCli && hasMultipleCliProfiles(prov.key)}
                <div class="mt-1.5">
                  <SettingsSwitch
                    compact
                    checked={isAccountSelected(prov.key, account.id)}
                    label="Allow in fallback"
                    description=""
                    onchange={() =>
                      providersPane.toggleCliAccount(
                        prov.key,
                        account.id,
                        !isAccountSelected(prov.key, account.id),
                      )}
                  />
                </div>
              {/if}
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              {#if account.source === 'cli-managed' && !account.launchCommand && account.health !== 'ready'}
                <button
                  type="button"
                  onclick={() => {
                    cliAddMode = 'isolated';
                    addPanelOpen = true;
                    void startCliAccountLogin(prov.key, account.label, account.id);
                  }}
                  disabled={providersStore.accountBusy === `${prov.key}:cli-login`}
                  class="btn btn-primary px-2 py-1 text-[11px]"
                >
                  Sign in
                </button>
              {:else if !isActive && accounts.length > 1}
                <button
                  type="button"
                  onclick={() => void activateProviderAccount(prov.key, account.id)}
                  disabled={providersStore.accountBusy === `${prov.key}:activate:${account.id}`}
                  class="btn btn-secondary px-2 py-1 text-[11px]"
                >
                  {providersStore.accountBusy === `${prov.key}:activate:${account.id}`
                    ? 'Switching…'
                    : 'Use'}
                </button>
              {/if}
              <button
                type="button"
                onclick={() => providersPane.openAccountManager(prov.key, account)}
                class="btn btn-secondary px-2 py-1 text-[11px]"
              >
                Rename
              </button>
              {#if account.source !== 'cli-autodetect'}
                <button
                  type="button"
                  onclick={() => void deleteProviderAccount(prov.key, account.id)}
                  disabled={providersStore.accountBusy === `${prov.key}:delete:${account.id}`}
                  class="px-1 text-[11px] font-medium text-[var(--color-error)] transition-opacity hover:opacity-80"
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
  </div>
{/if}

{#if hasMultipleCliProfiles(prov.key)}
  {@const orderedAccounts = getOrderedFallbackAccounts(prov.key)}
  <div class="space-y-3 border-t border-[var(--color-border)] pt-3">
    <div class="flex items-center justify-between gap-3">
      <div>
        <p class="text-xs font-medium text-[var(--color-text-secondary)]">Fallback order</p>
        <p class="text-[11px] text-[var(--color-text-muted)]">
          Choose the CLI profiles Koryphaios may use, then drag to set their priority.
        </p>
      </div>
      <SettingsSwitch
        compact
        checked={providersStore.fallbackEnabled[prov.key] === true}
        label="Enable fallback"
        description="Try the next selected CLI profile when the first one cannot run."
        onchange={() =>
          setFallbackEnabled(prov.key, providersStore.fallbackEnabled[prov.key] !== true)}
      />
      <span
        class="w-16 shrink-0 text-right text-[11px] text-[var(--color-text-muted)] transition-opacity duration-150"
        class:opacity-0={providersStore.fallbackSaving !== prov.key}
        class:opacity-100={providersStore.fallbackSaving === prov.key}
        aria-hidden={providersStore.fallbackSaving !== prov.key}
      >
        {providersStore.fallbackSaving === prov.key ? 'Saving…' : ''}
      </span>
    </div>
    <div
      class="space-y-2"
      use:dndzone={{
        items: orderedAccounts,
        flipDurationMs: 250,
        dragDisabled: providersStore.fallbackEnabled[prov.key] !== true,
        type: `fallback-order:${prov.key}`,
      }}
      onconsider={(e) => handleFallbackDndConsider(prov.key, e.detail.items)}
      onfinalize={(e) => handleFallbackDndFinalize(prov.key, e.detail.items)}
    >
      {#each orderedAccounts as account, i (account.id)}
        <div
          class="flex items-center gap-2.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] p-2.5 {providersStore
            .fallbackEnabled[prov.key] === true
            ? 'cursor-grab active:cursor-grabbing'
            : 'opacity-60'}"
        >
          <GripVertical size={14} class="shrink-0 text-[var(--color-text-muted)]" />
          <span class="w-5 shrink-0 text-center text-[11px] font-bold text-[var(--color-accent)]"
            >{i + 1}</span
          >
          <div class="min-w-0 flex-1">
            <div class="truncate text-xs font-semibold text-[var(--color-text-primary)]">
              {account.label}
            </div>
            <div class="truncate text-[11px] text-[var(--color-text-muted)]">
              {accountSourceSummary(account)}
            </div>
          </div>
        </div>
      {/each}
    </div>
  </div>
{/if}
