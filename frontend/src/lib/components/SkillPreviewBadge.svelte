<script lang="ts">
  import type {SkillPreviewAssessment} from '$lib/stores/skill-invocations.svelte';
  let {preview,version}:{preview:SkillPreviewAssessment;version?:string}=$props();
  const label=$derived(preview.status==='qualified'?'Qualified':preview.status==='evaluating'?'Evaluating':preview.status==='blocked'?'Blocked':'Unmeasured');
</script>
<span class="preview-badge" class:blocked={preview.status==='blocked'} class:qualified={preview.status==='qualified'}
  title={[version?`Content v${version}`:'',...preview.reasons].filter(Boolean).join(' · ')}>{label}</span>
<style>
  .preview-badge { display:inline-block; border:1px solid var(--color-border); border-radius:4px; padding:1px 6px; font-size:10px; color:var(--color-text-muted); white-space:nowrap; }
  .blocked { color:var(--color-warning); }
  .qualified { color:var(--color-success); }
</style>
