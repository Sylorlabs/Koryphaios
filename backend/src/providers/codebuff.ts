/** Official Codebuff API-key provider using @codebuff/sdk. */

import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import type { PrintModeEvent } from '@codebuff/sdk';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGenericModel } from './models';
import type { Provider, ProviderEvent, StreamRequest } from './types';
import { resolveKoryCodebuffAgent } from './codebuff-base-agent';
import { discardTree } from '../runtime/discard-tree';

export const CODEBUFF_BASE_AGENT = 'codebuff/base@0.0.16';

// The pinned store agent is fetched at turn time and extended with Kory's
// control-plane tool names, so the SDK's template-membership filter admits
// the bridged custom tools instead of dropping them. Nothing is vendored:
// prompts, step logic, spawnable agents and the model remain upstream-owned.
export const CODEBUFF_KORY_TOOLS_NOTE =
  'Koryphaios Notes, memory, retrieval, and worker-delegation tools are available as kory_* tools. ' +
  'Use kory_retrieve_note_context to navigate the note network, kory_record_work_note to persist ' +
  'results so later chats inherit them, and kory_propose_note_relationship for typed evidence links.';

export class CodebuffProvider implements Provider {
  readonly imageInputTransport = 'none' as const;
  readonly name = 'codebuff' as const;

  constructor(readonly config: ProviderConfig) {}

  isAvailable(): boolean {
    return !this.config.disabled && !!this.config.apiKey?.trim();
  }

  listModels(): ModelDef[] {
    const model = createGenericModel(CODEBUFF_BASE_AGENT, 'codebuff');
    model.name = 'Codebuff Base Agent 0.0.16';
    model.apiModelId = CODEBUFF_BASE_AGENT;
    return [model];
  }

  getModelDiscoveryError(): string | undefined {
    return 'The Codebuff SDK exposes runnable store agent IDs, not a model catalog. This adapter pins the documented codebuff/base@0.0.16 agent, fetched at turn time and extended with the Kory control-plane tools.';
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) {
      yield {
        type: 'error',
        error: 'Codebuff API key is missing. Create one at codebuff.com/api-keys.',
      };
      return;
    }
    if (!request.sessionId?.trim()) {
      yield {
        type: 'error',
        error:
          'Codebuff requires a Koryphaios session so SDK tools can be routed through Kory permissions.',
      };
      return;
    }
    // The SDK and its tool helpers have a large import graph. Catalog/status
    // reads need neither; load them only when an actual Codebuff turn begins.
    const [
      { CodebuffClient },
      {
        buildKoryToolContext,
        buildOverrideTools,
        buildCustomToolDefinitions,
        buildPrompt,
        translateSdkEvent,
      },
    ] = await Promise.all([import('@codebuff/sdk'), import('./freebuff')]);
    const cwd = request.workingDirectory?.trim() || process.cwd();
    const role = request.harnessRole ?? 'manager';
    const interactionMode = request.interactionMode ?? 'act';
    const toolContext = await buildKoryToolContext(
      request.sessionId,
      cwd,
      role,
      interactionMode,
      request,
      'codebuff',
    );
    // The published base agent contains a few SDK-local helpers that are not
    // part of overrideTools' public type. Keep their entire native filesystem
    // view disposable; only the explicit overrides below can reach the real
    // Kory workspace.
    const sdkWorkspace = mkdtempSync(join(tmpdir(), 'kory-codebuff-'));
    // Compose the agent before any SDK work begins. Fail closed: silently
    // running without the Notes tools would be exactly the capability lie the
    // pinned-store integration used to document.
    let agentDefinition;
    try {
      agentDefinition = await resolveKoryCodebuffAgent(apiKey, CODEBUFF_BASE_AGENT, {
        signal: request.signal,
      });
    } catch (error) {
      discardTree(sdkWorkspace);
      yield {
        type: 'error',
        error: `Codebuff agent composition failed: ${error instanceof Error ? error.message : String(error)}`,
      };
      return;
    }
    const eventQueue: ProviderEvent[] = [];
    let wake: (() => void) | null = null;
    let settled = false;
    let runError: Error | null = null;
    let runOutputError: string | null = null;
    let sawComplete = false;

    const pushEvent = (event: ProviderEvent): void => {
      if (event.type === 'complete') sawComplete = true;
      eventQueue.push(event);
      wake?.();
      wake = null;
    };
    const sdkCalls = new Map<string, { input: string; shownAsFileEdit: boolean }>();
    const client = new CodebuffClient({
      apiKey,
      cwd: sdkWorkspace,
      overrideTools: buildOverrideTools(toolContext, 'codebuff'),
      customToolDefinitions: buildCustomToolDefinitions(toolContext),
      fileFilter: () => ({ status: 'blocked' }),
      knowledgeFiles: {
        'knowledge.md': [
          request.systemPrompt,
          CODEBUFF_KORY_TOOLS_NOTE,
          'Koryphaios owns authoritative filesystem and command execution. Supported SDK filesystem and terminal tools are overridden and routed through Kory ToolRegistry and permission policy. Any provider-local planning artifact is confined to a disposable workspace and does not change the real project.',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
      maxAgentSteps: 50,
      handleEvent: (event: PrintModeEvent) => {
        for (const translated of translateSdkEvent(event, sdkCalls) ?? []) pushEvent(translated);
      },
    });
    const runPromise = client
      .run({
        agent: agentDefinition,
        prompt: buildPrompt(request.systemPrompt, request.messages),
        signal: request.signal,
      })
      .then((state) => {
        if (state.output.type === 'error') runOutputError = state.output.message;
      })
      .catch((error: unknown) => {
        runError = error instanceof Error ? error : new Error(String(error));
      })
      .finally(() => {
        settled = true;
        wake?.();
        wake = null;
      });

    while (!settled || eventQueue.length > 0) {
      if (eventQueue.length > 0) {
        yield eventQueue.shift()!;
        continue;
      }
      await new Promise<void>((resolveWait) => {
        wake = resolveWait;
      });
    }
    await runPromise;
    const finalRunError = runError as Error | null;
    if (finalRunError) {
      discardTree(sdkWorkspace);
      yield { type: 'error', error: `Codebuff SDK run failed: ${finalRunError.message}` };
      return;
    }
    if (runOutputError) {
      discardTree(sdkWorkspace);
      yield { type: 'error', error: `Codebuff run failed: ${runOutputError}` };
      return;
    }
    discardTree(sdkWorkspace);
    if (!sawComplete) yield { type: 'complete', finishReason: 'end_turn' };
  }
}
