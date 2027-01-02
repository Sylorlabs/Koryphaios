import { expect, it, spyOn } from 'bun:test';
import { spawn, type SpawnOptions } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { settleDiscardedTrees } from '../../runtime/discard-tree';
import { readBridgeGrantScopeFromFile } from '../bridge-grant';
import { CursorProvider } from '../cursor';
import { __resetModelsDevCacheForTesting } from '../models-dev';
import { createCliSandbox } from '../replay/__tests__/support';
import type { ProviderEvent } from '../types';

// Report the home through the actual stream so the test doesn't infer which
// concurrent request spawned first. Each child stays alive until released.
const fakeCursor = String.raw`
  import { join } from 'node:path';
  await Bun.stdin.text();
  const text = process.env.HOME;
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }));
  const { existsSync } = await import('node:fs');
  const release = join(text, 'finish');
  const deadline = Date.now() + 10000;
  while (!existsSync(release) && Date.now() < deadline) await Bun.sleep(10);
  if (!existsSync(release)) process.exit(1);
  console.log(JSON.stringify({ type: 'result', result: text }));
`;

function inspectTurn(home: string, sessionId: string, role: string, own: string, other: string) {
  const rules = readFileSync(join(home, '.cursorrules'), 'utf8');
  expect(rules).toContain(own);
  expect(rules).not.toContain(other);
  const config = readFileSync(join(home, 'mcp.json'), 'utf8');
  expect(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).toBe(config);
  const { mcpServers } = JSON.parse(config);
  expect(Object.keys(mcpServers)).toEqual(['kory']);
  const grant: string = mcpServers.kory.env.KORY_BRIDGE_AUTH_FILE;
  expect(readBridgeGrantScopeFromFile(grant)).toMatchObject({
    sessionId,
    role,
    actions: ['mcp:catalog', 'mcp:execute'],
  });
  return grant;
}

async function ready(turn: AsyncGenerator<ProviderEvent>): Promise<string> {
  const { value } = await turn.next();
  expect(value?.type).toBe('content_delta');
  return value.content;
}

async function finish(turn: AsyncGenerator<ProviderEvent>, home: string, grant: string) {
  writeFileSync(join(home, 'finish'), '');
  expect((await turn.next()).value).toMatchObject({ type: 'complete' });
  expect((await turn.next()).done).toBe(true);
  expect(existsSync(home)).toBe(false);
  expect(existsSync(grant)).toBe(false);
}

for (const sameSession of [false, true]) {
  it(`isolates simultaneous Cursor turns in ${sameSession ? 'one session' : 'different sessions'}`, async () => {
    const sandbox = createCliSandbox(['cursor-agent'], {
      '.cursor/cli-config.json': '{"authInfo":{"userId":"fixture"}}',
      '.cursor/mcp.json': '{"mcpServers":{"personal":{}}}',
      '.cursorrules': 'personal rules',
    });
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
    const invocations: NodeJS.ProcessEnv[] = [];
    const launch = (_command: string, args: string[], options: SpawnOptions) => {
      invocations.push(options.env!);
      const script = args.includes('--list-models') ? 'console.log(\'["gpt-5"]\')' : fakeCursor;
      return spawn(process.execPath, ['--no-env-file', '-e', script], options);
    };
    const provider = new CursorProvider({ name: 'cursor' }, launch as typeof spawn);
    const request = {
      messages: [{ role: 'user' as const, content: 'Inspect the fixture' }],
      workingDirectory: sandbox.workdir,
      model: 'gpt-5',
    };
    const secondId = sameSession ? 'session-a' : 'session-b';
    const secondRole = sameSession ? 'manager' : 'worker';
    const a = provider.streamResponse({
      ...request,
      sessionId: 'session-a',
      systemPrompt: 'alpha instructions',
      harnessRole: 'manager',
    });
    const b = provider.streamResponse({
      ...request,
      sessionId: secondId,
      systemPrompt: 'beta instructions',
      harnessRole: secondRole,
    });
    try {
      const [first, second] = await Promise.all([ready(a), ready(b)]);
      expect(first).not.toBe(second);
      const homes = new Set(invocations.map((env) => env.HOME));
      expect(homes.size).toBe(invocations.length);
      for (const env of invocations) {
        expect(env.HOME).not.toBe(sandbox.home);
        expect(env.CURSOR_CONFIG_DIR).toBe(env.HOME);
        expect(env.USERPROFILE).toBe(env.HOME);
        expect(env.KORY_BRIDGE_AUTH_FILE).toBeUndefined();
        expect(env.KORY_SESSION_ID).toBeUndefined();
      }
      const grantA = inspectTurn(
        first,
        'session-a',
        'manager',
        'alpha instructions',
        'beta instructions',
      );
      const inspectB = () =>
        inspectTurn(second, secondId, secondRole, 'beta instructions', 'alpha instructions');
      const grantB = inspectB();
      expect(grantA).not.toBe(grantB);
      await finish(a, first, grantA);
      expect(inspectB()).toBe(grantB);
      await finish(b, second, grantB);
      for (const home of homes) expect(existsSync(home!)).toBe(false);
      expect(readFileSync(join(sandbox.home, '.cursorrules'), 'utf8')).toBe('personal rules');
      expect(readFileSync(join(sandbox.home, '.cursor', 'mcp.json'), 'utf8')).toContain('personal');
    } finally {
      await Promise.all([a.return(undefined), b.return(undefined)]);
      fetchMock.mockRestore();
      __resetModelsDevCacheForTesting();
      await settleDiscardedTrees();
      sandbox.dispose();
    }
  });
}
