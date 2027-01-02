// Inter-agent messaging tools (AgentMail).
//
// Authority model enforced here and again server-side in the mail service:
// - `send_agent_message` (any agent): target a manager or named sub-agent in
//   any chat, subject to the sender chat's inter-agent messaging policy.
// - `request_manager_relay` (worker): ask the own manager to forward or adapt
//   a request. Intercepted in the manager loop.
// - `list_agent_messages` (any): pull the inbox.

import type { Tool, ToolContext, ToolCallInput, ToolCallOutput } from './registry';
import {
  acknowledgeProjectNotice,
  AgentMessageTargetError,
  AgentMessagingDisabledError,
  drainInbox,
  sendAgentMessage,
  sendProjectNotice,
} from '../kory/services/agent-mail-service';
import { basename } from 'node:path';

function callerRole(ctx: ToolContext): 'manager' | 'worker' {
  if (ctx.callerRole === 'manager') return 'manager';
  if (ctx.callerRole === 'worker' || ctx.callerRole === 'critic' || ctx.callerRole === 'coder') {
    return 'worker';
  }
  // Legacy contexts without an explicit role: the Kory manager identity is the
  // only trusted fallback. Everything else fails closed as a worker.
  return ctx.agentId === 'kory-manager' ? 'manager' : 'worker';
}

function callerLabel(ctx: ToolContext, role: 'manager' | 'worker'): string {
  if (role === 'worker') {
    return ctx.callerDomain ? `${ctx.callerDomain} agent` : 'worker agent';
  }
  const project = ctx.workingDirectory ? basename(ctx.workingDirectory) : '';
  return project ? `(${project}) manager` : 'Kory manager';
}

function fail(call: ToolCallInput, err: unknown): ToolCallOutput {
  const message = err instanceof Error ? err.message : String(err);
  return {
    callId: call.id,
    name: call.name,
    output: `Error: ${message}`,
    isError: true,
    durationMs: 0,
  };
}

/**
 * Manager tool: send a message to another project's manager, or to any agent
 * inside the own project. Delivery is asynchronous — the call returns
 * immediately with a queue receipt; replies arrive via list_agent_messages.
 */
export class SendAgentMessageTool implements Tool {
  readonly name = 'send_agent_message';
  readonly role = 'any' as const;
  readonly description =
    'Send an asynchronous message to another agent. You may message the manager or a named sub-agent of any other chat (by project name, or by exact chat id via toSessionId — use list_sessions to find chat ids, or an id the user pasted), and any agent in your own chat. Messages to other chats may need user approval depending on the permission mode; messaging within your own chat is always allowed. Replies arrive in your inbox (list_agent_messages). To ask your manager to forward a request instead, use request_manager_relay.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      projectNotice: {
        type: 'string',
        enum: ['finding', 'invalidation'],
        description:
          'Share verified evidence with busy agents in this project. Limit delivery with toSessionId and optionally toAgent (exact agent id or manager), or omit both to reach all busy peers. Include impact and affected work. Requires normal messaging approval.',
      },
      toSessionId: {
        type: 'string',
        description:
          'Exact chat id, e.g. one the user pasted or from list_sessions. Takes precedence over toProject.',
      },
      toProject: {
        type: 'string',
        description:
          'Target project name (or exact chat id). Required when messaging outside your own project. Omit to target an agent in your own project.',
      },
      toAgent: {
        type: 'string',
        description:
          "Optional target agent inside the receiving chat: 'manager' (default) or a sub-agent label in that chat.",
      },
      subject: { type: 'string', description: 'Short summary of the request' },
      body: { type: 'string', description: 'Full message content for the receiving agent' },
      replyToMessageId: {
        type: 'string',
        description: 'Set when replying to a received message so the thread stays correlated.',
      },
    },
    required: ['body'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const input = call.input as {
      projectNotice?: 'finding' | 'invalidation';
      toSessionId?: string;
      toProject?: string;
      toAgent?: string;
      subject?: string;
      body?: string;
      replyToMessageId?: string;
    };
    if (!input.body || typeof input.body !== 'string' || !input.body.trim()) {
      return fail(call, new AgentMessageTargetError('body is required'));
    }
    const role = callerRole(ctx);
    const toAgent = input.toAgent
      ? input.toAgent === 'manager'
        ? ({ role: 'manager' } as const)
        : ({ role: 'worker', label: input.toAgent } as const)
      : undefined;
    try {
      if (input.projectNotice !== undefined) {
        if (
          !['finding', 'invalidation'].includes(input.projectNotice) ||
          input.toProject !== undefined ||
          (input.toSessionId !== undefined && !input.toSessionId.trim()) ||
          (input.toAgent !== undefined && (!input.toSessionId || !input.toAgent.trim())) ||
          input.replyToMessageId
        ) {
          return fail(
            call,
            'Use an exact project chat ID with toAgent or omit both targets. Project notices cannot be replies.',
          );
        }
        const receipts = await sendProjectNotice(
          {
            fromSessionId: ctx.sessionId,
            fromAgentId: ctx.agentId ?? (role === 'manager' ? 'kory-manager' : 'worker'),
            fromRole: role,
            fromLabel: callerLabel(ctx, role),
            subject: input.subject ?? '',
            body: input.body,
          },
          input.projectNotice,
          input.toSessionId ? { sessionId: input.toSessionId, agentId: input.toAgent } : undefined,
        );
        return {
          callId: call.id,
          name: this.name,
          isError: false,
          durationMs: 0,
          output: receipts.length
            ? receipts
                .map((m) => [m.id, m.toSessionId, m.toAgentId, m.status].join(' | '))
                .join('\n')
            : 'No matching agents currently working in this project.',
        };
      }
      const message = await sendAgentMessage({
        fromSessionId: ctx.sessionId,
        fromAgentId: ctx.agentId ?? (role === 'manager' ? 'kory-manager' : 'worker'),
        fromRole: role,
        fromLabel: callerLabel(ctx, role),
        toSessionId: input.toSessionId,
        toProject: input.toProject,
        toAgent,
        subject: input.subject ?? '(no subject)',
        body: input.body,
        replyToMessageId: input.replyToMessageId,
      });
      const suffix =
        message.status === 'pending_approval'
          ? 'held for user approval (inter-agent messaging policy)'
          : message.status === 'delivered'
            ? 'delivered'
            : 'queued';
      return {
        callId: call.id,
        name: this.name,
        output: `Message ${message.id} ${suffix} for ${message.toLabel}. Replies will appear via list_agent_messages.`,
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      if (err instanceof AgentMessagingDisabledError || err instanceof AgentMessageTargetError) {
        return fail(call, err);
      }
      return fail(call, err instanceof Error ? err : new Error(String(err)));
    }
  }
}

/**
 * Worker tool: request the own manager to forward a message to another
 * project's manager. Intercepted in the manager loop — the manager decides
 * whether to forward.
 */
export class RequestManagerRelayTool implements Tool {
  readonly name = 'request_manager_relay';
  readonly role = 'worker' as const;
  readonly description =
    "Ask your manager to forward or adapt a message to another chat. You can also use send_agent_message directly when the sender chat's messaging policy allows it. The manager may forward, adapt, or decline with a reason.";
  readonly inputSchema = {
    type: 'object',
    properties: {
      toProject: {
        type: 'string',
        description: 'Target project name whose manager should receive the request',
      },
      subject: { type: 'string', description: 'Short summary of the request' },
      body: { type: 'string', description: 'What you need the other project to do or provide' },
    },
    required: ['toProject', 'body'],
  };

  async run(_ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    // Actual execution is intercepted in KoryManager's loop, mirroring
    // ask_manager, so the manager can take over the relay decision.
    const input = call.input as { toProject?: string; subject?: string; body?: string };
    return {
      callId: call.id,
      name: this.name,
      output: JSON.stringify({
        type: 'RELAY_REQUEST',
        toProject: input.toProject ?? '',
        subject: input.subject ?? '(no subject)',
        body: input.body ?? '',
      }),
      isError: false,
      durationMs: 0,
    };
  }
}

/**
 * Any role: pull the inter-agent inbox. Same-session mail is marked delivered
 * once observed here.
 */
export class ListAgentMessagesTool implements Tool {
  readonly name = 'list_agent_messages';
  readonly role = 'any' as const;
  readonly description =
    'Check your inter-agent inbox: messages from other agents (managers or sub-agents) and replies to messages you sent. Call this after receiving an agent.message notification or before assuming a peer never answered.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      acknowledge: {
        type: 'string',
        description:
          'A delivered project notice id you have assessed. Ends reminders for your agent only.',
      },
    },
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    try {
      const agentId = ctx.agentId ?? (callerRole(ctx) === 'manager' ? 'kory-manager' : 'worker');
      if (typeof call.input.acknowledge === 'string') {
        await acknowledgeProjectNotice(ctx.sessionId, agentId, call.input.acknowledge);
      }
      const inbox = await drainInbox(ctx.sessionId, agentId);
      if (inbox.length === 0) {
        return {
          callId: call.id,
          name: this.name,
          output: 'No agent messages.',
          isError: false,
          durationMs: 0,
        };
      }
      const lines = inbox.map((message) => {
        const replyNote = message.reply ? `\n  Reply so far: ${message.reply}` : '';
        return [
          `- [${message.status}] From ${message.fromLabel} (session ${message.fromSessionId}, agent ${message.fromAgentId}): ${message.subject} (id: ${message.id})`,
          `  ${message.body}`,
          `  (Reply with send_agent_message and replyToMessageId: ${message.id})${replyNote}`,
        ].join('\n');
      });
      return {
        callId: call.id,
        name: this.name,
        output: lines.join('\n'),
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      return fail(call, err instanceof Error ? err : new Error(String(err)));
    }
  }
}
