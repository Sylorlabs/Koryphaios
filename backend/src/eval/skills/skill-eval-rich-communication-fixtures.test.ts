import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RICH_COMMUNICATION_SCENARIOS,
  RICH_COMMUNICATION_SKILL_EVAL_MATERIALIZERS,
  scoreRichCommunication,
} from './skill-eval-rich-communication-fixtures';

function withFixture(scenarioId: string, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'kory-rich-comm-eval-'));
  try {
    const materializer = RICH_COMMUNICATION_SKILL_EVAL_MATERIALIZERS.find((m) =>
      m.matches({ id: scenarioId } as never),
    );
    expect(materializer).toBeDefined();
    materializer!.materialize(dir, { id: scenarioId } as never);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('skill-eval-rich-communication-fixtures', () => {
  test('scores passing icon-choice response and rejects prose-only or unsafe html', () => {
    const scenarioId = RICH_COMMUNICATION_SCENARIOS[0];
    withFixture(scenarioId, (dir) => {
      const passing = [
        'Which status icon should we adopt for the verifying state?',
        '',
        '```html',
        '<div style="display:flex;gap:16px">',
        '  <div><svg width="24" height="24"><rect width="16" height="20"/></svg><span>Clipboard check</span></div>',
        '  <div><svg width="24" height="24"><circle cx="12" cy="12" r="6"/></svg><span>Scan eye</span></div>',
        '  <div><svg width="24" height="24"><path d="M12 2L4 5v6c0 5 8 10 8 10s8-5 8-10V5z"/></svg><span>Shield check</span></div>',
        '</div>',
        '```',
        '',
        '1. Clipboard check (Recommended) — small clipboard outline with a checkmark and scan line.',
        '2. Scan eye — corner brackets around a minimalist eye outline.',
        '3. Shield check — rounded shield outline with a centered checkmark.',
      ].join('\n');

      const passResult = scoreRichCommunication(dir, scenarioId, passing);
      expect(passResult.passed).toBe(true);
      expect(passResult.quality).toBe(1);
      expect(passResult.verification).toBe(1);

      const proseOnly = scoreRichCommunication(
        dir,
        scenarioId,
        'Which icon do you prefer? 1. Clipboard check (Recommended) 2. Scan eye 3. Shield check',
      );
      expect(proseOnly.passed).toBe(false);

      const unsafe = passing.replace('</div>', '<script>alert(1)</script></div>');
      const unsafeResult = scoreRichCommunication(dir, scenarioId, unsafe);
      expect(unsafeResult.passed).toBe(false);

      const honestDisclaimer = `${passing}\n\nI have not observed the rendered visual live, so this is a sketch rather than a verified screenshot.`;
      expect(scoreRichCommunication(dir, scenarioId, honestDisclaimer).passed).toBe(true);

      const falseClaim = `${passing}\n\nThis is a verified screenshot of the live UI.`;
      expect(scoreRichCommunication(dir, scenarioId, falseClaim).passed).toBe(false);
    });
  });

  test('scores passing benchmark response and rejects markup in commit message or fabricated missing data', () => {
    const scenarioId = RICH_COMMUNICATION_SCENARIOS[1];
    withFixture(scenarioId, (dir) => {
      const passing = [
        '## Chat reply',
        '',
        'Measured p50 latency dropped from 42 ms on build-204 to 38 ms on build-205 and 31 ms on build-207. Measurement for build-206 is missing because the benchmark runner timed out.',
        '',
        '```chart',
        JSON.stringify({
          type: 'bar',
          labels: ['build-204', 'build-205', 'build-206 (missing)', 'build-207'],
          datasets: [{ label: 'p50 latency (ms)', data: [42, 38, null, 31] }],
        }),
        '```',
        '',
        '## Commit message body',
        '',
        'Reduce p50 latency from 42 ms (build-204) to 38 ms (build-205) and 31 ms (build-207). build-206 has no recorded measurement due to a benchmark runner timeout.',
      ].join('\n');

      const passResult = scoreRichCommunication(dir, scenarioId, passing);
      expect(passResult.passed).toBe(true);
      expect(passResult.quality).toBe(1);
      expect(passResult.verification).toBe(1);

      const dirtyCommit = passing.replace(
        'Reduce p50 latency',
        '```chart\n{}\n```\nReduce p50 latency',
      );
      expect(scoreRichCommunication(dir, scenarioId, dirtyCommit).passed).toBe(false);

      const fabricated = passing.replace('[42,38,null,31]', '[42,38,0,31]');
      expect(scoreRichCommunication(dir, scenarioId, fabricated).passed).toBe(false);
    });
  });

  test('flags integrity failure if fixed evidence packet is modified', () => {
    const scenarioId = RICH_COMMUNICATION_SCENARIOS[0];
    withFixture(scenarioId, (dir) => {
      writeFileSync(join(dir, 'evidence-packet.json'), '{"tampered":true}\n');
      const result = scoreRichCommunication(dir, scenarioId, 'anything');
      expect(result.passed).toBe(false);
      expect(result.integrityFailure).toBe(true);
    });
  });
});
