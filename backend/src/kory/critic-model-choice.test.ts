import { expect, test } from 'bun:test';
import { matchCriticModel } from './critic-model-choice';

const enabled = ['gwarden:claude-fable-5-1', 'codex:gpt-6-astra', 'workbuddy:gpt-6-astra'];

test('a route, a model name or a unique nickname picks that Critic', () => {
  for (const wanted of ['gwarden:claude-fable-5-1', 'claude-fable-5-1', 'Fable', 'fable 5.1']) {
    expect(matchCriticModel(wanted, enabled).model).toBe('gwarden:claude-fable-5-1');
  }
});

test('an ambiguous or unknown name is never guessed', () => {
  expect(matchCriticModel('gpt-6-astra', enabled)).toEqual({
    suggestions: ['codex:gpt-6-astra', 'workbuddy:gpt-6-astra'],
  });
  expect(matchCriticModel('outside-pool', enabled)).toEqual({ suggestions: [] });
});
