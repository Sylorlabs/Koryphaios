import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CriticService } from './CriticService';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'critic-repository-checks-'));
  roots.push(root);
  return root;
}

function serviceWithBash(run: () => Promise<{ output: string; isError: boolean }>): CriticService {
  const bash = { run: mock(run) };
  return new CriticService({
    tools: { get: (name: string) => (name === 'bash' ? bash : undefined) },
  } as any);
}

describe('CriticService repository checks', () => {
  test('destination checks pass when the repository has no verification command', async () => {
    const service = serviceWithBash(async () => ({ output: 'unused', isError: false }));
    const result = await service.runRepositoryChecks('session-1', makeRoot());
    expect(result.passed).toBe(true);
    expect(result.output).toContain('no repository checks apply to the destination tree');
  });

  test('destination checks still run discovered repository commands', async () => {
    const root = makeRoot();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo ok' } }));
    const run = mock(async () => ({ output: 'ok', isError: false }));
    const service = new CriticService({
      tools: { get: (name: string) => (name === 'bash' ? { run } : undefined) },
    } as any);
    const result = await service.runRepositoryChecks('session-1', root);
    expect(result.passed).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.output).toContain('npm run test');
  });

  test('required hard checks still fail when no verification command exists', async () => {
    const service = serviceWithBash(async () => ({ output: 'unused', isError: false }));
    const result = await service.runHardChecks('session-1', makeRoot());
    expect(result.passed).toBe(false);
    expect(result.output).toContain('No repository-owned deterministic verification command');
  });
});
