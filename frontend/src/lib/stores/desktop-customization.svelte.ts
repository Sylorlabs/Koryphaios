import type { DesktopCustomizationState } from '@koryphaios/shared';

// Hydration and websocket pushes may arrive in either order.
class DesktopCustomizationStore {
  state = $state.raw<DesktopCustomizationState>({ revision: 0, current: {} });
  get current() {
    return this.state.current;
  }
  apply(incoming: DesktopCustomizationState | undefined) {
    if (incoming && incoming.revision >= this.state.revision) this.state = incoming;
  }
}

export const desktopCustomization = new DesktopCustomizationStore();
