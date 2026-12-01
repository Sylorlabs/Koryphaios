// The composer's docked checklist panel: when it reveals itself, and the
// `kory:checklist-action` window command (`/checklist` and the palette both
// route here because the docked list is owned by the composer).
//
// Checklists stay behind the more-actions menu until asked for, so an unused
// list never takes composer space away from the message being written.

import { checklistStore } from '$lib/stores/checklists.svelte';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { toastStore } from '$lib/stores/toast.svelte';

export function createComposerChecklists() {
  let open = $state(false);

  // The panel itself no longer decides visibility, so this chat's existing
  // lists still reveal it without being asked for — and dismissing it sticks
  // until the set of lists changes, which is when a new checklist arrives.
  const revealKey = $derived(checklistStore.active.map((entry) => entry.id).join(','));
  $effect(() => {
    if (revealKey) {
      open = true;
      return;
    }
    // Closing the last list takes the docked panel with it, once the store has
    // actually loaded — a fresh chat must not close a panel the user just
    // opened with `/checklist` before its first fetch resolves.
    if (checklistStore.loaded) open = false;
  });

  // /checklist and the palette route here, since the docked list is owned by
  // the composer. A bare command reveals whatever this chat already has; a
  // title creates the list immediately so the command does something on its own.
  $effect(() => {
    const command = async (event: Event) => {
      const title = ((event as CustomEvent<{ title?: string }>).detail?.title ?? '').trim();
      if (!title) {
        // A bare `/checklist` is a toggle: running it again takes down the
        // docked surface the first one opened, so the composer can clear it
        // without reaching for the pointer.
        open = !open;
        return;
      }
      open = true;
      if (!sessionStore.activeSessionId) {
        toastStore.error('Open a chat before creating a checklist');
        return;
      }
      const created = await checklistStore.create({ title });
      if (!created) toastStore.error(checklistStore.error || 'Could not create checklist');
    };
    window.addEventListener('kory:checklist-action', command);
    return () => window.removeEventListener('kory:checklist-action', command);
  });

  return {
    get open() {
      return open;
    },
    set open(next: boolean) {
      open = next;
    },
    get activeCount() {
      return checklistStore.active.length;
    },
  };
}

export type ComposerChecklists = ReturnType<typeof createComposerChecklists>;
