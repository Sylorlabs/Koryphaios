import { describe, expect, test } from 'bun:test';
import {
  previewToolTier,
  resolveToolPermissionPolicy,
  decideToolPermission,
  editToolTier,
  resetToolTier,
  type ToolApprovalSettings,
  type EditableToolTier,
} from './tool-permission-policy';
const defaults: ToolApprovalSettings = {
  permissionMode: 'guarded',
  autoRunTools: true,
  autoApplySafeFixes: false,
  confirmRuleViolations: true,
  autonomyLimitsEnabled: false,
  approvalThresholdFiles: 2,
  approvalThresholdLines: 20,
  toolAllowlist: ['read_file'],
  toolBlocklist: ['write_file'],
};
describe('shared host approval and truthful tool tier preview', () => {
  test('legacy inherited block survives a first edit and Custom stays independent', () => {
    const map = editToolTier(defaults, 'guarded', 'grep', 'ask');
    const s = { ...defaults, toolPermissionsByTier: map };
    expect(map.guarded).toEqual({ allow: ['read_file'], block: ['write_file'], ask: ['grep'] });
    expect(previewToolTier(s, 'guarded', 'grep').effective).toBe('ask');
    expect(previewToolTier(s, 'guarded', 'write_file').effective).toBe('deny');
    expect(previewToolTier(s, 'yolo', 'write_file').effective).toBe('deny');
    const custom = editToolTier(s, 'custom', 'ls', 'block');
    expect(custom.guarded).toEqual(map.guarded!);
    expect(custom.custom?.block).toEqual(['write_file', 'ls']);
    expect(defaults.toolBlocklist).toEqual(['write_file']);
    expect(resetToolTier({ ...s, toolPermissionsByTier: custom }, 'guarded').custom).toEqual(
      custom.custom!,
    );
  });
  test('every ordinary preview agrees with the host across presets; mixed inputs and essential actions are not blanket grants', () => {
    for (const tier of ['guarded', 'edits', 'ask', 'custom', 'yolo'] as const) {
      const s = { ...defaults, permissionMode: tier };
      for (const tool of [
        'read_file',
        'write_file',
        'grep',
        'merge_chat_back',
        'transfer_session',
        'manage_context',
        'connect_custom_provider',
        'ask_user',
        'computer_click',
      ]) {
        const preview = previewToolTier(s, tier, tool);
        expect(preview.effective).toBe(
          decideToolPermission(resolveToolPermissionPolicy(s), tool).action,
        );
      }
    }
    const guarded = resolveToolPermissionPolicy(defaults);
    expect(previewToolTier(defaults, 'guarded', 'manage_desktop_ui').effective).toBe(
      'action-specific',
    );
    expect(
      decideToolPermission(guarded, 'manage_desktop_ui', undefined, { action: 'inspect' }).action,
    ).toBe('allow');
    expect(
      decideToolPermission(guarded, 'manage_desktop_ui', undefined, {
        action: 'apply',
        patch: { accent: 'fixture' },
      }).action,
    ).toBe('allow');
    expect(
      decideToolPermission(guarded, 'manage_desktop_ui', undefined, {
        action: 'apply',
        patch: { provider: 'fixture' },
      }).action,
    ).toBe('ask');
    const allowed = {
      ...defaults,
      permissionMode: 'yolo' as const,
      toolAllowlist: ['computer_click', 'manage_context'],
      toolBlocklist: ['manage_context'],
    };
    const anchored = resolveToolPermissionPolicy(allowed, 'act', true);
    expect(decideToolPermission(anchored, 'computer_click').action).toBe('deny');
    expect(decideToolPermission(anchored, 'manage_context').action).toBe('deny');
    expect(decideToolPermission(anchored, 'ask_user').action).toBe('allow');
    expect(
      decideToolPermission(
        resolveToolPermissionPolicy({ ...defaults, toolBlocklist: ['rename_session'] }),
        'rename_session',
      ).action,
    ).toBe('deny');
    const explicitYolo = {
      ...defaults,
      permissionMode: 'yolo' as const,
      toolPermissionsByTier: editToolTier(defaults, 'yolo', 'read_file', 'ask'),
    };
    expect(
      decideToolPermission(resolveToolPermissionPolicy(explicitYolo), 'read_file').action,
    ).toBe('ask');
    expect(previewToolTier(explicitYolo, 'yolo', 'read_file').effective).toBe('ask');
    expect(() => editToolTier(defaults, 'guarded', 'ask_user', 'block')).toThrow();
  });
});
