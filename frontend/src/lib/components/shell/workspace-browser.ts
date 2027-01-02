import { nativeAppZoom } from '$lib/utils/app-zoom';

export interface InstalledBrowser {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface BrowserPage {
  id: string;
  url: string;
  loading: boolean;
}

export function browserAddress(input: string): URL | null {
  const value = input.trim();
  if (!value || /[\u0000-\u001f\\]/.test(value)) return null;
  const local = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(value);
  const explicit = /^https?:\/\//i.test(value);
  if (
    !explicit &&
    /^[a-z][\w+.-]*:/i.test(value) &&
    !local &&
    !/^[\w.-]+\.[\w-]+:\d+(?:[/?#]|$)/.test(value)
  )
    return null;
  try {
    const url = new URL(explicit ? value : (local ? 'http://' : 'https://') + value);
    if (url.username || url.password || /^(?:tauri|ipc|asset)\.localhost\.?$/.test(url.hostname))
      return null;
    return url;
  } catch {
    return null;
  }
}

// Native children paint above the entire DOM. Hide the child while the app
// obscures it, including popovers portalled outside the tab.
export function browserBounds(element: HTMLElement) {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  // Preserve the frameless window's resize handles. A native child otherwise
  // covers the edge and the handle also registers as an overlapping popup.
  const edge =
    document.querySelector('.window-resize-handle.east')?.getBoundingClientRect().width ?? 0;
  const divider = element.closest('.workspace-split')?.querySelector(':scope > .divider');
  const x = Math.ceil(Math.max(edge, left, divider?.getBoundingClientRect().right ?? 0));
  const y = Math.max(0, Math.ceil(top));
  const width = Math.floor(Math.min(window.innerWidth - edge, right)) - x;
  const height = Math.floor(Math.min(window.innerHeight - edge, bottom)) - y;
  if (width < 2 || height < 2 || document.hidden) return null;
  for (const overlay of document.querySelectorAll(
    '[role="listbox"], [role="menu"], [role="dialog"], dialog[open], .activity-popover, .interface-zoom',
  )) {
    if (overlay.contains(element) || getComputedStyle(overlay).visibility === 'hidden') continue;
    const rect = overlay.getBoundingClientRect();
    if (
      rect.width &&
      rect.height &&
      rect.right > x &&
      rect.left < right &&
      rect.top < bottom &&
      rect.bottom > y
    )
      return null;
  }
  const inset = Math.min(12, width / 2, height / 2);
  for (const [px, py] of [
    [x + inset, y + inset],
    [x + width - inset, y + inset],
    [x + width / 2, y + height / 2],
  ]) {
    if (!element.contains(document.elementFromPoint(px, py))) return null;
  }
  const scale = nativeAppZoom();
  // Round inward in native window points so the webview cannot cover the
  // divider or resize handles.
  const nativeX = Math.ceil(x * scale);
  const nativeY = Math.ceil(y * scale);
  const nativeWidth = Math.floor((x + width) * scale) - nativeX;
  const nativeHeight = Math.floor((y + height) * scale) - nativeY;
  if (nativeWidth < 2 || nativeHeight < 2) return null;
  return { x: nativeX, y: nativeY, width: nativeWidth, height: nativeHeight };
}

