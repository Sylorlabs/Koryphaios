/**
 * Label for a selected model that is no longer in the provider catalog.
 *
 * CLI providers encode the signed-in account into the model id
 * (`codex-account:<base64 account>:<model>`). When that account signs out the
 * model disappears from the catalog, and showing the raw id puts an opaque
 * account blob in the composer. Say the provider is disconnected instead.
 */
const ACCOUNT_SCOPED_MODEL = /^[a-z0-9]+-account:[A-Za-z0-9_-]+(?::.*)?$/i;

export function isAccountScopedModelId(model: string): boolean {
  return ACCOUNT_SCOPED_MODEL.test(model);
}

export function unresolvedModelLabel(providerLabel: string | null, model: string): string {
  if (isAccountScopedModelId(model)) {
    return providerLabel ? `${providerLabel} (disconnected)` : 'Disconnected';
  }
  return model;
}
