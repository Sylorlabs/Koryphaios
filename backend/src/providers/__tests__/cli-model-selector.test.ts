import { describe, expect, it } from 'bun:test';
import { CliModelSelector } from '../cli-model-selector';
import { parseQoderModelList } from '../qoder-cli';

describe('CLI selector races', () => {
  function fixture() {
    const probes: Array<(value: string) => void> = [];
    const selector = new CliModelSelector({
      name: 'fixture',
      source: () => ({ revision: 'one' }),
      read: () => new Promise<string>((resolve) => probes.push(resolve)),
      changed: () => {},
      parse: parseQoderModelList,
    });
    const run = () => selector.select({ messages: [], model: 'qoder-premium' });
    return { probes, selector, run };
  }
  for (const latestFirst of [false, true]) {
    it('keeps the newer downgrade with latestFirst=' + latestFirst, async () => {
      const { probes, selector, run } = fixture();
      const older = run();
      const newer = run();
      if (latestFirst) {
        probes[1]('basic');
        expect(await newer).toHaveProperty('error');
        probes[0]('premium');
        expect(await older).toHaveProperty('error');
      } else {
        probes[0]('premium');
        expect(await older).toHaveProperty('modelId', 'premium');
        probes[1]('basic');
        expect(await newer).toHaveProperty('error');
      }
      expect(selector.list().map((m) => m.id)).toEqual(['qoder-basic']);
    });
  }
  it('does not re-advertise a refused model through an outstanding observation', async () => {
    const { probes, selector, run } = fixture();
    const a = run();
    probes[0]('premium');
    const first = await a;
    if ('error' in first) throw new Error(first.error);
    const b = run();
    first.rejected();
    probes[1]('premium');
    expect(await b).toHaveProperty('error');
    expect(selector.list()).toEqual([]);
  });
});
