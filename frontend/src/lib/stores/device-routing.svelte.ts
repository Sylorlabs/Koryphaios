import type { DeviceChat } from '@koryphaios/shared/src/devices';
import { isRemoteRouteAllowed } from '@koryphaios/shared';

let chat = $state<DeviceChat | null>(null);
let generation = $state(0);
const knownChats = new Map<string, DeviceChat>();
export function deviceSessionKey(value: DeviceChat): string {
  return `linked-${value.deviceId}-${value.id}`;
}
export function isDeviceSessionKey(value: string): boolean {
  return value.startsWith('linked-');
}
export const deviceRouting = {
  get chat() {
    return chat;
  },
  get generation() {
    return generation;
  },
  setChat(value: DeviceChat | null) {
    generation += 1;
    chat = value;
    if (value) {
      const key = deviceSessionKey(value);
      knownChats.delete(key);
      knownChats.set(key, value);
      if (knownChats.size > 32) {
        const oldest = knownChats.keys().next().value;
        if (oldest) knownChats.delete(oldest);
      }
    }
  },
  targetForSession(sessionId: string): DeviceChat | undefined {
    return knownChats.get(sessionId);
  },
};
export function mapDeviceSessionIds<T>(value: T, target: DeviceChat, incoming: boolean): T {
  if (Array.isArray(value)) {
    return value.map((item) => mapDeviceSessionIds(item, target, incoming)) as T;
  }
  if (!value || typeof value !== 'object') return value;
  const source = incoming ? target.id : deviceSessionKey(target);
  const destination = incoming ? deviceSessionKey(target) : target.id;
  const agentPrefix = `linkedagent-${target.deviceId}-`;
  const agentId = (id: string) =>
    ['kory-manager', 'user'].includes(id)
      ? id
      : incoming
        ? `${agentPrefix}${id}`
        : id.startsWith(agentPrefix)
          ? id.slice(agentPrefix.length)
          : id;
  const record = value as Record<string, unknown>;
  const identity = 'role' in record && 'provider' in record;
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [
      key,
      (key === 'sessionId' || key === 'id') && item === source
        ? destination
        : typeof item === 'string' &&
            (['agentId', 'sourceAgentId', 'parentAgentId'].includes(key) ||
              (key === 'id' && identity))
          ? agentId(item)
          : mapDeviceSessionIds(item, target, incoming),
    ]),
  ) as T;
}
export function deviceWorkbenchPath(path: string, target: DeviceChat): string {
  return path
    .replaceAll(encodeURIComponent(deviceSessionKey(target)), encodeURIComponent(target.id))
    .replaceAll(`linkedagent-${target.deviceId}-`, '');
}
export function isDeviceWorkbenchPath(path: string, method = 'GET'): boolean {
  // Local project appearance is explicitly scoped by its selected project
  // header, even while a linked chat owns the composer. Linked folder aliases
  // are device preferences and never issue these requests.
  if (/^\/api\/workspace\/project-(?:identity|icon)(?:\/|$)/.test(path)) return false;
  return isRemoteRouteAllowed(path, method);
}
