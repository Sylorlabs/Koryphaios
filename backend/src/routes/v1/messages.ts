import { turnOptions } from './turn-options';
import { Elysia, t } from 'elysia';
import {
  legacyTurnParts,
  type StoredMessage,
  type ProviderName,
  type SubagentStub,
  type SubagentTranscript,
  type TranscriptPart,
} from '@koryphaios/shared';
import { agentSteeringStore } from '../../stores/agent-steering-store';
import { captureUserMemory } from '../../memory/user-memory';
import { getContext } from '../../context';
import { nanoid } from 'nanoid';
import { ID, MESSAGE } from '../../constants';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { serverLog } from '../../logger';
import { resolveImageModelSelection, runImageJob } from '../../services/image-jobs';
import { normalizeSpeedTier } from '../../providers/speed-tiers';
import { ConflictError } from '../../errors/types';
import { TurnOwnershipLostError } from '../../kory/services/TurnRuntime.types';
import type { KoryManager, SessionTurnAdmission } from '../../kory/manager';
import type { RegenerationBranchReservation } from '../../stores/message-store';

function isIntentionalCancellation(error: unknown, admission: SessionTurnAdmission): boolean {
  return admission.signal.aborted && error === admission.signal.reason;
}

function reportTurnFailure(
  error: unknown,
  admission: SessionTurnAdmission,
  sessionId: string,
  wsManager: ReturnType<typeof getContext>['wsManager'],
): void {
  // A superseded turn is a steer outcome, never a user-facing failure.
  if (isIntentionalCancellation(error, admission) || error instanceof TurnOwnershipLostError)
    return;
  wsManager.broadcastToSession(sessionId, {
    type: 'system.error',
    payload: { error: error instanceof Error ? error.message : String(error), sessionId },
    timestamp: Date.now(),
    sessionId,
  });
}

/** Image jobs cannot be handed to the chat queue. Reserve synchronously
 * after checking eligibility, without reclaiming a wait or cancelling a run. */
function reserveImageTurn(
  kory: KoryManager,
  sessionId: string,
  reason: 'image_turn' | 'image_regenerate_turn',
) {
  if (
    kory.isSessionRunning(sessionId) ||
    agentSteeringStore.hasPendingDispatch(sessionId, 'kory-manager')
  ) {
    throw new ConflictError(
      'Wait for this chat and its queued messages to finish before generating an image.',
    );
  }
  return kory.reserveSessionTurn(sessionId, reason, false);
}

async function processImageMessage(
  kory: KoryManager,
  admission: SessionTurnAdmission,
  sessionId: string,
  prompt: string,
  selection: { provider: string; model: string; accountId?: string },
  attachments?: Array<{ type: string; data: string; name: string; mimeType?: string }>,
  responseVariant?: { groupId: string; index: number },
  regenerationBranch?: RegenerationBranchReservation,
): Promise<void> {
  const { messages, wsManager } = getContext();
  await kory.dispatchAdmittedWork(
    admission,
    async ({ signal, phase }) => {
      // The host uses a local title for dedicated image routes.
      await kory
        .generateSessionTitle(sessionId, prompt, `${selection.provider}:${selection.model}`, signal)
        .catch((error) => {
          serverLog.debug(
            { sessionId, error: error instanceof Error ? error.message : String(error) },
            'Session naming failed',
          );
        });
      signal.throwIfAborted();
      await phase('streaming', 'image_generation');
      wsManager.broadcastToSession(sessionId, {
        type: 'agent.status',
        payload: { agentId: 'kory-manager', status: 'streaming' },
        timestamp: Date.now(),
        sessionId,
      });
      const source = attachments?.find((attachment) => attachment.type === 'image');
      const generatedMessageId = nanoid(ID.SESSION_ID_LENGTH);
      const result = await runImageJob(
        { prompt, ...selection },
        source ? { base64: source.data, mimeType: source.mimeType ?? 'image/png' } : undefined,
        {
          signal,
          history: 'none',
          sessionId,
          runId: admission.runId,
          usageId: generatedMessageId,
        },
      );
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Image turn cancelled', 'AbortError');
      }
      if (result.data.spendWarning) {
        wsManager.broadcastToSession(sessionId, {
          type: 'system.info',
          payload: { message: `Spend limit warning: ${result.data.spendWarning}` },
          timestamp: Date.now(),
          sessionId,
        });
      }
      const extension = result.data.mimeType.includes('jpeg')
        ? 'jpg'
        : (result.data.mimeType.split('/')[1] ?? 'png');
      let content = result.data.revisedPrompt
        ? `Generated image.\n\n${result.data.revisedPrompt}`
        : 'Generated image.';
      const review = await kory.runCriticGate(
        sessionId,
        [
          { role: 'user', content: prompt },
          { role: 'assistant', content },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Generated image to evaluate against the original request.' },
              {
                type: 'image',
                imageData: result.data.imageBase64,
                imageMimeType: result.data.mimeType,
              },
            ],
          },
        ],
        undefined,
        prompt,
        await kory.resolveSessionWorkingDirectoryPublic(sessionId),
        { provider: result.data.provider as ProviderName, model: result.data.model },
        undefined,
        { responseOnly: true, purpose: 'image' },
      );
      signal.throwIfAborted();
      if (review.criticUnavailable) {
        // The Critic could not run — deliver the image marked unverified
        // rather than failing the whole generation turn.
        content += `\n\nUNVERIFIED: Critic could not run:\n${review.feedback ?? ''}`;
      } else if (!review.passed) {
        throw new Error(`Critic did not approve the generated response: ${review.feedback}`);
      }
      const generatedMessage: StoredMessage = {
        id: generatedMessageId,
        sessionId,
        role: 'assistant',
        content,
        model: result.data.model,
        provider: result.data.provider,
        cost: result.data.estimatedCostUsd,
        variantGroupId: responseVariant?.groupId,
        variantIndex: responseVariant?.index,
        attachments: [
          {
            type: 'image',
            data: result.data.imageBase64,
            name: `generated-${nanoid(8)}.${extension}`,
            mimeType: result.data.mimeType,
          },
        ],
        createdAt: Date.now(),
      };
      if (regenerationBranch) {
        await messages.commitRegeneratedResponse(regenerationBranch, generatedMessage);
      } else {
        await messages.add(sessionId, generatedMessage);
      }
      wsManager.broadcastToSession(sessionId, {
        type: 'stream.delta',
        payload: { agentId: 'kory-manager', content, model: result.data.model },
        timestamp: Date.now(),
        sessionId,
      });
    },
    'image_turn_completed',
  );
  wsManager.broadcastToSession(sessionId, {
    type: 'agent.status',
    payload: { agentId: 'kory-manager', status: 'done' },
    timestamp: Date.now(),
    sessionId,
  });
}

/**
 * Assistant rows always leave the API with `parts`. Rows written before parts
 * existed are rendered as [reasoning?, text] so the client has one shape.
 */
/**
 * Backstop for a ledger-owned turn whose completion rejects. A user stop is a
 * cancellation, not a failure, so it is never published as a system error.
 */
function reportLedgerTurnFailure(
  error: unknown,
  sessionId: string,
  wsManager: ReturnType<typeof getContext>['wsManager'],
): void {
  if (error instanceof DOMException && error.name === 'AbortError') return;
  if (error instanceof TurnOwnershipLostError) return;
  wsManager.broadcastToSession(sessionId, {
    type: 'system.error',
    payload: { error: error instanceof Error ? error.message : String(error), sessionId },
    timestamp: Date.now(),
    sessionId,
  });
}

function subagentStubOf(
  subagent: SubagentTranscript,
  messageId: string,
  path: number[],
): SubagentStub {
  const stub: SubagentStub = {
    name: subagent.name,
    turnCount: Array.isArray(subagent.turns) ? subagent.turns.length : 0,
    ref: { messageId, path },
  };
  if (subagent.agentId !== undefined) stub.agentId = subagent.agentId;
  if (subagent.task !== undefined) stub.task = subagent.task;
  if (subagent.model !== undefined) stub.model = subagent.model;
  if (subagent.provider !== undefined) stub.provider = subagent.provider;
  return stub;
}

/**
 * Replace embedded sub-agent transcripts with fetch-on-demand stubs. `basePath`
 * is the index path of the transcript containing `parts`; a nested sub-agent at
 * `parts[i]` is addressed by appending `i`. Returns `parts` unchanged when
 * nothing was stripped.
 */
function stubSubagentParts(
  parts: readonly TranscriptPart[],
  messageId: string,
  basePath: readonly number[],
): TranscriptPart[] {
  let changed = false;
  const next = parts.map((part, index) => {
    if (part.kind !== 'tool' || part.subagent === undefined) return part;
    changed = true;
    const { subagent: _stripped, ...rest } = part;
    return {
      ...rest,
      subagentStub: subagentStubOf(part.subagent, messageId, [...basePath, index]),
    };
  });
  return changed ? next : [...parts];
}

/** Strip the transcripts one level inside `subagent`; the result still has its
 *  own turns and texts — only grandchildren become stubs with extended paths. */
function stubNestedSubagents(
  subagent: SubagentTranscript,
  messageId: string,
  basePath: readonly number[],
): SubagentTranscript {
  const turns = subagent.turns.map((turn, turnIndex) => {
    if (turn.role !== 'assistant') return turn;
    const parts = stubSubagentParts(turn.parts, messageId, [...basePath, turnIndex]);
    return parts === turn.parts ? turn : { ...turn, parts };
  });
  return { ...subagent, turns };
}

/** Resolve a stub `ref.path` against a stored message's parts. */
export function subagentAtPath(
  message: StoredMessage,
  path: readonly number[],
): SubagentTranscript | undefined {
  const first = message.parts?.[path[0]];
  let subagent = first?.kind === 'tool' ? first.subagent : undefined;
  for (let i = 1; i + 1 < path.length && subagent !== undefined; i += 2) {
    const turn = subagent.turns[path[i]];
    const part = turn?.role === 'assistant' ? turn.parts[path[i + 1]] : undefined;
    subagent = part?.kind === 'tool' ? part.subagent : undefined;
  }
  return subagent;
}

export function withDisplayParts(message: StoredMessage): StoredMessage {
  if (message.role !== 'assistant') return message;
  const parts =
    message.parts ?? legacyTurnParts(message.content, message.reasoningContent, message.createdAt);
  return {
    ...message,
    // Imported chats embed whole sub-agent conversations in tool parts; the
    // list payload only needs the collapsed-row header for each of them.
    parts: stubSubagentParts(parts, message.id, []),
  };
}

export const messageRoutes = new Elysia({ prefix: '/api/messages' })
  .get('/:sessionId', async ({ request, params: { sessionId }, query, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { messages } = getContext();
    const requestedLimit = Number(query?.limit);
    // The ceiling matches the frontend's MAX_RESUME_PAGE_SIZE: a parked
    // reader's first read must reach from their saved anchor to the newest
    // message in one request, or the position cannot be restored.
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(20, Math.min(1000, Math.floor(requestedLimit)))
      : 120;
    const beforeMessageId =
      typeof query?.before === 'string' && query.before ? query.before : undefined;
    const projection = await messages.getDisplayProjection(sessionId, limit, { beforeMessageId });
    return {
      ok: true,
      data: { ...projection, messages: projection.messages.map(withDisplayParts) },
    };
  })
  // A stripped sub-agent transcript, fetched when its row is first expanded.
  // `path` is the comma-separated index path from the owning message's parts
  // (see SubagentStub.ref), e.g. ?path=2 or ?path=2,0,1 for a nested sub-agent.
  .get(
    '/:sessionId/subagent/:messageId',
    async ({ request, params: { sessionId, messageId }, query, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { messages } = getContext();
      const rawPath = typeof query?.path === 'string' ? query.path : '';
      const segments = rawPath.split(',');
      // Odd length only: the path alternates part / turn / part … and must end
      // on a part index. Segments must be plain digits (Number('') would sneak
      // a 0 in through an empty segment). Depth and width are capped so a
      // crafted path cannot turn into an arbitrary traversal.
      if (
        segments.length % 2 === 0 ||
        segments.length > 31 ||
        segments.some((segment) => !/^\d{1,6}$/.test(segment))
      ) {
        set.status = 400;
        return { ok: false, error: 'Invalid sub-agent path' };
      }
      const path = segments.map(Number);
      const message = await messages.getById(sessionId, messageId);
      const subagent = message ? subagentAtPath(message, path) : undefined;
      if (!subagent) {
        set.status = 404;
        return { ok: false, error: 'Sub-agent transcript not found' };
      }
      // Grandchildren ride as stubs again — each level loads on demand.
      return {
        ok: true,
        data: { subagent: stubNestedSubagents(subagent, messageId, path) },
      };
    },
  )
  .post(
    '/',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { kory, sessions, messages, wsManager } = getContext();

      // Ensure session exists
      const session = await sessions.get(body.sessionId);
      if (!session) {
        set.status = 404;
        return { ok: false, error: 'Session not found' };
      }
      if (session.archivedAt !== undefined) {
        set.status = 409;
        return { ok: false, error: 'Recover this archived chat before sending a message.' };
      }

      // Every user turn that is not an image turn starts through the session-turn
      // command ledger: the command row is the durable intent record, the input
      // write is idempotent, and receipts replay. A send without a client id gets
      // a server-minted id, so it is a new command on the same path.
      // Image turns keep their admitted path below because image generation is
      // not a provider chat loop and has no ledger-backed dispatch yet.
      const imageSelection = resolveImageModelSelection(body.model, body.accountId);
      if (!imageSelection) {
        const sourceCommandId = body.clientMessageId ?? `srv_${nanoid()}`;
        const agentId = 'kory-manager';
        const receipt = body.action
          ? { sessionId: body.sessionId, agentId, clientMessageId: sourceCommandId }
          : {};
        if (body.steerNow && body.action && body.action !== 'interrupt')
          throw new ConflictError('Conflicting send actions.');
        const interrupt = body.steerNow === true || body.action === 'interrupt';
        const submission = await kory.startSessionTurn({
          sessionId: body.sessionId,
          source: 'user',
          sourceCommandId,
          userAuthored: true,
          userMessage: body.content,
          preferredModel: body.model,
          ...(body.accountId ? { accountId: body.accountId } : {}),
          reasoningLevel: body.reasoningLevel,
          contextWindow: body.contextWindow,
          attachments: body.attachments,
          interactionMode: body.interactionMode ?? session.interactionMode ?? 'act',
          fastMode: body.fastMode,
          speedTier: normalizeSpeedTier(body.model?.split(':')[0], body.speedTier, body.fastMode),
          modelParameters: body.modelParameters,
          fusion: body.fusion,
          imageInputMode: body.imageInputMode ?? 'reject',
          action: body.action,
          expectedRunId: body.expectedRunId,
          ...(interrupt ? { steerNow: true } : {}),
        });
        if (submission.accepted === 'queued') {
          if (interrupt && !submission.replayed) {
            await kory.sendAgentSteeringNow(body.sessionId, agentId, submission.steeringCommandId, {
              allowDispatching: true,
              expectedRunId: body.expectedRunId,
              requireObservedRun: body.action === 'interrupt',
            });
          }
          const row = await agentSteeringStore.getById(submission.steeringCommandId);
          if (row?.status === 'failed' || row?.status === 'cancelled')
            throw new ConflictError(row.error || 'The message could not be started.');
          const status =
            row?.delivery === 'delivered'
              ? 'steered'
              : row?.status === 'uncertain'
                ? 'uncertain'
                : row?.status === 'running' || row?.status === 'completed'
                  ? 'processing'
                  : 'queued';
          return {
            ok: true,
            data: {
              ...receipt,
              ...(await captureUserMemory(
                kory,
                body.sessionId,
                sourceCommandId,
                body.content,
                true,
              )),
              status,
              delivery: row?.delivery,
              steeringCommandId: submission.steeringCommandId,
              revision: agentSteeringStore.state(body.sessionId, agentId).revision,
              messageId: submission.userMessageId,
            },
          };
        }
        if (!submission.accepted) {
          const { result } = submission;
          // A replayed command reports its own run and user message. A command
          // still in flight may not have persisted its message yet, so it is
          // replayed without the check. Otherwise the message must exist: a
          // command that failed before persisting its input is not accepted.
          if (submission.replay !== undefined) {
            if (
              submission.replay === 'in_flight' ||
              (await messages.getById(body.sessionId, submission.userMessageId))
            ) {
              return {
                ok: true,
                data: {
                  ...receipt,
                  ...(await captureUserMemory(
                    kory,
                    body.sessionId,
                    sourceCommandId,
                    body.content,
                    true,
                  )),
                  status: 'processing',
                  runId: result.runId,
                  messageId: submission.userMessageId,
                },
              };
            }
            throw new ConflictError(
              'This message id belongs to an attempt that failed before its message was recorded. Retry with a new message id.',
            );
          }
          if (result.reason === 'session_busy') {
            throw new ConflictError(
              'This session already has active work. Wait for it to finish before starting another turn.',
            );
          }
          throw new ConflictError(
            'This message id is already bound to a command that did not complete. Retry with a new message id.',
          );
        }
        // Not awaited: the HTTP response reports admission, and the turn's
        // outcome reaches the client through the run and transcript events.
        submission.completion.catch((error: unknown) => {
          reportLedgerTurnFailure(error, body.sessionId, wsManager);
        });
        return {
          ok: true,
          data: {
            ...receipt,
            ...(await captureUserMemory(
              kory,
              body.sessionId,
              sourceCommandId,
              body.content,
              false,
            )),
            status: 'processing',
            runId: submission.runId,
            messageId: submission.userMessageId,
          },
        };
      }

      // Image turn (documented exception in docs/architecture/transcript-integrity.md).
      if (body.steerNow || (body.action && body.action !== 'send')) {
        throw new ConflictError(
          'Image generation does not support Queue, Steer or Interrupt. Use Send when this chat is idle.',
        );
      }
      const userMsg = {
        id: nanoid(ID.SESSION_ID_LENGTH),
        sessionId: body.sessionId,
        role: 'user' as const,
        content: body.content,
        attachments: body.attachments,
        createdAt: Date.now(),
      };
      const admission = await reserveImageTurn(kory, body.sessionId, 'image_turn');
      if (!admission) {
        throw new ConflictError(
          'This session already has active work. Wait for it to finish before starting another turn.',
        );
      }

      try {
        await messages.add(body.sessionId, userMsg);
      } catch (error) {
        await kory.rejectSessionTurn(admission, 'user_message_persistence_failed');
        throw error;
      }

      processImageMessage(
        kory,
        admission,
        body.sessionId,
        body.content,
        imageSelection,
        body.attachments,
      ).catch((error: unknown) => {
        reportTurnFailure(error, admission, body.sessionId, wsManager);
      });
      return {
        ok: true,
        data: {
          status: 'processing',
          runId: admission.runId,
          messageId: userMsg.id,
          ...(body.clientMessageId
            ? {
                sessionId: body.sessionId,
                agentId: 'kory-manager',
                clientMessageId: body.clientMessageId,
              }
            : {}),
        },
      };
    },
    {
      body: t.Object({
        sessionId: t.String(),
        content: t.String(),
        clientMessageId: t.Optional(
          t.String({ minLength: 8, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' }),
        ),
        ...turnOptions,
        interactionMode: t.Optional(t.Union([t.Literal('act'), t.Literal('plan')])),
        steerNow: t.Optional(t.Boolean()),
        action: t.Optional(
          t.Union([
            t.Literal('send'),
            t.Literal('steer'),
            t.Literal('queue'),
            t.Literal('interrupt'),
          ]),
        ),
        expectedRunId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
      }),
    },
  )
  .delete('/:sessionId/:messageId', async ({ request, params: { sessionId, messageId }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { kory, messages, sessions } = getContext();
    const session = await sessions.get(sessionId);
    if (!session) {
      set.status = 404;
      return { ok: false, error: 'Session not found' };
    }
    if (session.archivedAt !== undefined) {
      set.status = 409;
      return { ok: false, error: 'Recover this archived chat before deleting messages.' };
    }
    const mutationLease = kory.tryAcquireSessionMutationBarrier(sessionId);
    if (!mutationLease) {
      throw new ConflictError('Wait for active session work before deleting messages.');
    }
    try {
      const deleted = await messages.deleteMessage(sessionId, messageId);
      if (!deleted) {
        set.status = 404;
        return { ok: false, error: 'Message not found' };
      }
      return { ok: true };
    } finally {
      mutationLease.release();
    }
  })
  .post(
    '/variant',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { kory, messages, sessions } = getContext();
      const session = await sessions.get(body.sessionId);
      if (!session) {
        set.status = 404;
        return { ok: false, error: 'Session not found' };
      }
      if (session.archivedAt !== undefined) {
        set.status = 409;
        return {
          ok: false,
          error: 'Recover this archived chat before selecting a response variant.',
        };
      }
      const mutationLease = kory.tryAcquireSessionMutationBarrier(body.sessionId);
      if (!mutationLease) {
        throw new ConflictError(
          'Wait for active session work before selecting a response variant.',
        );
      }
      try {
        const activated = await messages.activateResponseVariant(body);
        if (!activated) {
          set.status = 404;
          return { ok: false, error: 'Response variant not found' };
        }
        return { ok: true, data: activated };
      } finally {
        mutationLease.release();
      }
    },
    {
      body: t.Object({
        sessionId: t.String(),
        messageId: t.String(),
        expectedActiveMessageId: t.String(),
        expectedProviderConversationRevision: t.Integer({ minimum: 0 }),
      }),
    },
  )
  .post(
    '/auto-reply',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { kory, messages, sessions, wsManager } = getContext();
      const session = await sessions.get(body.sessionId);
      if (!session) {
        set.status = 404;
        return { ok: false, error: 'Session not found' };
      }
      if (session.archivedAt !== undefined) {
        set.status = 409;
        return { ok: false, error: 'Recover this archived chat before replying.' };
      }
      // No run is started: this records the agent's own pre-written answer.
      // The mutation barrier keeps it from interleaving with a live turn.
      const mutationLease = kory.tryAcquireSessionMutationBarrier(body.sessionId);
      if (!mutationLease) {
        throw new ConflictError('Wait for active session work before replying.');
      }
      try {
        const messageId = nanoid(ID.SESSION_ID_LENGTH);
        const createdAt = Date.now();
        const parts: TranscriptPart[] = [
          { kind: 'text', text: body.content, startedAt: createdAt },
        ];
        await messages.add(body.sessionId, {
          id: messageId,
          sessionId: body.sessionId,
          role: 'assistant',
          content: body.content,
          parts,
          model: body.model,
          createdAt,
        });
        // Same shape a finished turn emits, so the row appears live and the
        // pending next-step card retires exactly as it does after an answer.
        wsManager.broadcastToSession(body.sessionId, {
          type: 'stream.delta',
          payload: {
            agentId: 'manager',
            content: body.content,
            model: body.model,
            messageId,
            sessionId: body.sessionId,
          },
          timestamp: createdAt,
          sessionId: body.sessionId,
        });
        wsManager.broadcastToSession(body.sessionId, {
          type: 'stream.complete',
          payload: {
            agentId: 'manager',
            model: body.model,
            tokensIn: 0,
            tokensOut: 0,
            messageId,
            sessionId: body.sessionId,
          },
          timestamp: createdAt,
          sessionId: body.sessionId,
        });
        return { ok: true, data: { messageId } };
      } finally {
        mutationLease.release();
      }
    },
    {
      body: t.Object({
        sessionId: t.String(),
        content: t.String({ minLength: 1, maxLength: 4096 }),
        model: t.String({ minLength: 1, maxLength: 200 }),
      }),
    },
  )
  .post(
    '/regenerate',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { kory, sessions, messages, wsManager } = getContext();
      const session = await sessions.get(body.sessionId);
      if (!session) {
        set.status = 404;
        return { ok: false, error: 'Session not found' };
      }
      if (session.archivedAt !== undefined) {
        set.status = 409;
        return { ok: false, error: 'Recover this archived chat before regenerating a response.' };
      }
      const candidate = await messages.getRegenerationCandidate(body.sessionId, body.messageId);
      if (!candidate) {
        set.status = 404;
        return { ok: false, error: 'Assistant response is not available on this conversation' };
      }
      const { target, prompt } = candidate;
      const selectedModel =
        body.model ??
        (target.provider && target.model ? `${target.provider}:${target.model}` : undefined);
      const imageSelection = resolveImageModelSelection(selectedModel);
      const admission = imageSelection
        ? await reserveImageTurn(kory, body.sessionId, 'image_regenerate_turn')
        : await kory.reserveSessionTurnAfterSteer(body.sessionId, 'regenerate_turn');
      if (!admission) {
        throw new ConflictError(
          'This session already has active work. Wait for it to finish before regenerating.',
        );
      }
      let branch: RegenerationBranchReservation;
      try {
        branch = await messages.prepareRegenerationBranch({
          sessionId: body.sessionId,
          targetMessageId: target.id,
          promptMessageId: prompt.id,
          expectedActiveMessageId: candidate.boundary.messageId,
          expectedProviderConversationRevision: candidate.providerConversationRevision,
        });
      } catch (error) {
        await kory.rejectSessionTurn(admission, 'regeneration_branch_persistence_failed');
        throw error;
      }
      const { groupId, index: nextIndex } = branch;
      if (imageSelection) {
        processImageMessage(
          kory,
          admission,
          body.sessionId,
          prompt.content,
          imageSelection,
          prompt.attachments,
          { groupId, index: nextIndex },
          branch,
        ).catch((error: unknown) => {
          reportTurnFailure(error, admission, body.sessionId, wsManager);
        });
        return {
          ok: true,
          data: { status: 'processing', runId: admission.runId, groupId, index: nextIndex },
        };
      }

      kory
        .dispatchAdmittedTask(admission, {
          userMessage: prompt.content,
          preferredModel: selectedModel,
          reasoningLevel: body.reasoningLevel,
          attachments: prompt.attachments,
          responseVariant: { groupId, index: nextIndex },
          inputAlreadyPersisted: true,
          regenerationBranch: branch,
        })
        .catch((error: unknown) => {
          reportTurnFailure(error, admission, body.sessionId, wsManager);
        });
      return {
        ok: true,
        data: { status: 'processing', runId: admission.runId, groupId, index: nextIndex },
      };
    },
    {
      body: t.Object({
        sessionId: t.String(),
        messageId: t.String(),
        model: t.Optional(t.String()),
        reasoningLevel: t.Optional(t.String()),
      }),
    },
  );
