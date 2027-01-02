import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  setSessionAgentOverrides,
  clearSessionAgentOverrides,
} from '../../stores/session-agent-overrides';
import { ManageSettingsTool } from '../manage-settings';
import { loadAgentSettingsForSession } from '../../agent-settings';
import type { ToolCallInput, ToolContext } from '../registry';

let root: string;

function ctx(): ToolContext {
  return {
    sessionId: 'chat-a',
    agentId: 'kory',
    callerRole: 'manager',
    workingDirectory: root,
    settingsRoot: root,
  } as ToolContext;
}

function call(input: Record<string, unknown>): ToolCallInput {
  return { id: 'call-1', name: 'manage_settings', input } as ToolCallInput;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-manage-settings-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('manage_settings tool', () => {
  const tool = new ManageSettingsTool();

  it('get returns current settings, filtered to requested keys', async () => {
    const result = await tool.run(ctx(), call({ action: 'get', keys: ['criticMode'] }));
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.output.slice(result.output.indexOf('{')));
    expect(parsed.criticMode).toBe('auto');
    expect(parsed).not.toHaveProperty('permissionMode.');
  });

  it('update applies a validated patch and persists it', async () => {
    const result = await tool.run(ctx(), call({ action: 'update', patch: { criticMode: 'off' } }));
    expect(result.isError).toBe(false);
    expect(result.output).toContain('Settings updated');
    expect(result.output).toContain('criticMode');
    const reloaded = loadAgentSettingsForSession(root, 'chat-a');
    expect(reloaded.criticMode).toBe('off');
  });

  it('does not persist this chat’s overrides into project settings', async () => {
    setSessionAgentOverrides('chat-a', { permissionMode: 'yolo' });
    try {
      const reply = await tool.run(
        ctx(),
        call({ action: 'update', patch: { goalPlanningDepth: 'minimal' } }),
      );
      expect(reply.isError).toBeFalse();
      expect(loadAgentSettingsForSession(root, 'chat-b').permissionMode).toBe('guarded');
      expect(loadAgentSettingsForSession(root, 'chat-a').permissionMode).toBe('yolo');
    } finally {
      clearSessionAgentOverrides('chat-a');
    }
  });

  it('refuses security-posture keys', async () => {
    for (const key of [
      'permissionMode',
      // The real settings key is the nested `sandbox` object — a patch
      // here must not be able to set sandbox.mode to 'off'.
      'sandbox',
      'computerUse',
      'autonomyLimitsEnabled',
      'messagingPermissionsByTier',
      'toolPermissionsByTier',
      'toolAllowlist',
      'toolBlocklist',
      'bashCommandAllowlist',
      'bashCommandBlocklist',
      'subAgentApproval',
      'allowExternalPaths',
      'sessionTransferApproval',
      'confirmRuleViolations',
    ]) {
      const result = await tool.run(ctx(), call({ action: 'update', patch: { [key]: 'yolo' } }));
      expect(result.isError).toBe(true);
      expect(result.output).toContain('Refusing to change');
      expect(result.output).toContain(key);
    }
  });

  it('refuses a nested sandbox patch and leaves persisted settings unchanged', async () => {
    const before = loadAgentSettingsForSession(root, 'chat-a').sandbox;
    const result = await tool.run(
      ctx(),
      call({ action: 'update', patch: { sandbox: { mode: 'off' } } }),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('Refusing to change sandbox');
    expect(loadAgentSettingsForSession(root, 'chat-a').sandbox).toEqual(before);
  });

  it('reports a no-op patch instead of pretending to change something', async () => {
    const unknown = await tool.run(
      ctx(),
      call({ action: 'update', patch: { notARealSetting: 1 } }),
    );
    expect(unknown.isError).toBe(false);
    expect(unknown.output).toContain('No settings changed');

    const sameValue = await tool.run(
      ctx(),
      call({ action: 'update', patch: { criticMode: 'auto' } }),
    );
    expect(sameValue.output).toContain('No settings changed');
  });

  it('errors cleanly on a missing patch and an unknown action', async () => {
    const noPatch = await tool.run(ctx(), call({ action: 'update' }));
    expect(noPatch.isError).toBe(true);
    const badAction = await tool.run(ctx(), call({ action: 'delete' }));
    expect(badAction.isError).toBe(true);
    expect(badAction.output).toContain('unknown action');
  });
});
