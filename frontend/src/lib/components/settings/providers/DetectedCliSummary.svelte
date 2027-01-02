<script lang="ts">
  import { providersStore } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import { isDesktopAppProvider } from './provider-pane-utils';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
</script>

<!-- Detected on your system — presence is not an authentication verdict. -->
<div class="border-y border-[var(--color-border)] py-3">
  <div class="flex items-center justify-between mb-3">
    <span class="text-sm font-semibold text-[var(--color-text-primary)]"
      >Detected on your system</span
    >
    <div class="flex items-center gap-2">
      <span class="text-[11px] text-[var(--color-text-muted)]"
        >Local files and executables only</span
      >
      <button
        type="button"
        class="p-1 rounded-md transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        title="Re-check providers and installed apps"
        aria-label="Re-check providers and installed apps"
        onclick={providersPane.refreshProviderSection}
      >
        <RefreshCw size={12} />
      </button>
    </div>
  </div>
  <div class="space-y-2.5">
    {#each providersPane.installedClis as cli (cli.id)}
      {@const cliProviderStatus = cli.provider
        ? providersStore.getProviderStatus(cli.provider)
        : undefined}
      <div class="flex items-start gap-3">
        <span
          class="mt-1.5 h-2 w-2 rounded-full flex-shrink-0"
          style="background: {cliProviderStatus?.connectionState === 'verified'
            ? 'var(--color-success)'
            : (cli.loginDetected ?? cli.loggedIn)
              ? 'var(--color-warning)'
              : 'var(--color-text-muted)'};"
        ></span>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-sm font-medium text-[var(--color-text-primary)]"
              >{cli.displayName}</span
            >
            {#if cliProviderStatus?.connectionState === 'verified'}
              <span
                class="text-[11px] px-1.5 py-0.5 rounded-full font-medium"
                style="background: var(--color-success-bg); color: var(--color-success);"
                >Connected · {cli.provider && isDesktopAppProvider(cli.provider)
                  ? 'Desktop verified'
                  : 'CLI verified'}</span
              >
            {:else if cli.autoEnabled}
              <span
                class="text-[11px] px-1.5 py-0.5 rounded-full font-medium"
                style="background: var(--color-warning-bg); color: var(--color-warning);"
                >Login detected · connection pending</span
              >
            {:else if cli.loginDetected ?? cli.loggedIn}
              <span
                class="text-[11px] px-1.5 py-0.5 rounded-full font-medium"
                style="background: var(--color-warning-bg); color: var(--color-warning);"
                >Login material detected · check below</span
              >
            {:else}
              <span class="text-[11px] text-[var(--color-text-muted)]"
                >Installed · no login material detected</span
              >
            {/if}
            {#if cli.nativeResearch}
              <span
                class="text-[11px] px-1.5 py-0.5 rounded-full font-medium"
                style="background: {cli.nativeResearch.eligible
                  ? 'var(--color-success-bg)'
                  : 'var(--color-surface-3)'}; color: {cli.nativeResearch.eligible
                  ? 'var(--color-success)'
                  : 'var(--color-text-muted)'};"
                title={cli.nativeResearch.reason}
              >
                {cli.nativeResearch.eligible ? 'Native research ready' : 'Native research blocked'}
              </span>
            {/if}
          </div>
          <p class="text-[11px] text-[var(--color-text-muted)] leading-relaxed mt-0.5">
            {cli.note}
            {#if cli.nativeResearch}
              <span class="block mt-0.5">Research: {cli.nativeResearch.reason}.</span>
            {/if}
            {#if cli.docsUrl && !cli.autoEnabled}
              <a
                href={cli.docsUrl}
                target="_blank"
                rel="noreferrer"
                class="underline hover:text-[var(--color-accent)]">Setup guide</a
              >
            {/if}
          </p>
        </div>
      </div>
    {/each}
  </div>
</div>
