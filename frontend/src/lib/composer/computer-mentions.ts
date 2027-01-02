import {
  PERSONAL_BROWSER_APP_ID,
  WORKSPACE_BROWSER_APP_ID,
  type ComputerTarget,
} from '@koryphaios/shared';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';

type ComputerPickerRow = {
  key: string;
  label: string;
  description: string;
};

export type NativeWindowMention = ComputerPickerRow & {
  type: 'window';
  value: string;
  appId: string;
  windowId: string;
};

export type ComputerMention =
  | NativeWindowMention
  | (ComputerPickerRow & { type: 'tab'; value: string; appId: string; windowId: string });

function appLabel(appId: string) {
  if (appId === WORKSPACE_BROWSER_APP_ID) return 'Koryphaios browser';
  if (appId === PERSONAL_BROWSER_APP_ID) return 'Personal browser';
  return (
    appId
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.exe$/i, '') || appId
  );
}

export async function discoverComputerMentions(sessionId: string, signal: AbortSignal) {
  const query = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '';
  const response = await apiFetch(apiUrl('/api/v1/computer-use/apps' + query), {
    headers: sessionId ? { 'X-Koryphaios-Session': sessionId } : {},
    cache: 'no-store',
    signal,
  });
  const payload = await parseJsonResponse<{ ok: boolean; data?: { targets: ComputerTarget[] } }>(
    response,
  );
  if (!response.ok || !payload.ok || !Array.isArray(payload.data?.targets))
    throw new Error('Window discovery unavailable');

  const results = new Map<string, ComputerMention>();
  for (const target of payload.data.targets) {
    if (!target || target.scope === 'desktop') continue;
    const { appId, windowId, title } = target;
    if (
      typeof appId !== 'string' ||
      !appId.trim() ||
      typeof windowId !== 'string' ||
      !windowId.trim()
    )
      continue;
    const type = target.scope === 'browser-tab' ? 'tab' : 'window';
    const app = appLabel(appId);
    // Only the selected identity enters the draft. A title can contain private
    // details or page-authored instructions, so keep it local to the picker.
    const value = type + JSON.stringify({ appId, windowId });
    const description = typeof title === 'string' ? title.trim() : '';
    results.set(value, {
      type,
      key: 'computer:' + value,
      value,
      appId,
      windowId,
      label: app,
      description,
    });
  }
  return [...results.values()];
}

export async function captureWindowScreenshot(
  target: NativeWindowMention,
  sessionId: string,
  signal: AbortSignal,
): Promise<Blob> {
  const response = await apiFetch(apiUrl('/api/v1/computer-use/capture-window'), {
    method: 'POST',
    headers: {
      Accept: 'image/png',
      'Content-Type': 'application/json',
      'X-Koryphaios-Session': sessionId,
    },
    cache: 'no-store',
    signal,
    body: JSON.stringify({ appId: target.appId, windowId: target.windowId }),
  });
  if (!response.ok) {
    const info = await parseJsonResponse<{ error?: string }>(response).catch(() => null);
    throw new Error(info?.error || 'Could not capture the selected window');
  }
  if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'image/png')
    throw new Error('The selected window did not return a screenshot');
  return response.blob();
}
