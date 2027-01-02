import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardTree } from '../../runtime/discard-tree';
import { isUnix } from '../../runtime/platform';
import { probeDevinModelOptions, resolveDevinLogin } from '../devin-model-options';
import { FAKE_ACP_AGENT_SOURCE } from './acp-fake-agent';

test.skipIf(!isUnix())(
  'uses account ACP options and enriches only matching discovery UIDs',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'kory-devin-model-options-test-'));
    const binary = join(root, 'devin');
    const authFile = join(root, 'credentials.toml');
    const state = join(root, 'acp-state.json');
    try {
      writeFileSync(authFile, 'fixture_login = true\n', { mode: 0o600 });
      writeFileSync(
        binary,
        `#!${process.execPath}
const fixtureFs = require('node:fs');
const fixturePath = require('node:path');
const path = fixturePath.join(process.env.XDG_DATA_HOME, 'devin', 'credentials.toml');
if (fixtureFs.readFileSync(path, 'utf8') !== 'fixture_login = true\\n') process.exit(4);
if (process.argv.includes('models')) {
  console.log(JSON.stringify({ families: [{ variants: [
    { model_uid: 'claude-opus-5-5-medium', max_context_tokens: 1000000 },
    { model_uid: 'swe-2-flash-medium', max_context_tokens: 262144, max_output_tokens: 131072 },
    { model_uid: 'swe-2-flash-high', max_context_tokens: 262144 },
  ] }] }));
  process.exit(0);
}
process.env.FAKE_ACP_STATE = ${JSON.stringify(state)};
process.env.FAKE_ACP_MODELS = 'swe-2-flash-medium,swe-1-6-slow';
${FAKE_ACP_AGENT_SOURCE}
`,
        { mode: 0o700 },
      );
      const offered = await probeDevinModelOptions(binary, {
        authFile,
        accountId: 'fixture-account',
        revision: 'fixture',
      });
      expect(offered).toEqual({
        optionId: 'model',
        currentModel: 'swe-2-flash-medium',
        models: [
          {
            id: 'swe-2-flash-medium',
            name: 'swe-2-flash-medium',
            contextWindow: 262144,
            maxOutputTokens: 131072,
          },
          { id: 'swe-1-6-slow', name: 'swe-1-6-slow' },
        ],
      });
      const observed = await Bun.file(state).json();
      expect(observed.newSession.mcpServers).toEqual([]);
      expect(observed.prompt).toBeUndefined();
      expect(observed.config).toBeUndefined();
    } finally {
      discardTree(root);
    }
  },
);

test('the Devin selector cache belongs to one login even after an environment profile change', () => {
  const home = mkdtempSync(join(tmpdir(), 'kory-devin-login-cache-'));
  const previous = {
    HOME: process.env.HOME,
    COGNITION_API_KEY: process.env.COGNITION_API_KEY,
    DEVIN_API_KEY: process.env.DEVIN_API_KEY,
  };
  try {
    process.env.HOME = home;
    delete process.env.DEVIN_API_KEY;
    process.env.COGNITION_API_KEY = 'first-login-fixture';
    const first = resolveDevinLogin();
    expect(first?.revision).toBeTruthy();
    expect(first?.revision).not.toContain('first-login-fixture');
    expect(resolveDevinLogin()?.revision).toBe(first?.revision);
    process.env.COGNITION_API_KEY = 'second-login-fixture';
    expect(resolveDevinLogin()?.revision).not.toBe(first?.revision);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    discardTree(home);
  }
});
