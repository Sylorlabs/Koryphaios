import { describe, expect, it } from 'bun:test';
import { isTurnTimeLimit, withoutAccountIds } from './turn-limits';

describe('turn limits', () => {
  it('tells a time limit apart from a person pressing Stop', () => {
    const limit = new AbortController();
    limit.abort(new DOMException('Process task timed out', 'TimeoutError'));
    const stop = new AbortController();
    stop.abort();
    expect(isTurnTimeLimit(limit.signal)).toBe(true);
    expect(isTurnTimeLimit(stop.signal)).toBe(false);
    expect(isTurnTimeLimit(new AbortController().signal)).toBe(false);
  });

  it('hides CLI account ids in notices', () => {
    expect(withoutAccountIds('for codex/codex-account:Y2xpOmNv_dg-1:gpt-6.2-astra — x')).toBe(
      'for codex/gpt-6.2-astra — x',
    );
  });
});
