import { expect, test } from 'bun:test';
import { ProviderRegistry } from '../registry';
import type { ProviderConfig, ModelDef } from '@koryphaios/shared';
import type { ProviderVerificationRecord } from '../provider-registry-types';

test('live share account revalidation requires verified current identity, enabled model and adapter', () => {
  const registry = new ProviderRegistry();
  const config: ProviderConfig = {
    name: 'openai',
    activeAccountId: 'account-a',
    disabled: false,
    selectedModels: ['alpha'],
  };
  let available = true;
  registry.registerRemoteProvider({
    name: 'openai',
    config,
    isAvailable: () => available,
    listModels: () => [{ id: 'alpha', aliases: ['alpha-alias'] }, { id: 'beta' }] as ModelDef[],
    async *streamResponse() {
      throw new Error('Fixture must never execute inference');
    },
  });
  const records = (
    registry as unknown as { verificationRecords: Map<string, ProviderVerificationRecord> }
  ).verificationRecords;
  const check = (account = 'account-a', model = 'alpha') =>
    registry.isVerifiedActiveShareAccount('openai', account, model);
  expect(check()).toBe(false);
  records.set('openai', { state: 'detected', checkedAt: 1, scope: 'catalog' });
  expect(check()).toBe(false);
  records.set('openai', { state: 'verified', checkedAt: 2, scope: 'account' });
  expect(check()).toBe(true);
  expect(check('account-b')).toBe(false);
  expect(check('account-a', 'beta')).toBe(false);
  config.selectedModels = ['alpha-alias'];
  expect(check()).toBe(true);
  config.activeAccountId = 'account-b';
  expect(check()).toBe(false);
  expect(check('account-b')).toBe(true);
  available = false;
  expect(check('account-b')).toBe(false);
  available = true;
  config.disabled = true;
  expect(check('account-b')).toBe(false);
  config.disabled = false;
  records.delete('openai');
  expect(check('account-b')).toBe(false);
});
