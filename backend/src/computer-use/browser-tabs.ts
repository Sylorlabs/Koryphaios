import { randomUUID } from 'node:crypto';
import {
  WORKSPACE_BROWSER_APP_ID,
  type BrowserTabAction,
  type ComputerActionResult,
  type ComputerTarget,
} from '@koryphaios/shared';

const HEARTBEAT_MS = 4500;
const LEASE_MS = 15_000;
const VALID_ID = /^[\w-]{1,96}$/;
const MAX_TABS = 64;

export interface BrowserCommand {
  id: string;
  action: BrowserTabAction;
  origin: string;
  expiresAt: number;
}

interface PendingCommand {
  command: BrowserCommand;
  delivered: boolean;
  finish(result?: ComputerActionResult, error?: unknown): void;
}

interface BrowserTab {
  owner: string;
  instanceId: string;
  sessionId: string;
  origin: string;
  target: ComputerTarget;
  seenAt: number;
  pending?: PendingCommand;
  wake?: () => void;
}

const tabs = new Map<string, BrowserTab>();

function key(sessionId: string, windowId: string): string {
  return JSON.stringify([sessionId, windowId]);
}

function remove(tab: BrowserTab): void {
  tabs.delete(key(tab.sessionId, tab.target.windowId));
  tab.pending?.finish(undefined, new Error('Browser tab closed or changed'));
  tab.wake?.();
}

function getTab(sessionId: string, windowId: string): BrowserTab | undefined {
  const tab = tabs.get(key(sessionId, windowId));
  if (tab && Date.now() - tab.seenAt > LEASE_MS) {
    remove(tab);
    return undefined;
  }
  return tab;
}

export function listBrowserTabs(sessionId: string): ComputerTarget[] {
  const result: ComputerTarget[] = [];
  for (const tab of tabs.values()) {
    if (!getTab(tab.sessionId, tab.target.windowId)) continue;
    if (!sessionId || tab.sessionId === sessionId) result.push(tab.target);
  }
  return result;
}

interface BrowserRegistration {
  sessionId: string;
  windowId: string;
  instanceId: string;
  origin: string;
  title: string;
}

export async function pollBrowserTab(
  owner: string,
  registration: BrowserRegistration,
  signal: AbortSignal,
  appId = WORKSPACE_BROWSER_APP_ID,
): Promise<BrowserCommand | undefined> {
  const { windowId, instanceId, sessionId, title, origin } = registration;
  const url = URL.parse(origin);
  if (
    !VALID_ID.test(windowId) ||
    !VALID_ID.test(instanceId) ||
    !sessionId ||
    sessionId.length > 256 ||
    !title ||
    title.length > 256 ||
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.origin !== origin
  )
    throw new Error('Invalid browser tab identity');
  let tab = getTab(sessionId, windowId);
  if (tab && tab.owner !== owner) throw new Error('Browser tab is already registered');
  if (tab && (tab.instanceId !== instanceId || tab.origin !== origin)) {
    remove(tab);
    tab = undefined;
  }
  if (!tab) {
    listBrowserTabs('');
    if (tabs.size >= MAX_TABS) throw new Error('Too many open computer-use tabs');
    tab = {
      owner,
      instanceId,
      sessionId,
      origin,
      target: { appId, windowId, pid: process.pid, title, scope: 'browser-tab' },
      seenAt: Date.now(),
    };
    tabs.set(key(sessionId, windowId), tab);
  }
  tab.seenAt = Date.now();
  if (tab.wake) throw new Error('Browser tab already has an active poll');
  if (!tab.pending || tab.pending.delivered) {
    await new Promise<void>((resolve) => {
      const complete = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', complete);
        delete tab.wake;
        resolve();
      };
      const timer = setTimeout(complete, HEARTBEAT_MS);
      tab.wake = complete;
      signal.addEventListener('abort', complete, { once: true });
      if (signal.aborted) complete();
    });
  }
  const pending = tab.pending;
  if (signal.aborted || !pending || pending.delivered) return undefined;
  pending.delivered = true;
  return pending.command;
}

export function closeBrowserTab(
  owner: string,
  sessionId: string,
  windowId: string,
  instanceId: string,
): void {
  const tab = getTab(sessionId, windowId);
  if (tab?.owner === owner && tab.instanceId === instanceId) remove(tab);
}

export function finishBrowserCommand(
  owner: string,
  identity: { sessionId: string; windowId: string; instanceId: string; id: string },
  result: ComputerActionResult | undefined,
  error?: string,
): boolean {
  const tab = getTab(identity.sessionId, identity.windowId);
  const pending = tab?.pending;
  if (
    tab?.owner !== owner ||
    tab.instanceId !== identity.instanceId ||
    !pending?.delivered ||
    pending.command.id !== identity.id
  )
    return false;
  pending.finish(result, error ? new Error(error) : undefined);
  return true;
}

export function runBrowserTabAction(
  sessionId: string,
  action: BrowserTabAction,
  signal: AbortSignal,
): Promise<ComputerActionResult> {
  signal.throwIfAborted();
  const tab = getTab(sessionId, action.target.windowId);
  if (!tab || tab.target !== action.target || tab.pending)
    throw new Error('Browser tab is busy, closed, or changed');
  return new Promise((resolve, reject) => {
    const command: BrowserCommand = {
      id: randomUUID(),
      action,
      origin: tab.origin,
      expiresAt: Date.now() + 5000,
    };
    const abort = () => finish(undefined, signal.reason);
    const finish = (result?: ComputerActionResult, error?: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      delete tab.pending;
      if (result && !error) resolve(result);
      else reject(error ?? new Error('Browser tab did not return a result'));
    };
    const timer = setTimeout(() => finish(undefined, new Error('Browser tab timed out')), 5000);
    tab.pending = { command, finish, delivered: false };
    signal.addEventListener('abort', abort, { once: true });
    tab.wake?.();
  });
}
