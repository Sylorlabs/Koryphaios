import { describe, expect, test } from 'bun:test';
import { OutputLoopDetector, detectOutputLoop } from './output-loop-detector';

describe('output loop detector', () => {
  test('detects one token repeated ten times', () => {
    expect(detectOutputLoop('the '.repeat(10))).toEqual({
      unitLength: 4,
      repetitions: 10,
    });
  });

  test('detects an exact phrase repeated ten times', () => {
    const phrase = 'the beer was cold';
    expect(detectOutputLoop(Array.from({ length: 10 }, () => phrase).join(' '))).toEqual({
      unitLength: phrase.length + 1,
      repetitions: 10,
    });
  });

  test('detects a loop after unrelated leading output', () => {
    expect(detectOutputLoop(`Here is the answer:\n${'same '.repeat(10)}`)).toMatchObject({
      unitLength: 5,
      repetitions: 10,
    });
  });

  test('does not stop ordinary prose with fewer than ten repeats', () => {
    expect(detectOutputLoop('the '.repeat(9))).toBeNull();
    expect(detectOutputLoop('the beer was cold and the beer was cold')).toBeNull();
    expect(detectOutputLoop('aaaaaaaaaa')).toBeNull();
  });

  test('requires the repeated phrase to reach the end of the stream', () => {
    expect(detectOutputLoop(`${'the '.repeat(10)}finished`)).toEqual({
      unitLength: 4,
      repetitions: 10,
    });
  });

  test('finds the same stop point as a full rescan after every character', () => {
    // The definition, written the slow way: only usable on short inputs.
    const rescan = (text: string) => {
      for (let end = 1; end <= text.length; end++) {
        if (/\s/.test(text[end - 1]!)) continue;
        const tokens = [...text.slice(0, end).matchAll(/\S+/g)];
        for (let size = 1; size * 10 <= tokens.length; size++) {
          const tail = tokens.slice(-size * 10);
          if (tail.every((token, i) => token[0] === tail[i % size]![0])) {
            return { accepted: end, unitLength: tail[size]!.index - tail[0]!.index };
          }
        }
      }
      return null;
    };
    let seed = 7;
    const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
    let looped = 0;
    for (let run = 0; run < 150; run++) {
      const unit = Array.from({ length: 1 + random(4) }, () => ['a', 'b', 'ab', 'é—'][random(4)]!);
      let text = random(2) ? 'lead in ' : '';
      for (let repeat = 0; repeat < 6 + random(8); repeat++) {
        text += unit.join(' ') + (random(5) ? ' ' : '\n\n');
        if (!random(12)) text += 'b ';
      }
      const detector = new OutputLoopDetector();
      let consumed = 0;
      let actual: { accepted: number; unitLength: number } | null = null;
      while (!actual && consumed < text.length) {
        const chunk = text.slice(consumed, consumed + 1 + random(9));
        const result = detector.push(chunk);
        if (result.detection) {
          actual = {
            accepted: consumed + result.accepted,
            unitLength: result.detection.unitLength,
          };
        }
        consumed += chunk.length;
      }
      const expected = rescan(text);
      if (expected) looped++;
      expect(actual).toEqual(expected);
    }
    expect(looped).toBeGreaterThan(20);
  });

  test('only counts repetitions that fit in the window', () => {
    const phrase = (chars: number) => `${'x'.repeat(chars - 1)} `;
    expect(detectOutputLoop(phrase(4000).repeat(10))).toMatchObject({ unitLength: 4000 });
    expect(detectOutputLoop(phrase(5000).repeat(10))).toBeNull();
  });

  // Rescanning the window per character held the event loop for over a minute
  // and got the backend killed by its watchdog.
  test('screens a long non-repeating stream without holding the event loop', () => {
    const text = Array.from({ length: 40_000 }, (_, i) => `w${i.toString(36)} —`).join(' ');
    const detector = new OutputLoopDetector();
    const started = performance.now();
    for (let at = 0; at < text.length; at += 20_000) {
      expect(detector.push(text.slice(at, at + 20_000)).detection).toBeNull();
    }
    // About 400 KB; the rescanning version needed many minutes for this.
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 10_000);
});
