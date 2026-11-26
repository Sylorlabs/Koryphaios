<script lang="ts">
  // Stand-in for TerminalView in tests: xterm.js needs a real canvas.
  let {
    terminalId,
    visible = true,
    exited = false,
  }: { sessionId: string; terminalId: string; visible?: boolean; exited?: boolean } = $props();

  export function copySelection(): boolean {
    return false;
  }
  export function paste(): void {}
  export function clear(): void {}
  export function focus(): void {}
  export function findNext(): boolean {
    return false;
  }
  export function findPrevious(): boolean {
    return false;
  }
  export function clearSearch(): void {}
</script>

<div data-testid="fake-terminal-view" data-terminal-id={terminalId} data-visible={String(visible)} data-exited={String(exited)}></div>
