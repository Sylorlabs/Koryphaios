<script lang="ts">
  import {
    COMPUTER_CAPABILITIES,
    COMPUTER_TIERS,
    COMPUTER_ROLES,
    defaultComputerRolePermission,
    suggestedComputerAppGrant,
    isImplementedComputerCapability,
    PERSONAL_BROWSER_APP_ID,
    WORKSPACE_BROWSER_APP_ID,
    type ComputerUseSettings,
    type ComputerCapability,
    type ComputerPermission,
    type ComputerRolePermission,
    type ComputerTier,
    type ComputerRole,
    type ComputerPlatformStatus,
    type ComputerTarget,
  } from '@koryphaios/shared';
  import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import ComputerBrowserPair from './ComputerBrowserPair.svelte';
  import KorySelect from './KorySelect.svelte';
  import SettingsSwitch from './SettingsSwitch.svelte';
  import { onMount } from 'svelte';
  import Monitor from 'lucide-svelte/icons/monitor';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';

  interface Props {
    settings: ComputerUseSettings;
    activeTier?: ComputerTier;
    saving?: boolean;
    expanded?: boolean;
    onchange: (settings: ComputerUseSettings) => Promise<unknown>;
    onstopped?: () => Promise<void>;
  }
  let {
    settings,
    activeTier,
    saving = false,
    expanded = $bindable(false),
    onchange,
    onstopped,
  }: Props = $props();
  let tier = $state<ComputerTier>('guarded');
  let role = $state<ComputerRole>('worker');
  let status = $state<ComputerPlatformStatus | null>(null);
  let targets = $state<ComputerTarget[]>([]);
  let discovered = $state(false);
  let discoveryLimitations = $state<string[]>([]);
  let checking = $state(false);
  let discovering = $state(false);
  let stopping = $state(false);
  let error = $state('');
  let notice = $state('');
  let showSafetyNotice = $state(true);

  const SAFETY_NOTICE_KEY = 'koryphaios-computer-use-safety-ack-v1';

  onMount(() => {
    try {
      showSafetyNotice = localStorage.getItem(SAFETY_NOTICE_KEY) !== '1';
    } catch {
      // Keep the notice visible when storage is unavailable.
    }
  });

  function acknowledgeSafetyNotice() {
    showSafetyNotice = false;
    try {
      localStorage.setItem(SAFETY_NOTICE_KEY, '1');
    } catch {
      // Dismissing remains useful for this visit even if storage is blocked.
    }
  }

  const names: Record<ComputerCapability, string> = {
    discover: 'Discover apps',
    observe: 'Observe windows',
    interact: 'Interact with windows',
    manageWindows: 'Focus windows',
    clipboardRead: 'Read clipboard',
    clipboardWrite: 'Write clipboard',
    transfer: 'Transfer files',
    sensitive: 'Sensitive actions',
  };
  const descriptions: Record<ComputerCapability, string> = {
    discover: 'List running apps and windows on request.',
    observe: 'Capture a window. The selected model provider may receive its contents.',
    interact: 'Click, type or press keys. Input can submit forms or run commands.',
    manageWindows: 'Bring a window to the foreground.',
    clipboardRead: 'Reserved for future support.',
    clipboardWrite: 'Reserved for future support.',
    transfer: 'Reserved for future support.',
    sensitive: 'Reserved for future support.',
  };
  const tierNames: Record<ComputerTier, string> = {
    ask: 'Ask',
    edits: 'Accept edits',
    guarded: 'Guarded',
    yolo: 'YOLO',
    custom: 'Custom (saved)',
  };
  const roleNames: Record<ComputerRole, string> = {
    manager: 'Manager',
    worker: 'Worker',
    critic: 'Critic',
  };
  const permissions = [
    { value: 'allow', label: 'Allow' },
    { value: 'ask', label: 'Ask each action', shortLabel: 'Ask' },
    { value: 'block', label: 'Block' },
  ];
  const reserved = (capability: ComputerCapability) => !isImplementedComputerCapability(capability);
  const unavailable = (capability: ComputerCapability) =>
    status !== null && !status.capabilities.includes(capability);
  const discoveredAppIds = $derived([...new Set(targets.map(({ appId }) => appId))]);

  function appLabel(appId: string) {
    if (appId === WORKSPACE_BROWSER_APP_ID) return 'Built-in browser';
    if (appId === PERSONAL_BROWSER_APP_ID) return 'Personal browser';
    if (appId.startsWith('desktop:')) return 'Full desktop · ' + appId.split(':').at(-1);
    const path = appId.replace(/^(macos|windows|linux):/, '');
    if (path !== appId) {
      const pieces = path.split(/[\\/]/).filter(Boolean);
      const bundle = pieces.find(piece => piece.toLowerCase().endsWith('.app'));
      return bundle ? bundle.slice(0, -4) : pieces.at(-1) || appId;
    }
    return appId;
  }

  function setTier(capability: ComputerCapability, value: string) {
    return onchange({
      ...settings,
      byTier: {
        ...settings.byTier,
        [tier]: { ...settings.byTier[tier], [capability]: value as ComputerPermission },
      },
    });
  }
  function setRole(capability: ComputerCapability, value: string) {
    return onchange({
      ...settings,
      byRole: {
        ...settings.byRole,
        [role]: { ...settings.byRole[role], [capability]: value as ComputerRolePermission },
      },
    });
  }
  function setApp(appId: string, capability: ComputerCapability, value: string) {
    return onchange({
      ...settings,
      apps: settings.apps.map((app) =>
        app.appId === appId
          ? {
              ...app,
              capabilities: { ...app.capabilities, [capability]: value as ComputerPermission },
            }
          : app,
      ),
    });
  }
  function grantApp(appId: string) {
    if (settings.apps.some((app) => app.appId === appId)) return;
    if (!discoveredAppIds.includes(appId) || appId.length > 1024 || /[\x00-\x1f]/.test(appId)) return;
    // Explicit selection grants defaults only to this OS-resolved identity.
    return onchange({
      ...settings,
      apps: [...settings.apps, { appId, label: appLabel(appId), capabilities: suggestedComputerAppGrant(settings, tier) }],
    });
  }
  async function request<T>(path: string, method = 'GET'): Promise<T> {
    const response = await apiFetch(apiUrl(`/api/v1/computer-use/${path}`), { method });
    const body = await parseJsonResponse<{ ok: boolean; data?: T; error?: string }>(response);
    if (!response.ok || !body.ok || body.data === undefined)
      throw new Error(body.error || `Computer use request failed (${response.status})`);
    return body.data;
  }
  async function checkStatus() {
    checking = true;
    error = '';
    try {
      const result = await request<ComputerPlatformStatus>('status');
      if (
        !result ||
        typeof result.platform !== 'string' ||
        typeof result.available !== 'boolean' ||
        !Array.isArray(result.capabilities) ||
        !Array.isArray(result.limitations)
      ) {
        throw new Error('Invalid computer use status response');
      }
      status = result;
    } catch (err) {
      status = null;
      error = err instanceof Error ? err.message : 'Could not check computer use status';
    } finally {
      checking = false;
    }
  }
  async function discoverApps() {
    discovering = true;
    error = '';
    targets = [];
    discovered = false;
    discoveryLimitations = [];
    try {
      const payload = await request<{ targets: ComputerTarget[]; limitations?: string[] }>('apps?settings=1');
      const result = payload?.targets;
      if (
        !Array.isArray(result) ||
        result.some((target) => !target || typeof target.appId !== 'string' || !target.appId.trim())
      ) {
        throw new Error('Invalid computer use app discovery response');
      }
      targets = result;
      discoveryLimitations = Array.isArray(payload.limitations) ? payload.limitations.filter(v => typeof v === 'string') : [];
      discovered = true;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not discover apps';
    } finally {
      discovering = false;
    }
  }
  async function stop() {
    stopping = true;
    error = '';
    notice = '';
    try {
      await request<{ cancelled: number; enabled: false }>('stop', 'POST');
      notice =
        'Stop requested and active desktop grants revoked across this host. Already-delivered input cannot be undone.';
      await onstopped?.();
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not stop computer use';
    } finally {
      stopping = false;
    }
  }
</script>

<section class="computer-settings" aria-label="Computer use settings">
  <button
    type="button"
    class="section-heading"
    aria-expanded={expanded}
    onclick={() => (expanded = !expanded)}
  >
    <span class="heading-label">
      <span class="section-icon" aria-hidden="true"><Monitor size={16} /></span>
      <span><strong>Computer use</strong><small>App grants and permission rules</small></span>
    </span>
    <ChevronRight size={16} class={expanded ? 'rotate-90' : ''} />
  </button>
  {#if expanded}
    <div class="section-content">
      <SettingsSwitch
        checked={settings.enabled}
        disabled={saving}
        label="Enable computer use"
        flat
        description="Agents can request access under your preset, role and app rules."
        onchange={async () => {
          await onchange({ ...settings, enabled: !settings.enabled });
        }}
      />
      {#if showSafetyNotice}
        <aside class="safety-notice" aria-label="Computer use safety notice">
          <div>
            <strong>Before granting computer access</strong>
            <p>
              Every action needs permission from the OS, the preset, the agent role and the selected app
              grant. Explicit Ask or Block wins, including in YOLO.
            </p>
            <p>
              You can stop active control from the chat. Use a dedicated OS account or VM when you
              need to isolate sensitive work.
            </p>
          </div>
          <button type="button" class="understand" onclick={acknowledgeSafetyNotice}
            >I understand</button
          >
        </aside>
      {/if}
      <div class="action-row">
        <div>
          <h4>Computer access</h4>
          <p class="muted">
            Discovery shows available app windows and displays, without granting access. Stop cancels all computer actions on this machine and
            revokes active grants.
          </p>
        </div>
        <div class="actions">
          <button type="button" class="primary-action" disabled={checking} onclick={checkStatus}
            >{checking ? 'Checking…' : 'Check platform status'}</button
          >
          <button type="button" disabled={discovering} onclick={discoverApps}
            >{discovering ? 'Discovering…' : 'Discover running apps'}</button
          >
          <button type="button" class="stop" disabled={stopping} onclick={stop}
            >{stopping ? 'Stopping…' : 'Stop computer actions'}</button
          >
        </div>
      </div>
      {#if discovered}
        <div class="discovered" aria-label="Discovered apps">
          <h5>Discovered apps ({discoveredAppIds.length})</h5>
          <p class="muted">Select a target to grant only its app the {tierNames[tier]} capability defaults. Discovery itself grants nothing. You can edit each grant below.</p>
          <KorySelect compact label="App grant preset" value={tier}
            options={COMPUTER_TIERS.map(value => ({ value, label: tierNames[value] }))}
            onchange={value => (tier = value as ComputerTier)} />
          {#each discoveryLimitations as limitation}<p class="muted">{limitation}</p>{/each}
          {#each discoveredAppIds as appId (appId)}
            {@const added = settings.apps.some(app => app.appId === appId)}
            {@const invalid = appId.length > 1024 || /[\x00-\x1f]/.test(appId)}
            <div class="app-row">
              <div>
                <strong class="block">{appLabel(appId)}</strong>
                <code>{appId}</code>
                <p class="muted">{targets.filter(target => target.appId === appId).length} available target(s)</p>
              </div>
              <button type="button" disabled={saving || added || invalid} onclick={() => grantApp(appId)}
                aria-label={`${added ? 'Granted' : 'Grant'} ${appLabel(appId)} ${tierNames[tier]} access`}>
                {added ? 'Granted' : invalid ? 'Unavailable' : `Grant ${tierNames[tier]} access`}
              </button>
            </div>
          {:else}<p>No running app windows were returned. Check platform status and OS permissions.</p>{/each}
        </div>
      {/if}
      <ComputerBrowserPair />
      {#if error}<p role="alert" class="error">{error}</p>{/if}
      {#if notice}<p role="status">{notice}</p>{/if}
      {#if status}
        <div class="status" role="status">
          <strong
            >{status.platform}: {status.available
              ? 'Adapter available'
              : 'Adapter unavailable'}</strong
          >
          <p>
            Available capabilities: {status.capabilities
              .map((capability) => names[capability])
              .join(', ') || 'None'}. Apps still require grants and OS permission.
          </p>
          {#if status.limitations.length}<ul>
              {#each status.limitations as limitation}<li>{limitation}</li>{/each}
            </ul>{/if}
        </div>
      {/if}

      <div class="policy-heading">
        <h4>Permission rules</h4>
        {#if activeTier}<p class="muted">Active runtime preset: <strong>{tierNames[activeTier]}</strong>. Editing below does not switch the active preset.</p>
        {:else}<p class="muted">Editing preset rules only. The active runtime preset is not shown here.</p>{/if}
        <p class="muted">
          Choose a preset to inspect its rules. Role overrides apply across presets; preset defaults vary by role. Both apply to each action. Custom is retained for saved configurations.
        </p>
      </div>
      <div class="policy-table">
        <div class="policy-row policy-filters">
          <span class="policy-name">Capability</span>
          <div>
            <span class="policy-column">By preset</span>
            <KorySelect
              compact
              label="Computer permission preset"
              value={tier}
              options={COMPUTER_TIERS.map((value) => ({ value, label: tierNames[value] }))}
              onchange={(value) => (tier = value as ComputerTier)}
            />
          </div>
          <div>
            <span class="policy-column">By agent role</span>
            <KorySelect
              compact
              label="Computer agent role"
              value={role}
              options={COMPUTER_ROLES.map((value) => ({ value, label: roleNames[value] }))}
              onchange={(value) => (role = value as ComputerRole)}
            />
          </div>
        </div>
        {#each COMPUTER_CAPABILITIES as capability (capability)}
          {@const hardBlock = reserved(capability)}
          <div class="policy-row">
            <div class="policy-detail">
              <span class="policy-name">{names[capability]}</span>
              <p class="muted">
                {unavailable(capability) && !hardBlock
                  ? 'Unsupported on this platform.'
                  : descriptions[capability]}
              </p>
            </div>
            <KorySelect
              compact
              label={`${names[capability]} · ${tierNames[tier]}`}
              value={hardBlock ? 'block' : settings.byTier[tier][capability]}
              options={permissions}
              disabled={saving || hardBlock}
              onchange={(value) => setTier(capability, value)}
            />
            <KorySelect
              compact
              label={`${names[capability]} · ${roleNames[role]}`}
              value={hardBlock ? 'block' : settings.byRole[role][capability]}
              options={[{ value: 'inherit', label: `Preset default (${defaultComputerRolePermission(tier, role, capability)})` }, ...permissions]}
              disabled={saving || hardBlock}
              onchange={(value) => setRole(capability, value)}
            />
          </div>
        {/each}
      </div>

      <div class="app-policy">
        <div>
          <h4>App grants</h4>
          <p class="muted">
            Select one discovered app above to apply the displayed preset defaults. Grants apply to that app’s windows only; every capability is still subject to role and preset rules.
          </p>
        </div>
        {#each settings.apps as app (app.appId)}
          <div class="app-card">
            <div class="app-row">
              <div>
                <h5>{app.label}</h5>
                <code>{app.appId}</code>
              </div>
              <button
                type="button"
                disabled={saving}
                aria-label={`Remove ${app.label} grant`}
                onclick={() =>
                  onchange({
                    ...settings,
                    apps: settings.apps.filter((item) => item.appId !== app.appId),
                  })}>Remove grant</button
              >
            </div>
            <div class="app-capabilities">
              {#each COMPUTER_CAPABILITIES.filter((capability) => capability !== 'discover') as capability (capability)}
                {@const hardBlock = reserved(capability)}
                <div class="policy-row app-capability">
                  <div class="policy-detail">
                    <span class="policy-name">{names[capability]}</span>
                    {#if hardBlock || unavailable(capability)}
                      <p class="muted">
                        {hardBlock ? descriptions[capability] : 'Unsupported on this platform.'}
                      </p>
                    {/if}
                  </div>
                  <KorySelect
                    compact
                    label={`${names[capability]} · ${app.label}`}
                    value={hardBlock ? 'block' : (app.capabilities[capability] ?? 'block')}
                    options={permissions}
                    disabled={saving || hardBlock}
                    onchange={(value) => setApp(app.appId, capability, value)}
                  />
                </div>
              {/each}
            </div>
          </div>
        {:else}<p class="empty">No app grants. Agents cannot observe or control any app.</p>{/each}
      </div>
    </div>
  {/if}
</section>

<style>
  .computer-settings {
    color: var(--color-text-primary);
    container-type: inline-size;
  }
  .section-heading {
    display: flex;
    width: 100%;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.35rem 0;
    border-radius: 0.5rem;
    text-align: left;
  }
  .section-heading:hover {
    background: var(--color-surface-2);
  }
  .heading-label {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .heading-label strong {
    display: block;
    font-size: 0.875rem;
    font-weight: 500;
  }
  .heading-label small {
    display: block;
    margin-top: 0.125rem;
    font-size: 11px;
    color: var(--color-text-muted);
  }
  .section-icon {
    display: flex;
    flex-shrink: 0;
    color: var(--color-text-muted);
  }
  .section-content {
    display: grid;
    gap: 1rem;
    padding-block-start: 0.5rem;
    font-size: 0.75rem;
    line-height: 1.6;
  }
  .safety-notice,
  .status,
  .discovered,
  .app-card {
    padding: 1rem;
    border-radius: 0.75rem;
    background: var(--color-surface-2);
  }
  .safety-notice {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
    background: color-mix(in srgb, var(--color-warning-bg) 62%, var(--color-surface-2));
    color: var(--color-text-secondary);
  }
  .safety-notice strong {
    display: block;
    color: var(--color-text-primary);
    font-size: 0.75rem;
    font-weight: 650;
  }
  .safety-notice p + p,
  .status p,
  .status ul {
    margin-top: 0.5rem;
  }
  .safety-notice p {
    max-width: 72ch;
    margin-bottom: 0;
  }
  .understand {
    flex: 0 0 auto;
    padding: 0.45rem 0.75rem;
    border-radius: 0.5rem;
    background: var(--color-text-primary);
    color: var(--color-surface-0);
    font-size: 0.7rem;
    font-weight: 650;
    white-space: nowrap;
  }
  .understand:hover {
    opacity: 0.86;
  }
  .policy-heading {
    padding-block-start: 0.5rem;
    border-top: 1px solid var(--color-border);
  }
  .policy-heading h4 {
    margin-bottom: 0.25rem;
  }
  .action-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
  }
  .action-row > :first-child {
    flex: 1 1 18rem;
  }
  .actions,
  .app-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
  }
  .actions {
    justify-content: flex-end;
    margin-inline-start: auto;
    gap: 0.5rem;
  }
  .app-row {
    justify-content: space-between;
  }
  .app-row button {
    margin-inline-start: auto;
  }
  .actions button,
  .app-row button {
    padding: 0.4rem 0.75rem;
    border-radius: 0.5rem;
    font-weight: 500;
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
  }
  .actions button:hover,
  .app-row button:hover {
    background: var(--color-surface-3);
  }
  .actions .stop {
    color: var(--color-error);
    background: transparent;
  }
  .actions .primary-action {
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .actions .primary-action:disabled {
    opacity: 1;
    background: var(--color-surface-3);
    color: var(--color-text-muted);
    box-shadow: none;
  }
  button:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }
  .policy-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) repeat(2, minmax(0, 9.5rem));
    align-items: center;
    gap: 0.4rem 0.75rem;
    padding-block: 0.5rem;
  }
  .policy-row + .policy-row {
    border-top: 1px solid var(--color-border);
  }
  .policy-filters {
    align-items: end;
  }
  .policy-column {
    display: block;
    margin-block-end: 0.3rem;
    font-size: 11px;
    font-weight: 600;
    color: var(--color-text-muted);
  }
  .policy-name {
    font-weight: 600;
  }
  .app-policy {
    display: grid;
    align-content: start;
    gap: 0.75rem;
    min-width: 0;
    padding-block-start: 0.75rem;
    border-top: 1px solid var(--color-border);
  }
  .app-capability {
    grid-template-columns: minmax(0, 1fr) minmax(0, 9.5rem);
  }
  h4 {
    font-weight: 600;
    font-size: 0.875rem;
  }
  h5 {
    font-weight: 600;
  }
  .muted,
  .empty {
    color: var(--color-text-muted);
  }
  .error {
    color: var(--color-error);
  }
  .status ul {
    padding-left: 1rem;
    list-style: disc;
  }
  code {
    overflow-wrap: anywhere;
    font-size: 11px;
    color: var(--color-text-secondary);
  }
  .app-capabilities {
    margin-top: 1rem;
  }
  .discovered .app-row {
    margin-top: 0.75rem;
  }
  @container (max-width: 35rem) {
    .policy-row:not(.app-capability) > :global(:nth-child(2)) {
      grid-column: 2;
    }
    .policy-row:not(.app-capability) > :global(:nth-child(3)) {
      grid-column: 3;
    }
    .policy-row:not(.app-capability) > :first-child {
      grid-column: 1 / -1;
    }
    .policy-filters > .policy-name {
      display: none;
    }
  }
  @container (max-width: 23rem) {
    .safety-notice {
      flex-direction: column;
    }
    .understand {
      align-self: end;
    }
    .app-capability {
      grid-template-columns: minmax(0, 1fr) minmax(0, 8rem);
    }
    .policy-row :global(.kory-select-label-full) {
      display: none;
    }
    .policy-row :global(.kory-select-label-short) {
      display: inline;
    }
  }
</style>
