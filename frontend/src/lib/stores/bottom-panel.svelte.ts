// The bottom panel (terminal and pull request views): open state, active view
// and height. Height and view are per-viewer conveniences kept in localStorage.

export type BottomPanelView = 'terminal' | 'pull_request';

const STORAGE_KEY = 'koryphaios-bottom-panel';
export const BOTTOM_PANEL_MIN_HEIGHT = 140;
export const BOTTOM_PANEL_DEFAULT_HEIGHT = 280;

export function clampPanelHeight(height: number, viewportHeight: number): number {
  const max = Math.max(BOTTOM_PANEL_MIN_HEIGHT, Math.round(viewportHeight * 0.75));
  if (!Number.isFinite(height)) return BOTTOM_PANEL_DEFAULT_HEIGHT;
  return Math.max(BOTTOM_PANEL_MIN_HEIGHT, Math.min(max, Math.round(height)));
}

function load(): { height: number; view: BottomPanelView } {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as { height?: unknown; view?: unknown }) : {};
    return {
      height: typeof parsed.height === 'number' ? parsed.height : BOTTOM_PANEL_DEFAULT_HEIGHT,
      view: parsed.view === 'pull_request' ? 'pull_request' : 'terminal',
    };
  } catch {
    return { height: BOTTOM_PANEL_DEFAULT_HEIGHT, view: 'terminal' };
  }
}

function createBottomPanelStore() {
  const initial = load();
  let open = $state(false);
  let view = $state<BottomPanelView>(initial.view);
  let height = $state(initial.height);

  function persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ height, view }));
    } catch {
      // Unavailable storage: the panel still works for this run.
    }
  }

  return {
    get open() {
      return open;
    },
    get view() {
      return view;
    },
    get height() {
      return height;
    },
    show(next?: BottomPanelView): void {
      if (next) view = next;
      open = true;
      persist();
    },
    hide(): void {
      open = false;
    },
    toggle(next?: BottomPanelView): void {
      if (open && (!next || next === view)) open = false;
      else this.show(next);
    },
    setView(next: BottomPanelView): void {
      view = next;
      persist();
    },
    setHeight(next: number, viewportHeight: number): void {
      height = clampPanelHeight(next, viewportHeight);
    },
    commitHeight(): void {
      persist();
    },
  };
}

export const bottomPanelStore = createBottomPanelStore();
