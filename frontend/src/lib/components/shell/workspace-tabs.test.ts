import { describe, expect, it } from 'vitest';
import type { FeedEntry } from '$lib/types';
import { viewNames, workspacePlan } from './workspace-tabs.svelte';

function answer(id: string, text: string): FeedEntry {
  return {
    id,
    text,
    type: 'content',
    timestamp: 1,
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: '',
  };
}

describe('workspace plan', () => {
  it('keeps the latest visible plan available after a subsequent answer', () => {
    const plan = answer('plan', '## Detailed implementation plan\n1. Review the changes');
    const entries = [
      answer('old', '## Plan\n1. Inspect the project'),
      plan,
      { ...answer('hidden', '<!-- KORY_PLAN_READY -->'), userHidden: true },
      answer('summary', 'The changes are ready.'),
    ];
    expect(workspacePlan(entries, false)).toBe(plan);
  });

  it('does not promote prompts, tool output or ordinary numbered replies', () => {
    expect(
      workspacePlan(
        [
          { ...answer('request', '# Plan'), agentId: 'user' },
          { ...answer('tool', '# Plan'), type: 'tool_result' },
          answer('reply', '1. First suggestion\n2. Second suggestion'),
        ],
        false,
      ),
    ).toBeUndefined();
  });

  it('can display an emerging plan before the final readiness marker', () => {
    const draft = answer('draft', '## Decision summary\nUse the project checkout');
    expect(workspacePlan([draft], false)).toBeUndefined();
    expect(workspacePlan([draft], true)).toBe(draft);
    const marked = answer('completed', 'Agreed steps\n<!-- KORY_PLAN_READY -->');
    expect(workspacePlan([marked], false)).toBe(marked);
  });
});

describe('workspace views', () => {
  it('omits the remote browser view kind', () => {
    expect('remote' in viewNames).toBe(false);
  });
});
