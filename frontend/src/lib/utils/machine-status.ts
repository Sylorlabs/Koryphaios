import type { ComputeNodeSummary } from '@koryphaios/shared';

export const machineStatusLabels = {
  online: 'Online',
  offline: 'Offline',
  authentication: 'Sign-in required',
} as const;

export type MachineStatus = keyof typeof machineStatusLabels;

export function machineStatus(online: boolean, authenticationRequired = false): MachineStatus {
  if (authenticationRequired) return 'authentication';
  return online ? 'online' : 'offline';
}

export function computeStatus(node: ComputeNodeSummary): MachineStatus {
  return machineStatus(node.online, node.authentication_required);
}
