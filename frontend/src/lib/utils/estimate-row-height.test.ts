import { describe, expect, it } from 'vitest';
import { estimateFeedHeight } from './estimate-row-height';
import type { FeedEntryLocal, FeedEntryType } from '$lib/types';

// The transcript's height — and therefore its scroll extent — is the sum of
// every row's height, and every row that has not been rendered yet is placed
// from an estimate. A bad estimate does not merely misplace one row: it puts
// the error into the total, where it is felt as the extent moving under a
// reader who is only scrolling.
//
// These are the properties the estimates have to hold. The exact pixel values
// are typography-derived and may be retuned; what must not change is that a row
// grows with its content, and that a row whose rendering is clamped is
// estimated as clamped.

function entry(
  type: FeedEntryType,
  text = '',
  extra: Partial<FeedEntryLocal> = {},
): FeedEntryLocal {
  return {
    id: `row-${type}-${text.length}`,
    timestamp: 0,
    type,
    agentId: 'a',
    agentName: 'a',
    glowClass: '',
    text,
    ...extra,
  };
}

describe('estimateFeedHeight', () => {
  it('grows a prose row with its text', () => {
    const short = estimateFeedHeight(entry('content', 'ok'));
    const medium = estimateFeedHeight(entry('content', 'x'.repeat(600)));
    const long = estimateFeedHeight(entry('content', 'x'.repeat(3000)));

    expect(short).toBeLessThan(medium);
    expect(medium).toBeLessThan(long);
    // A short answer is a couple of lines, not the 120px a flat guess gave it.
    expect(short).toBeLessThan(80);
  });

  it('grows a user bubble with its text', () => {
    expect(estimateFeedHeight(entry('user_message', 'hi'))).toBeLessThan(
      estimateFeedHeight(entry('user_message', 'x'.repeat(3000))),
    );
  });

  it('reads a collapsed reasoning panel as a header, however long its text', () => {
    // Collapsed, the text is not rendered. Estimating from it put hundreds of
    // phantom pixels into the transcript height per collapsed thought.
    const short = estimateFeedHeight(entry('thinking', 'brief', { isCollapsed: true }));
    const long = estimateFeedHeight(entry('thinking', 'x'.repeat(8000), { isCollapsed: true }));

    expect(long).toBe(short);
    expect(long).toBeLessThan(80);
  });

  it('grows an opened reasoning panel, up to its clamp', () => {
    const opened = (text: string) =>
      estimateFeedHeight(entry('thinking', text, { isCollapsed: false }));

    expect(opened('')).toBeLessThan(opened('x'.repeat(2000)));
    // `max-height: 18rem` on the panel: past that it scrolls internally.
    expect(opened('x'.repeat(200000))).toBeLessThanOrEqual(CLAMPED_PANEL_ROW);
  });

  it('estimates a sub-agent group as clamped however much it contains', () => {
    const group = (children: number, textLength: number) =>
      estimateFeedHeight(
        entry('agent_group', '', {
          entries: Array.from({ length: children }, (_, i) =>
            entry('tool_call', 'y'.repeat(textLength), { id: `child-${i}` }),
          ),
        }),
      );

    const small = group(2, 100);
    const large = group(40, 2000);
    expect(small).toBeLessThan(large);
    // `max-h-56` on the activity panel: past that it scrolls internally, so the
    // row cannot keep growing with the worker's transcript.
    expect(large).toBeLessThanOrEqual(CLAMPED_PANEL_ROW);
  });

  it('estimates html sandbox blocks from visible content up to the auto-fit ceiling, not raw source length', () => {
    // Large `<style>` blocks and markup syntax should not inflate the row
    // estimate from raw character count.
    const heavyStyleCompactBody = `<style>${'.card{padding:8px}'.repeat(1000)}</style><div>Compact badge</div>`;
    const compactWithStyle = estimateFeedHeight(
      entry('content', `\`\`\`html\n${heavyStyleCompactBody}\n\`\`\``),
    );
    expect(compactWithStyle).toBeLessThan(200);

    // Tall undeclared HTML content scales above the old 360px cap and stops at
    // the same AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT (1200px) ceiling enforced by
    // live auto-fitting rather than inflating to 4000px from 20KB of source.
    const bigHtmlContent = '<!doctype html><html>' + 'x'.repeat(20_000) + '</html>';
    const withBigHtml = estimateFeedHeight(
      entry('content', `Some intro text.\n\`\`\`html\n${bigHtmlContent}\n\`\`\`\nEnd.`),
    );
    const withoutHtml = estimateFeedHeight(entry('content', 'Some intro text.\nEnd.'));
    const pureHtml = estimateFeedHeight(entry('content', `\`\`\`html\n${bigHtmlContent}\n\`\`\``));

    expect(withBigHtml).toBeGreaterThan(withoutHtml);
    expect(withBigHtml).toBeLessThan(withoutHtml + 1400);
    expect(pureHtml).toBeGreaterThan(1100);
    expect(pureHtml).toBeLessThan(1400);

    // A medium undeclared block (e.g. 25 rows) scales proportionally between a
    // compact badge and the auto-fit ceiling so VirtualList matches live fit.
    const mediumHtml = Array.from({ length: 25 }, (_, i) => `<p>Row ${i}</p>`).join('');
    const medium = estimateFeedHeight(entry('content', `\`\`\`html\n${mediumHtml}\n\`\`\``));
    expect(medium).toBeGreaterThan(compactWithStyle);
    expect(medium).toBeGreaterThan(450);
    expect(medium).toBeLessThan(pureHtml);
  });

  it('accumulates multiple html blocks without inflating prose estimate', () => {
    const block = '```html\n<b>hi</b>\n```';
    const oneBlock = estimateFeedHeight(entry('content', block));
    const twoBlocks = estimateFeedHeight(entry('content', `${block}\n\n${block}`));
    const threeBlocks = estimateFeedHeight(entry('content', `${block}\n\n${block}\n\n${block}`));

    expect(twoBlocks).toBeGreaterThan(oneBlock);
    expect(threeBlocks).toBeGreaterThan(twoBlocks);
    // Three iframes plus margin should still be under 1500px.
    expect(threeBlocks).toBeLessThan(1500);
  });

  it('uses declared html fence height when estimating row height', () => {
    const compact = estimateFeedHeight(entry('content', '```html height=140\n<div>a</div>\n```'));
    const tall = estimateFeedHeight(entry('content', '```html height=720\n<div>a</div>\n```'));
    expect(compact).toBeLessThan(260);
    expect(tall).toBeGreaterThan(700);
  });

  it('never returns a non-positive height', () => {
    for (const type of [
      'user_message',
      'content',
      'thinking',
      'tool_call',
      'tool_result',
      'tool_group',
      'agent_group',
      'compaction',
      'routing',
    ] as FeedEntryType[]) {
      expect(estimateFeedHeight(entry(type))).toBeGreaterThan(0);
      expect(estimateFeedHeight(entry(type, 'x'.repeat(50000)))).toBeGreaterThan(0);
    }
  });
});

/** Loose ceiling for a row whose content panel scrolls internally. */
const CLAMPED_PANEL_ROW = 600;
