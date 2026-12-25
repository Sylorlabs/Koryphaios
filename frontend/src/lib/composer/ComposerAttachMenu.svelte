<script lang="ts">
  // The composer's paperclip menu: attach media, or insert an `@path`
  // reference for a picked file/folder. Tauri surfaces use the native pickers;
  // everywhere else falls back to hidden browser file inputs. The reference
  // insertion itself stays with the composer (it owns the draft and caret).
  import { invoke } from '@tauri-apps/api/core';
  import Paperclip from 'lucide-svelte/icons/paperclip';

  interface Props {
    disabled?: boolean;
    onPickMediaFiles: (files: File[]) => void;
    insertReference: (path: string) => void;
    /** Turn selected composer text or a huge draft into a text attachment. */
    onAttachTextSelection?: () => void;
  }

  let { disabled = false, onPickMediaFiles, insertReference, onAttachTextSelection }: Props = $props();

  let open = $state(false);
  let mediaFileInputRef: HTMLInputElement;
  let fileInputRef: HTMLInputElement;
  let folderInputRef: HTMLInputElement;

  function handleMediaInput(e: Event) {
    const target = e.target as HTMLInputElement;
    onPickMediaFiles(Array.from(target.files ?? []));
    target.value = '';
  }

  function handleFileInput(e: Event) {
    const target = e.target as HTMLInputElement;
    if (!target.files?.length) return;
    for (const file of target.files) {
      const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      insertReference(path);
    }
    target.value = '';
    open = false;
  }

  function handleFolderInput(e: Event) {
    const target = e.target as HTMLInputElement;
    if (!target.files?.length) return;
    const paths = new Set<string>();
    for (const file of target.files) {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
      if (rel) {
        const folder = rel.includes('/') ? rel.split('/').slice(0, -1).join('/') : rel;
        if (folder) paths.add(folder.endsWith('/') ? folder : `${folder}/`);
      }
    }
    for (const path of paths) insertReference(path);
    target.value = '';
    open = false;
  }

  async function pickFiles() {
    open = false;
    const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
    if (inTauri) {
      try {
        const selected = await invoke<string[] | null>('select_files_dialog');
        if (selected?.length) {
          for (const path of selected) insertReference(path);
        }
        return;
      } catch (err: unknown) {
        console.debug(
          'Tauri file dialog failed:',
          err instanceof Error ? err.message : String(err),
        );
        // Fall through to browser picker
      }
    }
    fileInputRef?.click();
  }

  async function pickFolder() {
    open = false;
    const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
    if (inTauri) {
      try {
        const selected = await invoke<string | null>('select_folder_dialog');
        if (selected) insertReference(selected.endsWith('/') ? selected : `${selected}/`);
        return;
      } catch (err: unknown) {
        console.debug(
          'Tauri folder dialog failed:',
          err instanceof Error ? err.message : String(err),
        );
        // Fall through to browser picker
      }
    }
    folderInputRef?.click();
  }

  function handleClickOutside(e: MouseEvent) {
    if (!(e.target as HTMLElement).closest('.reference-picker')) open = false;
  }
</script>

<svelte:window onclick={handleClickOutside} />

<input
  type="file"
  multiple
  accept="image/*,audio/*,video/*,.txt,.md,.markdown,.json,.csv,.log,text/*,application/json"
  class="hidden"
  aria-label="Attach images, audio, video, or text files"
  bind:this={mediaFileInputRef}
  onchange={handleMediaInput}
/>
<input type="file" multiple class="hidden" bind:this={fileInputRef} onchange={handleFileInput} />
<input
  type="file"
  multiple
  class="hidden"
  bind:this={folderInputRef}
  onchange={handleFolderInput}
  webkitdirectory
/>
<div class="relative">
  <button
    type="button"
    class="flex items-center justify-center w-8 h-8 rounded-lg transition-colors hover:bg-[var(--color-surface-3)] disabled:opacity-40 disabled:cursor-not-allowed"
    style="color: var(--color-text-muted);"
    onclick={() => (open = !open)}
    {disabled}
    title="Attach media or reference a file or folder"
  >
    <Paperclip size={16} />
  </button>
  {#if open}
    <div
      class="absolute bottom-full right-0 mb-1 w-40 rounded-lg border shadow-xl z-50 overflow-hidden"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
    >
      <button
        type="button"
        class="w-full text-left px-3 py-2 text-xs text-[var(--color-text-primary)] hover:bg-[var(--color-surface-3)]"
        onclick={() => {
          open = false;
          mediaFileInputRef?.click();
        }}
      >
        Attach image, audio, video, or text…
      </button>
      {#if onAttachTextSelection}
        <button
          type="button"
          class="w-full text-left px-3 py-2 text-xs hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-primary);"
          title="Move the selected text (or the whole draft) into a text attachment chip"
          onclick={() => {
            open = false;
            onAttachTextSelection();
          }}
        >
          Attach selected text as file…
        </button>
      {/if}
      <button
        type="button"
        class="w-full text-left px-3 py-2 text-xs hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-primary);"
        onclick={() => void pickFiles()}
      >
        Pick file…
      </button>
      <button
        type="button"
        class="w-full text-left px-3 py-2 text-xs hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-primary);"
        onclick={() => void pickFolder()}
      >
        Pick folder…
      </button>
    </div>
  {/if}
</div>
