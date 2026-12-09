<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import Check from 'lucide-svelte/icons/check';
  import ImagePlus from 'lucide-svelte/icons/image-plus';
  import X from 'lucide-svelte/icons/x';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import {
    isNoteEmoji,
    MAX_NOTE_EMOJI_LENGTH,
    MAX_NOTE_ICON_LABEL_LENGTH,
    NOTE_ICON_CHOICES,
    searchNoteEmoji,
    type NoteIcon,
  } from '@koryphaios/shared';

  let { noteId, x, y, icon, onclose }: {
    noteId: string;
    x: number;
    y: number;
    icon?: NoteIcon;
    onclose: () => void;
  } = $props();
  let fileInput = $state<HTMLInputElement>();
  let menu = $state<HTMLDivElement>();
  let busy = $state(false);
  let error = $state('');
  let left = $state(0);
  let top = $state(0);
  // The draft is seeded once when the menu opens; later icon updates must not overwrite typing.
  let draftLabel = $state(untrack(() => icon?.label ?? ''));
  let emojiDraft = $state('');
  let emojiQuery = $state('');
  let alive = true;
  const projectAtOpen = projectStore.currentPath;

  const emojiCandidate = $derived(emojiDraft.trim());
  const emojiValid = $derived(isNoteEmoji(emojiCandidate));
  const emojiError = $derived(
    emojiCandidate.length === 0 ? ''
      : emojiCandidate.length > MAX_NOTE_EMOJI_LENGTH ? 'That is too long for one emoji.'
      : emojiValid ? ''
      : 'Enter exactly one emoji. Text, spaces and symbols that are not emoji are not allowed.',
  );
  const emojiResults = $derived(searchNoteEmoji(emojiQuery));

  /** Quick picks, free emoji and the grid all store the same appearance-only shape. */
  function isChosen(value: string): boolean {
    return !!icon && icon.kind !== 'image' && icon.value === value;
  }

  function chooseEmoji(): void {
    if (!emojiValid || busy) return;
    void choose({ kind: 'emoji', value: emojiCandidate });
  }

  async function choose(next: NoteIcon | null): Promise<void> {
    if (!alive || busy || projectStore.currentPath !== projectAtOpen) return;
    busy = true;
    error = '';
    const label = draftLabel.trim().slice(0, MAX_NOTE_ICON_LABEL_LENGTH);
    const payload = next ? { ...next, ...(label ? { label } : {}) } : null;
    if (await notesStore.setNoteIcon(noteId, payload)) { if (alive) onclose(); }
    else error = 'Could not save this icon. Try again.';
    busy = false;
  }

  /** A label is appearance metadata: it never edits the note document. */
  function saveLabel(): void {
    if (!alive || busy || !icon) return;
    const next = draftLabel.trim().slice(0, MAX_NOTE_ICON_LABEL_LENGTH);
    if ((icon.label ?? '') === next) return;
    void choose({ ...icon, ...(next ? { label: next } : {}) });
  }

  async function upload(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'].includes(file.type)) {
      error = 'Choose a PNG, JPEG, GIF, WebP, or SVG image.';
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      error = 'Choose an image smaller than 5 MB.';
      return;
    }
    busy = true;
    error = '';
    const url = URL.createObjectURL(file);
    try {
      // Flatten uploads into a small PNG. SVG never reaches a document/iframe,
      // animated images use their first frame, and huge originals stay off the graph.
      const image = new globalThis.Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 96;
      const ctx = canvas.getContext('2d');
      if (!ctx || !image.naturalWidth || !image.naturalHeight) throw new Error('Invalid image');
      const ratio = Math.min(96 / image.naturalWidth, 96 / image.naturalHeight);
      const width = image.naturalWidth * ratio;
      const height = image.naturalHeight * ratio;
      ctx.drawImage(image, (96 - width) / 2, (96 - height) / 2, width, height);
      busy = false;
      await choose({ kind: 'image', value: canvas.toDataURL('image/png') });
    } catch {
      error = 'This image could not be read. Try another file.';
      busy = false;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function keydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onclose();
      return;
    }
    // Text fields keep their own caret movement; arrows only roam the buttons.
    if (event.target instanceof HTMLInputElement) return;
    const buttons = [...(menu?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const step = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + step + buttons.length) % buttons.length;
      buttons[next]?.focus();
    } else if (event.key === 'Tab') onclose();
  }

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    void tick().then(() => {
      left = Math.max(8, Math.min(x, window.innerWidth - (menu?.offsetWidth ?? 240) - 8));
      top = Math.max(8, Math.min(y, window.innerHeight - (menu?.offsetHeight ?? 260) - 8));
      menu?.querySelector<HTMLButtonElement>('button')?.focus();
    });
    const outside = (event: PointerEvent) => {
      if (!menu?.contains(event.target as Node)) onclose();
    };
    const dismiss = () => onclose();
    window.addEventListener('pointerdown', outside);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      alive = false;
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  });
</script>

<div bind:this={menu} class="note-icon-menu" style:left={`${left}px`} style:top={`${top}px`}
  role="menu" tabindex="-1" aria-label="Note icon" aria-busy={busy} onkeydown={keydown}>
  <div class="menu-heading">
    <span>Note icon</span>
    <button type="button" role="menuitem" aria-label="Close note icon menu" onclick={onclose}><X size={13} /></button>
  </div>
  <div class="icon-grid">
    {#each NOTE_ICON_CHOICES as choice}
      <button type="button" role="menuitemradio" aria-checked={icon?.kind === 'builtin' && icon.value === choice.value}
        aria-label={choice.label} title={choice.label} disabled={busy}
        onclick={() => void choose({ kind: 'builtin', value: choice.value })}>
        {choice.value}
        {#if icon?.kind === 'builtin' && icon.value === choice.value}<Check size={10} class="chosen" />{/if}
      </button>
    {/each}
  </div>
  <div class="emoji-field">
    <div class="emoji-input">
      <span id="note-emoji-label">Any emoji</span>
      <span class="emoji-row">
        <span class="emoji-preview" aria-hidden="true">{emojiValid ? emojiCandidate : '·'}</span>
        <input
          bind:value={emojiDraft}
          aria-labelledby="note-emoji-label"
          maxlength={MAX_NOTE_EMOJI_LENGTH * 2}
          placeholder="Paste or type an emoji"
          autocomplete="off"
          spellcheck="false"
          disabled={busy}
          aria-invalid={emojiError ? 'true' : undefined}
          aria-describedby={emojiError ? 'note-emoji-error' : undefined}
          onkeydown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              chooseEmoji();
            }
          }}
        />
        <button type="button" class="emoji-use" disabled={busy || !emojiValid} onclick={chooseEmoji}>Use</button>
      </span>
    </div>
    {#if emojiError}<p id="note-emoji-error" class="field-error" role="alert">{emojiError}</p>{/if}
  </div>
  <div class="emoji-search">
    <input type="search" bind:value={emojiQuery} placeholder="Search emoji" aria-label="Search emoji"
      autocomplete="off" disabled={busy} />
    <div class="emoji-grid" role="group" aria-label="Emoji results">
      {#each emojiResults as entry (entry.emoji)}
        <button type="button" role="menuitemradio" aria-checked={isChosen(entry.emoji)}
          aria-label={entry.name} title={entry.name} disabled={busy}
          onclick={() => void choose({ kind: 'emoji', value: entry.emoji })}>{entry.emoji}</button>
      {:else}
        <p class="hint">No emoji match “{emojiQuery.trim()}”.</p>
      {/each}
    </div>
  </div>
  <label class="label-field">
    <span>Label</span>
    <input
      bind:value={draftLabel}
      maxlength={MAX_NOTE_ICON_LABEL_LENGTH}
      placeholder="e.g. Incident notes"
      disabled={busy || !icon}
      onkeydown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          saveLabel();
        }
      }}
      onblur={saveLabel}
    />
  </label>
  <button type="button" role="menuitem" class="menu-action" disabled={busy} onclick={() => fileInput?.click()}>
    <ImagePlus size={14} /> Upload your own icon
  </button>
  {#if icon}<button type="button" role="menuitem" class="menu-action" disabled={busy}
    onclick={() => void choose(null)}><X size={14} /> Reset to default</button>{/if}
  <input bind:this={fileInput} hidden type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
    aria-label="Upload a note icon" onchange={(event) => void upload(event)} />
  {#if error}<p class="error" role="alert">{error}</p>{:else}<p class="hint">{busy ? 'Saving icon…' : 'PNG, JPEG, GIF, WebP or SVG · up to 5 MB'}</p>{/if}
</div>

<style>
  .note-icon-menu { position: fixed; z-index: 140; width: 276px; max-width: calc(100vw - 16px); padding: 10px; border-radius: 14px; background: var(--color-surface-2); color: var(--color-text-primary); box-shadow: 0 12px 40px rgb(0 0 0 / 28%); }
  .menu-heading { display: flex; align-items: center; justify-content: space-between; padding: 0 6px 8px; color: var(--color-text-muted); font-size: 11px; font-weight: 600; }
  button { border: 0; background: transparent; color: inherit; border-radius: 7px; cursor: pointer; }
  button:hover:not(:disabled) { background: var(--color-surface-3); }
  button:disabled { opacity: 0.45; cursor: wait; }
  .menu-heading button { padding: 4px; }
  .icon-grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 2px; margin-bottom: 8px; }
  .icon-grid button { position: relative; height: 34px; font-size: 20px; }
  .icon-grid button[aria-checked='true'] { background: var(--color-accent-transparent); }
  .icon-grid :global(.chosen) { position: absolute; bottom: 2px; right: 2px; color: var(--color-accent); }
  .emoji-field, .emoji-search { margin: 0 6px 8px; }
  .emoji-input { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--color-text-muted); }
  .emoji-row { display: flex; align-items: center; gap: 6px; }
  .emoji-preview { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; flex-shrink: 0; font-size: 20px; border-radius: 8px; background: var(--color-surface-1); }
  .emoji-input input, .emoji-search input { flex: 1; min-width: 0; border: 1px solid var(--color-border); border-radius: 7px; background: var(--color-surface-1); color: var(--color-text-primary); padding: 6px 8px; font: inherit; font-size: 12px; }
  .emoji-input input[aria-invalid='true'] { border-color: var(--color-error); }
  .emoji-input input:disabled, .emoji-search input:disabled { opacity: 0.45; }
  .emoji-use { padding: 6px 8px; font-size: 12px; border: 1px solid var(--color-border); }
  .emoji-use:disabled { opacity: 0.45; }
  .emoji-search { display: flex; flex-direction: column; gap: 6px; }
  .emoji-search input { width: 100%; box-sizing: border-box; }
  .emoji-grid { display: grid; grid-template-columns: repeat(8, 1fr); gap: 2px; max-height: 148px; overflow-y: auto; }
  .emoji-grid button { height: 30px; font-size: 18px; }
  .emoji-grid button[aria-checked='true'] { background: var(--color-accent-transparent); }
  .emoji-grid .hint { grid-column: 1 / -1; margin: 4px 0; }
  .field-error { margin: 4px 0 0; font-size: 11px; line-height: 1.5; color: var(--color-error); }
  .label-field { display: flex; flex-direction: column; gap: 4px; margin: 0 6px 8px; font-size: 11px; color: var(--color-text-muted); }
  .label-field input { border: 1px solid var(--color-border); border-radius: 7px; background: var(--color-surface-1); color: var(--color-text-primary); padding: 6px 8px; font: inherit; font-size: 12px; }
  .label-field input:disabled { opacity: 0.45; }
  .menu-action { display: flex; align-items: center; gap: 8px; width: 100%; padding: 9px 7px; text-align: left; font-size: 12px; }
  .hint, .error { margin: 6px 6px 2px; font-size: 11px; line-height: 1.5; color: var(--color-text-muted); }
  .error { color: var(--color-error); }
</style>
