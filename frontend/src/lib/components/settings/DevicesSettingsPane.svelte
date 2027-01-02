<script lang="ts">
  import SettingsPage from './SettingsPage.svelte';
  import LinkDevicePanel from '../LinkDevicePanel.svelte';
  import ComputeNodesSettings from './compute/ComputeNodesSettings.svelte';
  import { settingsShell } from './settings-shell-state.svelte';
  import MonitorSmartphone from 'lucide-svelte/icons/monitor-smartphone';
  import Cpu from 'lucide-svelte/icons/cpu';

  let {active=true}:{active?:boolean}=$props();
  const view=$derived(settingsShell.devicesView);
  let linkedVisited=$state(false);
  let computeVisited=$state(false);
  $effect(()=>{
    if(!active)return;
    if(view==='linked')linkedVisited=true;
    else computeVisited=true;
  });
</script>

<SettingsPage title="Devices" width="wide"
  description="Keep access and compute in one place. Linked devices let you reach your chats; compute nodes add execution capacity. Local execution stays the default.">
  <div class="device-views" role="group" aria-label="Device settings view">
    <button type="button" class:chosen={view==='linked'} aria-pressed={view==='linked'} onclick={()=>settingsShell.selectDevicesView('linked')}>
      <MonitorSmartphone size={18}/><span><strong>Linked devices</strong><small>Phones, desktops and approved access</small></span>
    </button>
    <button type="button" class:chosen={view==='compute'} aria-pressed={view==='compute'} onclick={()=>settingsShell.selectDevicesView('compute')}>
      <Cpu size={18}/><span><strong>Compute nodes</strong><small>CPU, RAM and execution targets</small></span>
    </button>
  </div>
  {#if linkedVisited || (active && view==='linked')}
    <div hidden={view!=='linked'}><LinkDevicePanel embedded active={active&&view==='linked'}/></div>
  {/if}
  {#if computeVisited || (active && view==='compute')}
    <div hidden={view!=='compute'}><ComputeNodesSettings embedded/></div>
  {/if}
</SettingsPage>

<style>
  .device-views{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;
    padding:5px;border-radius:12px;background:var(--color-surface-0);}
  .device-views button{display:flex;align-items:center;gap:12px;text-align:left;
    min-width:0;padding:13px;border-radius:9px;color:var(--color-text-muted);transition:background .15s;}
  .device-views button:hover{background:var(--color-surface-2);}
  .device-views button.chosen{background:var(--color-surface-3);color:var(--color-accent);}
  .device-views span{display:grid;gap:3px;min-width:0}
  .device-views strong{font-size:14px;font-weight:600;color:var(--color-text-primary)}
  .device-views small{font-size:11px;line-height:1.35;color:var(--color-text-muted);}
  @media(max-width:560px){.device-views{grid-template-columns:1fr}.device-views button{padding:11px}}
</style>
