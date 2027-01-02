import { SANDBOX_PRESETS } from '@koryphaios/shared';
import { shouldSkipOptionalInference } from '../billing/provider-memory';
import { serverLog } from '../logger';
import type { CliWebSearch } from '../tools/web';
import { hasResearchCitation, nativeResearchTransport } from './cli-research';
import type { ProviderName } from '@koryphaios/shared';
import { currentProviderExecutionScope } from './execution-scope';
import { enabledCatalog } from './model-availability';
import { createPromptCachePlan } from './prompt-cache';
import type { ProviderRegistry } from './registry';

const researchSystemPrompt =
  'Perform web research only. Use the provider native web search/fetch capability. Do not inspect local files, run shell commands, modify anything, call MCP tools, or delegate. Return concise results with source URLs.';

/** Optional inference belongs to the turn that requested it. Returning null
 * leaves the caller's local search policy in control. */
export function createCliWebSearch(
  providers: Pick<ProviderRegistry, 'get' | 'executeWithRetry'>,
  skipInference = shouldSkipOptionalInference,
): CliWebSearch {
  return async ({ query, maxResults, context }) => {
    const {
      activeProvider: name,
      activeModel: model,
      activeAccountId: accountId,
      signal,
    } = context;
    signal?.throwIfAborted();
    if (!name?.trim() || !model?.trim() || !context.sessionId.trim()) return null;
    // A linked-device grant is scoped to its chat and cannot authorize the child session.
    if (currentProviderExecutionScope()) return null;
    const provider = providers.get(name as ProviderName);
    if (!provider || provider.name !== name || provider.config.disabled) return null;
    const transport = nativeResearchTransport(provider, model);
    if (!transport) return null;

    // An unpinned default login cannot adopt a newly configured account.
    // Explicit profiles may differ from the default. executeWithRetry validates
    // the exact binding before dispatch, including whether it still exists.
    if (accountId === undefined && provider.config.activeAccountId !== undefined) return null;
    if (accountId !== undefined && !accountId.trim()) return null;
    if (skipInference({ ...provider.config, activeAccountId: accountId }, model)) return null;
    if (!provider.isAvailable()) return null;
    const catalog = enabledCatalog(provider.listModels(), provider.config.selectedModels ?? []);
    const selected = catalog.find(
      (entry) =>
        entry.provider === name &&
        (entry.id === model || entry.apiModelId === model) &&
        (entry.accountId === undefined || entry.accountId === accountId),
    );
    if (!selected) return null;

    let output = '';
    let failed = false;
    const sourceUrls = new Set<string>();
    for await (const event of providers.executeWithRetry(
      {
        model,
        requiredProvider: provider.name,
        accountId,
        systemPrompt: researchSystemPrompt,
        messages: [
          {
            role: 'user',
            content: `Search the web for: ${query}\nReturn at most ${maxResults} useful results with title, URL, and a short factual snippet.`,
          },
        ],
        tools: [],
        maxTokens: 4_000,
        signal,
        sessionId: `${context.sessionId}:web-search:${name}`,
        harnessRole: 'critic',
        interactionMode: 'plan',
        sandbox: { ...SANDBOX_PRESETS.readonly, allowNetwork: true, allowWebSearch: true },
        capabilityProfile: 'research-only',
        promptCache: createPromptCachePlan({
          stableSystemPrompt: researchSystemPrompt,
          providerAdapter: provider.name,
          role: 'research',
          workspaceScope: context.workingDirectory,
        }),
        promptCacheKeepaliveMode: 'off',
        cacheLaneKind: 'research',
      },
      provider.name,
    )) {
      signal?.throwIfAborted();
      if (event.type === 'attempt_reset') {
        output = '';
        sourceUrls.clear();
      }
      if (transport === 'native-api' && Array.isArray(event.nativeResearchSources)) {
        for (const source of event.nativeResearchSources) {
          if (sourceUrls.size >= maxResults) break;
          if (typeof source !== 'string' || source.length > 4096) continue;
          try {
            const parsed = new URL(source);
            if (
              (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
              !parsed.username &&
              !parsed.password
            )
              sourceUrls.add(parsed.href);
          } catch {}
        }
      }
      if (event.type === 'content_delta') output += event.content ?? '';
      if (
        event.type === 'error' ||
        event.type === 'file_edit' ||
        event.type === 'tool_use_start' ||
        event.type === 'tool_use_delta' ||
        event.type === 'tool_use_stop' ||
        (event.accountId !== undefined && event.accountId !== accountId)
      ) {
        failed = true;
      }
    }
    signal?.throwIfAborted();
    if (
      failed ||
      !output.trim() ||
      (transport === 'native-api' ? sourceUrls.size === 0 : !hasResearchCitation(output))
    ) {
      serverLog.debug(
        { provider: name, model, failed },
        'Provider native web search returned no usable result',
      );
      return null;
    }
    const cliModel = selected.apiModelId;
    const label = cliModel && cliModel !== model ? `${model} (${cliModel})` : model;
    return `Provider: ${name}\nModel: ${label}\n\n${output.trim()}${transport === 'native-api' ? '\n\nNative search sources:\n' + [...sourceUrls].slice(0, maxResults).join('\n') : ''}`;
  };
}
