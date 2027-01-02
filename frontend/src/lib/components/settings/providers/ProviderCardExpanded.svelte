<script lang="ts">
  import { needsModelReselection } from '$lib/utils/model-config';
  import { providersStore, type ProviderListItem } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import { settingsShell } from '../settings-shell-state.svelte';
  import {
    contextWindowOptionsFor,
    contextWindowRangeFor,
    contextWindowRangeSelectOptions,
    contextWindowRangeValueFor,
    contextWindowSelectOptions,
    contextWindowValueFor,
    isCliExecutionProvider,
    isDesktopAppProvider,
  } from './provider-pane-utils';
  import ProviderExecutionModes from '../../ProviderExecutionModes.svelte';
  import FreebuffBalance from '../../FreebuffBalance.svelte';
  import KorySelect from '../../KorySelect.svelte';
  import ProviderActionLabel from './ProviderActionLabel.svelte';
  import ProviderCredentialSection from './ProviderCredentialSection.svelte';
  import ProviderAccountsSection from './ProviderAccountsSection.svelte';
  import ProviderCapabilityCatalog from './ProviderCapabilityCatalog.svelte';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import ImagePlus from 'lucide-svelte/icons/image-plus';

  interface Props {
    prov: ProviderListItem;
    status: ReturnType<typeof providersStore.getProviderStatus>;
    badge: string | null;
  }

  let { prov, status, badge }: Props = $props();
  const caps = $derived(providersStore.getProviderCaps(prov.key));
  const recoverSelection = $derived(!!status?.enabled && needsModelReselection(status));
  const configurationBlocked = $derived(status?.configurationBlocked === true);
  const isCustomProvider = $derived(prov.key.startsWith('custom:'));
  const isAcpProvider = $derived(prov.key.startsWith('acp:'));
  const currentCustomIcon = $derived(
    isCustomProvider ? providersStore.getCustomProviderIcon(prov.key) : undefined,
  );
  const contextWindowRange = $derived(contextWindowRangeFor(status));
</script>

<div id={`provider-details-${prov.key}`} class="provider-details space-y-2 px-2 pb-4 pt-2 sm:pl-13">
  {#if badge && !isAcpProvider && !isCliExecutionProvider(prov.key) && !isDesktopAppProvider(prov.key)}
    <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span
        class={`inline-flex items-center gap-1 px-1.5 py-px rounded-full text-[11px] font-medium ${
          status?.deployment === 'cloud'
            ? 'bg-[var(--color-info-bg)] text-[var(--color-info)]'
            : status?.deployment === 'hybrid'
              ? 'bg-[var(--color-warning-bg)] text-[var(--color-warning)]'
              : status?.deployment === 'local'
                ? 'bg-[var(--color-success-bg)] text-[var(--color-success)]'
                : 'bg-[var(--color-surface-3)] text-[var(--color-text-secondary)]'
        }`}
      >
        {badge}
      </span>
    </div>
  {/if}
  <ProviderExecutionModes capabilities={status?.execution} />
  {#if contextWindowOptionsFor(status).length >= 2}
    <div class="px-1 pt-1">
      <KorySelect
        value={contextWindowValueFor(status)}
        label="Context window"
        description="Real context tiers reported by this provider's models. Maximum is the default; a smaller tier reduces the session budget."
        options={contextWindowSelectOptions(status)}
        onchange={(value) => providersPane.handleContextWindowChange(prov.key, value)}
      />
    </div>
  {:else if contextWindowRange}
    <div class="px-1 pt-1">
      <KorySelect
        value={contextWindowRangeValueFor(status)}
        label="Context window"
        description={contextWindowRange.description ??
          'Override the context window in tokens. Provider default uses each model\u2019s built-in window.'}
        options={contextWindowRangeSelectOptions(status)}
        allowCustom
        customLabel="Custom token budget"
        customPlaceholder="Tokens (e.g. 500000)"
        onchange={(value) => providersPane.handleContextWindowChange(prov.key, value)}
      />
    </div>
  {/if}
  {#if isAcpProvider}
    <p class="text-xs leading-relaxed text-[var(--color-text-muted)]">
      ACP setup, environment access and capability probes live under ACP agents. Agent-specific authentication belongs to that agent’s own configuration, not generic provider credentials.
    </p>
    <div class="provider-actions">
      <button type="button" class="btn btn-secondary" onclick={()=>settingsShell.selectProvidersView('acp')}>Manage ACP agent</button>
      {#if status && (recoverSelection || (status.connectionState === 'verified' && !status.hideModelSelector))}
        <button type="button" class="btn btn-secondary" onclick={()=>providersPane.openModelSelector(status)}>Manage Models</button>
      {/if}
    </div>
    {#if status?.offlineReason || status?.verificationError || status?.error}
      <p class="text-xs text-[var(--color-text-muted)]">{status.offlineReason ?? status.verificationError ?? status.error}</p>
    {/if}
  {:else if !configurationBlocked && status && ((status.credentialDetected ?? status.authenticated) || recoverSelection)}
    <!-- The action buttons lead the block, on one horizontal
     row: "Run safe check" sits beside "Manage Models". The
     grey text below explains the state they act on, so it
     must never render above the controls. -->
    <div class="provider-actions">
      {#if providersStore.usesLocalCliConnection(prov.key)}
        <button
          type="button"
          onclick={() => providersPane.handleConnectProvider(prov.key)}
          disabled={providersStore.saving === prov.key}
          aria-busy={providersStore.saving === prov.key}
          class="btn btn-secondary"
          ><ProviderActionLabel
            busy={providersStore.saving === prov.key}
            idle={providersStore.getLocalCliConnectLabel(prov.key)}
          /></button
        >
      {:else if status.connectionState !== 'verified'}
        <button
          type="button"
          onclick={() => providersPane.handleConnectProvider(prov.key)}
          disabled={providersStore.saving === prov.key}
          aria-busy={providersStore.saving === prov.key}
          class="btn btn-secondary"
          ><ProviderActionLabel
            busy={providersStore.saving === prov.key}
            idle="Run safe check"
          /></button
        >
      {/if}
      {#if recoverSelection || ((status.connectionState === 'verified' || (status.connectionState === 'detected' && status.verificationScope === 'catalog' && (status.allAvailableModels?.length ?? 0) > 0)) && !status.hideModelSelector)}
        <button
          type="button"
          onclick={() => providersPane.openModelSelector(status)}
          class="btn btn-secondary">Manage Models</button
        >
      {/if}
      {#if isCustomProvider}
        <button
          type="button"
          onclick={() => providersPane.openCustomIconEditor(prov.key, status?.label ?? prov.label)}
          class="btn btn-secondary provider-icon-button"
          title={currentCustomIcon ? 'Edit provider icon' : 'Add provider icon'}
          aria-label={currentCustomIcon ? 'Edit provider icon' : 'Add provider icon'}
        >
          <ImagePlus size={14} />
        </button>
      {/if}
      {#if caps.supportsApiKey && !providersStore.usesBrowserAuth(prov.key)}
        <button
          type="button"
          onclick={() => providersPane.requestRotateKey(prov.key, 'apiKey')}
          class="inline-flex items-center gap-1 text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] font-medium transition-colors"
          title="Replace the stored API key without disconnecting"
        >
          <RotateCcw size={10} /> Rotate key
        </button>
      {/if}
      <button
        type="button"
        onclick={() => providersStore.disconnectProvider(prov.key)}
        class="text-[var(--color-error)] hover:opacity-80 font-medium transition-opacity"
        >Disconnect</button
      >
    </div>
    {#if status?.enabled && status?.offlineReason}
      <div
        class="mt-2 flex items-start gap-2 rounded-lg border border-[var(--color-warning)] bg-[var(--color-warning-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--color-warning)]"
      >
        <AlertTriangle size={14} class="mt-0.5 shrink-0" />
        <span>{status.offlineReason}</span>
      </div>
    {:else if status?.connectionState === 'failed'}
      <div class="text-xs leading-relaxed text-[var(--color-text-muted)]">
        Connection failed{status.verificationError ? `: ${status.verificationError}` : '.'}
      </div>
    {:else if status?.error}
      <div
        class="mt-2 flex items-start gap-2 rounded-lg border border-[var(--color-error)] bg-[var(--color-error-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--color-error)]"
      >
        <AlertTriangle size={14} class="mt-0.5 shrink-0" />
        <span>
          {status.error}
          {#if status.modelCatalogUrl}
            <span class="mt-1 block text-[11px] opacity-80"
              >Model catalog: {status.modelCatalogUrl}</span
            >
          {/if}
        </span>
      </div>
    {:else if status?.connectionState === 'detected' && status?.verificationScope === 'catalog'}
      <div class="text-xs leading-relaxed text-[var(--color-text-muted)]">
        Catalog verified · inference checks on first use.
      </div>
    {:else if status?.connectionState !== 'verified'}
      <div class="text-xs leading-relaxed text-[var(--color-text-muted)]">Not connected.</div>
    {/if}
    {#if prov.key === 'freebuff'}
      {#each providersPane.freebuffAccountRows as row (`freebuff-hours:${row.accountId}`)}
        <FreebuffBalance account={row.snapshot} variant="compact" />
      {/each}
    {/if}
  {:else if configurationBlocked}
    <div
      class="flex items-start gap-2 rounded-lg border border-[var(--color-warning)] bg-[var(--color-warning-bg)] px-3 py-2 text-xs text-[var(--color-warning)]"
    >
      <AlertTriangle size={14} class="mt-0.5 shrink-0" /><span>{status?.error}</span>
    </div>
    {#if providersStore.accountsLoading[prov.key]}
      <p class="text-[11px] text-[var(--color-text-muted)]">Checking for preserved credentials…</p>
    {:else if providersStore.getProviderAccounts(prov.key).some((account) => account.source !== 'cli-autodetect')}
      <div
        class="flex items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)]/70 p-3"
      >
        <p class="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
          Credential present · unverified. It is preserved but cannot activate this unavailable
          adapter.
        </p>
        <button
          type="button"
          onclick={() => providersStore.disconnectProvider(prov.key)}
          class="shrink-0 text-[11px] font-medium text-[var(--color-error)] transition-opacity hover:opacity-80"
          >Remove saved credentials</button
        >
      </div>
    {/if}
  {:else}
    <ProviderCredentialSection {prov} {status} {caps} />
  {/if}
  {#if !isAcpProvider}
    <ProviderAccountsSection {prov} {status} {caps} {configurationBlocked} />
    <ProviderCapabilityCatalog
      provider={prov.key}
      accountId={status?.activeAccountId}
      endpointVersion={status?.endpointUrl}
      verifiedAt={status?.verifiedAt}
    />
  {/if}
</div>

<style>
  .provider-details {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .provider-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .provider-actions > button {
    flex: 0 0 auto;
    min-height: 34px;
    padding: 6px 12px;
    font-size: 12px;
    line-height: 20px;
    white-space: nowrap;
    transition:
      background-color 150ms ease,
      border-color 150ms ease,
      color 150ms ease;
  }
  .provider-actions > .provider-icon-button {
    width: 34px;
    padding-inline: 6px;
  }
  .provider-actions > button:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }
</style>
