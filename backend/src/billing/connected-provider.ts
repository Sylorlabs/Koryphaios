/** The slice of a provider status row the billing provider list reads. */
export interface BillingProviderStatusLike {
  name: string;
  connectionState: string;
  verificationScope?: string;
}

/**
 * Whether a provider earns the "Connected" presentation, matching the
 * provider-card badge: a verified connection, or a custom endpoint whose
 * model catalog was confirmed. Custom endpoints can never reach the
 * verified state, so a catalog-confirmed custom provider is connected
 * even though its state stays detected.
 */
export function isConnectedBillingProvider(status: BillingProviderStatusLike): boolean {
  return (
    status.connectionState === 'verified' ||
    (status.connectionState === 'detected' &&
      status.verificationScope === 'catalog' &&
      status.name.startsWith('custom:'))
  );
}
