<script lang="ts">
  import { providersStore, type ProviderListItem } from '$lib/stores/providers.svelte';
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
  import { dndzone } from 'svelte-dnd-action';

  interface Props {
    prov: ProviderListItem;
    caps: ReturnType<typeof providersStore.getProviderCaps>;
    configurationBlocked: boolean;
  }

  let { prov, caps, configurationBlocked }: Props = $props();
  const {
    getProviderAccounts,
    loadProviderAccounts,
    activateProviderAccount,
    deleteProviderAccount,
    saveProviderAccount,
    getOrderedFallbackAccounts,
    handleFallbackDndConsider,
    handleFallbackDndFinalize,
    setFallbackEnabled,
  } = providersStore;
</script>

{#if !configurationBlocked && getProviderAccounts(prov.key).length > 1}
  <div class="space-y-3 border-t border-[var(--color-border)] pt-3">
    <div class="flex items-center justify-between gap-3">
      <div>
        <p class="text-xs font-medium text-[var(--color-text-secondary)]">Saved accounts</p>
        <p class="text-[11px] text-[var(--color-text-muted)]">
          Keep multiple keys or account logins per provider and switch between them.
        </p>
      </div>
      <button
        type="button"
        onclick={() => loadProviderAccounts(prov.key, true)}
        class="text-[11px] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
        >Refresh</button
      >
    </div>

    {#if providersStore.accountsLoading[prov.key]}
      <p class="text-[11px] text-[var(--color-text-muted)]">Loading saved accounts...</p>
    {:else if getProviderAccounts(prov.key).length === 0}
      <p class="text-[11px] text-[var(--color-text-muted)]">No saved accounts yet.</p>
    {:else}
      <div class="space-y-2">
        {#each getProviderAccounts(prov.key) as account (account.id)}
          <div class="border-b border-[var(--color-border)] py-2.5 last:border-b-0">
            {#if account.source === 'cli-autodetect' && hasMultipleCliProfiles(prov.key)}
              <SettingsSwitch
                compact
                checked={isAccountSelected(prov.key, account.id)}
                label={account.label}
                description={[
                  'Local profile detected',
                  'Authentication and plan unverified',
                  account.profileDir,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                onchange={() =>
                  providersPane.toggleCliAccount(
                    prov.key,
                    account.id,
                    !isAccountSelected(prov.key, account.id),
                  )}
              />
            {:else if account.source === 'cli-autodetect'}
              <div>
                <div class="text-xs font-semibold text-[var(--color-text-primary)]">
                  {account.label}
                </div>
                <div class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                  Local profile detected · authentication and plan unverified
                </div>
              </div>
            {:else}
              <div class="flex items-start justify-between gap-3">
                <div>
                  <div class="text-xs font-semibold text-[var(--color-text-primary)]">
                    {account.label}
                  </div>
                  <div class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                    {[
                      account.hasApiKey ? 'API key' : null,
                      account.hasAuthToken ? 'Auth token' : null,
                      account.hasBaseUrl ? 'Endpoint URL' : null,
                    ]
                      .filter(Boolean)
                      .join(' • ')}
                  </div>
                </div>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    onclick={() => activateProviderAccount(prov.key, account.id)}
                    disabled={providersStore.accountBusy === `${prov.key}:activate:${account.id}`}
                    class="btn btn-secondary text-[11px] px-2.5 py-1"
                  >
                    {providersStore.accountBusy === `${prov.key}:activate:${account.id}`
                      ? 'Activating...'
                      : 'Activate'}
                  </button>
                  <button
                    type="button"
                    onclick={() => providersPane.openAccountManager(prov.key, account)}
                    class="btn btn-secondary text-[11px] px-2.5 py-1"
                  >
                    Manage
                  </button>
                  <button
                    type="button"
                    onclick={() => deleteProviderAccount(prov.key, account.id)}
                    disabled={providersStore.accountBusy === `${prov.key}:delete:${account.id}`}
                    class="text-[11px] text-[var(--color-error)] hover:opacity-80 font-medium transition-opacity"
                  >
                    {providersStore.accountBusy === `${prov.key}:delete:${account.id}`
                      ? 'Removing...'
                      : 'Delete'}
                  </button>
                </div>
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}

    <div class="space-y-2 pt-2 border-t border-[var(--color-border)]">
      {#if providersStore.usesLocalCliConnection(prov.key)}
        <p class="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
          This provider's accounts are managed by its CLI. Sign in there, then use the check-login
          button above.
        </p>
      {:else}
        <input
          type="text"
          placeholder="Label this saved account"
          bind:value={providersStore.accountLabelInputs[prov.key]}
          class="input w-full text-xs"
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
        {#if providersStore.usesBrowserAuth(prov.key)}
          <p class="text-[11px] text-[var(--color-text-muted)]">
            This provider connects through browser sign-in instead of manual saved credentials.
          </p>
          <button
            type="button"
            onclick={() => providersPane.handleStartBrowserAuth(prov.key)}
            disabled={providersStore.browserAuthBusy === prov.key}
            class="btn btn-primary w-full text-[11px] py-2 shadow-lg shadow-[var(--color-accent)]/10"
          >
            {providersStore.browserAuthBusy === prov.key
              ? isCliExecutionProvider(prov.key)
                ? 'Checking CLI Login…'
                : 'Opening sign-in…'
              : isCliExecutionProvider(prov.key)
                ? providersStore.getCliLoginLabel(prov.key)
                : 'Sign in'}
          </button>
        {:else}
          <div class="flex gap-2">
            <button
              type="button"
              onclick={() => saveProviderAccount(prov.key, false)}
              disabled={providersStore.accountBusy === `${prov.key}:save`}
              class="btn btn-secondary flex-1 text-[11px] py-2"
            >
              {providersStore.accountBusy === `${prov.key}:save` ? 'Saving...' : 'Save Account'}
            </button>
            <button
              type="button"
              onclick={() => saveProviderAccount(prov.key, true)}
              disabled={providersStore.accountBusy === `${prov.key}:save`}
              class="btn btn-primary flex-1 text-[11px] py-2 shadow-lg shadow-[var(--color-accent)]/10"
            >
              {providersStore.accountBusy === `${prov.key}:save`
                ? 'Saving...'
                : 'Save + Activate'}
            </button>
          </div>
        {/if}
      {/if}
    </div>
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
        class="text-[11px] text-[var(--color-text-muted)] transition-opacity duration-150 shrink-0 w-16 text-right"
        class:opacity-0={providersStore.fallbackSaving !== prov.key}
        class:opacity-100={providersStore.fallbackSaving === prov.key}
        aria-hidden={providersStore.fallbackSaving !== prov.key}
      >
        {providersStore.fallbackSaving === prov.key ? 'Saving...' : ''}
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
          class="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] p-2.5 flex items-center gap-2.5 {providersStore
            .fallbackEnabled[prov.key] === true
            ? 'cursor-grab active:cursor-grabbing'
            : 'opacity-60'}"
        >
          <GripVertical size={14} class="text-[var(--color-text-muted)] shrink-0" />
          <span class="text-[11px] font-bold text-[var(--color-accent)] shrink-0 w-5 text-center"
            >{i + 1}</span
          >
          <div class="flex-1 min-w-0">
            <div class="text-xs font-semibold text-[var(--color-text-primary)] truncate">
              {account.label}
            </div>
            <div class="text-[11px] text-[var(--color-text-muted)]">
              {[
                account.hasApiKey ? 'API key' : null,
                account.hasAuthToken ? 'Auth token' : null,
                account.hasBaseUrl ? 'Endpoint URL' : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          <span class="text-xs text-[var(--color-text-muted)] shrink-0"
            >{i === 0 ? '1st' : i === 1 ? '2nd' : i === 2 ? '3rd' : `${i + 1}th`}</span
          >
        </div>
      {/each}
    </div>
  </div>
{/if}
