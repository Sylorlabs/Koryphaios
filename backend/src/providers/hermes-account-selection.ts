/** Account identity only; a successful resolution is not launch/auth proof. */
export interface HermesAccountIdentity {
  id: string;
  provider: string;
  profileDir: string;
  configDir: string;
}
export type HermesAccountSelection<T extends HermesAccountIdentity> =
  | { kind: 'default' }
  | { kind: 'exact'; account: T }
  | { kind: 'refused' };

export function selectHermesAccount<T extends HermesAccountIdentity>(
  requestedAccountId: string | undefined,
  resolve: (id: string) => T | null,
): HermesAccountSelection<T> {
  if (requestedAccountId === undefined) return { kind:'default' };
  if (!requestedAccountId || requestedAccountId.trim() !== requestedAccountId) return { kind:'refused' };
  let account: T | null;
  try { account = resolve(requestedAccountId); } catch { return { kind:'refused' }; }
  if (!account || account.id !== requestedAccountId || account.provider !== 'hermes' ||
      !account.profileDir.trim() || !account.configDir.trim()) return { kind:'refused' };
  return { kind:'exact', account };
}
