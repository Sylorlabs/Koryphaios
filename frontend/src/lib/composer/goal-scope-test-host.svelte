<script lang="ts">
  import { createGoalComposer } from './goal-composer.svelte';
  let { sessionId }: { sessionId: string } = $props();
  const state = createGoalComposer(() => sessionId, () => 'provider:model-' + sessionId);
</script>
<p data-testid={sessionId}>{state.showComposer ? 'open' : 'closed'}:{state.objective}</p>
<button type="button" onclick={() => state.create()}>Save {sessionId}</button>
