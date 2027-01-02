<script lang="ts">
  import Network from 'lucide-svelte/icons/network';
  import Terminal from 'lucide-svelte/icons/terminal';
  import Bot from 'lucide-svelte/icons/bot';
  let {acpView,onApi,onCli,onAcp}:{acpView:boolean;onApi:()=>void;onCli:()=>void;onAcp:()=>void}=$props();
</script>

<section class="connection-routes" aria-label="Provider connection types">
  <p>Connect by type</p>
  <div class="routes">
    <button type="button" onclick={onApi}>
      <Network size={17}/><span><strong>API endpoint</strong><small>Add a compatible endpoint</small></span>
    </button>
    <button type="button" onclick={onCli}>
      <Terminal size={17}/><span><strong>CLI integration</strong><small>Configure supported local CLIs</small></span>
    </button>
    <button type="button" class:chosen={acpView} onclick={onAcp} aria-pressed={acpView}>
      <Bot size={17}/><span><strong>ACP agent</strong><small>Find or add a compatible agent</small></span>
    </button>
  </div>
</section>
<style>
  .connection-routes p{font-size:12px;color:var(--color-text-muted);margin:0 0 8px;font-weight:500}
  .routes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}
  button{display:flex;align-items:center;gap:10px;min-width:0;text-align:left;padding:12px;
    border-radius:9px;color:var(--color-accent);background:var(--color-surface-2);transition:background .15s}
  button:hover,button.chosen{background:var(--color-surface-3)}
  span{min-width:0;display:grid;gap:3px}
  strong{font-size:13px;font-weight:600;color:var(--color-text-primary)}
  small{font-size:11px;line-height:1.35;color:var(--color-text-muted)}
  @media(max-width:700px){.routes{grid-template-columns:repeat(1,minmax(0,1fr));gap:5px}button{padding:9px 12px}}
</style>
