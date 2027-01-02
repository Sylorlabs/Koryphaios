<script lang="ts">
  /**
   * Team-access settings pane: host/join forms, saved workspace paths, invite
   * links, pending guest prompts and the models-sharing panel. Form state
   * lives in `teamsPane`.
   */
  import { projectStore } from '$lib/stores/project.svelte';
  import { collaborationStore } from '$lib/stores/collaboration.svelte';
  import { teamsPane } from './teams-pane-state.svelte';
  import SettingsPage from '../SettingsPage.svelte';
  import SettingsSwitch from '../../SettingsSwitch.svelte';
  import TeamAccessProfiles from '../../TeamAccessProfiles.svelte';
  import ModelSharingPanel from '../../ModelSharingPanel.svelte';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import { pendingFreebuffEffortDisplay } from '$lib/utils/freebuff-reasoning-label';
  import Clock3 from 'lucide-svelte/icons/clock-3';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import Plus from 'lucide-svelte/icons/plus';
  import X from 'lucide-svelte/icons/x';

  interface Props {
    active: boolean;
  }

  let { active }: Props = $props();

  $effect(() => {
    const current = projectStore.currentPath;
    if (
      !active ||
      collaborationStore.activeCollab ||
      current === teamsPane.hostPathsInitializedFor
    )
      return;
    teamsPane.hostPathsInitializedFor = current;
    if (current) teamsPane.hostWorkspacePaths = [current];
  });
</script>

        <!-- Teams Tab -->
        <div
          class={active
            ? 'flex-1 min-h-0 overflow-y-auto overflow-x-hidden'
            : 'hidden'}
        >
          <SettingsPage
            width="wide"
            title="Team access"
            description="The host controls what guests can see, submit, and which models are available"
          >
            <div class="w-full">
              <SettingsSwitch
                checked={teamsPane.showTeamSidebarShortcut}
                label="Show Teams shortcut in sidebar"
                description="Restore the Join or host a team workspace shortcut above your workspace tree."
                onchange={teamsPane.toggleTeamSidebarShortcut}
                flat
              />
            </div>

            {#if collaborationStore.activeCollab}
              <!-- ── ACTIVE SESSION ── -->
              <div class="w-full space-y-8">
                <!-- Invite links -->
                <div>
                  <div
                    class="mb-4 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-accent)]"
                  >
                    <span
                      class="h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]"
                      aria-hidden="true"
                    ></span>
                    {collaborationStore.activeCollab.relayEnabled
                      ? 'Live via Relay'
                      : 'Active Session'}
                  </div>

                  {#if collaborationStore.activeCollab.relayEnabled}
                    <h4 class="text-sm font-semibold text-[var(--color-text-primary)] mb-3">
                      Browser invites
                    </h4>
                    <div class="space-y-3">
                      {#each [{ role: 'viewer', label: 'Viewer · Tier 1', desc: 'Read-only session feed. Cannot submit prompts or run models.', color: 'text-[var(--color-info)]', bg: 'bg-[var(--color-info-bg)]' }, { role: 'collaborator', label: 'Collaborator · Tier 2', desc: 'Can submit prompts when enabled. Host approval remains authoritative.', color: 'text-[var(--color-warning)]', bg: 'bg-[var(--color-warning-bg)]' }, { role: 'yolo', label: 'YOLO · Tier 3', desc: 'Unrestricted auto-execution, tools, models, and filesystem. Trusted users only.', color: 'text-[var(--color-error)]', bg: 'bg-[var(--color-error-bg)]' }] as r (r.role)}
                        <div
                          class="flex items-center gap-4 rounded-2xl bg-[var(--color-surface-1)] p-4"
                        >
                          <div class="flex-1">
                            <div class="flex items-center gap-2 mb-0.5">
                              <span class="text-xs font-bold {r.color}">{r.label}</span>
                            </div>
                            <p class="text-[11px] text-[var(--color-text-muted)]">{r.desc}</p>
                          </div>
                          <button
                            type="button"
                            onclick={() => collaborationStore.createInvite(r.role)}
                            class="shrink-0 rounded-xl {r.bg} {r.color} px-4 py-2 text-xs font-bold transition-all hover:opacity-80"
                          >
                            Copy Link
                          </button>
                        </div>
                      {/each}
                    </div>
                    <div class="mt-5 border-t border-[var(--color-border)] pt-5">
                      <div
                        class="flex items-center justify-between gap-4 rounded-2xl bg-[var(--color-surface-1)] p-4"
                      >
                        <div>
                          <div class="text-xs font-bold text-[var(--color-text-primary)]">
                            Native Koryphaios join
                          </div>
                          <p class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                            Enter this code in Teams on another Koryphaios app.
                          </p>
                        </div>
                        <button
                          type="button"
                          onclick={() => collaborationStore.copyJoinCode()}
                          class="rounded-xl border border-[var(--color-border)] px-4 py-2 font-mono text-sm font-bold tracking-[0.16em] text-[var(--color-accent)] hover:bg-[var(--color-surface-3)]"
                        >
                          {collaborationStore.activeCollab.joinCode}
                        </button>
                      </div>
                    </div>
                  {:else}
                    <!-- A host without an enforced relay is not shareable. Do not
                         present the historical local join code as usable. -->
                    <div
                      class="rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-1)] p-4"
                    >
                      <p class="text-xs font-semibold text-[var(--color-text-primary)]">
                        Sharing is not configured
                      </p>
                      <p class="mt-1 text-[11px] leading-5 text-[var(--color-text-muted)]">
                        Configure the collaboration relay to create an invite, or use Linked Devices
                        for a direct connection. This workspace remains available locally.
                      </p>
                    </div>
                  {/if}
                </div>

                <!-- Host policy -->
                <TeamAccessProfiles models={teamsPane.teamModels} />

                <!-- Pending approvals -->
                {#if collaborationStore.pendingPrompts.length > 0}
                  <div
                    class="rounded-xl border border-[var(--color-warning)] bg-[var(--color-warning-bg)] p-5"
                  >
                    <h4
                      class="text-sm font-semibold text-[var(--color-warning)] mb-3 flex items-center gap-2"
                    >
                      <Clock3 size={15} /> Pending Guest Prompts ({collaborationStore.pendingPrompts
                        .length})
                    </h4>
                    <div class="space-y-3">
                      {#each collaborationStore.pendingPrompts as p (p.promptId)}
                        {@const effortDisplay = p.model && p.reasoningLevel
                          ? pendingFreebuffEffortDisplay(p.model, p.reasoningLevel, teamsPane.teamModels)
                          : undefined}
                        <div class="rounded-lg bg-[var(--color-surface-1)] p-4">
                          <div class="flex items-start justify-between gap-4">
                            <div class="flex-1 min-w-0">
                              <div class="flex items-center gap-2 mb-1">
                                <span class="text-xs font-medium text-[var(--color-warning)]"
                                  >{p.name}</span
                                >
                                <span class="text-[11px] text-[var(--color-text-muted)]"
                                  >· {p.role}</span
                                >
                              </div>
                              <p class="text-sm text-[var(--color-text-primary)] break-words">
                                {p.content}
                              </p>
                              {#if p.model}<p
                                  class="mt-2 text-[11px] text-[var(--color-text-muted)]"
                                >
                                  Model: {formatModelDisplayName(p.model)}{#if p.reasoningLevel}
                                    · Reasoning: <span title={effortDisplay?.description}>{effortDisplay?.label ?? p.reasoningLevel}</span>
                                  {:else} · Provider default reasoning{/if}
                                </p>{/if}
                            </div>
                            <div class="flex gap-2 shrink-0">
                              <button
                                type="button"
                                onclick={() => collaborationStore.approvePrompt(p.promptId, true)}
                                class="rounded-xl bg-[var(--color-success-bg)] text-[var(--color-success)] px-3 py-1.5 text-xs font-bold hover:opacity-80 transition-opacity"
                              >
                                Approve
                              </button>
                              <button
                                type="button"
                                onclick={() => collaborationStore.approvePrompt(p.promptId, false)}
                                class="rounded-xl bg-[var(--color-error-bg)] text-[var(--color-error)] px-3 py-1.5 text-xs font-bold hover:opacity-80 transition-opacity"
                              >
                                Reject
                              </button>
                            </div>
                          </div>
                        </div>
                      {/each}
                    </div>
                  </div>
                {/if}

                <!-- Stop hosting -->
                <button
                  type="button"
                  onclick={() => collaborationStore.endSession()}
                  class="btn w-full rounded-xl bg-[var(--color-error-bg)] py-3 font-bold text-[var(--color-error)] transition-opacity hover:opacity-80"
                >
                  Stop Hosting
                </button>
              </div>
            {:else}
              <!-- ── NOT HOSTING ── -->
              {#if collaborationStore.joinedSessions.length}
                <div class="w-full">
                  <div class="mb-3">
                    <h4 class="text-sm font-semibold text-[var(--color-text-primary)]">
                      Team sessions
                    </h4>
                    <p class="mt-1 text-xs text-[var(--color-text-muted)]">
                      These are separate from your personal session history. Joining never replaces
                      or merges your local sessions.
                    </p>
                  </div>
                  <div class="space-y-3">
                    {#each collaborationStore.joinedSessions as team (team.sessionId)}<div
                        class="flex items-center gap-3 rounded-md p-3 transition-colors hover:bg-[var(--color-surface-2)]"
                      >
                        <div class="min-w-0 flex-1">
                          <div class="truncate text-xs font-bold text-[var(--color-text-primary)]">
                            {team.sessionName}
                          </div>
                          <div class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                            Access: {team.tierId} · Team workspace
                          </div>
                        </div>
                        <button
                          type="button"
                          onclick={() => collaborationStore.openJoinedSession(team.sessionId)}
                          class="rounded-xl bg-[var(--color-accent)]/10 px-4 py-2 text-xs font-bold text-[var(--color-accent)]"
                          >Open</button
                        ><button
                          type="button"
                          onclick={() => collaborationStore.leaveJoinedSession(team.sessionId)}
                          class="rounded-xl px-3 py-2 text-xs text-[var(--color-error)] hover:bg-[var(--color-error-bg)]"
                          >Leave</button
                        >
                      </div>{/each}
                  </div>
                </div>
              {/if}
              <div class="grid w-full grid-cols-1 items-start gap-x-10 gap-y-8 md:grid-cols-2">
                <div class="flex flex-col">
                  <h4 class="mb-1 text-sm font-semibold text-[var(--color-text-primary)]">
                    Team session
                  </h4>
                  <p class="mb-4 text-xs leading-5 text-[var(--color-text-muted)]">
                    Generate invite links for teammates to watch or co-pilot your active AI session
                    in real time.
                  </p>
                  <label class="mb-4 block text-xs text-[var(--color-text-secondary)]">
                    Your name shown to teammates
                    <input
                      bind:value={teamsPane.teamHostName}
                      maxlength="80"
                      placeholder="Host name"
                      class="mt-1.5 min-h-10 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] px-3 py-2 text-sm outline-none focus:border-[var(--color-accent)]"
                    />
                  </label>

                  <div class="mb-4 border-t border-[var(--color-border)] pt-4">
                    <div class="mb-3 flex items-start justify-between gap-4">
                      <div>
                        <div class="text-xs font-semibold text-[var(--color-text-primary)]">
                          Working in
                        </div>
                        <div class="mt-0.5 text-[11px] text-[var(--color-text-muted)]">
                          Workspace roots available to this hosted session.
                        </div>
                      </div>
                      <button
                        type="button"
                        onclick={teamsPane.addHostWorkspacePath}
                        class="flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2.5 py-1.5 text-[11px] font-bold text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-accent)]/50 hover:text-[var(--color-text-primary)]"
                      >
                        <FolderOpen size={13} /> Add folder
                      </button>
                    </div>

                    {#if teamsPane.hostWorkspacePaths.length}
                      <div class="space-y-2">
                        {#each teamsPane.hostWorkspacePaths as path, index (index)}
                          <div
                            class="group flex min-h-11 items-center gap-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-0)] p-2.5 transition-colors focus-within:border-[var(--color-accent)]/60"
                          >
                            <FolderOpen
                              size={14}
                              class="ml-1 shrink-0 text-[var(--color-accent)]"
                            />
                            <input
                              value={path}
                              aria-label={`Hosted workspace path ${index + 1}`}
                              oninput={(event) =>
                                teamsPane.updateHostWorkspacePath(index, event.currentTarget.value)}
                              class="min-w-0 flex-1 bg-transparent px-1 py-1 font-mono text-[11px] text-[var(--color-text-primary)] outline-none"
                              spellcheck="false"
                            />
                            <button
                              type="button"
                              aria-label={`Remove ${path || `workspace path ${index + 1}`}`}
                              onclick={() => teamsPane.removeHostWorkspacePath(index)}
                              class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-error-bg)] hover:text-[var(--color-error)]"
                            >
                              <X size={14} />
                            </button>
                          </div>
                        {/each}
                      </div>
                    {:else}
                      <button
                        type="button"
                        onclick={teamsPane.addHostWorkspacePath}
                        class="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--color-border)] py-4 text-[var(--color-text-muted)] transition-colors hover:border-[var(--color-accent)]/50 hover:text-[var(--color-text-secondary)]"
                      >
                        <Plus size={16} />
                        <span class="text-xs font-medium">Add a workspace folder</span>
                      </button>
                    {/if}
                  </div>
                  <button
                    type="button"
                    onclick={teamsPane.startHosting}
                    disabled={collaborationStore.loading ||
                      !teamsPane.hostWorkspacePaths.some((path) => path.trim())}
                    class="btn btn-primary w-full py-2.5 font-semibold rounded-lg"
                  >
                    {collaborationStore.loading ? 'Sharing…' : 'Share session'}
                  </button>
                </div>

                <div class="flex flex-col">
                  <h4 class="mb-1 text-sm font-semibold text-[var(--color-text-primary)]">
                    Connect to a team
                  </h4>
                  <p class="mb-4 text-xs leading-5 text-[var(--color-text-muted)]">
                    Enter the host's eight-character code. The host's join policy decides whether
                    you are admitted automatically and which access profile you receive.
                  </p>
                  <form
                    class="space-y-3"
                    onsubmit={(event) => {
                      event.preventDefault();
                      if (!collaborationStore.loading)
                        void collaborationStore.joinSession(teamsPane.teamJoinCode, teamsPane.teamGuestName || 'Guest');
                    }}
                  >
                    <input
                      bind:value={teamsPane.teamGuestName}
                      aria-label="Your display name"
                      placeholder="Your display name"
                      class="min-h-10 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] px-3 py-2 text-sm outline-none focus:border-[var(--color-accent)]"
                    />
                    <input
                      bind:value={teamsPane.teamJoinCode}
                      aria-label="Team join code"
                      aria-invalid={!!collaborationStore.joinError}
                      aria-describedby={collaborationStore.joinError
                        ? 'team-join-error'
                        : undefined}
                      oninput={() => collaborationStore.clearJoinError()}
                      autocomplete="off"
                      spellcheck="false"
                      maxlength="8"
                      placeholder="JOIN CODE"
                      class="min-h-10 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] px-3 py-2 font-mono text-base font-semibold uppercase tracking-[0.15em] outline-none focus:border-[var(--color-accent)]"
                    />
                    {#if collaborationStore.joinError}
                      <p
                        id="team-join-error"
                        role="alert"
                        class="text-xs leading-5 text-[var(--color-error)]"
                      >
                        {collaborationStore.joinError}
                      </p>
                    {/if}
                    <button
                      type="submit"
                      disabled={!teamsPane.teamJoinCode.trim() || collaborationStore.loading}
                      class="btn btn-primary w-full rounded-lg py-2.5 font-semibold"
                      >{collaborationStore.loading ? 'Joining…' : 'Request to join'}</button
                    >
                    <p class="text-center text-[11px] text-[var(--color-text-muted)]">
                      Browser guests can still use either signed invite link without installing
                      Koryphaios.
                    </p>
                  </form>
                </div>
              </div>
            {/if}

            <!-- ── SECOND SECTION: Share Models ── separate from collaboration;
               its own models-only invite link so it never grants session access. -->
            <div class="w-full border-t border-[var(--color-border)] pt-8">
              <ModelSharingPanel
                hostName={collaborationStore.activeCollab?.policy.hostName ||
                  teamsPane.teamHostName.trim() ||
                  'Host'}
              />
            </div>
          </SettingsPage>
        </div>
