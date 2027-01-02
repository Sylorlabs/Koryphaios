import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLiveModelResolver } from '../../providers/models';
import { compilePrompt, createTaskContract, PromptContextWindowExceededError } from '../prompts';
import { resolveSkills } from '../skills';

const root = mkdtempSync(join(tmpdir(), 'kory-prompt-skill-warnings-'));
const previousHome = process.env.KORYPHAIOS_SKILLS_HOME;
const pins = ['response-style', 'critic-auto-selection'];
const contextWindow = 131_072;
const budget = contextWindow / 4;
const overflow = 'Mandatory skill guidance requires';
const goal = 'Preview the aquarium with buttons, then ask to apply it.';

beforeAll(() => {
  process.env.KORYPHAIOS_SKILLS_HOME = join(root, 'skills');
  registerLiveModelResolver((id, provider) =>
    id === 'verified-fixture'
      ? {
          id,
          provider,
          name: id,
          contextWindow,
          contextVerified: true,
          maxOutputTokens: 16_384,
          costPerMInputTokens: 0,
          costPerMOutputTokens: 0,
          canReason: true,
          supportsAttachments: false,
          supportsStreaming: true,
        }
      : undefined,
  );
});

afterAll(() => {
  registerLiveModelResolver(() => undefined);
  if (previousHome === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
  else process.env.KORYPHAIOS_SKILLS_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

function compile(overrides: Partial<Parameters<typeof compilePrompt>[0]> = {}) {
  return compilePrompt({
    role: 'manager',
    provider: 'openai',
    model: 'verified-fixture',
    requireVerifiedContextWindow: true,
    workingDirectory: root,
    taskContract: createTaskContract(goal),
    skillSelection: { pins },
    ...overrides,
  });
}

test('a default manager keeps mandatory guidance and records a soft overrun only in the manifest', () => {
  const prompt = compile();
  const { manifest, systemPrompt } = prompt;
  expect(manifest.skillContextCost).toBeGreaterThan(budget);
  expect(manifest.totalContextTokenUpperBound).toBeLessThan(contextWindow);
  const resolved = resolveSkills(root, goal, createTaskContract(goal), {
    pins,
    contextBudget: budget,
  });
  expect(resolved.omittedByBudget).toEqual([]);
  expect(resolved.omittedLazyAncestors).toEqual([]);
  expect(systemPrompt).toContain(resolved.promptText);
  expect(manifest.skillWarnings.join(' ')).toContain(overflow);
  expect(manifest.skillWarnings.join(' ')).not.toContain('were omitted');
  expect(prompt.warnings ?? []).toEqual([]);
});

test('an explicit cap still warns at the same limit, even with all mandatory skills present', () => {
  const prompt = compile({ skillSelection: { pins, contextBudget: budget } });
  expect(prompt.warnings?.join(' ')).toContain(overflow);
  expect(compile({ contextWindowOverride: 100_000 }).warnings?.join(' ')).toContain(overflow);
});

test('a missing pinned skill preserves both the selection and overflow warnings', () => {
  const prompt = compile({ skillSelection: { pins: [...pins, 'missing-test-skill'] } });
  expect(prompt.warnings?.join(' ')).toContain('missing-test-skill');
  expect(prompt.warnings?.join(' ')).toContain(overflow);
});

test('real optional omissions still warn under the automatic allowance', () => {
  const taskContract = createTaskContract('Implement a new settings tab');
  const resolved = resolveSkills(root, taskContract.goal, taskContract, {
    pins,
    contextBudget: budget,
  });
  expect(resolved.omittedByBudget.length).toBeGreaterThan(0);
  expect(compile({ taskContract }).warnings?.join(' ')).toContain(overflow);
});

test('an unverified window still warns and a rendered prompt exceeding capacity still fails', () => {
  const warnings = compile({ model: 'unknown-fixture' }).warnings?.join(' ');
  expect(warnings).toContain('Context window unverified');
  expect(warnings).toContain(overflow);
  expect(() => compile({ occupiedContextTokenUpperBound: contextWindow })).toThrow(
    PromptContextWindowExceededError,
  );
});
