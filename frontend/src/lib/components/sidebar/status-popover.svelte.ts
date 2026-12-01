/**
 * State for the hover tooltip on a project status orb. Instance-scoped for
 * the same reason as the cost popover: the sidebar mounts twice. Methods are
 * arrow-function fields so they can be used directly as event handlers.
 */
export class StatusPopoverController {
  hoveredKey = $state<string | null>(null);
  anchor = $state<{ left: number; top: number } | null>(null);

  open = (projectKey: string, trigger: HTMLElement) => {
    const rect = trigger.getBoundingClientRect();
    this.hoveredKey = projectKey;
    this.anchor = {
      left: Math.round(rect.left + rect.width / 2),
      top: Math.round(rect.bottom + 4),
    };
  };

  close = () => {
    this.hoveredKey = null;
    this.anchor = null;
  };
}

export function createStatusPopover(): StatusPopoverController {
  return new StatusPopoverController();
}
