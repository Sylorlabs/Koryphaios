import { hostname } from 'node:os';
import type { Tool, ToolContext, ToolCallInput, ToolCallOutput } from './registry';
import { decideToolPermission } from './permission-policy';
import { deviceService } from '../devices/service';
import { materializeDelegatedWork, type DelegatedWorkBundle } from '../devices/delegated-work';
import { buildSessionHandoff, HANDOFF_LIMITS } from '../devices/session-handoff';
import { getContext } from '../context';
import {
  buildDelegationAnnouncement,
  buildSessionTransferAnnouncement,
  normalizeComputeDelegation,
} from '@koryphaios/shared/src/compute-delegation';

function manager(ctx: ToolContext) {
  if (
    ctx.callerRole !== 'manager' &&
    !(ctx.callerRole === undefined && ctx.agentId === 'kory-manager')
  )
    throw new Error('Only the session manager can route work to another device');
  if (!ctx.sessionId) throw new Error('Device access requires a session');
}

function failure(call: ToolCallInput, started: number, error: unknown): ToolCallOutput {
  return {
    callId: call.id,
    name: call.name,
    isError: true,
    durationMs: Date.now() - started,
    output: error instanceof Error ? error.message : 'Remote device request failed',
  };
}

export class ListLinkedDevicesTool implements Tool {
  readonly name = 'list_linked_devices';
  readonly role = 'manager' as const;
  readonly description =
    'List linked desktops that the user has explicitly enabled for agent routing. Device names and OS are shown; never guess local paths for another computer.';
  readonly inputSchema = { type: 'object', properties: {}, additionalProperties: false };
  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    try {
      manager(ctx);
      await deviceService.initialize();
      return {
        callId: call.id,
        name: call.name,
        isError: false,
        durationMs: 0,
        output: JSON.stringify(
          deviceService
            .status()
            .peers.filter((p) => p.agentRouting && p.kind === 'desktop')
            .map((p) => ({ id: p.id, name: p.name, os: p.os, online: p.online })),
        ),
      };
    } catch (error) {
      return failure(call, Date.now(), error);
    }
  }
}

export class ControlLinkedDeviceTool implements Tool {
  readonly name = 'control_linked_device';
  readonly role = 'manager' as const;
  readonly description =
    "Use a user-authorized linked desktop. Discover workspaces and chats using opaque IDs, create a chat there, submit a task, inspect progress, or cancel work. `delegate` starts work on the target with an explicit placement: `stay` keeps it there, `return` brings the changes back to this machine for review. The target chat's manager owns that work and spawns its workers there, so the turn survives this machine disconnecting; do not mirror it with local workers. Returned work is never committed or pushed. `collect_work` exports the target checkout changes and writes them under this workspace's .koryphaios/incoming for review. Never send local filesystem paths. Both desktops must grant agent access. Remote tools retain the target desktop's permissions; this tool cannot approve prompts, pair devices, run raw shell commands, or change grants.";
  readonly inputSchema = {
    type: 'object',
    properties: {
      deviceId: { type: 'string' },
      operation: {
        type: 'string',
        enum: [
          'workspaces',
          'folders',
          'sessions',
          'snapshot',
          'create_chat',
          'prompt',
          'cancel',
          'delegate',
          'collect_work',
        ],
      },
      input: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          policy: { type: 'string', enum: ['stay', 'return'] },
          commit: { type: 'string', enum: ['none', 'local'] },
          summary: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    required: ['deviceId', 'operation'],
    additionalProperties: false,
  };
  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = Date.now();
    try {
      manager(ctx);
      const operations = this.inputSchema.properties.operation.enum as readonly string[];
      const operation = String(call.input.operation);
      if (!operations.includes(operation)) throw new Error('Unsupported device operation');
      // A remote mutation is still a mutation: the host permission preset
      // governs it exactly like a local write in every interaction mode. The
      // pipeline owns approval; this deny check is defense in depth before
      // anything reaches the linked desktop.
      const host = decideToolPermission(ctx.permissionPolicy, 'control_linked_device');
      if (host.action === 'deny') throw new Error(host.reason);
      await deviceService.initialize();
      const input = (call.input.input ?? {}) as Record<string, unknown>;
      const deviceId = String(call.input.deviceId);

      if (operation === 'delegate') {
        const content = typeof input.content === 'string' ? input.content.trim() : '';
        if (!content) throw new Error('delegate requires the task in input.content');
        if (typeof input.workspaceId !== 'string' || !input.workspaceId)
          throw new Error('delegate requires a target workspaceId from the workspaces operation');
        const delegation = normalizeComputeDelegation({
          placement: input.policy === 'return' ? 'return' : 'stay',
          commit: input.commit === 'local' ? 'local' : 'none',
          sourceSessionId: ctx.sessionId,
        });
        const chat = await deviceService.rpc<{
          id: string;
          deviceName?: string;
          workspaceName?: string;
        }>(
          deviceId,
          'create_chat',
          {
            workspaceId: input.workspaceId,
            title: typeof input.title === 'string' ? input.title : 'Delegated work',
            delegation,
          },
          'agent',
          ctx.signal,
        );
        try {
          const run = await deviceService.rpc<{ accepted?: boolean; runId?: string }>(
            deviceId,
            'prompt',
            { sessionId: chat.id, content, delegation },
            'agent',
            ctx.signal,
          );
          return {
            callId: call.id,
            name: call.name,
            isError: false,
            durationMs: Date.now() - started,
            output: JSON.stringify({
              sessionId: chat.id,
              deviceId,
              deviceName: chat.deviceName,
              workspaceName: chat.workspaceName,
              accepted: run.accepted !== false,
              runId: run.runId,
              delegation,
              announcement: buildDelegationAnnouncement({
                deviceName: String(chat.deviceName ?? 'the linked computer'),
                workspaceName: String(chat.workspaceName ?? 'workspace'),
                placement: delegation.placement,
              }),
            }),
          };
        } catch (error) {
          throw new Error(
            `Remote chat ${chat.id} was created but the task was not accepted: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      if (operation === 'collect_work') {
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
        if (!sessionId) throw new Error('collect_work requires the target chat sessionId');
        const bundle = await deviceService.rpc<DelegatedWorkBundle>(
          deviceId,
          'export_work',
          {
            sessionId,
            ...(typeof input.summary === 'string' ? { summary: input.summary } : {}),
          },
          'agent',
          ctx.signal,
        );
        if (bundle?.placement !== 'return')
          throw new Error(
            'This chat is set to keep its work on the target. Only a chat delegated with policy "return" may be collected.',
          );
        const origin = await getContext().sessions.getActive(ctx.sessionId!);
        if (!origin?.workingDirectory)
          throw new Error('The origin chat has no workspace to receive the returned work');
        const materialized = materializeDelegatedWork(origin.workingDirectory, bundle);
        return {
          callId: call.id,
          name: call.name,
          isError: false,
          durationMs: Date.now() - started,
          output: JSON.stringify({
            ...materialized,
            files: bundle.files.length,
            placement: bundle.placement,
            commit: bundle.commit,
            targetSessionId: sessionId,
            note: 'Nothing was applied, committed, or pushed. Review changes.patch and files/ before applying.',
          }),
        };
      }

      const result = await deviceService.rpc(deviceId, operation, input, 'agent', ctx.signal);
      return {
        callId: call.id,
        name: call.name,
        isError: false,
        durationMs: Date.now() - started,
        output: JSON.stringify(result),
      };
    } catch (error) {
      return failure(call, started, error);
    }
  }
}

/** The slice of the device service a session move needs. Injected so a test can
 *  drive the tool without a relay. */
export interface TransferDeviceClient {
  initialize(): Promise<void>;
  rpc<T = unknown>(
    deviceId: string,
    operation: string,
    input?: Record<string, unknown>,
    actor?: 'user' | 'agent',
    signal?: AbortSignal,
  ): Promise<T>;
}

export class TransferSessionTool implements Tool {
  readonly name = 'transfer_session';
  readonly role = 'manager' as const;
  readonly description =
    "Move this chat's session onto another linked computer so the work continues there and survives this machine quitting or sleeping, or bring a chat that is running there back here. The receiving chat is seeded with this conversation's transcript, so nothing is retyped. Files do not move with it: re-inspect the workspace on the receiving side, and use collect_work to bring a return-policy chat's files back for review. Requires user approval under Accept-edits, Ask, Custom and sub-agent-user; Guarded and YOLO move without asking (see the session-transfer setting). After a successful move, stop working in this chat: it no longer owns the work. Never approve anything on the other computer.";
  readonly inputSchema = {
    type: 'object',
    properties: {
      direction: {
        type: 'string',
        enum: ['to_device', 'to_this_machine'],
        description:
          'to_device moves this chat onto the linked computer. to_this_machine brings a chat running there back here.',
      },
      deviceId: { type: 'string', description: 'Linked computer id from list_linked_devices.' },
      workspaceId: {
        type: 'string',
        description:
          "Target workspace from that computer's workspaces operation. Omit to use its first shared workspace.",
      },
      sessionId: {
        type: 'string',
        description: 'For to_this_machine: the id of the chat running on that computer.',
      },
      instruction: {
        type: 'string',
        description: 'What the receiving agent should do next, in one or two sentences.',
      },
      title: { type: 'string', description: 'Title for the receiving chat (optional).' },
    },
    required: ['direction', 'deviceId'],
    additionalProperties: false,
  };

  constructor(private readonly devices: TransferDeviceClient = deviceService) {}

  private async firstWorkspace(deviceId: string, signal?: AbortSignal): Promise<string> {
    const workspaces = await this.devices.rpc<Array<{ id?: unknown }>>(
      deviceId,
      'workspaces',
      {},
      'agent',
      signal,
    );
    const id = Array.isArray(workspaces)
      ? workspaces.find((workspace) => typeof workspace?.id === 'string' && workspace.id)?.id
      : undefined;
    if (typeof id !== 'string' || !id)
      throw new Error(
        'That computer shares no workspace with this machine. Ask the user to open a project folder there first.',
      );
    return id;
  }

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = Date.now();
    try {
      manager(ctx);
      // A move changes which machine owns the work, so it carries its own
      // approval rule rather than borrowing the generic risky-action default.
      const permission = decideToolPermission(ctx.permissionPolicy, this.name);
      if (permission.action === 'deny') throw new Error(permission.reason);
      const direction =
        call.input.direction === 'to_this_machine' ? 'to_this_machine' : 'to_device';
      const deviceId = typeof call.input.deviceId === 'string' ? call.input.deviceId.trim() : '';
      if (!deviceId) throw new Error('deviceId is required; call list_linked_devices first');
      const instruction =
        typeof call.input.instruction === 'string' ? call.input.instruction.trim() : '';
      const origin = await getContext().sessions.getActive(ctx.sessionId!);
      if (!origin) throw new Error('This chat no longer exists');
      await this.devices.initialize();

      if (direction === 'to_this_machine') {
        const remoteSessionId =
          typeof call.input.sessionId === 'string' ? call.input.sessionId.trim() : '';
        if (!remoteSessionId)
          throw new Error(
            'to_this_machine requires sessionId: the chat that is running on that computer',
          );
        const snapshot = await this.devices.rpc<{
          chat?: { title?: unknown; deviceName?: unknown };
          messages?: Array<{ role?: unknown; content?: unknown }>;
        }>(
          deviceId,
          'snapshot',
          { sessionId: remoteSessionId },
          'agent',
          ctx.signal,
        );
        const remote = (snapshot?.chat ?? {}) as { title?: unknown; deviceName?: unknown };
        const deviceName =
          typeof remote.deviceName === 'string' && remote.deviceName ? remote.deviceName : deviceId;
        const remoteTitle =
          typeof remote.title === 'string' && remote.title ? remote.title : 'Moved chat';
        const messages = Array.isArray(snapshot?.messages)
          ? (snapshot.messages as Array<{ role?: unknown; content?: unknown }>).map((message) => ({
              role: String(message.role ?? 'assistant'),
              content: String(message.content ?? ''),
            }))
          : [];
        if (!origin.workingDirectory)
          throw new Error('This chat has no workspace to receive the moved session');
        const created = await getContext().sessions.create(
          'local-user',
          `${remoteTitle} (from ${deviceName})`.slice(0, 80),
          undefined,
          origin.workingDirectory,
        );
        const handoff = buildSessionHandoff({
          title: remoteTitle,
          fromDeviceName: deviceName,
          messages,
          instruction,
        });
        const submission = await getContext().kory.startSessionTurn({
          sessionId: created.id,
          source: 'user',
          sourceCommandId: `session-transfer-${String(call.id).replace(/[^A-Za-z0-9_-]/g, '_')}`,
          userMessage: handoff,
        });
        const announcement = buildSessionTransferAnnouncement({
          direction: 'from',
          deviceName,
        });
        if (submission.accepted === false) {
          return {
            callId: call.id,
            name: call.name,
            isError: true,
            durationMs: Date.now() - started,
            output: `${announcement} Chat ${created.id} exists here with the transcript, but its first turn was refused (${
              submission.result.reason ?? submission.result.status
            }). Continue it when ready.`,
          };
        }
        return {
          callId: call.id,
          name: call.name,
          isError: false,
          durationMs: Date.now() - started,
          output: [
            announcement,
            `Chat ${created.id} continues the work here.`,
            `The chat on ${deviceName} keeps its own history; use collect_work to bring its files back for review.`,
          ].join(' '),
        };
      }

      const workspaceId =
        typeof call.input.workspaceId === 'string' && call.input.workspaceId.trim()
          ? call.input.workspaceId.trim()
          : await this.firstWorkspace(deviceId, ctx.signal);
      const recent = await getContext().messages.getRecent(
        ctx.sessionId!,
        HANDOFF_LIMITS.maxMessages,
      );
      const handoff = buildSessionHandoff({
        title: origin.title,
        fromDeviceName: hostname(),
        // getRecent is newest-first; a transcript reads oldest-first.
        messages: [...recent]
          .reverse()
          .map((message) => ({ role: String(message.role), content: message.content })),
        instruction,
      });
      const delegation = normalizeComputeDelegation({
        placement: 'stay',
        commit: 'none',
        sourceSessionId: ctx.sessionId,
      });
      const title = (
        typeof call.input.title === 'string' && call.input.title.trim()
          ? call.input.title.trim()
          : `${origin.title} (moved)`
      ).slice(0, 80);
      const chat = await this.devices.rpc<{
        id: string;
        deviceName?: unknown;
        workspaceName?: unknown;
      }>(
        deviceId,
        'create_chat',
        { workspaceId, title, delegation },
        'agent',
        ctx.signal,
      );
      let run: { accepted?: boolean } | undefined;
      try {
        run = await this.devices.rpc<{ accepted?: boolean } | undefined>(
          deviceId,
          'prompt',
          { sessionId: chat.id, content: handoff, delegation },
          'agent',
          ctx.signal,
        );
      } catch (error) {
        throw new Error(
          `Chat ${String(chat.id)} was created on ${String(chat.deviceName ?? deviceId)} but the handoff was not accepted: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (run?.accepted === false) {
        throw new Error(
          `Chat ${String(chat.id)} was created but the receiving agent refused the handoff. Inspect it there before retrying.`,
        );
      }
      return {
        callId: call.id,
        name: call.name,
        isError: false,
        durationMs: Date.now() - started,
        output: [
          buildSessionTransferAnnouncement({
            direction: 'to',
            deviceName: String(chat.deviceName ?? deviceId),
            ...(typeof chat.workspaceName === 'string' && chat.workspaceName
              ? { workspaceName: chat.workspaceName }
              : {}),
          }),
          `Chat ${String(chat.id)} continues there and keeps running if this machine quits or sleeps.`,
          'Stop working in this chat: it no longer owns the work. Follow it with control_linked_device snapshot, and collect_work if its files should come back here.',
        ].join(' '),
      };
    } catch (error) {
      return failure(call, started, error);
    }
  }
}
