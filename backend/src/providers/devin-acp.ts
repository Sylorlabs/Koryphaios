// Devin ACP turn driver.
//
// Current Devin CLI builds speak standard Agent Client Protocol v1 over stdio
// (`devin acp`): initialize, session/new, session/prompt, session/cancel and
// session/close. This module composes the shared ACP transport and turn pump
// with Devin's orchestration-specific prompt rules. It deliberately replaces
// the earlier speculative session/start + tool/approve protocol, which does not
// exist in the shipped CLI.

import type { spawn } from 'node:child_process';
import { providerLog } from '../logger';
import { KORY_CUSTOM_MCP_NOTE } from './cli-bridges';
import { DEVIN_HARNESS_NOTE } from './devin-bridge';
import { safeProviderDiagnostic, safeProviderFailureMessage } from './provider-diagnostics';
import type { ProviderContentBlock, ProviderEvent, ProviderMessage } from './types';
import { AcpClient } from './acp/client';
import {
  acpSystemPromptModeSupported,
  type AcpInitializeResult,
  type AcpPromptBlock,
  type AcpStdioMcpServer,
  type AcpSystemPrompt,
} from './acp/protocol';
import { streamAcpTurn } from './acp/turn';
import { devinModelOptions, type DevinModelOptions } from './devin-model-options';

export interface DevinAcpTurnOptions {
  /** Executable to spawn — either devin itself or the OS sandbox wrapper. */
  command: string;
  /** ACP argv, normally ['acp', '--process-model', 'in-process', ...]. */
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** User/assistant/tool transcript body only. Instructions are added here.
   *  Used when no capability-aware buildPrompt callback is supplied. */
  promptBody?: string;
  /** Capability-aware prompt construction. Receives the exact initialize
   * result so images are native only when the connected agent advertised them. */
  buildPrompt?: (initialize: AcpInitializeResult) => AcpPromptBlock[];
  systemPrompt?: string;
  mcpServers: AcpStdioMcpServer[];
  /** Exact account-offered UID. Devin may silently ignore a startup override. */
  requestedModel?: string;
  /** The actual selector for this login, including pre-prompt refusals. */
  onModelOptions?: (models: DevinModelOptions['models']) => void;
  korySessionId?: string;
  signal?: AbortSignal;
  /** Process seam for transcript-driven tests. */
  spawnChild?: typeof spawn;
  /** Lifecycle seam invoked immediately after the ACP process is spawned. */
  onChildSpawn?: (child: import('node:child_process').ChildProcess) => void;
  /** Runs after a prompted turn's ACP process has been disconnected. Grants
   *  are deliberately not revoked on pre-prompt fallback because print mode
   *  still needs them. */
  onTurnComplete?: () => void;
  idleTimeoutMs?: number;
  /** Test/lifecycle seam: grace after session/cancel before process close. */
  cancelDisconnectMs?: number;
}

/** `fallback` means failure happened before session/prompt was sent, so the
 *  caller may safely use the legacy print-mode transport without duplicating
 *  agent work. `terminal` means the ACP attempt owns the turn outcome, including
 *  any error event it emitted. */
export type DevinAcpTurnOutcome = 'terminal' | 'fallback';

const MAX_NATIVE_IMAGE_BYTES = 10 * 1024 * 1024;

type DevinContentRenderer = (content: string | ProviderContentBlock[]) => string;

function nativeImageBlock(block: ProviderContentBlock): { mimeType: string; data: string } | null {
  if (block.type !== 'image' || !block.imageData) return null;
  try {
    const bytes = Buffer.from(block.imageData, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_NATIVE_IMAGE_BYTES) return null;
    return {
      mimeType: block.imageMimeType ?? 'image/png',
      data: block.imageData,
    };
  } catch {
    return null;
  }
}

/** Serialize Kory replay history into ACP prompt blocks. Text order and role
 * labels deliberately match the print-mode transcript. When the live agent
 * advertises image input, valid image blocks travel as pixels instead of
 * forcing a file-materialization plus kory__view_image round trip. Invalid or
 * oversized images stay on the explicit renderer fallback path. */
export function buildDevinAcpPromptBlocks(opts: {
  messages: ProviderMessage[];
  renderContent: DevinContentRenderer;
  nativeImages: boolean;
}): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [];
  for (const message of opts.messages) {
    if (message.role === 'system') continue;
    const nativeImages =
      opts.nativeImages && Array.isArray(message.content)
        ? message.content
            .map((block) => nativeImageBlock(block))
            .filter((block): block is { mimeType: string; data: string } => block !== null)
        : [];
    const contentForText =
      opts.nativeImages && Array.isArray(message.content)
        ? message.content.filter((block) => nativeImageBlock(block) === null)
        : message.content;
    let text = opts.renderContent(contentForText);
    if (message.role === 'tool') text = text.slice(0, 8_000);
    const label =
      message.role === 'user'
        ? 'User:'
        : message.role === 'assistant'
          ? 'Assistant:'
          : 'Tool result:';
    if (text.trim()) {
      blocks.push({ type: 'text', text: `${label} ${text}\n\n` });
    } else if (nativeImages.length > 0) {
      blocks.push({ type: 'text', text: `${label}\n` });
    }
    for (const image of nativeImages) {
      blocks.push({ type: 'image', mimeType: image.mimeType, data: image.data });
    }
  }
  return blocks;
}

export function buildDevinAcpInstructions(systemPrompt: string | undefined): string {
  return [systemPrompt?.trim() ?? '', DEVIN_HARNESS_NOTE, KORY_CUSTOM_MCP_NOTE]
    .filter((part) => part.trim().length > 0)
    .join('\n\n');
}

/** Run one Devin turn over direct ACP streaming. */
export async function* runDevinAcpTurn(
  opts: DevinAcpTurnOptions,
): AsyncGenerator<ProviderEvent, DevinAcpTurnOutcome, void> {
  const client = new AcpClient({
    command: opts.command,
    args: opts.args,
    cwd: opts.cwd,
    env: opts.env,
    spawnChild: opts.spawnChild,
    onChildSpawn: opts.onChildSpawn,
    providerName: 'devin',
    label: 'Devin',
    permissionProfile: 'bridge-only',
    clientInfo: { name: 'koryphaios', version: '1.0.0' },
  });

  if (opts.signal?.aborted) return 'terminal';

  let acpSessionId: string;
  let promptBlocks: AcpPromptBlock[];
  const abortPreflight = () => void client.disconnect();
  opts.signal?.addEventListener('abort', abortPreflight, { once: true });
  try {
    const init = await client.connect();
    if (init.protocolVersion !== 1) {
      throw new Error(`Devin speaks ACP protocol ${init.protocolVersion}; Kory supports 1`);
    }

    const instructions = buildDevinAcpInstructions(opts.systemPrompt);
    const systemPrompt: AcpSystemPrompt | undefined =
      instructions && acpSystemPromptModeSupported(init, 'append')
        ? { mode: 'append', content: [{ type: 'text', text: instructions }] }
        : undefined;
    const session = await client.newSession({
      cwd: opts.cwd,
      mcpServers: opts.mcpServers,
      ...(systemPrompt ? { systemPrompt } : {}),
    });
    acpSessionId = session.sessionId;
    if (opts.requestedModel) {
      const requested = opts.requestedModel;
      const offered = devinModelOptions(session.configOptions);
      if (!offered?.models.some((model) => model.id === requested)) {
        opts.onModelOptions?.(offered?.models ?? []);
        await client.disconnect().catch(() => undefined);
        opts.onTurnComplete?.();
        yield {
          type: 'error',
          error:
            'Devin no longer offers the selected model for this session. Refresh models and select an offered option.',
        };
        return 'terminal';
      }
      const confirmed =
        offered.currentModel === requested
          ? offered
          : devinModelOptions(
              await client.setConfigOption(acpSessionId, offered.optionId, requested),
            );
      if (confirmed?.currentModel !== requested) {
        // A selector can list a choice that the current account cannot activate.
        // A later explicit refresh or new session may demonstrate access again.
        opts.onModelOptions?.(
          (confirmed ?? offered).models.filter((model) => model.id !== requested),
        );
        await client.disconnect().catch(() => undefined);
        opts.onTurnComplete?.();
        yield {
          type: 'error',
          error: 'Devin did not confirm the selected model. Refresh models and retry.',
        };
        return 'terminal';
      }
      opts.onModelOptions?.(confirmed.models);
    }
    // Devin 3000.17 does not advertise sessionCapabilities.systemPrompt, so in
    // practice instructions ride at the head of the first prompt here. The
    // capability branch is still important: newer CLI builds can give them
    // system-level precedence without repeating them in user content.
    const bodyBlocks = opts.buildPrompt
      ? opts.buildPrompt(init)
      : [{ type: 'text' as const, text: opts.promptBody ?? '' }];
    promptBlocks = systemPrompt
      ? bodyBlocks
      : instructions
        ? [{ type: 'text', text: `${instructions}\n\n` }, ...bodyBlocks]
        : bodyBlocks;
  } catch (err) {
    const diagnostic = safeProviderDiagnostic(
      'devin',
      'configuration',
      err instanceof Error ? err.message : String(err),
    );
    providerLog.warn(diagnostic, 'Devin ACP session negotiation failed');
    await client.disconnect().catch(() => undefined);
    if (opts.signal?.aborted || opts.requestedModel) {
      opts.onTurnComplete?.();
      if (!opts.signal?.aborted) {
        yield {
          type: 'error',
          error:
            'Koryphaios could not verify the selected model through Devin’s in-process session. Refresh models and retry.',
        };
      }
      return 'terminal';
    }
    return 'fallback';
  } finally {
    opts.signal?.removeEventListener('abort', abortPreflight);
  }

  try {
    if (!promptBlocks.some((block) => block.type !== 'text' || block.text.trim())) {
      yield { type: 'error', error: 'Devin: empty prompt' };
      return 'terminal';
    }
    yield* streamAcpTurn({
      client,
      sessionId: acpSessionId,
      promptBlocks,
      korySessionId: opts.korySessionId,
      signal: opts.signal,
      providerName: 'devin',
      label: 'Devin',
      idleTimeoutMs: opts.idleTimeoutMs,
      cancelDisconnectMs: opts.cancelDisconnectMs,
    });
  } catch (err) {
    // A user abort tears the transport down after a short cancellation grace;
    // that expected close is not a provider failure.
    if (opts.signal?.aborted) return 'terminal';
    // Once session/prompt has been sent, print mode is no longer a safe retry:
    // the agent may already have performed work. Report the ACP failure as the
    // turn outcome instead of duplicating that work.
    const diagnostic = safeProviderDiagnostic(
      'devin',
      'stream',
      err instanceof Error ? err.message : String(err),
    );
    yield { type: 'error', error: safeProviderFailureMessage('devin', diagnostic) };
  } finally {
    await client.disconnect().catch(() => undefined);
    opts.onTurnComplete?.();
  }
  return 'terminal';
}
