<script lang="ts">
  import { providersStore, type ProviderListItem } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import {
    awsBannerDismissed,
    bedrocksInputsVisible,
    isBedrock,
    isCliExecutionProvider,
    isDesktopAppProvider,
    isNotion,
    providerCredentialPlaceholder,
    showTokenInput,
  } from './provider-pane-utils';
  import SecretVisibilityToggle from '../SecretVisibilityToggle.svelte';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import Key from 'lucide-svelte/icons/key';
  import Copy from 'lucide-svelte/icons/copy';
  import Check from 'lucide-svelte/icons/check';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import Terminal from 'lucide-svelte/icons/terminal';
  import Trash2 from 'lucide-svelte/icons/trash-2';

  interface Props {
    prov: ProviderListItem;
    status: ReturnType<typeof providersStore.getProviderStatus>;
    caps: ReturnType<typeof providersStore.getProviderCaps>;
  }

  let { prov, status, caps }: Props = $props();
  const { copyToClipboard } = providersStore;

  let copiedInstallCmd = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  async function copyInstallCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      copiedInstallCmd = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copiedInstallCmd = false;
        copyTimer = null;
      }, 2000);
    } catch {
      // Clipboard unavailable (e.g. non-secure context or test env).
    }
  }

  const showCliInstallBox = $derived(
    (isCliExecutionProvider(prov.key) || isDesktopAppProvider(prov.key)) &&
      Boolean(status?.installCommand || status?.credentialUrl),
  );
</script>

<div class="space-y-2">
  {#if bedrocksInputsVisible(prov.key)}
    {@const awsScan = providersStore.awsCredentialScans[prov.key]}
    {#if awsScan?.detected && !awsBannerDismissed(prov.key, providersPane.ignoredAwsScans)}
      <div
        class="rounded-lg border border-[var(--color-info)]/30 bg-[var(--color-info-bg)]/40 px-3 py-2.5"
      >
        <div class="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--color-info)]">
          <Key size={12} />
          AWS credentials detected on the system
        </div>
        <p class="mt-1 text-[11px] leading-relaxed text-[var(--color-text-secondary)]">
          Found via {awsScan.description}. Connect to use the machine's AWS login for Bedrock, or
          enter credentials below to override it.
        </p>
        <div class="mt-2 flex items-center gap-2">
          <button
            type="button"
            onclick={() => providersPane.connectUsingSystemCredentials(prov.key)}
            disabled={providersStore.saving === prov.key}
            class="btn btn-primary flex-1 text-[11px] py-1.5"
            >{providersStore.saving === prov.key ? 'Checking…' : 'Connect'}</button
          >
          <button
            type="button"
            onclick={() => providersPane.ignoreSystemCredentials(prov.key)}
            disabled={providersStore.saving === prov.key}
            class="btn btn-secondary flex-1 text-[11px] py-1.5">Ignore</button
          >
        </div>
      </div>
    {/if}
  {/if}
  {#if caps.supportsApiKey}
    <div class="relative">
      <label class="sr-only" for={`provider-key-${prov.key}`}
        >{isBedrock(prov.key)
          ? 'AWS Access Key ID'
          : isNotion(prov.key)
            ? 'Personal Access Token'
            : 'API Key'}</label
      >
      <input
        id={`provider-key-${prov.key}`}
        type={providersPane.secretInputType(`provider-key-${prov.key}`)}
        placeholder={providerCredentialPlaceholder(prov.key, prov.label, 'apiKey')}
        bind:value={providersStore.keyInputs[prov.key]}
        class="input w-full text-xs"
        style="padding-right: 2.75rem;"
        onkeydown={(e) => e.key === 'Enter' && providersPane.handleConnectProvider(prov.key)}
      />
      <SecretVisibilityToggle
        visible={providersPane.visibleSecrets[`provider-key-${prov.key}`] === true}
        label={providersPane.visibleSecrets[`provider-key-${prov.key}`]
          ? isNotion(prov.key)
            ? 'Hide token'
            : 'Hide API key'
          : isNotion(prov.key)
            ? 'Show token'
            : 'Show API key'}
        title={providersPane.visibleSecrets[`provider-key-${prov.key}`]
          ? isNotion(prov.key)
            ? 'Hide token'
            : 'Hide API key'
          : isNotion(prov.key)
            ? 'Show token'
            : 'Show API key'}
        ontoggle={() => providersPane.toggleSecretVisibility(`provider-key-${prov.key}`)}
      />
    </div>
    {#if status?.credentialUrl}
      <div class="text-right">
        <a
          href={status.credentialUrl}
          target="_blank"
          rel="noreferrer"
          class="text-[11px] text-[var(--color-accent)] hover:underline"
          >{isNotion(prov.key) ? 'Get PAT' : 'Get API key'}</a
        >
      </div>
    {/if}
  {/if}
  {#if showTokenInput(prov.key, caps)}
    <div class="relative">
      <label class="sr-only" for={`provider-token-${prov.key}`}
        >{isBedrock(prov.key) ? 'Secret Access Key' : 'Auth Token'}</label
      >
      <input
        id={`provider-token-${prov.key}`}
        type={providersPane.secretInputType(`provider-token-${prov.key}`)}
        placeholder={providerCredentialPlaceholder(prov.key, prov.label, 'authToken')}
        bind:value={providersStore.tokenInputs[prov.key]}
        class="input w-full pr-11 text-xs"
        onkeydown={(e) => e.key === 'Enter' && providersPane.handleConnectProvider(prov.key)}
      />
      <SecretVisibilityToggle
        visible={providersPane.visibleSecrets[`provider-token-${prov.key}`] === true}
        label={providersPane.visibleSecrets[`provider-token-${prov.key}`]
          ? 'Hide auth token'
          : 'Show auth token'}
        ontoggle={() => providersPane.toggleSecretVisibility(`provider-token-${prov.key}`)}
      />
    </div>
  {/if}
  {#if isBedrock(prov.key)}
    <label class="settings-field-label" for={`provider-aws-region-${prov.key}`}>AWS Region</label>
    <input
      id={`provider-aws-region-${prov.key}`}
      type="text"
      placeholder="e.g. us-east-1 (default)"
      bind:value={providersStore.awsRegionInputs[prov.key]}
      class="input w-full text-xs"
      onkeydown={(e) => e.key === 'Enter' && providersPane.handleConnectProvider(prov.key)}
    />
    <label class="settings-field-label" for={`provider-aws-session-${prov.key}`}
      >Session Token <span class="normal-case opacity-70">(optional, for temporary keys)</span
      ></label
    >
    <div class="relative">
      <input
        id={`provider-aws-session-${prov.key}`}
        type={providersPane.secretInputType(`provider-aws-session-${prov.key}`)}
        placeholder="AWS session token"
        bind:value={providersStore.awsSessionTokenInputs[prov.key]}
        class="input w-full pr-11 text-xs"
        onkeydown={(e) => e.key === 'Enter' && providersPane.handleConnectProvider(prov.key)}
      />
      <SecretVisibilityToggle
        visible={providersPane.visibleSecrets[`provider-aws-session-${prov.key}`] === true}
        label={providersPane.visibleSecrets[`provider-aws-session-${prov.key}`]
          ? 'Hide session token'
          : 'Show session token'}
        ontoggle={() => providersPane.toggleSecretVisibility(`provider-aws-session-${prov.key}`)}
      />
    </div>
  {/if}
  {#if caps.requiresBaseUrl}
    <label class="settings-field-label" for={`provider-url-${prov.key}`}>Endpoint URL</label>
    <input
      id={`provider-url-${prov.key}`}
      type="text"
      placeholder={caps.baseUrlPlaceholder ?? 'https://...'}
      bind:value={providersStore.urlInputs[prov.key]}
      class="input w-full text-xs"
      onkeydown={(e) => e.key === 'Enter' && providersPane.handleConnectProvider(prov.key)}
    />
  {/if}
  {#if caps.requiresDeployment}
    <label class="settings-field-label" for={`provider-deployment-${prov.key}`}
      >{prov.key === 'sapai' ? 'Deployment ID' : 'Deployment name'}</label
    >
    <input
      id={`provider-deployment-${prov.key}`}
      type="text"
      placeholder={prov.key === 'sapai'
        ? 'SAP AI Core deployment ID'
        : 'Azure OpenAI deployment name'}
      bind:value={providersStore.deploymentInputs[prov.key]}
      class="input w-full text-xs"
      onkeydown={(e) => e.key === 'Enter' && providersPane.handleConnectProvider(prov.key)}
    />
    <p class="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
      {prov.key === 'sapai'
        ? 'Use the deployed AI Core resource ID, not a foundation-model catalog ID.'
        : 'Use the deployment name from Azure OpenAI, not the base model ID shown in the model catalog.'}
    </p>
  {/if}
  {#if providersStore.usesBrowserAuth(prov.key)}
    <div
      class="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)]/80 p-3 space-y-2"
    >
      {#if providersStore.browserAuthMessages[prov.key]}
        <p class="text-[11px] text-[var(--color-text-muted)]">
          {providersStore.browserAuthMessages[prov.key]}
        </p>
      {/if}
      <!-- One shared device-code panel for every device-code
   provider — identical copy, code, copy-button, and
   waiting line, so no provider gets a lesser flow. -->
      {#if prov.key === 'copilot' || prov.key === 'kimicode' || prov.key === 'codex-auth'}
        {@const deviceAuth =
          prov.key === 'copilot'
            ? providersStore.copilotDeviceAuth
            : prov.key === 'kimicode'
              ? providersStore.kimicodeDeviceAuth
              : providersStore.codexDeviceAuth}
        {#if deviceAuth}
          {@const userCode = deviceAuth.userCode}
          <div
            class="rounded-md bg-[var(--color-surface-2)] px-2.5 py-2 text-[11px] text-[var(--color-text-secondary)]"
          >
            <div class="font-medium text-[var(--color-text-primary)]">
              {prov.key === 'codex-auth'
                ? 'ChatGPT sign-in is waiting for approval.'
                : `${providersStore.getProviderDisplayLabel(prov.key)} sign-in needs approval.`}
            </div>
            <div class="mt-1">The browser was opened automatically.</div>
            {#if prov.key !== 'codex-auth'}
              <div>Paste this code if you're asked for it.</div>
              <div class="mt-2 flex items-center gap-2">
                <span>Code:</span>
                <span class="font-semibold tracking-[0.18em] text-[var(--color-text-primary)]"
                  >{userCode}</span
                >
                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded border border-[var(--color-border)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--color-surface-3)]"
                  onclick={() => copyToClipboard(userCode, 'deviceCode')}
                >
                  <Copy size={10} />
                  {providersStore.copiedDeviceCode === userCode ? 'Copied' : 'Copy code'}
                </button>
              </div>
              {#if deviceAuth.verificationUri}
                <div class="mt-1 break-all">
                  {deviceAuth.verificationUri}
                </div>
              {/if}
            {/if}
            <div class="mt-2 text-[11px] text-[var(--color-text-muted)]">
              {prov.key === 'codex-auth'
                ? 'Waiting for ChatGPT sign-in to complete…'
                : `Waiting for ${providersStore.getProviderDisplayLabel(prov.key)} approval to complete…`}
            </div>
          </div>
        {/if}
      {/if}
      <div class="flex gap-2">
        <button
          type="button"
          onclick={() => providersPane.handleStartBrowserAuth(prov.key)}
          disabled={providersStore.browserAuthBusy === prov.key}
          class="btn btn-secondary flex-1 text-[11px] py-2"
        >
          {providersStore.browserAuthBusy === prov.key &&
          !providersStore.browserAuthPending[prov.key]
            ? 'Opening sign-in…'
            : prov.key === 'codex-auth'
              ? providersStore.browserAuthPending[prov.key]
                ? 'Restart sign-in'
                : 'Continue with ChatGPT'
              : providersStore.browserAuthPending[prov.key] &&
                  (prov.key === 'copilot' || prov.key === 'kimicode')
                ? 'Restart sign-in'
                : 'Sign in'}
        </button>
        {#if providersStore.browserAuthPending[prov.key] && prov.key !== 'copilot' && prov.key !== 'kimicode' && prov.key !== 'codex-auth'}
          <button
            type="button"
            onclick={() => providersPane.handleFinishBrowserAuth(prov.key)}
            disabled={providersStore.browserAuthBusy === prov.key}
            class="btn btn-primary flex-1 text-[11px] py-2 shadow-lg shadow-[var(--color-accent)]/10"
          >
            {providersStore.browserAuthBusy === prov.key &&
            providersStore.browserAuthPending[prov.key]
              ? 'Checking...'
              : 'I Finished Sign-In'}
          </button>
        {/if}
      </div>
      {#if prov.key === 'codex-auth'}
        <p class="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
          Signs in with your ChatGPT plan and sends requests straight to OpenAI's Responses API.
          Koryphaios runs its own tools, so the Codex CLI is not used. ChatGPT plan usage and limits
          apply in <a
            href="https://chatgpt.com/settings/usage"
            target="_blank"
            rel="noreferrer"
            class="text-[var(--color-accent)] hover:underline">ChatGPT settings → Usage</a
          >.
        </p>
      {/if}
    </div>
  {/if}
  {#if showCliInstallBox}
    <div
      class="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)]/80 p-2.5 space-y-2"
    >
      <div class="flex items-center justify-between gap-2">
        <span
          class="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--color-text-secondary)]"
        >
          <Terminal size={11} class="shrink-0 opacity-75" />
          {isDesktopAppProvider(prov.key) ? 'Install desktop app' : 'Install CLI'}
        </span>
        {#if status?.credentialUrl}
          <a
            href={status.credentialUrl}
            target="_blank"
            rel="noreferrer"
            class="inline-flex items-center gap-1 text-[11px] text-[var(--color-accent)] hover:underline"
          >
            {status?.installCommand
              ? 'Docs'
              : isDesktopAppProvider(prov.key)
                ? 'Download desktop app'
                : 'Download CLI'}
            <ExternalLink size={10} class="shrink-0" />
          </a>
        {/if}
      </div>
      {#if status?.installCommand}
        <div
          class="flex items-center gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-1)] px-2.5 py-1.5"
        >
          <code
            class="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-[var(--color-text-primary)] select-all"
            >{status.installCommand}</code
          >
          <button
            type="button"
            onclick={() => copyInstallCommand(status.installCommand!)}
            class="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-surface-3)]"
            title="Copy install command"
          >
            {#if copiedInstallCmd}
              <Check size={11} class="text-[var(--color-success)]" />
              Copied
            {:else}
              <Copy size={11} />
              Copy install command
            {/if}
          </button>
        </div>
      {/if}
    </div>
  {/if}
  {#if providersStore.usesLocalCliConnection(prov.key) && prov.key === 'freebuff'}
    <p class="text-[11px] leading-relaxed text-[var(--color-text-muted)]">
      Manual Freebuff terminal is a separate local utility using your CLI login; it does not connect or verify Freebuff for in-chat model requests.
      The experimental in-chat managed provider uses an isolated runtime (Docker/Colima on macOS and Docker on Windows).
      Its unattended execution is not verified. A connection check does not prove successful in-chat inference.
    </p>
  {/if}
  {#if providersStore.usesBrowserAuth(prov.key) && caps.supportsApiKey}
    <div class="flex items-center gap-3 py-1">
      <div class="flex-1 border-t border-[var(--color-border)]"></div>
      <span class="text-xs font-medium text-[var(--color-text-secondary)]">Alternative sign-in</span>
      <div class="flex-1 border-t border-[var(--color-border)]"></div>
    </div>
    <button
      type="button"
      onclick={() => providersPane.handleConnectProvider(prov.key)}
      disabled={providersStore.saving === prov.key}
      class="btn btn-primary w-full text-xs py-2 shadow-lg shadow-[var(--color-accent)]/10"
      >{providersStore.saving === prov.key ? 'Testing...' : 'Connect'}</button
    >
  {:else if !providersStore.usesBrowserAuth(prov.key)}
    <button
      type="button"
      onclick={() => providersPane.handleConnectProvider(prov.key)}
      disabled={providersStore.saving === prov.key}
      class="btn btn-primary w-full text-xs py-2 shadow-lg shadow-[var(--color-accent)]/10"
      >{providersStore.saving === prov.key
        ? providersStore.usesLocalCliConnection(prov.key)
          ? prov.key === 'freebuff'
            ? 'Preparing Freebuff…'
            : isDesktopAppProvider(prov.key)
              ? 'Checking desktop app…'
              : 'Checking CLI…'
          : 'Connecting…'
        : providersStore.usesLocalCliConnection(prov.key)
          ? providersStore.getLocalCliConnectLabel(prov.key)
          : 'Connect'}</button
    >
  {/if}
  {#if prov.key.startsWith('custom:')}
    <button
      type="button"
      onclick={() => providersPane.deleteCustomProvider(prov.key)}
      class="btn btn-ghost w-full text-[11px] py-1.5 mt-1 text-[var(--color-error)] hover:bg-[var(--color-error-bg)] flex items-center justify-center gap-1.5"
    >
      <Trash2 size={12} /> Remove this custom provider
    </button>
  {/if}
  {#if providersStore.connectErrors[prov.key]}
    <div
      class="flex items-start gap-2 rounded-lg border border-[var(--color-error)] bg-[var(--color-error-bg)] px-3 py-2 text-xs text-[var(--color-error)]"
    >
      <AlertTriangle size={14} class="shrink-0 mt-0.5" />
      <span class="flex-1">{providersStore.connectErrors[prov.key]}</span>
    </div>
  {/if}
</div>
