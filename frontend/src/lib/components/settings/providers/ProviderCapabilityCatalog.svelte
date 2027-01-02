<script lang="ts">
  import type {
    CatalogEvidence,
    ProviderCapabilityView,
  } from "@koryphaios/shared";
  import { apiFetch } from "$lib/api.svelte";
  import { apiUrl } from "$lib/utils/api-url";
  import CustomImageModelDeclarations from "./CustomImageModelDeclarations.svelte";

  let {
    provider,
    accountId,
    endpointVersion,
    verifiedAt,
    onImageDeclarationSaved,
  }: {
    provider: string;
    accountId?: string;
    endpointVersion?: string;
    verifiedAt?: number;
    onImageDeclarationSaved?: (value: { provider: string; accountId?: string; revision: string | null }) => void;
  } = $props();
  let data = $state<ProviderCapabilityView | null>(null);
  let loading = $state(false);
  let error = $state("");
  let opened = $state(false);
  let search = $state("");
  let visible = $state(30);
  let identity = $derived(JSON.stringify([provider, accountId ?? "", endpointVersion ?? ""]));
  let scope = $derived(JSON.stringify([identity, verifiedAt ?? 0]));
  let previousIdentity = "";
  let epoch = 0;
  let filtered = $derived(
    (data?.catalog.models ?? []).filter((model) =>
      (model.id + " " + model.label)
        .toLowerCase()
        .includes(search.toLowerCase().trim()),
    ),
  );

  $effect(() => {
    void scope;
    const currentIdentity = identity;
    const changedIdentity = previousIdentity !== currentIdentity;
    previousIdentity = currentIdentity;
    epoch++;
    data = null;
    loading = false;
    error = "";
    if (changedIdentity) { opened = false; search = ""; visible = 30; }
    return () => {
      epoch++;
    };
  });

  async function load() {
    const captured = scope;
    const request = ++epoch;
    loading = true;
    opened = true;
    error = "";
    try {
      const query = new URLSearchParams({
        provider,
        ...(accountId ? { accountId } : {}),
      });
      const response = await apiFetch(
        apiUrl("/api/providers/model-capabilities?" + query),
      );
      const result = await response.json();
      if (request !== epoch || captured !== scope) return;
      if (!response.ok || !result.ok)
        throw new Error("Unable to read model capabilities.");
      const view = result.data as ProviderCapabilityView;
      if (
        view.provider !== provider ||
        (view.accountId ?? "") !== (accountId ?? "")
      )
        throw new Error("Provider account changed. Reopen model capabilities.");
      data = view;
    } catch (err) {
      if (request !== epoch || captured !== scope) return;
      error =
        err instanceof Error
          ? err.message
          : "Unable to read model capabilities.";
    } finally {
      if (request === epoch && captured === scope) loading = false;
    }
  }

  function toggle() {
    if (opened) { opened = false; return; }
    opened = true;
    if (!data && !loading) void load();
  }

  function list(evidence: CatalogEvidence<string>): string {
    if (evidence.state === "unknown") return "Not reported";
    if (evidence.state === "conflict") return "Conflicting metadata";
    return (
      (evidence.values.join(", ") || "Explicitly none") +
      (evidence.partial ? " (partial)" : "")
    );
  }

  function evidenceLabel(source: ProviderCapabilityView["evidence"]): string {
    switch (source) {
      case "public-metadata":
        return "Public provider catalog";
      case "provider-metadata":
        return "Provider catalog";
      case "adapter-contract":
        return "Implemented adapter presets";
      default:
        return "No catalog evidence";
    }
  }
</script>

<div class="space-y-2 px-1" data-testid="provider-capability-catalog">
  <div class="flex flex-wrap items-center gap-2">
    <button type="button" class="btn btn-secondary" onclick={toggle} aria-expanded={opened}>
      {opened ? "Hide model capabilities" : "Inspect model capabilities"}
    </button>
    {#if opened}
      <button type="button" class="btn btn-secondary" onclick={load} disabled={loading} aria-busy={loading}>
        {loading ? "Reading capabilities…" : "Refresh model capabilities"}
      </button>
    {/if}
  </div>
  {#if opened}
  {#if error}
    <p role="alert" class="text-xs text-[var(--color-error)]">{error}{data ? " Previous result shown; refresh failed." : ""}</p>
  {/if}
  {#if loading}
    <p role="status" class="text-xs text-[var(--color-text-muted)]">{data ? "Refreshing the previous catalog result…" : "Reading model capabilities…"}</p>
  {:else if !data && !error}
    <p role="status" class="text-xs text-[var(--color-text-muted)]">Catalog changed. Refresh to inspect its current evidence.</p>
  {/if}
  {#if provider.startsWith('custom:') || onImageDeclarationSaved}
    <CustomImageModelDeclarations {provider} {accountId} catalogModelIds={data?.catalog.models.map(model => model.id) ?? []} onSaved={onImageDeclarationSaved} />
  {/if}
  {#if data}
    <section
      class="space-y-2 rounded-md border border-[var(--color-border)] p-2 text-xs"
      aria-label="Model capability evidence"
    >
      <p class="font-medium">{evidenceLabel(data.evidence)}</p>
      <p class="text-[var(--color-text-muted)]">
        Metadata only. Model access and paid inference are not verified here.
      </p>
      {#if data.catalog.state === "pending"}
        <p role="status">Catalog still loading. Refresh to check again.</p>
      {:else if data.catalog.state === "stale"}
        <p role="status">
          Catalog expired or account changed. No stale models are shown.
        </p>
      {:else if data.catalog.state === "not-integrated"}
        <p role="status">
          This adapter does not expose a full capability catalog yet. Unknown is
          not unsupported.
        </p>
      {:else if data.catalog.state === "unavailable"}
        <p role="status">
          Catalog unavailable. No capability has been assumed.
        </p>
      {:else if data.catalog.models.length === 0}
        <p role="status">No model entries were reported.</p>
      {/if}
      {#each data.services as service (service.endpoint)}
        <p>Implemented service: {service.surface} · {service.endpoint}</p>
      {/each}
      {#if data.catalog.models.length > 0}
        <label class="block"
          >Filter models
          <input
            class="ml-2 rounded border border-[var(--color-border)] px-2 py-1"
            bind:value={search}
            oninput={() => (visible = 30)}
          />
        </label>
        <p>{filtered.length} of {data.catalog.models.length} model entries</p>
        {#each filtered.slice(0, visible) as model (model.id)}
          <div
            class="space-y-1 rounded bg-[var(--color-surface-2)] p-2"
            data-testid="capability-model"
          >
            <p class="font-medium break-all">{model.label}</p>
            {#if model.id !== model.label}<p
                class="break-all text-[var(--color-text-muted)]"
              >
                {model.id}
              </p>{/if}
            <p>
              {model.source === "adapter-contract"
                ? "Adapter preset · entitlement unverified"
                : model.source === "user-declared"
                  ? "User declared · unverified"
                  : "Provider reported"}
            </p>
            {#if model.availability === "excluded"}<p>
                Excluded by provider
              </p>{/if}
            <p>Input: {list(model.input)}</p>
            <p>Output: {list(model.output)}</p>
            <p>Request endpoints: {list(model.endpoints)}</p>
            <p>
              Model parameters: {model.parameters.state === "stated"
                ? model.parameters.values
                    .map((parameter) =>
                      parameter.defaultValue === undefined
                        ? parameter.name
                        : parameter.name +
                          " (default: " +
                          String(parameter.defaultValue) +
                          ")",
                    )
                    .join(", ") || "Explicitly none"
                : model.parameters.state === "conflict"
                  ? "Conflicting metadata"
                  : "Not reported"}
            </p>
            {#if model.adapterRoute}
              <p>
                Implemented adapter: {model.adapterRoute.surface} · {model
                  .adapterRoute.endpoint}
              </p>
              <p>
                Adapter forwards: {model.adapterRoute.forwardedParameters.join(
                  ", ",
                )} (not confirmed per model)
              </p>
            {/if}
          </div>
        {/each}
        {#if filtered.length > visible}
          <button
            type="button"
            class="btn btn-secondary"
            onclick={() => (visible += 30)}>Show more models</button
          >
        {/if}
      {/if}
    </section>
  {/if}
  {/if}
</div>
