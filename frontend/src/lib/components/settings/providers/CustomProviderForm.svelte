<script lang="ts">
  /**
   * "Add a custom provider" — the collapsed call-to-action and the expanded
   * bring-your-own-endpoint form. Form state lives in `providersPane` so it
   * survives closing and reopening Settings.
   */
  import { providersStore } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import CustomProviderIconEditor from '../CustomProviderIconEditor.svelte';
  import KorySelect from '../../KorySelect.svelte';
  import SecretVisibilityToggle from '../SecretVisibilityToggle.svelte';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import ImageIcon from 'lucide-svelte/icons/image';
  import Plus from 'lucide-svelte/icons/plus';
  import Terminal from 'lucide-svelte/icons/terminal';
  let {showTrigger=true,onOpenAcp}:{showTrigger?:boolean;onOpenAcp?:()=>void}=$props();
</script>

{#if !providersPane.showAddCustom}
  {#if showTrigger}<button
    type="button"
    onclick={() => (providersPane.showAddCustom = true)}
    class="group flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--color-surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/50"
  >
    <div class="flex items-center gap-2">
      <Plus size={16} class="shrink-0" style="color: var(--color-accent);" />
      <span
        class="text-sm font-semibold text-[var(--color-text-primary)] transition-colors duration-150 group-hover:text-[var(--color-accent)]"
        >Add a custom provider</span
      >
    </div>
    <span
      class="text-[11px] text-[var(--color-text-muted)] transition-colors duration-150 group-hover:text-[var(--color-text-secondary)]"
      >OpenAI compatible &amp; more</span
    >
  </button>{/if}
{:else}
  <section class="border-y border-[var(--color-border)] py-4">
    <button
      type="button"
      onclick={() => {
        providersPane.resetCustomProviderForm();
        providersPane.showAddCustom = false;
      }}
      class="group flex w-full items-center justify-between text-left"
    >
      <div class="flex items-center gap-2">
        <Plus size={16} class="shrink-0" style="color: var(--color-accent);" />
        <span class="text-sm font-semibold text-[var(--color-text-primary)]"
          >Add a custom provider</span
        >
      </div>
      <span class="text-[11px] text-[var(--color-text-muted)]">Close</span>
    </button>
    <div class="mt-4 space-y-3 border-t border-[var(--color-border)] pt-4">
      <p class="text-[11px] text-[var(--color-text-muted)] leading-relaxed">
        Connect an OpenAI-, Anthropic-, Gemini-, Ollama-, or Cohere-compatible endpoint. Koryphaios detects or uses the selected format
        and checks <code>/models</code> before saving. Catalog access does not verify inference,
        entitlement, or quota; those are checked on first use.
        {#if !providersPane.setupRequest}
          If discovery is unsupported, you can save with manual model IDs.
        {/if}
      </p>
      {#if !providersPane.setupRequest}
        <div class="space-y-1">
          <KorySelect label="Endpoint type" value={providersPane.customForm.adapter || providersPane.customForm.kind}
            options={[
              {value:'',label:'Auto-detect (recommended)'},
              {value:'openai',label:'OpenAI compatible'},
              {value:'anthropic',label:'Anthropic compatible'},
              {value:'gemini',label:'Gemini compatible'},
              {value:'ollama',label:'Ollama native'},
              {value:'cohere',label:'Cohere v2 native'},
            ]} onchange={providersPane.selectCustomProtocol} disabled={providersStore.addingCustom} />
          {#if onOpenAcp}<button type="button" class="text-xs text-[var(--color-accent)] hover:underline" onclick={onOpenAcp}>Add an ACP agent instead (command and arguments)</button>{/if}
        </div>
      {/if}
      <div class="space-y-1">
        <label class="settings-field-label" for="custom-label">Display name</label>
        <input
          id="custom-label"
          type="text"
          placeholder="My LLM"
          bind:value={providersPane.customForm.label}
          class="input w-full text-xs"
        />
      </div>
      <div class="space-y-1">
        <label class="settings-field-label" for="custom-url">Base URL</label>
        <input
          id="custom-url"
          type="text"
          placeholder="https://api.example.com/v1"
          bind:value={providersPane.customForm.baseUrl}
          class="input w-full text-xs"
        />
      </div>
      {#if providersPane.setupRequest}
        <p class="break-all text-xs text-[var(--color-text-primary)]">
          Kory suggested this endpoint. Confirm you trust
          <strong>{providersPane.customForm.baseUrl}</strong> before entering credentials.
          {#if providersPane.setupRequest.kind}
            Requested format is {providersPane.setupRequest.kind}.
          {/if}
        </p>
      {/if}
      <div class="space-y-1">
        <label class="settings-field-label" for="custom-key"
          >API key <span class="opacity-60 normal-case"
            >(optional. Leave blank if not required)</span
          ></label
        >
        <div class="relative">
          <input
            id="custom-key"
            type={providersPane.secretInputType('custom-key')}
            placeholder="sk-..."
            bind:value={providersPane.customForm.apiKey}
            class="input w-full text-xs"
            style="padding-right: 2.75rem;"
          />
          <SecretVisibilityToggle
            visible={providersPane.visibleSecrets['custom-key'] === true}
            label={providersPane.visibleSecrets['custom-key'] ? 'Hide API key' : 'Show API key'}
            title={providersPane.visibleSecrets['custom-key'] ? 'Hide API key' : 'Show API key'}
            ontoggle={() => providersPane.toggleSecretVisibility('custom-key')}
          />
        </div>
      </div>
      {#if !providersPane.setupRequest}
        <div class="space-y-1">
          <label class="settings-field-label" for="custom-models"
            >Models <span class="opacity-60 normal-case">(optional, comma-separated)</span></label
          >
          <input
            id="custom-models"
            type="text"
            placeholder="my model a, my model b. Or leave blank to fetch automatically"
            bind:value={providersPane.customForm.models}
            class="input w-full text-xs"
          />
        </div>
      {/if}
      <div class="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)]">
        <button
          type="button"
          onclick={() => (providersPane.showCustomAdvanced = !providersPane.showCustomAdvanced)}
          aria-expanded={providersPane.showCustomAdvanced}
          aria-controls="custom-advanced-section"
          class="flex w-full items-center justify-between px-3 py-2.5 text-left transition-colors hover:bg-[var(--color-surface-3)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/50 rounded-xl"
        >
          <span class="flex items-center gap-2 text-xs font-medium text-[var(--color-text-primary)]">
            <Terminal size={14} /> Advanced
          </span>
          <ChevronDown
            size={15}
            class="text-[var(--color-text-muted)] transition-transform duration-200 ease-out"
            style={providersPane.showCustomAdvanced
              ? 'transform: rotate(180deg);'
              : 'transform: rotate(0deg);'}
          />
        </button>
        <div
          id="custom-advanced-section"
          class="grid transition-[grid-template-rows] duration-200 ease-out"
          style={providersPane.showCustomAdvanced
            ? 'grid-template-rows: 1fr;'
            : 'grid-template-rows: 0fr;'}
        >
          <div class="overflow-hidden" inert={!providersPane.showCustomAdvanced}>
            <div class="space-y-1 px-3 pb-3">
              <label class="settings-field-label" for="custom-headers"
                >Custom headers <span class="opacity-60 normal-case">(optional)</span></label
              >
              <textarea
                id="custom-headers"
                rows="3"
                placeholder="x-openclaw-model: my-model"
                bind:value={providersPane.customForm.headers}
                class="input w-full text-xs"
              ></textarea>
              <p class="text-[11px] text-[var(--color-text-muted)] leading-relaxed">
                One per line, Name: Value. Sent with every request to this endpoint.
              </p>
            </div>
          </div>
        </div>
      </div>
      {#if providersPane.showNewCustomIconEditor}
        <CustomProviderIconEditor
          id="new-custom-provider-icon"
          onchange={(selection) => (providersPane.newCustomIconSelection = selection)}
          onerror={(message) => (providersPane.customAddError = message)}
        />
      {:else}
        <button
          type="button"
          onclick={() => (providersPane.showNewCustomIconEditor = true)}
          class="flex w-full items-center justify-between rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2.5 text-left transition-colors hover:border-[var(--color-accent)]/50 hover:bg-[var(--color-surface-3)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/50"
        >
          <span
            class="flex items-center gap-2 text-xs font-medium text-[var(--color-text-primary)]"
          >
            <ImageIcon size={14} /> Add a custom icon
          </span>
          <span class="text-[11px] text-[var(--color-text-muted)]">Optional</span>
        </button>
      {/if}

      {#if providersPane.customAddError}
        <div
          role="alert"
          class="flex items-start gap-2 rounded-xl border border-[var(--color-error)]/40 bg-[var(--color-error-bg)] px-3 py-2.5 text-xs leading-relaxed text-[var(--color-error)]"
        >
          <AlertTriangle size={14} class="mt-0.5 shrink-0" />
          <div class="space-y-1">
            <p>{providersPane.customAddError}</p>
            {#if providersPane.customRequiresManualModels}
              <p class="text-[11px] opacity-85">
                Add at least one model ID above to enable the explicit unverified path.
              </p>
            {/if}
          </div>
        </div>
      {/if}

      <div class="space-y-2">
        <button
          type="button"
          onclick={() => providersPane.addCustomProvider(false)}
          disabled={providersStore.addingCustom}
          class="btn btn-primary w-full text-xs py-2"
          >{providersStore.addingCustom
            ? 'Checking endpoint…'
            : 'Check catalog & add provider'}</button
        >
        {#if providersPane.customCanSaveUnverified && providersPane.customForm.models.trim()}
          <button
            type="button"
            onclick={() => providersPane.addCustomProvider(true)}
            disabled={providersStore.addingCustom}
            class="btn btn-secondary w-full text-xs py-2">Save unverified with manual models</button
          >
          <p class="text-center text-[11px] leading-relaxed text-[var(--color-text-muted)]">
            Authentication failures cannot be bypassed. This option is only for endpoints that do
            not expose a model catalog.
          </p>
        {/if}
      </div>
    </div>
  </section>
{/if}
