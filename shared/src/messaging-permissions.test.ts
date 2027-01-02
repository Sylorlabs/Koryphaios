import { describe, expect, test } from 'bun:test';
import { DEFAULT_MESSAGING_PERMISSIONS, resolveMessagingPermission } from './messaging-permissions';

describe('DEFAULT_MESSAGING_PERMISSIONS', () => {
  test('guarded allows subagent messaging by default (intentional)', () => {
    expect(DEFAULT_MESSAGING_PERMISSIONS.guarded.subAgents).toBe('allow');
    expect(DEFAULT_MESSAGING_PERMISSIONS.guarded.manager).toBe('allow');
    expect(resolveMessagingPermission({ permissionMode: 'guarded' }, 'subAgent')).toBe('allow');
    expect(resolveMessagingPermission({ permissionMode: 'guarded' }, 'manager')).toBe('allow');
  });

  test('stricter tiers ask by default', () => {
    for (const tier of ['edits', 'ask', 'custom'] as const) {
      expect(DEFAULT_MESSAGING_PERMISSIONS[tier].subAgents).toBe('ask');
      expect(DEFAULT_MESSAGING_PERMISSIONS[tier].manager).toBe('ask');
    }
  });

  test('yolo allows everything; edits/ask/custom ask', () => {
    expect(resolveMessagingPermission({ permissionMode: 'yolo' }, 'subAgent')).toBe('allow');
    expect(resolveMessagingPermission({ permissionMode: 'edits' }, 'subAgent')).toBe('ask');
  });

  test('an explicit per-tier override wins over the default', () => {
    expect(
      resolveMessagingPermission(
        {
          permissionMode: 'guarded',
          messagingPermissionsByTier: { guarded: { subAgents: 'ask' } },
        },
        'subAgent',
      ),
    ).toBe('ask');
    expect(
      resolveMessagingPermission(
        {
          permissionMode: 'guarded',
          messagingPermissionsByTier: { guarded: { subAgents: 'block' } },
        },
        'subAgent',
      ),
    ).toBe('block');
  });

  test('explicit YOLO role Ask and Block remain active', () => {
    const settings = {
      permissionMode: 'yolo',
      messagingPermissionsByTier: {
        yolo: { manager: 'ask' as const, subAgents: 'block' as const },
      },
    };
    expect(resolveMessagingPermission(settings, 'manager')).toBe('ask');
    expect(resolveMessagingPermission(settings, 'subAgent')).toBe('block');
  });
  test('unknown modes fall back to ask', () => {
    expect(resolveMessagingPermission({ permissionMode: 'nope' }, 'subAgent')).toBe('ask');
    expect(resolveMessagingPermission({}, 'manager')).toBe('ask');
  });
});
