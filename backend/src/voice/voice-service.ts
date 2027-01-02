import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { unlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  SynthesisRequest,
  SynthesisResult,
  TranscriptionResult,
  VoiceProviderDescriptor,
  ProviderConfig,
  ModelCapabilityRecord,
  ModelCapabilityCatalog,
  VoiceSettings,
} from '@koryphaios/shared';
import {
  estimateSpeechCostUsd,
  estimateTranscriptionCostUsd,
  recordApiUsage,
} from '../billing/api-usage-ledger';
import { getContext } from '../context';
import { ValidationError } from '../errors/types';
import { serverLog } from '../logger';
import { requireCapabilityConfig } from '../providers/capability-service';
import { getCapabilityAdapter } from '../providers/capabilities';
import {
  capabilityScope,
  hasCatalogEndpoint,
  hasCatalogOutput,
  emptyCapabilityCatalog,
} from '../providers/model-capability-catalog';
import { getDeepgramCatalog } from '../providers/deepgram-model-catalog';
import { PROJECT_ROOT } from '../runtime/paths';

const KORY_LOCAL_PROVIDER = 'kory-local';
/** Identifies the local *runtime*, not one model file: the desktop app can run a
 *  ggml, ONNX, or PyTorch voice model, and reports which one it loaded. */
const KORY_LOCAL_MODEL = 'kory-local-voice';
/** Model id persisted before the runtime became format-agnostic. */
const LEGACY_KORY_LOCAL_MODEL = 'kory-whisper-local';
const LOCAL_VOICE_SETUP_VERSION = 1;

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  input: { provider: KORY_LOCAL_PROVIDER, modelId: KORY_LOCAL_MODEL, language: 'en' },
  output: {
    provider: 'system',
    modelId: 'web-speech-synthesis',
    voiceId: 'system-default',
    speed: 1,
  },
  autoReadFinalReplies: false,
  voiceModeEnabled: true,
  localVoiceSetupVersion: LOCAL_VOICE_SETUP_VERSION,
};

/** Resolved per call so tests can redirect the data dir via env. */
function settingsDir(): string {
  return process.env.KORYPHAIOS_DATA_DIR?.trim() || join(PROJECT_ROOT, '.koryphaios');
}

function settingsPath(): string {
  return join(settingsDir(), 'voice-settings.json');
}
const OPENAI_TTS_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
].map((id) => ({ id, name: id.charAt(0).toUpperCase() + id.slice(1) }));

const PLAYAI_TTS_VOICES = [
  'Arista-PlayAI',
  'Atlas-PlayAI',
  'Basil-PlayAI',
  'Briggs-PlayAI',
  'Calum-PlayAI',
  'Celeste-PlayAI',
  'Cheyenne-PlayAI',
  'Chip-PlayAI',
  'Fritz-PlayAI',
  'Gail-PlayAI',
  'Indigo-PlayAI',
  'Mamaw-PlayAI',
  'Mason-PlayAI',
  'Mikail-PlayAI',
  'Mitch-PlayAI',
  'Quinn-PlayAI',
  'Thunder-PlayAI',
].map((id) => ({ id, name: id.replace('-PlayAI', '') }));

const DEEPGRAM_TTS_MODELS = [
  'aura-asteria-en',
  'aura-luna-en',
  'aura-stella-en',
  'aura-athena-en',
  'aura-hera-en',
  'aura-orion-en',
  'aura-arcas-en',
  'aura-puck-en',
  'aura-zeus-en',
].map((id) => ({ id, name: id, capability: 'tts' as const }));

const PROVIDERS: Array<Omit<VoiceProviderDescriptor, 'configured'>> = [
  {
    id: KORY_LOCAL_PROVIDER,
    name: 'Kory Voice',
    capabilities: ['stt'],
    local: true,
    supportsDiscovery: false,
    models: [{ id: KORY_LOCAL_MODEL, name: 'Local voice model', capability: 'stt' }],
  },
  {
    id: 'system',
    name: 'Browser / operating system',
    capabilities: ['stt', 'tts'],
    local: true,
    supportsDiscovery: true,
    models: [
      { id: 'web-speech-recognition', name: 'System speech recognition', capability: 'stt' },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI Audio',
    capabilities: ['stt', 'tts'],
    local: false,
    supportsDiscovery: true,
    models: [
      { id: 'gpt-4o-mini-transcribe', name: 'GPT-4o mini Transcribe', capability: 'stt' },
      { id: 'gpt-4o-transcribe', name: 'GPT-4o Transcribe', capability: 'stt' },
      { id: 'whisper-1', name: 'Whisper', capability: 'stt' },
      { id: 'gpt-4o-mini-tts', name: 'GPT-4o mini TTS', capability: 'tts' },
      { id: 'tts-1', name: 'TTS-1', capability: 'tts' },
      { id: 'tts-1-hd', name: 'TTS-1 HD', capability: 'tts' },
    ],
    voices: OPENAI_TTS_VOICES,
  },
  {
    id: 'groq',
    name: 'Groq Audio',
    capabilities: ['stt', 'tts'],
    local: false,
    supportsDiscovery: true,
    models: [
      { id: 'whisper-large-v3-turbo', name: 'Whisper Large v3 Turbo', capability: 'stt' },
      { id: 'whisper-large-v3', name: 'Whisper Large v3', capability: 'stt' },
      { id: 'playai-tts', name: 'PlayAI TTS', capability: 'tts' },
    ],
    voices: PLAYAI_TTS_VOICES,
  },
  {
    id: 'deepgram',
    name: 'Deepgram',
    capabilities: ['stt', 'tts'],
    local: false,
    supportsDiscovery: true,
    models: [{ id: 'nova-3', name: 'Nova 3', capability: 'stt' }, ...DEEPGRAM_TTS_MODELS],
  },
  {
    id: 'assemblyai',
    name: 'AssemblyAI',
    capabilities: ['stt'],
    local: false,
    supportsDiscovery: false,
    models: [
      { id: 'universal-3-5-pro', name: 'Universal 3.5 Pro', capability: 'stt' },
      { id: 'universal-2', name: 'Universal 2', capability: 'stt' },
    ],
  },
  {
    // LMNT is text-to-speech only: its published API is speech synthesis,
    // speech sessions, voices, and accounts, with no transcription endpoint.
    id: 'lmnt',
    name: 'LMNT',
    capabilities: ['tts'],
    local: false,
    supportsDiscovery: true,
    models: [
      { id: 'blizzard', name: 'Blizzard 2', capability: 'tts' },
      { id: 'aurora', name: 'Aurora', capability: 'tts' },
    ],
    voices: [
      { id: 'leah', name: 'Leah' },
      { id: 'ava', name: 'Ava' },
      { id: 'jess', name: 'Jess' },
      { id: 'jess-nova', name: 'Jess Nova' },
      { id: 'ben', name: 'Ben' },
      { id: 'nicole', name: 'Nicole' },
      { id: 'morgan', name: 'Morgan' },
      { id: 'ari', name: 'Ari' },
      { id: 'sarah', name: 'Sarah' },
      { id: 'alloy', name: 'Alloy' },
      { id: 'nova', name: 'Nova' },
      { id: 'ember', name: 'Ember' },
      { id: 'olivia', name: 'Olivia' },
      { id: 'phoenix', name: 'Phoenix' },
      { id: 'shimmer', name: 'Shimmer' },
      { id: 'atlas', name: 'Atlas' },
      { id: 'sage', name: 'Sage' },
    ],
  },
  {
    id: 'local',
    name: 'Local OpenAI-compatible endpoint',
    capabilities: ['stt', 'tts'],
    local: true,
    supportsDiscovery: true,
    models: [],
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    capabilities: ['stt', 'tts'],
    local: true,
    supportsDiscovery: true,
    models: [],
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp compatible server',
    capabilities: ['stt', 'tts'],
    local: true,
    supportsDiscovery: true,
    models: [],
  },
];

const INPUT_PROVIDER_IDS = new Set(
  PROVIDERS.filter((provider) => provider.capabilities.includes('stt')).map(
    (provider) => provider.id,
  ),
);

const TTS_PROVIDER_IDS = new Set(
  PROVIDERS.filter((provider) => provider.capabilities.includes('tts')).map(
    (provider) => provider.id,
  ),
);

export function validateVoiceSettings(value: unknown): VoiceSettings {
  if (!value || typeof value !== 'object')
    throw new ValidationError('Voice settings must be an object');
  const v = value as VoiceSettings;
  for (const side of [v.input, v.output]) {
    if (!side || typeof side.provider !== 'string' || typeof side.modelId !== 'string')
      throw new ValidationError('Provider and model ID are required');
  }
  if (!INPUT_PROVIDER_IDS.has(v.input.provider) && !v.input.provider.startsWith('custom:'))
    throw new ValidationError('Select a supported speech-to-text provider.');
  if (
    v.input.provider === KORY_LOCAL_PROVIDER &&
    v.input.modelId !== KORY_LOCAL_MODEL &&
    v.input.modelId !== LEGACY_KORY_LOCAL_MODEL
  )
    throw new ValidationError('Select the local voice model.');
  if (v.input.provider === 'system' && v.input.modelId !== 'web-speech-recognition')
    throw new ValidationError('Select the supported system speech recognition model.');
  if (v.output.provider === 'system') {
    if (v.output.modelId !== 'web-speech-synthesis')
      throw new ValidationError('Select the supported system speech synthesis model.');
  } else if (!TTS_PROVIDER_IDS.has(v.output.provider) && !v.output.provider.startsWith('custom:')) {
    throw new ValidationError('Select a supported speech output provider.');
  } else if (!v.output.modelId?.trim()) {
    throw new ValidationError('Select a supported speech output model.');
  }
  if (!v.input.modelId?.trim())
    throw new ValidationError('Select or enter a supported transcription model.');
  if (!v.input.language?.trim()) throw new ValidationError('Input language is required');
  if (!v.output.voiceId?.trim()) throw new ValidationError('Output voice is required');
  if (!Number.isFinite(v.output.speed) || v.output.speed < 0.5 || v.output.speed > 2)
    throw new ValidationError('Speech speed must be between 0.5 and 2');
  if (typeof v.autoReadFinalReplies !== 'boolean')
    throw new ValidationError('Auto-read must be boolean');
  if (typeof v.voiceModeEnabled !== 'boolean')
    throw new ValidationError('Voice mode settings must be boolean');
  const cloned = structuredClone(v);
  cloned.localVoiceSetupVersion = LOCAL_VOICE_SETUP_VERSION;
  return cloned;
}

function clampSpeechSpeed(value: unknown): number {
  const speed = typeof value === 'number' && Number.isFinite(value) ? value : 1;
  return Math.min(2, Math.max(0.5, speed));
}

/**
 * Repair a stale settings file instead of discarding it: keep every field
 * that is still valid, collapse legacy sentinels (e.g. 'stt-unavailable')
 * and unknown providers to defaults. Without this, one stale field reset
 * the user's whole voice configuration on every load.
 */
export function sanitizeVoiceSettings(raw: unknown): VoiceSettings {
  const defaults = structuredClone(DEFAULT_VOICE_SETTINGS);
  if (!raw || typeof raw !== 'object') return defaults;
  const source = raw as Record<string, unknown>;
  const input = (source.input ?? {}) as Record<string, unknown>;
  const output = (source.output ?? {}) as Record<string, unknown>;

  const settings: VoiceSettings = {
    input: {
      provider:
        typeof input.provider === 'string' && input.provider.trim()
          ? input.provider.trim()
          : defaults.input.provider,
      modelId:
        typeof input.modelId === 'string' && input.modelId.trim()
          ? input.modelId.trim()
          : defaults.input.modelId,
      language:
        typeof input.language === 'string' && input.language.trim()
          ? input.language.trim()
          : defaults.input.language,
    },
    output: {
      provider:
        typeof output.provider === 'string' && output.provider.trim()
          ? output.provider.trim()
          : defaults.output.provider,
      modelId:
        typeof output.modelId === 'string' && output.modelId.trim()
          ? output.modelId.trim()
          : defaults.output.modelId,
      voiceId:
        typeof output.voiceId === 'string' && output.voiceId.trim()
          ? output.voiceId.trim()
          : defaults.output.voiceId,
      speed: clampSpeechSpeed(output.speed),
    },
    autoReadFinalReplies:
      typeof source.autoReadFinalReplies === 'boolean'
        ? source.autoReadFinalReplies
        : defaults.autoReadFinalReplies,
    voiceModeEnabled:
      typeof source.voiceModeEnabled === 'boolean'
        ? source.voiceModeEnabled
        : defaults.voiceModeEnabled,
    localVoiceSetupVersion: LOCAL_VOICE_SETUP_VERSION,
  };

  // The desktop app owns which voice model is installed, so the persisted id
  // only records the runtime. Older settings named the bundled model; both are
  // accepted and normalized to the runtime id.
  if (settings.input.provider === KORY_LOCAL_PROVIDER) {
    settings.input.modelId = KORY_LOCAL_MODEL;
  }
  // System providers only accept their built-in model ids.
  if (settings.input.provider === 'system') settings.input.modelId = 'web-speech-recognition';
  if (settings.output.provider === 'system') {
    settings.output.modelId = 'web-speech-synthesis';
    settings.output.voiceId = 'system-default';
  }
  // Unknown providers fall back per side, preserving the other side's picks.
  if (
    !INPUT_PROVIDER_IDS.has(settings.input.provider) &&
    !settings.input.provider.startsWith('custom:')
  ) {
    settings.input = structuredClone(defaults.input);
  }
  if (
    !TTS_PROVIDER_IDS.has(settings.output.provider) &&
    !settings.output.provider.startsWith('custom:')
  ) {
    settings.output = structuredClone(defaults.output);
  }
  return settings;
}

export async function loadVoiceSettings(): Promise<VoiceSettings> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(settingsPath(), 'utf8'));
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    // A missing file is normal first-run state; a corrupt one means user
    // configuration could not be read and deserves visibility.
    const isMissing = (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
    serverLog[isMissing ? 'debug' : 'warn'](
      { err: message, path: settingsPath() },
      isMissing
        ? 'Voice settings file missing; using defaults'
        : 'Voice settings file is corrupt; using defaults until it is re-saved',
    );
    return structuredClone(DEFAULT_VOICE_SETTINGS);
  }
  try {
    const settings = validateVoiceSettings(raw);
    const rawVersion =
      raw && typeof raw === 'object'
        ? (raw as Record<string, unknown>).localVoiceSetupVersion
        : undefined;
    if (rawVersion !== LOCAL_VOICE_SETUP_VERSION) {
      if (
        settings.input.provider === 'system' &&
        settings.input.modelId === 'web-speech-recognition'
      ) {
        settings.input = {
          provider: KORY_LOCAL_PROVIDER,
          modelId: KORY_LOCAL_MODEL,
          language: settings.input.language,
        };
      }
      settings.localVoiceSetupVersion = LOCAL_VOICE_SETUP_VERSION;
      try {
        await saveVoiceSettings(settings);
      } catch (saveErr: unknown) {
        serverLog.debug(
          { err: saveErr instanceof Error ? saveErr.message : String(saveErr) },
          'Failed to persist the local voice settings migration',
        );
      }
    }
    return settings;
  } catch {
    const sanitized = sanitizeVoiceSettings(raw);
    serverLog.info(
      { path: settingsPath() },
      'Voice settings contained stale fields; sanitized and re-saved',
    );
    try {
      await saveVoiceSettings(sanitized);
    } catch (saveErr: unknown) {
      serverLog.debug(
        { err: saveErr instanceof Error ? saveErr.message : String(saveErr) },
        'Failed to persist sanitized voice settings',
      );
    }
    return sanitized;
  }
}

export async function saveVoiceSettings(value: unknown): Promise<VoiceSettings> {
  const valid = validateVoiceSettings(value);
  await mkdir(settingsDir(), { recursive: true });
  const partial = `${settingsPath()}.partial-${randomUUID()}`;
  await writeFile(partial, JSON.stringify(valid, null, 2), { mode: 0o600 });
  await rename(partial, settingsPath());
  return valid;
}

type VoiceProviderConfig = ProviderConfig;

function providerConfigs(): Record<string, VoiceProviderConfig> {
  try {
    return getContext().providers.getConfigs();
  } catch {
    return {};
  }
}

function providerIsConfigured(id: string, config: VoiceProviderConfig | undefined): boolean {
  if (id === 'system' || id === KORY_LOCAL_PROVIDER) return true;
  if (!config || config.disabled) return false;
  if (id === 'local' || id === 'lmstudio' || id === 'llamacpp' || id.startsWith('custom:'))
    return Boolean(config.baseUrl?.trim());
  return Boolean(config.apiKey?.trim() || config.authToken?.trim());
}

function customVoiceTransport(config: VoiceProviderConfig): boolean {
  return (config.kind ?? 'openai') === 'openai' && !config.adapter;
}

/** No model-name inference. Exact provider output + input + request route
 * evidence is required for dynamically discovered speech models. */
function compatibleSpeech(
  record: ModelCapabilityRecord,
  role: 'stt' | 'tts',
  provider: string,
): boolean {
  const endpoint =
    provider === 'deepgram'
      ? role === 'stt'
        ? 'deepgram-listen'
        : 'deepgram-speak'
      : role === 'stt'
        ? 'transcriptions'
        : 'speech';
  const input = role === 'stt' ? 'audio' : 'text';
  const outputs = role === 'stt' ? ['text', 'transcription'] : ['audio', 'speech'];
  return (
    hasCatalogEndpoint(record, endpoint) &&
    record.input.state === 'stated' &&
    record.input.values.includes(input) &&
    outputs.some((output) => hasCatalogOutput(record, output))
  );
}

function contradictsSpeech(
  record: ModelCapabilityRecord,
  role: 'stt' | 'tts',
  provider: string,
): boolean {
  const endpoint =
    provider === 'deepgram'
      ? role === 'stt'
        ? 'deepgram-listen'
        : 'deepgram-speak'
      : role === 'stt'
        ? 'transcriptions'
        : 'speech';
  const input = role === 'stt' ? 'audio' : 'text';
  const outputs = role === 'stt' ? ['text', 'transcription'] : ['audio', 'speech'];
  return (
    record.availability === 'excluded' ||
    record.input.state === 'conflict' ||
    record.output.state === 'conflict' ||
    record.endpoints.state === 'conflict' ||
    (record.input.state === 'stated' &&
      !record.input.partial &&
      !record.input.values.includes(input)) ||
    (record.output.state === 'stated' &&
      !record.output.partial &&
      !outputs.some(
        (output) => record.output.state === 'stated' && record.output.values.includes(output),
      )) ||
    (record.endpoints.state === 'stated' &&
      !record.endpoints.partial &&
      !hasCatalogEndpoint(record, endpoint))
  );
}

async function voiceCapabilityCatalog(
  provider: string,
  config: VoiceProviderConfig | undefined,
): Promise<ModelCapabilityCatalog> {
  if (!config || !providerIsConfigured(provider, config))
    return emptyCapabilityCatalog('unavailable');
  if (
    provider === 'system' ||
    provider === KORY_LOCAL_PROVIDER ||
    provider === 'lmnt' ||
    provider === 'assemblyai'
  )
    return emptyCapabilityCatalog('not-integrated');
  if (provider === 'deepgram') {
    const identity = capabilityScope(config);
    const catalog = await getDeepgramCatalog(config);
    const current = providerConfigs()[provider];
    return current && capabilityScope(current) === identity
      ? catalog
      : emptyCapabilityCatalog('stale');
  }
  if (provider.startsWith('custom:') && !customVoiceTransport(config))
    return emptyCapabilityCatalog('not-integrated');
  try {
    return (
      getContext().providers.get(provider)?.getModelCapabilityCatalog?.(config) ??
      emptyCapabilityCatalog('not-integrated')
    );
  } catch {
    return emptyCapabilityCatalog('unavailable');
  }
}

async function mergeDiscoveredVoiceModels(
  descriptor: Omit<VoiceProviderDescriptor, 'configured'>,
  config: VoiceProviderConfig | undefined,
): Promise<VoiceProviderDescriptor['models']> {
  const catalog = await voiceCapabilityCatalog(descriptor.id, config);
  const published = catalog.state === 'fresh' ? catalog.models : [];
  // Documented built-in presets are transport contracts, not inferred from
  // ids; if fresh metadata contradicts a preset, don't offer it.
  const curated = (descriptor.models ?? []).filter((model) => {
    const record = published.find((row) => row.id === model.id);
    return (
      !record || !model.capability || !contradictsSpeech(record, model.capability, descriptor.id)
    );
  });
  const seen = new Set(curated.map((model) => model.id + ':' + model.capability));
  const discovered = published.flatMap((record) =>
    (['stt', 'tts'] as const)
      .filter(
        (role) =>
          descriptor.capabilities.includes(role) &&
          compatibleSpeech(record, role, descriptor.id) &&
          !seen.has(record.id + ':' + role),
      )
      .map((role) => ({ id: record.id, name: record.label, capability: role })),
  );
  return [...curated, ...discovered];
}

/** An explicitly typed model is an unverified request, not a discovery claim.
 * Never send it through a route a fresh exact catalog explicitly contradicts. */
async function assertVoiceSelection(
  provider: string,
  model: string,
  role: 'stt' | 'tts',
): Promise<ModelCapabilityRecord | undefined> {
  const config = voiceProviderConfig(provider);
  if (provider.startsWith('custom:') && !customVoiceTransport(config))
    throw new ValidationError(
      'This custom provider has no supported OpenAI-compatible speech transport.',
    );
  const identity = capabilityScope(config);
  const catalog = await voiceCapabilityCatalog(provider, config);
  const current = providerConfigs()[provider];
  if (!current || capabilityScope(current) !== identity)
    throw new ValidationError(
      'The selected voice provider account changed. Refresh Voice settings.',
    );
  if (catalog.state === 'stale')
    throw new ValidationError(
      'Voice model metadata is stale. Refresh Voice settings before using this model.',
    );
  const record =
    catalog.state === 'fresh' ? catalog.models.find((entry) => entry.id === model) : undefined;
  if (record && contradictsSpeech(record, role, provider))
    throw new ValidationError(
      'The selected model does not support the requested speech transport.',
    );
  return record;
}

export function assemblyAiVoiceContract(): ModelCapabilityCatalog {
  const declared = PROVIDERS.find((provider) => provider.id === 'assemblyai')?.models ?? [];
  return {
    state: 'contract',
    models: declared.map((model) => ({
      id: model.id,
      label: model.name,
      source: 'adapter-contract',
      availability: 'declared',
      input: { state: 'stated', values: ['audio'] },
      output: { state: 'stated', values: ['text'] },
      endpoints: { state: 'stated', values: ['assemblyai-transcript'] },
      parameters: { state: 'unknown' },
      adapterRoute: {
        endpoint: 'assemblyai-transcript',
        surface: 'transcription',
        input: ['audio'],
        output: ['text'],
        forwardedParameters: ['audio_url', 'speech_models', 'language_code'],
      },
    })),
  };
}

/**
 * LMNT uses `X-API-Key` plus a required `lmnt-version` pin rather than a bearer
 * token, and streams raw audio bytes from a different path than the
 * OpenAI-compatible `/audio/speech` route.
 */
async function synthesizeLmnt(
  modelId: string,
  request: SynthesisRequest,
): Promise<SynthesisPayload> {
  const { adapter, config } = requireCapabilityConfig('lmnt');
  if (!adapter.synthesize) {
    throw new ValidationError('LMNT speech synthesis is not available in this build.');
  }
  const voice = request.voiceId?.trim();
  if (!voice) {
    throw new ValidationError('Select an LMNT voice before synthesizing speech.');
  }
  const result = await adapter.synthesize({
    config,
    model: modelId,
    text: request.text,
    voice,
    speed: request.speed,
    signal: AbortSignal.timeout(120_000),
  });
  return { audioBase64: result.dataBase64, mimeType: result.mimeType };
}

/**
 * Merge voices discovered from an adapter's live catalog (e.g. LMNT voice
 * clones) into the curated list. Curated entries win; unknown discovered voices
 * are appended so a newly cloned voice is selectable immediately.
 */
async function mergeDiscoveredVoiceIds(
  provider: string,
  curated: VoiceProviderDescriptor['voices'],
): Promise<VoiceProviderDescriptor['voices']> {
  const known = new Set((curated ?? []).map((voice) => voice.id));
  if (!known.size) return curated ?? [];
  // Only dedicated capability adapters own a live voice catalog; the
  // OpenAI-compatible providers below are reached through the generic
  // /audio/speech contract and have nothing to discover.
  if (!getCapabilityAdapter(provider)?.listVoices) return curated ?? [];
  try {
    const { adapter, config } = requireCapabilityConfig(provider);
    const discovered = await adapter.listVoices!(config);
    const extra = discovered.filter((id) => !known.has(id)).map((id) => ({ id, name: id }));
    return extra.length ? [...(curated ?? []), ...extra] : curated;
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err), provider },
      'Voice catalog discovery failed',
    );
    return curated ?? [];
  }
}

export async function listVoiceProviders(): Promise<VoiceProviderDescriptor[]> {
  const configs = providerConfigs();
  const builtIns = await Promise.all(
    PROVIDERS.map(async (provider) => ({
      ...provider,
      configured: providerIsConfigured(provider.id, configs[provider.id]),
      models: await mergeDiscoveredVoiceModels(provider, configs[provider.id]),
      ...(provider.voices
        ? { voices: await mergeDiscoveredVoiceIds(provider.id, provider.voices) }
        : {}),
    })),
  );
  const custom: VoiceProviderDescriptor[] = await Promise.all(
    Object.entries(configs)
      .filter(
        ([id, config]) =>
          id.startsWith('custom:') &&
          providerIsConfigured(id, config) &&
          customVoiceTransport(config),
      )
      .map(async ([id, config]) => {
        const descriptor: Omit<VoiceProviderDescriptor, 'configured'> = {
          id,
          name: id.slice('custom:'.length),
          capabilities: ['stt', 'tts'],
          local: true,
          supportsDiscovery: true,
          models: [],
        };
        return {
          ...descriptor,
          configured: true,
          models: await mergeDiscoveredVoiceModels(descriptor, config),
        };
      }),
  );
  return [...builtIns, ...custom];
}

function voiceProviderConfig(provider: string): VoiceProviderConfig {
  const config = providerConfigs()[provider];
  if (!providerIsConfigured(provider, config))
    throw new ValidationError(
      `Connect or configure ${provider} in Providers before using cloud speech.`,
    );
  return config!;
}

type TranscriptionRequest = { audioBase64?: string; mimeType?: string; language?: string };

type AudioInput = { bytes: Uint8Array<ArrayBuffer>; mimeType: string; extension: string };

async function decodeAudio(request: TranscriptionRequest): Promise<AudioInput> {
  if (!request.audioBase64) throw new ValidationError('Recorded audio is required');
  const bytes = Uint8Array.from(Buffer.from(request.audioBase64, 'base64'));
  if (!bytes.length || bytes.length > 25 * 1024 * 1024)
    throw new ValidationError('Audio must be between 1 byte and 25 MB');
  const mimeType = request.mimeType || 'audio/webm';
  const extension = mimeType.includes('mp4')
    ? 'm4a'
    : mimeType.includes('ogg')
      ? 'ogg'
      : mimeType.includes('wav')
        ? 'wav'
        : 'webm';

  // MediaRecorder produces WebM without a duration element, which some
  // transcription backends cannot parse. Normalize such clips to MP3 via
  // ffmpeg so the payload carries proper container metadata.
  if (mimeType.includes('webm')) {
    const id = randomUUID();
    const inputPath = join(tmpdir(), `kory-voice-${id}.webm`);
    const outputPath = join(tmpdir(), `kory-voice-${id}.mp3`);
    try {
      await writeFile(inputPath, bytes);
      execFileSync(
        'ffmpeg',
        ['-y', '-i', inputPath, '-vn', '-ar', '16000', '-ac', '1', '-b:a', '64k', outputPath],
        { stdio: 'ignore' },
      );
      const outBytes = await readFile(outputPath);
      return { bytes: new Uint8Array(outBytes), mimeType: 'audio/mpeg', extension: 'mp3' };
    } catch {
      // Fall back to the original payload if ffmpeg is unavailable or fails.
    } finally {
      await unlink(inputPath).catch(() => {});
      await unlink(outputPath).catch(() => {});
    }
  }

  return { bytes, mimeType, extension };
}

function providerBaseUrl(provider: string, config: VoiceProviderConfig): string {
  const raw = config.baseUrl?.replace(/\/$/, '');
  if (!raw) throw new ValidationError(`${provider} does not have a speech API base URL.`);
  if (provider === 'lmstudio' || provider === 'llamacpp' || provider === 'local')
    return raw.endsWith('/v1') ? raw : `${raw}/v1`;
  return raw;
}

function providerHeaders(config: VoiceProviderConfig, scheme = 'Bearer'): Record<string, string> {
  const token = config.apiKey || config.authToken;
  return {
    ...config.headers,
    ...(token ? { Authorization: `${scheme} ${token}` } : {}),
  };
}

async function transcribeOpenAICompatible(
  provider: string,
  modelId: string,
  request: TranscriptionRequest,
  audio: AudioInput,
): Promise<string> {
  await assertVoiceSelection(provider, modelId, 'stt');
  const config = voiceProviderConfig(provider);
  const form = new FormData();
  form.set(
    'file',
    new Blob([audio.bytes], { type: audio.mimeType }),
    `recording.${audio.extension}`,
  );
  form.set('model', modelId);
  if (request.language) form.set('language', request.language);
  const response = await fetch(`${providerBaseUrl(provider, config)}/audio/transcriptions`, {
    method: 'POST',
    headers: providerHeaders(config),
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const result = (await response.json().catch(() => ({}))) as {
    text?: string;
    error?: { message?: string } | string;
  };
  if (!response.ok) {
    const detail = typeof result.error === 'string' ? result.error : result.error?.message;
    throw new ValidationError(
      detail || `${provider} transcription returned HTTP ${response.status}`,
    );
  }
  if (!result.text?.trim()) throw new ValidationError('Transcription returned no text');
  return result.text.trim();
}

async function transcribeDeepgram(
  modelId: string,
  request: TranscriptionRequest,
  audio: AudioInput,
): Promise<string> {
  const config = voiceProviderConfig('deepgram');
  const model = await assertVoiceSelection('deepgram', modelId, 'stt');
  const query = new URLSearchParams({ model: modelId });
  if (!model?.adapterRoute || model.adapterRoute.forwardedParameters.includes('smart_format'))
    query.set('smart_format', 'true');
  if (request.language) query.set('language', request.language);
  const response = await fetch(`${providerBaseUrl('deepgram', config)}/listen?${query}`, {
    method: 'POST',
    headers: { ...providerHeaders(config, 'Token'), 'Content-Type': audio.mimeType },
    body: audio.bytes,
    signal: AbortSignal.timeout(120_000),
  });
  const result = (await response.json().catch(() => ({}))) as {
    err_msg?: string;
    results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> };
  };
  if (!response.ok)
    throw new ValidationError(
      result.err_msg || `Deepgram transcription returned HTTP ${response.status}`,
    );
  const text = result.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim();
  if (!text) throw new ValidationError('Transcription returned no text');
  return text;
}

async function transcribeAssemblyAI(
  modelId: string,
  request: TranscriptionRequest,
  audio: AudioInput,
): Promise<string> {
  const config = voiceProviderConfig('assemblyai');
  const baseUrl = providerBaseUrl('assemblyai', config);
  const token = config.apiKey || config.authToken;
  const headers: Record<string, string> = token ? { Authorization: token } : {};
  const upload = await fetch(`${baseUrl}/upload`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': audio.mimeType },
    body: audio.bytes,
    signal: AbortSignal.timeout(120_000),
  });
  const uploadResult = (await upload.json().catch(() => ({}))) as {
    upload_url?: string;
    error?: string;
  };
  if (!upload.ok || !uploadResult.upload_url)
    throw new ValidationError(
      uploadResult.error || `AssemblyAI upload returned HTTP ${upload.status}`,
    );
  const create = await fetch(`${baseUrl}/transcript`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      audio_url: uploadResult.upload_url,
      speech_models: [modelId],
      ...(request.language ? { language_code: request.language } : {}),
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const created = (await create.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!create.ok || !created.id)
    throw new ValidationError(
      created.error || `AssemblyAI transcription returned HTTP ${create.status}`,
    );
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await Bun.sleep(750);
    const response = await fetch(`${baseUrl}/transcript/${created.id}`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    const result = (await response.json().catch(() => ({}))) as {
      status?: string;
      text?: string;
      error?: string;
    };
    if (!response.ok)
      throw new ValidationError(
        result.error || `AssemblyAI status returned HTTP ${response.status}`,
      );
    if (result.status === 'error')
      throw new ValidationError(result.error || 'AssemblyAI transcription failed');
    if (result.status === 'completed') {
      if (!result.text?.trim()) throw new ValidationError('Transcription returned no text');
      return result.text.trim();
    }
  }
  throw new ValidationError('AssemblyAI transcription timed out');
}

export async function transcribeRecording(
  request: TranscriptionRequest,
): Promise<TranscriptionResult> {
  const audio = await decodeAudio(request);
  const settings = await loadVoiceSettings();
  const { provider, modelId } = settings.input;
  if (provider === KORY_LOCAL_PROVIDER)
    throw new ValidationError(
      'Local voice transcription runs in the desktop app and does not use the backend audio API.',
    );
  if (provider === 'system')
    throw new ValidationError('System speech recognition runs on this device in the composer.');
  const startedAt = Date.now();
  const text =
    provider === 'deepgram'
      ? await transcribeDeepgram(modelId, request, audio)
      : provider === 'assemblyai'
        ? await transcribeAssemblyAI(modelId, request, audio)
        : await transcribeOpenAICompatible(provider, modelId, request, audio);
  await recordApiUsage({
    kind: 'stt',
    provider,
    model: modelId,
    estimatedCostUsd: estimateTranscriptionCostUsd(modelId, audio.bytes.length),
    units: { measure: 'minutes', amount: Number((audio.bytes.length / 32_000 / 60).toFixed(3)) },
  });
  return {
    text,
    language: request.language,
    durationMs: Date.now() - startedAt,
    provider,
    modelId,
  };
}

export const transcribeCloud = transcribeRecording;

type SynthesisPayload = { audioBase64: string; mimeType: string };

async function synthesizeOpenAICompatibleSpeech(
  provider: string,
  modelId: string,
  request: SynthesisRequest,
): Promise<SynthesisPayload> {
  await assertVoiceSelection(provider, modelId, 'tts');
  const config = voiceProviderConfig(provider);
  const voice =
    request.voiceId?.trim() && request.voiceId !== 'default' ? request.voiceId.trim() : 'alloy';
  const response = await fetch(`${providerBaseUrl(provider, config)}/audio/speech`, {
    method: 'POST',
    headers: { ...providerHeaders(config), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: modelId,
      input: request.text,
      voice,
      speed: request.speed ?? 1,
      response_format: 'mp3',
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    const result = (await response.json().catch(() => ({}))) as {
      error?: { message?: string } | string;
    };
    const detail = typeof result.error === 'string' ? result.error : result.error?.message;
    throw new ValidationError(detail || `${provider} speech returned HTTP ${response.status}`);
  }
  return {
    audioBase64: Buffer.from(await response.arrayBuffer()).toString('base64'),
    mimeType: response.headers.get('content-type')?.split(';')[0] || 'audio/mpeg',
  };
}

async function synthesizeDeepgram(
  modelId: string,
  request: SynthesisRequest,
): Promise<SynthesisPayload> {
  await assertVoiceSelection('deepgram', modelId, 'tts');
  const config = voiceProviderConfig('deepgram');
  const query = new URLSearchParams({ model: modelId });
  const response = await fetch(`${providerBaseUrl('deepgram', config)}/speak?${query}`, {
    method: 'POST',
    headers: { ...providerHeaders(config, 'Token'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: request.text }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    const result = (await response.json().catch(() => ({}))) as { err_msg?: string };
    throw new ValidationError(result.err_msg || `Deepgram speech returned HTTP ${response.status}`);
  }
  return {
    audioBase64: Buffer.from(await response.arrayBuffer()).toString('base64'),
    mimeType: response.headers.get('content-type')?.split(';')[0] || 'audio/mpeg',
  };
}

export async function synthesizeCloud(request: SynthesisRequest): Promise<SynthesisResult> {
  if (!request.text?.trim()) throw new ValidationError('Text is required');
  if (request.text.length > 4096)
    throw new ValidationError('Speech text must be 4,096 characters or fewer');
  const settings = await loadVoiceSettings();
  const provider = request.provider?.trim() || settings.output.provider;
  const modelId = request.modelId?.trim() || settings.output.modelId;
  if (provider === 'system')
    throw new ValidationError('System speech synthesis runs on this device in the browser.');
  if (!TTS_PROVIDER_IDS.has(provider) && !provider.startsWith('custom:'))
    throw new ValidationError(`${provider} does not support speech synthesis.`);
  const startedAt = Date.now();
  const payload =
    provider === 'deepgram'
      ? await synthesizeDeepgram(modelId, request)
      : provider === 'lmnt'
        ? await synthesizeLmnt(modelId, request)
        : await synthesizeOpenAICompatibleSpeech(provider, modelId, request);
  await recordApiUsage({
    kind: 'tts',
    provider,
    model: modelId,
    estimatedCostUsd: estimateSpeechCostUsd(modelId, request.text.length),
    units: { measure: 'characters', amount: request.text.length },
  });
  return {
    ...payload,
    durationMs: Date.now() - startedAt,
    provider,
    modelId,
  };
}
