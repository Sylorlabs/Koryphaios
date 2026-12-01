// Input validation schemas using Zod for type-safe request validation

import { z } from 'zod';

// ─── Common Schemas ──────────────────────────────────────────────────────────

export const SessionIdSchema = z
  .string()
  .min(1, 'Session ID is required')
  .max(64, 'Session ID too long')
  .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid session ID format');

export const ProviderNameSchema = z.enum([
  'anthropic',
  'openai',
  'beam',
  'google',
  'aistudio',
  'copilot',
  'codex',
  'codex-auth',
  'grok',
  'opencode',
  'codebuddy',
  'workbuddy-desktop',
  'cursor',
  'openrouter',
  'unorouter',
  'experientiallabs',
  'hundredmillionseek',
  'numes',
  'ccode',
  'coarena',
  'crowllm',
  'radeon',
  'runcrate',
  'tokenharbor',
  'logfare',
  'apinex',
  'gwarden',
  'respan',
  'groq',
  'xai',
  'azure',
  'bedrock',
  'vertexai',
  'local',
  'notion',
  'deepseek',
  'togetherai',
  'cerebras',
  'fireworks',
  'huggingface',
  'deepinfra',
  'kimicode',
  'minimax',
  'moonshot',
  'ollama',
  'ollamacloud',
  'lmstudio',
  'llamacpp',
  'cloudflare',
  'vercel',
  'baseten',
  'helicone',
  'portkey',
  'hyperbolic',
  'ionet',
  'nebius',
  'zai',
  'stepfun',
  'qwen',
  'alibaba',
  'modelscope',
  'replicate',
  'modal',
  'scaleway',
  'venice',
  'zenmux',
  'mistralai',
  'cohere',
  'perplexity',
  'luma',
  'fal',
  'elevenlabs',
  'deepgram',
  'gladia',
  'assemblyai',
  'lmnt',
  'nvidia',
  'friendliai',
  'friendli',
  'voyageai',
  'mixedbread',
  'mem0',
  'letta',
  'blackforestlabs',
  'klingai',
  'prodia',
  '302ai',
  'opencodezen',
  'opencodego',
  'novita-ai',
  'upstage',
  'v0',
  'siliconflow',
  'abacus',
  'llama',
  'vultr',
  'wandb',
  'poe',
  'workbuddy',
  'commandcode',
  'github-models',
  'requesty',
  'inference',
  'submodel',
  'synthetic',
  'moark',
  'nova',
]);

export const ContentSchema = z
  .string()
  .min(1, 'Content is required')
  .max(100000, 'Content exceeds maximum length');

export const TitleSchema = z.string().max(200, 'Title too long').optional();

// ─── API Request Schemas ─────────────────────────────────────────────────────

export const CreateSessionRequestSchema = z.object({
  title: TitleSchema,
  parentSessionId: SessionIdSchema.optional(),
});

export const SendMessageRequestSchema = z.object({
  sessionId: SessionIdSchema,
  content: ContentSchema,
  /** Client-minted id for idempotent retries; the server replays the first result. */
  clientMessageId: z
    .string()
    .min(8)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  model: z.string().optional(),
  reasoningLevel: z.string().optional(),
  fastMode: z.boolean().optional(),
  speedTier: z.string().optional(),
  modelParameters: z
    .strictObject({
      temperature: z.union([z.number(), z.string()]).optional(),
      top_p: z.union([z.number(), z.string()]).optional(),
      top_k: z.union([z.number(), z.string()]).optional(),
      min_p: z.union([z.number(), z.string()]).optional(),
      top_a: z.union([z.number(), z.string()]).optional(),
      frequency_penalty: z.union([z.number(), z.string()]).optional(),
      presence_penalty: z.union([z.number(), z.string()]).optional(),
      repetition_penalty: z.union([z.number(), z.string()]).optional(),
      seed: z.union([z.number(), z.string()]).optional(),
      max_tokens: z.union([z.number(), z.string()]).optional(),
      verbosity: z.union([z.number(), z.string()]).optional(),
    })
    .optional(),
  fusion: z
    .strictObject({
      lead: z.string().max(256),
      leadEffort: z.string().max(32),
      leadFast: z.boolean(),
      sidekick: z.string().max(256),
      sidekickEffort: z.string().max(32).nullable(),
    })
    .optional(),
  imageInputMode: z.enum(['reject', 'omit', 'allow']).optional(),
  attachments: z
    .array(
      z.object({
        type: z.enum(['image', 'file']),
        data: z.string(),
        name: z.string(),
        mimeType: z.string().optional(),
      }),
    )
    .optional(),
});

export const UpdateSessionRequestSchema = z.object({
  title: z.string().min(1).max(200),
});

export const SetProviderCredentialsRequestSchema = z.object({
  apiKey: z.string().max(500).optional(),
  authToken: z.string().max(1000).optional(),
  baseUrl: z.string().url().max(500).optional(),
  /** Bedrock: explicit AWS region (optional; falls back to env/default). */
  awsRegion: z.string().max(64).optional(),
  /** Bedrock: optional STS session token for temporary credentials. */
  awsSessionToken: z.string().max(500).optional(),
  selectedModels: z.array(z.string()).optional(),
  hideModelSelector: z.boolean().optional(),
  /** 0 clears the preference and restores the maximum context tier. */
  contextWindow: z.number().int().nonnegative().optional(),
  authMode: z.enum(['api_key', 'codex', 'cli', 'claude_code']).optional(),
});

/** Alias for SetProviderCredentialsRequestSchema (used by routes). */
export const UpdateCredentialSchema = SetProviderCredentialsRequestSchema;

export const CreateCredentialSchema = z.object({
  provider: z.string().min(1),
  apiKey: z.string().max(500).optional(),
  authToken: z.string().max(1000).optional(),
  baseUrl: z.string().url().max(500).optional(),
});

export const DeleteCredentialSchema = z.object({
  provider: z.string().min(1),
});

export const RotateCredentialSchema = z.object({
  provider: z.string().min(1),
});

export const CreateApiKeySchema = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(z.string()).optional(),
});

export const UpdateApiKeySchema = z.object({
  name: z.string().min(1).max(100).optional(),
  scopes: z.array(z.string()).optional(),
});

export const QueryAuditSchema = z.object({
  limit: z.coerce.number().min(1).max(500).optional(),
  offset: z.coerce.number().min(0).optional(),
  action: z.string().optional(),
  resourceType: z.string().optional(),
  userId: z.string().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

export const SuspiciousActivitySchema = z.object({
  type: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const ApplyChangesRequestSchema = z.object({
  acceptAll: z.boolean().optional(),
  rejectAll: z.boolean().optional(),
  acceptPaths: z.array(z.string()).optional(),
  rejectPaths: z.array(z.string()).optional(),
});

export const GitStageRequestSchema = z.object({
  file: z.string().min(1, 'File path is required'),
  unstage: z.boolean().optional(),
});

export const GitCommitRequestSchema = z.object({
  message: z.string().min(1, 'Commit message is required').max(500, 'Message too long'),
});

export const GitCheckoutRequestSchema = z.object({
  branch: z.string().min(1, 'Branch name is required'),
  create: z.boolean().optional(),
});

export const GitMergeRequestSchema = z.object({
  branch: z.string().min(1, 'Branch name is required'),
});

export const UpdateAssignmentsRequestSchema = z.object({
  assignments: z.record(z.string(), z.string()),
});

export const CancelAgentRequestSchema = z.object({
  agentId: z.string().min(1, 'Agent ID is required'),
});

export const UserInputRequestSchema = z.object({
  sessionId: SessionIdSchema,
  selection: z.string(),
  text: z.string().optional(),
});

// ─── Response Types ──────────────────────────────────────────────────────────

export type ValidationResult<T> =
  { success: true; data: T } | { success: false; errors: z.ZodError };

export function validate<T>(schema: z.ZodSchema<T>, data: unknown): ValidationResult<T> {
  const result = schema.safeParse(data);
  if (result.success) {
    return { success: true, data: result.data };
  }
  return { success: false, errors: result.error };
}

/** Validate request body with a Zod schema. */
export function validateBody<T>(schema: z.ZodSchema<T>, data: unknown): ValidationResult<T> {
  return validate(schema, data);
}

/** Validate URL search params: converts URLSearchParams to object and parses with schema. */
export function validateQuery<T>(
  schema: z.ZodSchema<T>,
  params: URLSearchParams,
): ValidationResult<T> {
  const obj: Record<string, string> = {};
  params.forEach((v, k) => {
    obj[k] = v;
  });
  return validate(schema, obj);
}

// ─── Validation Middleware Helper ────────────────────────────────────────────

import type { APIResponse } from '@koryphaios/shared';

export function validationErrorResponse(errors: z.ZodError): APIResponse {
  const messages = errors.issues.map((e) => `${e.path.join('.')}: ${e.message}`);
  return {
    ok: false,
    error: `Validation failed: ${messages.join(', ')}`,
  };
}

// ─── Fallback chain ──────────────────────────────────────────────────────────

const FallbackReasoningLevelSchema = z.enum(['low', 'medium', 'high', 'xhigh']);

export const FallbackStepSchema = z.object({
  provider: z.string().trim().min(1, 'Each fallback step needs a provider').max(64),
  model: z.string().trim().min(1, 'Each fallback step needs a model').max(200),
  reasoningLevel: FallbackReasoningLevelSchema.optional(),
  label: z.string().trim().max(80).optional(),
});

export const FallbackChainSchema = z.object({
  steps: z.array(FallbackStepSchema).max(50, 'A fallback chain holds at most 50 steps'),
  triggers: z
    .object({
      usageLimit: z.boolean(),
      rateLimit: z.boolean(),
      providerError: z.boolean(),
      timeout: z.boolean(),
    })
    .optional(),
  returnToPrimary: z.enum(['next_turn', 'after_reset', 'never']).optional(),
});

export const FallbackChainRoleSchema = z.enum(['default', 'manager', 'worker', 'critic']);

/** PUT /api/agent/fallback-chain. A null chain clears that role. */
export const AgentFallbackChainRequestSchema = z.object({
  role: FallbackChainRoleSchema,
  chain: FallbackChainSchema.nullable(),
});

/** PUT /api/sessions/:id/fallback-chain. */
export const SessionFallbackChainRequestSchema = z.object({
  chain: FallbackChainSchema,
});
