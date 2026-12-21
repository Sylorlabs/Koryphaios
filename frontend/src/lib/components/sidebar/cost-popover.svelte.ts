const COST_POPOVER_CLOSE_DELAY_MS = 160;

/**
 * State for the tracked-spend card that hangs off a chat row's price. One
 * controller per sidebar instance keeps the "at most one open card" rule —
 * the sidebar is mounted twice (mobile overlay + desktop nav), so a module
 * singleton would let the two instances stomp each other's popovers.
 * Methods are arrow-function fields so they can be dropped into event
 * handlers (`onmouseleave={popover.scheduleClose}`) without losing `this`.
 */
export class CostPopoverController {
  hoveredSessionId = $state('');
  /** Viewport coordinates for the fixed tracked-spend popover. */
  anchor = $state<{ left: number; top: number } | null>(null);
  private closeTimer: ReturnType<typeof setTimeout> | null = null;

  /** Measure the trigger so the fixed popover can sit just below it in
   *  viewport coordinates instead of being clipped by the sidebar. */
  private anchorTo(trigger: HTMLElement) {
    const rect = trigger.getBoundingClientRect();
    const popoverWidth = 368;
    const maxLeft =
      typeof window !== 'undefined' ? Math.max(8, window.innerWidth - popoverWidth - 12) : rect.left;
    this.anchor = {
      left: Math.round(Math.min(rect.left, maxLeft)),
      top: Math.round(rect.bottom + 4),
    };
  }

  /** The tracked-spend card is portalled to <body>, so the pointer leaving
   *  the price no longer implies the pointer left the card. Closing on a short
   *  delay keeps the card open while the pointer crosses the gap into it. */
  open = (sessionId: string, trigger: HTMLElement) => {
    this.cancelClose();
    this.hoveredSessionId = sessionId;
    this.anchorTo(trigger);
    // The card reads the polled summary, so opening it can never show a
    // different number from the row that triggered it.
  };

  keepOpen = () => {
    this.cancelClose();
  };

  cancelClose = () => {
    if (!this.closeTimer) return;
    clearTimeout(this.closeTimer);
    this.closeTimer = null;
  };

  close = () => {
    this.cancelClose();
    this.hoveredSessionId = '';
    this.anchor = null;
  };

  scheduleClose = () => {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      this.hoveredSessionId = '';
      this.anchor = null;
    }, COST_POPOVER_CLOSE_DELAY_MS);
  };

  destroy = () => {
    this.cancelClose();
  };
}

export function createCostPopover(): CostPopoverController {
  return new CostPopoverController();
}
