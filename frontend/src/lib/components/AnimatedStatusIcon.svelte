<script lang="ts">
  import type { AgentStatus } from '@koryphaios/shared';

  interface Props {
    status: AgentStatus;
    size?: number;
    isManager?: boolean;
    isStatic?: boolean;
    phase?: string;
  }

  let { status, size = 20, isManager: _isManager = false, isStatic = false, phase: _phase = undefined }: Props = $props();

  // The thinking bulb clips through a document-scoped `url(#...)` reference, so
  // a fixed id is shared by every status icon on screen and breaks as soon as
  // one of them unmounts. `$props.id()` mints a unique id per component instance
  // and, unlike a random string, is stable across SSR hydration so the server
  // and client agree on the reference.
  const bulbClipId = $props.id();
</script>

<!-- Animated status icons with distinct animations per agent state -->

<div class="status-icon-container {isStatic ? 'static-mode' : ''}" style="width: {size}px; height: {size}px;">
{#if status === 'thinking'}
  <!-- Thinking: the glass breathes and sparks rise off it -->
  <div class="status-icon thinking" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <defs>
        <clipPath id="bulb-fill-{bulbClipId}">
          <path d="M12 4a5.5 5.5 0 0 1 3.7 9.6V16.5a1 1 0 0 1-1 1h-5.4a1 1 0 0 1-1-1v-2.9A5.5 5.5 0 0 1 12 4z"/>
        </clipPath>
      </defs>
      <g class="bulb-body">
        <!-- Bulb body -->
        <path d="M12 4a5.5 5.5 0 0 1 3.7 9.6V16.5a1 1 0 0 1-1 1h-5.4a1 1 0 0 1-1-1v-2.9A5.5 5.5 0 0 1 12 4z"
              class="text-yellow-400" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        <g clip-path="url(#bulb-fill-{bulbClipId})">
          <rect x="6.5" y="4" width="11" height="13.5" class="bulb-fill-rect text-yellow-300" fill="currentColor"/>
        </g>
        <!-- Base lines -->
        <path d="M10 17.5h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-yellow-400"/>
        <path d="M10.5 19h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" class="text-yellow-400/60"/>
      </g>
      <!-- Sparks. Every path stays inside the 24-unit box: this icon is drawn at
           12–16px in the sidebar and the agent thread, and a spark that crosses
           the top edge bleeds into the row above instead of reading as a spark. -->

    </svg>
  </div>

{:else if status === 'tool_calling'}
  <!-- Tool activity: a terminal prompt. This replaces the amber lucide wrench
       that used to strike a wall here. That icon implied one specific hardware
       action for every tool call, and it was the same wrench shape the chat feed
       used for generic tools. A prompt reads as "a command is running" for shell
       work, file reads and search alike, and it matches the terminal glyph in
       activity-glyphs.ts. -->
  <div class="status-icon tool-command" style="width: {size}px; height: {size}px; position:relative; display:inline-flex; align-items:center; justify-content:center;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size} aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2.2" stroke="currentColor" stroke-width="1.5" class="text-slate-400"/>
      <path d="M3 8.5h18" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-slate-400"/>
      <path d="M6.4 11.9l2.3 2.3-2.3 2.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="text-emerald-400 cmd-chevron"/>
      <path d="M11 16.5h3.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-emerald-400"/>
      <path d="M16.2 14.5v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-emerald-400 cmd-caret"/>
    </svg>
  </div>

{:else if status === 'streaming'}
  <!-- Flowing lines animation -->
  <div class="status-icon streaming" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <path d="M4 6h16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-blue-400 stream-line line-1"/>
      <path d="M4 10h12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-blue-300 stream-line line-2"/>
      <path d="M4 14h14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-blue-400 stream-line line-3"/>
      <path d="M4 18h8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-blue-300 stream-line line-4"/>
    </svg>
  </div>

{:else if status === 'verifying'}
  <!-- Verifying: a scan band sweeps down through the clipboard. The check mark
       belongs to the completed state, so it does not appear while work is
       still being verified. -->
  <div class="status-icon verifying" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <rect x="5" y="5.2" width="14" height="15.2" rx="1.8" stroke="currentColor" stroke-width="1.5" class="text-purple-400"/>
      <path d="M9.4 5.2v-.7a2.6 2.6 0 0 1 5.2 0v.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-purple-400"/>
      <rect class="scan-band text-purple-300" x="6.6" y="7.4" width="10.8" height="2" rx="0.7" fill="currentColor"/>
    </svg>
  </div>

{:else if status === 'criticizing'}
  <!-- Critic review: the shield holds its verdict check while a reflection
       sweeps from the top-left corner to the bottom-right corner. -->
  <div class="status-icon criticizing" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <path d="M12 3.2 4.8 6.2v5.4c0 4.6 3.1 8 7.2 9.8 4.1-1.8 7.2-5.2 7.2-9.8V6.2z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="text-emerald-400"/>
      <path d="M8.8 12.1l2.2 2.3 4.4-4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="text-emerald-300"/>
      <path class="shield-shine text-emerald-200" d="M8 11.4 11.4 7.1" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>
    </svg>
  </div>

{:else if status === 'compacting'}
  <!-- Press: the plate and the stack compress all the way into the base, hold,
       then rise slowly and repeat. -->
  <div class="status-icon compacting" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <!-- Rails -->
      <line x1="4.6" y1="6" x2="4.6" y2="18.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" class="text-orange-400/50"/>
      <line x1="19.4" y1="6" x2="19.4" y2="18.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" class="text-orange-400/50"/>
      <!-- Base plate -->
      <rect x="4" y="18.6" width="16" height="2.6" rx="1" fill="currentColor" class="text-orange-400"/>
      <!-- Content being compressed -->
      <g class="press-lines">
        <path d="M7.2 9.4h9.6M7.2 12.4h9.6M7.2 15.4h9.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" class="text-orange-300"/>
      </g>
      <!-- Top plate follows the stack down -->
      <rect class="press-plate text-orange-400" x="4" y="3.4" width="16" height="2.6" rx="1" fill="currentColor"/>
    </svg>
  </div>

{:else if status === 'waiting'}
  <!-- Paused circle with a soft pulse while an external provider queue clears. -->
  <div class="status-icon waiting" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.5" class="text-amber-400 pause-ring"/>
      <line x1="9.5" y1="9" x2="9.5" y2="15" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="text-amber-300"/>
      <line x1="14.5" y1="9" x2="14.5" y2="15" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="text-amber-300"/>
    </svg>
  </div>

{:else if status === 'waiting_user'}
  <!-- Waiting for you: a message bubble holding a ticking clock, so the wait
       itself reads as passing time. Workers used to fall through to the idle
       dot here, which made "needs you" look like "nothing happening". -->
  <div class="status-icon waiting-user" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <path d="M20.2 13.8a2.4 2.4 0 0 1-2.4 2.4H9.2L4.6 19.6v-3.4a2.4 2.4 0 0 1-.8-1.8V6.2a2.4 2.4 0 0 1 2.4-2.4h11.6a2.4 2.4 0 0 1 2.4 2.4z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" class="text-amber-400"/>
      <circle cx="12" cy="9.5" r="3.5" stroke="currentColor" stroke-width="1.3" class="text-amber-300"/>
      <g class="clock-hour text-amber-300"><path d="M12 9.5V7.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></g>
      <g class="clock-minute text-amber-300"><path d="M12 9.5h1.9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></g>
      <circle cx="12" cy="9.5" r="0.7" fill="currentColor" class="text-amber-300"/>
    </svg>
  </div>

{:else if status === 'done'}
  <!-- Checkmark with pop-in -->
  <div class="status-icon done" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.5" class="text-emerald-500 check-circle"/>
      <path d="M8 12l3 3 5-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-emerald-400 check-mark"/>
    </svg>
  </div>

{:else if status === 'error'}
  <!-- Alert triangle - static, no animation -->
  <div class="status-icon error" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"
            stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="text-red-500"/>
      <line x1="12" y1="9" x2="12" y2="13" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="text-red-400"/>
      <circle cx="12" cy="16" r="0.5" fill="currentColor" class="text-red-400"/>
    </svg>
  </div>

{:else if status === 'analyzing'}
  <!-- Analyzing: three concentric rings pulse inward in sequence around a core
       dot. No eye here: the eye means a provider response is pending. -->
  <div class="status-icon analyzing" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <circle class="ana-ring ana-ring-1 text-violet-400" cx="12" cy="12" r="8.2" stroke="currentColor" stroke-width="1.2"/>
      <circle class="ana-ring ana-ring-2 text-violet-400" cx="12" cy="12" r="5.5" stroke="currentColor" stroke-width="1.3"/>
      <circle class="ana-ring ana-ring-3 text-violet-300" cx="12" cy="12" r="2.9" stroke="currentColor" stroke-width="1.5"/>
      <circle class="ana-core text-violet-300" cx="12" cy="12" r="1.35" fill="currentColor"/>
    </svg>
  </div>

{:else if status === 'searching'}
  <!-- Exploring: just the magnifying glass, sweeping left and right. The old
       folder-under-glass composition read as "listing a directory" rather than
       searching, and at 12–15px the two shapes competed. -->
  <div class="status-icon exploring" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <g class="magnifier">
        <circle cx="10.5" cy="10.5" r="5.75" stroke="currentColor" stroke-width="1.5" class="text-sky-300"/>
        <path d="M14.8 14.8L19.5 19.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" class="text-sky-300"/>
      </g>
    </svg>
  </div>

{:else if status === 'reading'}
  <!-- Eyeball looking left/right with occasional blink -->
  <div class="status-icon reading" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <!-- Eye outline -->
      <circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="1.5" class="text-cyan-400"/>
      <!-- Iris -->
      <circle cx="12" cy="12" r="4" fill="currentColor" class="text-cyan-300 iris"/>
      <!-- Pupil -->
      <circle cx="12" cy="12" r="2" fill="currentColor" class="text-slate-900"/>
      <!-- Highlight -->
      <circle cx="13" cy="11" r="0.8" fill="currentColor" class="text-white highlight"/>
      <!-- Eyelid for blink -->
      <path d="M4 12h16" stroke="currentColor" stroke-width="1.5" class="text-cyan-400 eyelid" stroke-linecap="round"/>
    </svg>
  </div>

{:else if status === 'writing'}
  <!-- Pen writing animation -->
  <div class="status-icon writing" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <!-- Paper/document -->
      <rect x="4" y="4" width="14" height="16" rx="1" stroke="currentColor" stroke-width="1.5" class="text-amber-400"/>
      <!-- Lines on paper -->
      <line x1="7" y1="9" x2="15" y2="9" stroke="currentColor" stroke-width="1" class="text-amber-300 paper-line"/>
      <line x1="7" y1="13" x2="15" y2="13" stroke="currentColor" stroke-width="1" class="text-amber-300 paper-line"/>
      <line x1="7" y1="17" x2="12" y2="17" stroke="currentColor" stroke-width="1" class="text-amber-300 paper-line"/>
      <!-- Pen body -->
      <line x1="18" y1="6" x2="12" y2="18" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="text-violet-400 pen-body"/>
      <!-- Pen tip -->
      <path d="M12 18l-1.5-3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-violet-300 pen-tip"/>
      <!-- Ink line appearing -->
      <line x1="8" y1="9" x2="10" y2="9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" class="text-violet-500 ink-line"/>
    </svg>
  </div>

{:else}
  <!-- Idle: subtle breathing dot -->
  <div class="status-icon idle" style="width: {size}px; height: {size}px;">
    <svg viewBox="0 0 24 24" fill="none" width={size} height={size}>
      <circle cx="12" cy="12" r="4" class="text-[var(--color-text-muted)] idle-breathe" fill="currentColor" opacity="0.3"/>
    </svg>
  </div>
{/if}
</div>

<style>
  .status-icon-container {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  /* The glyph palette is tuned for the dark surfaces. On the light theme the
     400-weight yellows, cyans and greens fall under 2:1 against white, so the
     strokes are deepened rather than re-coloured per state. */
  :global([data-theme='light']) .status-icon-container svg {
    filter: brightness(0.7) saturate(1.35);
  }

  .static-mode *, .static-mode {
    animation: none !important;
    stroke-dashoffset: 0 !important;
    opacity: 1 !important;
  }

  .status-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  /* A restrained vertical bounce keeps the thinking state lively without glow. */
  .thinking { animation: bulb-bounce 1.2s ease-in-out infinite; }
  .thinking .bulb-body { transform-origin: 50% 50%; animation: bulb-tilt 1.2s ease-in-out infinite; }
  .thinking .bulb-fill-rect { animation: bulb-fill 1.6s ease-in-out infinite; }
  @keyframes bulb-bounce {
    0%, 100% { transform: translateY(0); }
    32% { transform: translateY(-1.8px); }
    58% { transform: translateY(0); }
  }
  @keyframes bulb-tilt {
    0%, 100% { transform: rotate(0); }
    32% { transform: rotate(-4deg); }
    58% { transform: rotate(2deg); }
  }
  @keyframes bulb-fill {
    0%, 100% { y: 17.5; height: 0; opacity: 0; }
    25% { y: 14; height: 3.5; opacity: 0.3; }
    35%, 50% { y: 4; height: 13.5; opacity: 1; }
    65% { y: 10; height: 7.5; opacity: 0.5; }
  }

  /* ── Tool activity: terminal prompt with a caret ─── */
  .tool-command .cmd-caret {
    animation: caret-blink 1s step-end infinite;
  }
  .tool-command .cmd-chevron {
    animation: chevron-nudge 1.6s ease-in-out infinite;
  }
  @keyframes caret-blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0; }
  }
  @keyframes chevron-nudge {
    0%, 100% { transform: translateX(0); }
    50% { transform: translateX(0.6px); }
  }

  /* ── Exploring: magnifying glass sweeping ────────── */
  .exploring .magnifier {
    animation: mag-sweep 1.6s ease-in-out infinite;
    transform-origin: 12px 12px;
  }
  @keyframes mag-sweep {
    0%, 100% { transform: translateX(-2.5px); }
    50% { transform: translateX(2.5px); }
  }

  /* ── Streaming: flowing lines ───────────────────── */
  .stream-line {
    stroke-dasharray: 20;
    stroke-dashoffset: 20;
  }
  .line-1 { animation: stream-flow 1.5s ease-in-out infinite; }
  .line-2 { animation: stream-flow 1.5s ease-in-out infinite 0.2s; }
  .line-3 { animation: stream-flow 1.5s ease-in-out infinite 0.4s; }
  .line-4 { animation: stream-flow 1.5s ease-in-out infinite 0.6s; }
  @keyframes stream-flow {
    0% { stroke-dashoffset: 20; opacity: 0.3; }
    50% { stroke-dashoffset: 0; opacity: 1; }
    100% { stroke-dashoffset: -20; opacity: 0.3; }
  }

  /* ── Verifying: clipboard scan band ─────────────── */
  .verifying .scan-band {
    transform-box: view-box;
    animation: scan-band 1.6s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite;
  }
  @keyframes scan-band {
    0% { transform: translateY(0); opacity: 0; }
    8% { opacity: 0.7; }
    56% { transform: translateY(8.8px); opacity: 0.95; }
    66% { transform: translateY(8.8px); opacity: 0; }
    68%, 100% { transform: translateY(0); opacity: 0; }
  }

  /* ── Critic review: reflection sweeps top-left to bottom-right ─ */
  .criticizing .shield-shine {
    opacity: 0;
    animation: shield-shine 2.2s ease-in-out infinite;
  }
  @keyframes shield-shine {
    0%, 18% { opacity: 0; transform: translate(0, 0); }
    28% { opacity: 0.95; }
    54% { opacity: 0.95; transform: translate(3.6px, 4.4px); }
    70%, 100% { opacity: 0; transform: translate(3.6px, 4.4px); }
  }

  /* ── Compacting: full press of the stack, slow release ───────── */
  .compacting .press-plate {
    transform-box: view-box;
    animation: press-plate 2.8s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite;
  }
  .compacting .press-lines {
    transform-box: view-box;
    transform-origin: 12px 17.2px;
    animation: press-lines 2.8s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite;
  }
  @keyframes press-plate {
    0%, 8%, 100% { transform: translateY(0); }
    34%, 44% { transform: translateY(12.2px); }
  }
  @keyframes press-lines {
    0%, 8%, 100% { transform: scaleY(1); opacity: 1; }
    34%, 44% { transform: scaleY(0.08); opacity: 0.35; }
  }

  /* ── Waiting user: clock hands tick inside the bubble ───────── */
  .waiting-user .clock-hour,
  .waiting-user .clock-minute {
    transform-box: view-box;
    transform-origin: 12px 9.5px;
  }
  .waiting-user .clock-hour {
    animation: clock-turn 4.8s linear infinite;
  }
  .waiting-user .clock-minute {
    animation: clock-turn 0.9s linear infinite;
  }
  @keyframes clock-turn {
    to { transform: rotate(360deg); }
  }
  .waiting .pause-ring {
    animation: pause-pulse 1.6s ease-in-out infinite;
  }
  @keyframes pause-pulse {
    0%, 100% { opacity: 0.55; transform: scale(0.94); transform-origin: center; }
    50% { opacity: 1; transform: scale(1); transform-origin: center; }
  }

  /* ── Done: checkmark pop-in ─────────────────────── */
  .done .check-circle {
    animation: circle-draw 0.5s ease-out forwards;
    stroke-dasharray: 60;
    stroke-dashoffset: 60;
  }
  .done .check-mark {
    animation: check-draw 0.3s ease-out 0.3s forwards;
    stroke-dasharray: 20;
    stroke-dashoffset: 20;
  }
  @keyframes circle-draw {
    to { stroke-dashoffset: 0; }
  }
  @keyframes check-draw {
    to { stroke-dashoffset: 0; }
  }

  /* ── Error: static (no animation) ────────────────────── */
  /* Error icon has no animation - stays static */

  /* ── Idle: breathing ────────────────────────────── */
  .idle-breathe {
    animation: breathe 3s ease-in-out infinite;
  }
  @keyframes breathe {
    0%, 100% { opacity: 0.2; r: 3; }
    50% { opacity: 0.5; r: 4.5; }
  }

  /* ── Analyzing: concentric rings pulse inward in sequence ─────── */
  .analyzing .ana-ring {
    transform-box: fill-box;
    transform-origin: center;
    animation: analyze-ring 2.1s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite;
  }
  .analyzing .ana-ring-1 { animation-delay: 0s; opacity: 0.35; }
  .analyzing .ana-ring-2 { animation-delay: -0.7s; opacity: 0.6; }
  .analyzing .ana-ring-3 { animation-delay: -1.4s; opacity: 0.85; }
  .analyzing .ana-core {
    animation: analyze-core 2.1s ease-in-out infinite;
  }
  @keyframes analyze-ring {
    0%, 100% { transform: scale(1.08); opacity: 0.3; }
    40% { transform: scale(0.82); opacity: 1; }
    70% { transform: scale(0.95); opacity: 0.65; }
  }
  @keyframes analyze-core {
    0%, 100% { opacity: 0.75; }
    40% { opacity: 1; transform: scale(1.08); }
  }

  /* ── Reading: eyeball looking left/right with blink ───── */
  .reading .iris {
    animation: eyeball-look 3s ease-in-out infinite;
  }
  .reading .highlight {
    animation: highlight-move 3s ease-in-out infinite;
  }
  .reading .eyelid {
    animation: blink-slow 6s ease-in-out infinite;
  }
  @keyframes eyeball-look {
    0%, 100% { transform: translateX(0); }
    15% { transform: translateX(-2px); }
    30% { transform: translateX(0); }
    45% { transform: translateX(2px); }
    60% { transform: translateX(0); }
    75% { transform: translateX(-1px); }
    90% { transform: translateX(0); }
  }
  @keyframes highlight-move {
    0%, 100% { transform: translate(0, 0); }
    15% { transform: translate(-1px, 0); }
    30% { transform: translate(0, 0); }
    45% { transform: translate(1px, 0); }
    60% { transform: translate(0, 0); }
  }
  @keyframes blink-slow {
    0%, 90%, 100% { transform: scaleY(0); opacity: 0; }
    93% { transform: scaleY(1); opacity: 1; }
    96% { transform: scaleY(0); opacity: 0; }
  }

  /* ── Writing: pen moving back and forth ─────────────── */
  .writing .pen-body {
    animation: pen-write 1.5s ease-in-out infinite;
    transform-origin: 18px 6px;
  }
  .writing .pen-tip {
    animation: pen-tip-move 1.5s ease-in-out infinite;
  }
  .writing .ink-line {
    animation: ink-appear 1.5s ease-in-out infinite;
  }
  @keyframes pen-write {
    0%, 100% { transform: rotate(0deg) translate(0, 0); }
    25% { transform: rotate(-15deg) translate(-2px, 1px); }
    50% { transform: rotate(0deg) translate(0, 0); }
    75% { transform: rotate(10deg) translate(1px, -1px); }
  }
  @keyframes pen-tip-move {
    0%, 100% { transform: translate(0, 0); }
    25% { transform: translate(-1px, 1px); }
    50% { transform: translate(0, 0); }
    75% { transform: translate(1px, -1px); }
  }
  @keyframes ink-appear {
    0%, 20% { stroke-dasharray: 0; stroke-dashoffset: 0; opacity: 0; }
    30% { stroke-dasharray: 3; stroke-dashoffset: 0; opacity: 1; }
    80% { stroke-dasharray: 3; stroke-dashoffset: 0; opacity: 1; }
    100% { stroke-dasharray: 3; stroke-dashoffset: 0; opacity: 0; }
  }

  /* Reduced motion: the tool prompt must not pulse. Every other status glyph
     already animates without a guard here, so this is scoped to the mark this
     change introduced rather than silently restyling unrelated states. */
  /* Reduced motion: every status glyph holds still. The shape and colour
     already say which state the agent is in; the motion is decoration. The
     draw-on animations (done check) resolve to their final frame. */
  @media (prefers-reduced-motion: reduce) {
    .status-icon-container *,
    .status-icon-container {
      animation: none !important;
    }
    .done .check-circle,
    .done .check-mark {
      stroke-dashoffset: 0;
    }
  }
</style>
