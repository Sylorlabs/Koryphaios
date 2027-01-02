/** A local account alias. No account ids, email addresses or key material travel with the notes. */
export interface ProviderMemoryEntry {
  id: string;
  source: 'api' | 'cli' | 'runtime' | 'user' | 'agent';
  body: string;
  observedAt: number;
  expiresAt: number | null;
}

export interface ProviderMemoryAccount {
  provider: string;
  accountRef: string;
  active: boolean;
  entries: ProviderMemoryEntry[];
  /** Human-readable profile name, for the local billing view only. */
  label?: string;
}
