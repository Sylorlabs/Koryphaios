import { expect, test } from 'bun:test';
import { SANDBOX_PRESETS } from '@koryphaios/shared';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { canonicalizePath, isUnix } from '../../runtime/platform';

// Full adapter launch with a synthetic CLI/login. Only the outer OS wrapper is
// intercepted so we can assert its mount contract; the real soft jail is used.
const scenarios = [
  { name: 'managed home', sandbox: false, research: false, result: 'success', text: true },
  {
    name: 'pinned login',
    sandbox: true,
    research: false,
    result: 'success',
    text: true,
    pinned: true,
  },
  {
    name: 'pinned logout',
    sandbox: false,
    research: false,
    result: 'logout',
    text: false,
    pinned: true,
  },
  {
    name: 'missing account',
    sandbox: false,
    research: false,
    result: 'missing-account',
    text: false,
  },
  { name: 'substituted model', sandbox: false, research: false, result: 'mismatch', text: false },
  { name: 'retired model', sandbox: false, research: false, result: 'retired', text: false },
  { name: 'retired effort', sandbox: false, research: false, result: 'effort', text: false },
  {
    name: 'mixed streaming',
    sandbox: false,
    research: false,
    result: 'success',
    text: true,
    mixed: true,
  },
  {
    name: 'soft jail and OS mounts',
    sandbox: true,
    research: false,
    result: 'success',
    text: true,
  },
  { name: 'research-only home', sandbox: true, research: true, result: 'success', text: true },
  {
    name: 'exit 0 with auth-required',
    sandbox: true,
    research: false,
    result: 'error',
    text: false,
  },
  {
    name: 'exit 0 with text then auth-required',
    sandbox: true,
    research: false,
    result: 'error',
    text: true,
  },
  {
    name: 'exit 0 with CLI errors array',
    sandbox: true,
    research: false,
    result: 'errors-array',
    text: false,
  },
  { name: 'exit 0 without result', sandbox: true, research: false, result: 'missing', text: true },
];

for (const scenario of scenarios) {
  test.skipIf(!isUnix())(`CodeBuddy auth launch: ${scenario.name}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'kory-codebuddy-launch-'));
    const realHome = join(root, 'host-home');
    const workspace = join(root, 'workspace');
    const binDir = join(root, 'bin');
    const relativeAuth = join(
      'Library',
      'Application Support',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      'Tencent-Cloud.coding-copilot.info',
    );
    const authFile = join(realHome, relativeAuth);
    for (const path of [dirname(authFile), workspace, binDir, join(realHome, '.codebuddy')]) {
      mkdirSync(path, { recursive: true });
    }
    writeFileSync(authFile, 'synthetic-auth-resource', { mode: 0o600 });
    const pinned = 'pinned' in scenario && scenario.pinned;
    const accountId = pinned
      ? `cli:codebuddy:${Buffer.from(join(realHome, '.codebuddy')).toString('base64url')}`
      : scenario.result === 'missing-account'
        ? 'missing'
        : undefined;
    if (scenario.result === 'logout') writeFileSync(`${authFile}.logged-out`, 'logged-out');
    const product = join(root, 'product.internal.json');
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'codebuddy.js'), '["minimal","low","high"]');
    writeFileSync(
      product,
      JSON.stringify({
        models: [
          {
            id: 'fixture',
            name: 'Fixture',
            supportsReasoning: true,
            reasoning: { supportedEfforts: ['low'] },
          },
        ],
      }),
    );
    writeFileSync(join(realHome, '.codebuddy', 'settings.json'), 'must-not-link-real-settings');
    writeFileSync(
      join(binDir, 'codebuddy'),
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const emit = (value) => console.log(JSON.stringify(value));
process.stdin.resume();
process.stdin.on('end', () => {
  const home = process.env.HOME;
  const authFound = fs.existsSync(path.join(home, ${JSON.stringify(relativeAuth)}));
  emit({ type: 'system', subtype: 'init', model: 'fixture' });
  if (${scenario.result === 'mismatch'}) {
    emit({ type: 'assistant', message: { model: 'other', content: [{ type: 'text', text: 'wrong' }] } });
  }
  const receipt = {
    home, profile: process.env.USERPROFILE, config: process.env.CODEBUDDY_CONFIG_DIR,
    apiKeyAbsent: process.env.CODEBUDDY_API_KEY === undefined,
    model: process.argv[process.argv.indexOf('--model') + 1],
    oldHomeAbsent: process.env.CODEBUDDY_HOME === undefined,
    unrelatedAbsent: process.env.UNRELATED_SECRET === undefined,
    authFound, settingsLinked: fs.existsSync(path.join(home, 'settings.json')),
    tmp: process.env.TMPDIR,
  };
  if (${scenario.text}) emit({ type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(receipt) }] } });
  if (${'mixed' in scenario && scenario.mixed}) {
    emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Inspecting.' } } });
    emit({ type: 'assistant', message: { id: 'first', content: [{ type: 'text', text: 'Inspecting.' }] } });
    emit({ type: 'assistant', message: { id: 'second', content: [{ type: 'text', text: 'Done.' }] } });
  }
  if (${JSON.stringify(scenario.result)} !== 'missing') {
    const payload = { type: 'result', is_error: !authFound || ${scenario.result === 'error' || scenario.result === 'errors-array'} };
    if (${JSON.stringify(scenario.result)} === 'errors-array') {
      payload.errors = ['Authentication required. Please use /login command to sign in to your account'];
    } else {
      payload.result = 'synthetic-auth-required';
    }
    emit(payload);
  }
});
`,
      { mode: 0o700 },
    );
    const modulePath = (file: string) => JSON.stringify(join(import.meta.dir, '..', file));
    const runner = `
      import { mock } from 'bun:test';
      const sandbox = await import(${modulePath('../collaboration/sandbox-runner.ts')});
      let wrapOptions;
      mock.module(${modulePath('../collaboration/sandbox-runner.ts')}, () => ({
        ...sandbox,
        wrapCommand: (command, args, options) => {
          wrapOptions = options;
          return { command, args, isolated: true, mechanism: 'fixture' };
        },
      }));
      const { CodeBuddyProvider, codebuddyStateHome } = await import(${modulePath('codebuddy.ts')});
      const provider = new CodeBuddyProvider({ name: 'codebuddy', disabled: false });
      if (${scenario.result === 'missing-account' || scenario.result === 'logout'}) {
        const pinned = new CodeBuddyProvider({ name: 'codebuddy', disabled: false, activeAccountId: ${JSON.stringify(accountId)} });
        await pinned.refreshModels();
        if (pinned.isAvailable() || pinned.listModels().length) throw new Error('Unavailable profile exposed models');
      }
      if (${scenario.result === 'retired'}) {
        const { writeFileSync } = await import('node:fs');
        await provider.refreshModels();
        if (!provider.listModels().length) throw new Error('Missing fixture catalog');
        writeFileSync(${JSON.stringify(product)}, '{"models":[]}');
        await provider.refreshModels();
        if (provider.listModels().length) throw new Error('Stale fixture catalog');
      }
      const events = [];
      for await (const event of provider.streamResponse({
        accountId: ${JSON.stringify(accountId)},
        reasoningLevel: ${scenario.result === 'effort' ? "'high'" : "'low'"},
        model: 'codebuddy-fixture', messages: [{ role: 'user', content: 'Synthetic fixture' }],
        workingDirectory: ${JSON.stringify(workspace)},
        capabilityProfile: ${scenario.research ? "'research-only'" : 'undefined'},
        sandbox: ${scenario.sandbox ? JSON.stringify({ ...SANDBOX_PRESETS.readonly, filesystemIsolation: true }) : 'undefined'},
      })) events.push(event);
      console.log('RECEIPT=' + JSON.stringify({ events, wrapOptions, configRoot: codebuddyStateHome() }));
    `;
    try {
      const result = spawnSync(process.execPath, ['--no-env-file', '-e', runner], {
        cwd: root,
        env: {
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          HOME: realHome,
          USERPROFILE: realHome,
          TMPDIR: root,
          PROJECT_ROOT: workspace,
          LOG_DIR: join(root, 'logs'),
          CODEBUDDY_HOME: 'unsupported-home',
          ...(accountId ? { CODEBUDDY_API_KEY: 'other-login' } : {}),
          CODEBUDDY_CONFIG_DIR: join(realHome, '.codebuddy'),
          UNRELATED_SECRET: 'synthetic-must-not-cross',
        },
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const line = result.stdout.split('\n').find((value) => value.startsWith('RECEIPT='));
      expect(line).toBeDefined();
      const { events, wrapOptions, configRoot } = JSON.parse(line!.slice('RECEIPT='.length));
      expect(configRoot).toBe(join(realHome, '.codebuddy'));
      const types = events.map((event: { type: string }) => event.type);
      if (scenario.result === 'success') {
        if ('mixed' in scenario && scenario.mixed) {
          expect(events.slice(1, -1)).toEqual([
            { type: 'content_delta', content: 'Inspecting.' },
            { type: 'content_delta', content: 'Done.' },
          ]);
          expect(events.at(-1)?.type).toBe('complete');
        } else {
          expect(types).toEqual(['content_delta', 'complete']);
        }
      } else {
        expect(types).toEqual(scenario.text ? ['content_delta', 'error'] : ['error']);
        if (scenario.result === 'logout' || scenario.result === 'missing-account') {
          expect(events[0].error).toContain('account is unavailable');
          expect(events[0].errorTransient).toBe(false);
        } else if (
          scenario.result === 'mismatch' ||
          scenario.result === 'retired' ||
          scenario.result === 'effort'
        ) {
          expect(events[0].error).toContain(
            scenario.result === 'mismatch' ? 'different model' : 'unavailable',
          );
          expect(events[0].errorTransient).toBe(false);
        } else if (scenario.result === 'errors-array') {
          // The CLI's own diagnostic must reach the user, with the login
          // action, instead of the opaque "CodeBuddy request failed".
          expect(events.at(-1).error).toContain('Authentication required');
          expect(events.at(-1).error).toContain('codebuddy /login');
        } else {
          expect(events.at(-1).error).toBe(
            scenario.result === 'missing'
              ? 'CodeBuddy CLI ended without a successful result.'
              : 'synthetic-auth-required',
          );
        }
      }
      const home = join(
        realHome,
        '.koryphaios',
        'codebuddy-home',
        ...(accountId
          ? ['accounts', createHash('sha256').update(accountId).digest('hex').slice(0, 12)]
          : []),
        ...(scenario.research ? ['research-only'] : []),
      );
      if (scenario.text) {
        const receipt = JSON.parse(events[0].content);
        expect(receipt).toMatchObject({
          home,
          profile: home,
          apiKeyAbsent: true,
          model: 'fixture',
          config: home,
          oldHomeAbsent: true,
          unrelatedAbsent: true,
          authFound: true,
          settingsLinked: false,
        });
        if (scenario.sandbox) expect(wrapOptions.configDirs).toContain(dirname(receipt.tmp));
      }
      if (scenario.sandbox) {
        expect(wrapOptions.homeDir).toBe(home);
        expect(wrapOptions.configDirs).toContain(home);
        expect(wrapOptions.configDirs).not.toContain(realHome);
        expect(wrapOptions.readonlyConfigDirs).toEqual([canonicalizePath(authFile)]);
        expect(wrapOptions.policy.filesystemIsolation).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
