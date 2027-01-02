<script lang="ts">
  import { tick } from 'svelte';
  import Plus from 'lucide-svelte/icons/plus';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import ConfirmDialog from '$lib/components/ConfirmDialog.svelte';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import { portalToBody } from '$lib/utils/portal';

  let {
    profiles,
    value,
    name = $bindable(''),
    invalid = $bindable(false),
    label = 'Simulator profile',
    defaultName = 'My setup',
    disabled = false,
    onchange,
    ondelete,
  }: {
    profiles: { id: string; name: string; description?: string }[];
    value: string;
    name?: string;
    invalid?: boolean;
    label?: string;
    defaultName?: string;
    disabled?: boolean;
    onchange: (id: string) => void;
    ondelete: (id: string) => void;
  } = $props();

  let confirming = $state('');
  let nameField = $state<HTMLInputElement>();
  let deleteButton = $state<HTMLButtonElement>();
  const current = $derived(profiles.find((item) => item.id === value));
  const automatic = $derived(value === 'automatic');
  const duplicate = $derived(
    profiles.some(
      (item) =>
        (item.id !== value || automatic) && item.name.toLowerCase() === name.trim().toLowerCase(),
    ),
  );
  const options = $derived([
    ...profiles.map((item) => ({
      value: item.id,
      label: item.name,
      description: item.description,
    })),
    ...(!value ? [{ value: '', label: 'New profile' }] : []),
  ]);
  $effect(() => {
    invalid = duplicate || (!automatic && !name.trim()) || !!confirming;
    if (disabled || value !== confirming) confirming = '';
  });

  async function create() {
    onchange('');
    await tick();
    nameField?.focus();
  }

  async function cancel() {
    confirming = '';
    await tick();
    deleteButton?.focus();
  }
</script>

<div class="profile-editor">
  <div class="profile-row">
    <div class="profile-picker">
      <KorySelect {label} {value} {options} {disabled} {onchange} />
    </div>
    <button type="button" class="new-profile" disabled={disabled || !value} onclick={create}
      ><Plus size={14} />New profile</button
    >
    {#if current && !automatic}
      <button
        type="button"
        bind:this={deleteButton}
        class="delete"
        aria-label="Delete profile"
        title="Delete profile"
        {disabled}
        onclick={() => (confirming = value)}
      >
        <Trash2 size={14} />
      </button>
    {/if}
  </div>
  <label>
    Profile name
    <input
      bind:this={nameField}
      bind:value={name}
      autocomplete="off"
      aria-invalid={duplicate}
      placeholder={automatic ? defaultName : 'Name this profile'}
      maxlength="80"
      {disabled}
    />
  </label>
  {#if duplicate}<p role="alert">That profile name is already in use.</p>{/if}
</div>

{#if confirming && !disabled && current && confirming === value && !automatic}
  <div use:portalToBody>
    <ConfirmDialog
      open
      title="Delete profile?"
      message={`Only the saved profile “${current.name}” will be removed from this computer.`}
      confirmLabel="Delete profile"
      variant="danger"
      onConfirm={() => {
        confirming = '';
        ondelete(value);
      }}
      onCancel={cancel}
    />
  </div>
{/if}

<style>
  .profile-editor {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }
  .profile-row,
  button {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .profile-picker {
    flex: 1;
    min-width: 0;
  }
  label {
    display: grid;
    gap: 6px;
    font-weight: var(--font-medium);
  }
  input {
    min-width: 0;
    min-height: 34px;
    padding: 0 10px;
    color: var(--color-text-primary);
    background: var(--color-surface-1);
    border: none;
    border-radius: var(--radius-lg);
    font-weight: normal;
  }
  input:focus,
  button:focus-visible {
    outline: 1px solid var(--color-accent);
  }
  button {
    cursor: pointer;
    color: var(--color-text-secondary);
    min-height: 32px;
    padding: 0 9px;
    border: none;
    background: transparent;
    border-radius: var(--radius-md);
    white-space: nowrap;
  }
  button:hover:not(:disabled) {
    background: var(--color-surface-2);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .new-profile {
    color: var(--color-accent);
    border: none;
    background: transparent;
  }
  button.delete:hover:not(:disabled) {
    color: var(--color-error);
    background: var(--color-error-bg);
  }
  p {
    color: var(--color-error);
  }
</style>
