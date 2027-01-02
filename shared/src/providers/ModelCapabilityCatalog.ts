export type CatalogEvidence<T> =
  { state: 'unknown' } | { state: 'conflict' } | { state: 'stated'; values: T[]; partial?: true };

export type KnownModelEndpoint =
  | 'chat-completions'
  | 'responses'
  | 'completions'
  | 'messages'
  | 'images'
  | 'image-edits'
  | 'videos'
  | 'embeddings'
  | 'rerank'
  | 'speech'
  | 'transcriptions'
  | 'generate-content'
  | 'predict'
  | 'system-one'
  | 'luma-generation'
  | 'kling-image'
  | 'kling-video'
  | 'prodia-job'
  | 'replicate-prediction'
  | 'lmnt-speech'
  | 'mem0-memory'
  | 'letta-memory'
  | 'deepgram-listen'
  | 'deepgram-stream'
  | 'deepgram-speak'
  | 'assemblyai-transcript';

export type CatalogParameter = {
  name: string;
  defaultValue?: string | number | boolean | null;
};

export interface ModelCapabilityRecord {
  id: string;
  label: string;
  source: 'provider-catalog' | 'user-declared' | 'adapter-contract';
  input: CatalogEvidence<string>;
  output: CatalogEvidence<string>;
  endpoints: CatalogEvidence<KnownModelEndpoint>;
  parameters: CatalogEvidence<CatalogParameter>;
  availability: 'reported' | 'excluded' | 'declared';
  /** Actual Kory route contract; separate from model's reported parameters.
   * A documented adapter preset is not evidence of account entitlement. */
  adapterRoute?: AdapterCatalogRoute;
  /** Exact provider metadata, when the public catalog supplied it. */
  languages?: string[];
}

export interface ModelCapabilityCatalog {
  state: 'fresh' | 'pending' | 'unavailable' | 'stale' | 'not-integrated' | 'contract';
  models: ModelCapabilityRecord[];
  // Freshness of provider discovery, not proof of access to paid generation.
  observedAt?: number;
}

export interface AdapterCatalogRoute {
  endpoint: KnownModelEndpoint;
  /** What the implemented request transport actually accepts. */
  input: string[];
  output: string[];
  /** Parameters forwarded by the adapter itself, not confirmed model options. */
  forwardedParameters: string[];
  /** Surfaces currently implemented by Koryphaios, not provider marketing. */
  surface: 'image' | 'video' | 'speech' | 'transcription' | 'embedding' | 'rerank' | 'memory';
}

export interface ProviderCapabilityView {
  provider: string;
  accountId?: string;
  configured: boolean;
  /** Public or provider metadata, not a paid inference/entitlement check. */
  evidence: 'public-metadata' | 'provider-metadata' | 'adapter-contract' | 'unknown';
  entitlement: 'unverified';
  catalog: ModelCapabilityCatalog;
  /** Implemented non-model service routes, e.g. memory. */
  services: AdapterCatalogRoute[];
}

/** Image Studio discovery status. Evidence is metadata only, not paid access.
 * This projection contains no provider endpoint URL, headers, or credentials. */
export type ImageStudioBlockReason =
  | 'not-connected' | 'catalog-pending' | 'catalog-stale' | 'catalog-unavailable'
  | 'catalog-unknown' | 'no-model-entries' | 'output-unknown' | 'not-image-output'
  | 'route-unknown' | 'route-incompatible' | 'metadata-conflict' | 'excluded'
  | 'transport-unverified';
export interface ImageStudioDiscovery {
  catalogState: ModelCapabilityCatalog['state'];
  reasons: ImageStudioBlockReason[];
  canRefreshMetadata: boolean;
  canDeclare: boolean;
  /** Opaque revision for the existing custom owner declaration and connection. */
  connectionRevision?: string | null;
}
