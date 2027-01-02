<script lang="ts">
  import { createComposerChecklists } from './checklists.svelte';
  let { sessionId }: { sessionId: string } = $props();
  const state = createComposerChecklists(() => sessionId);
</script>
<p data-testid={sessionId}>{state.open ? 'open' : 'closed'}:{state.activeCount}</p>
<button type="button" onclick={() => state.execute('direct ' + sessionId)}>Create {sessionId}</button>
