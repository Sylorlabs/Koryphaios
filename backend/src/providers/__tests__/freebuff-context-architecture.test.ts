import { describe, expect, it } from 'bun:test';
import {
  buildFreebuffPtyTurn,
  formatFreebuffContinuation,
  freebuffPromptReceiptMatches,
  sanitizeFreebuffPasteText,
} from '../freebuff-cli';

describe('Freebuff cross-provider context architecture', () => {
  it('keeps multi-paragraph messages atomic when trimming to fit a smaller window', () => {
    const multiParagraphOld =
      'OLD_MSG_START\n\nParagraph two of old message\n\nParagraph three of old message\n\nOLD_MSG_END';
    const bigMiddle = `MIDDLE_PADDING\n\n${'x'.repeat(24_000)}`;
    const recent = 'RECENT_START\n\nKeep paragraph two intact\n\nRECENT_END';
    const turn = buildFreebuffPtyTurn(
      'system instructions',
      [
        { role: 'user', content: multiParagraphOld },
        { role: 'assistant', content: bigMiddle },
        { role: 'user', content: recent },
      ],
      18_000,
    );
    expect(turn.prompt).toContain('USER: RECENT_START\n\nKeep paragraph two intact\n\nRECENT_END');
    expect(turn.prompt).not.toContain('Paragraph two of old message');
    expect(turn.prompt).toContain('earlier messages omitted');
  });

  it('preserves cross-provider tool_use and tool_result blocks cleanly', () => {
    const turn = buildFreebuffPtyTurn('system', [
      { role: 'user', content: 'Check the config file.' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will inspect it.' },
          {
            type: 'tool_use',
            toolCallId: 'tc_1',
            toolName: 'read_file',
            toolInput: { path: 'src/config.ts' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'tc_1',
            toolName: 'read_file',
            toolOutput: 'export const port = 3000;',
          },
          {
            type: 'tool_result',
            toolCallId: 'tc_2',
            toolName: 'bash',
            isError: true,
            toolOutput: 'exit code 1',
          },
        ],
      },
      { role: 'user', content: 'Continue fixing it.' },
    ]);
    expect(turn.prompt).toContain('[Tool call: read_file] {"path":"src/config.ts"}');
    expect(turn.prompt).toContain('[Tool result (read_file)] export const port = 3000;');
    expect(turn.prompt).toContain('[Tool result (bash) ERROR] exit code 1');
  });

  it('scopes live PTY image attachments to the latest user turn only', () => {
    const turn = buildFreebuffPtyTurn('system', [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Earlier screenshot from another provider' },
          {
            type: 'image',
            imageData: 'aW1hZ2Ux',
            imageMimeType: 'image/svg+xml',
          },
        ],
      },
      { role: 'assistant', content: 'Saw the diagram.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Now look at this PNG.' },
          {
            type: 'image',
            imageData: 'cGl4ZWxz',
            imageMimeType: 'image/png',
          },
        ],
      },
    ]);
    expect(turn.prompt).toContain('[Earlier attached image omitted]');
    expect(turn.prompt).toContain('[Attached image 1]');
    expect(turn.images).toHaveLength(1);
    expect(turn.images[0]?.mimeType).toBe('image/png');
  });

  it('sanitizes CRLF and bracketed-paste control sequences before transport', () => {
    const raw = 'line1\r\nline2\rline3\x1b[201~injected\x1b[200~more';
    expect(sanitizeFreebuffPasteText(raw)).toBe('line1\nline2\nline3injectedmore');
    const turn = buildFreebuffPtyTurn('sys\r\nheader', [
      { role: 'user', content: `output:\r\n\x1b[201~done` },
    ]);
    expect(turn.prompt).not.toContain('\r');
    expect(turn.prompt).not.toContain('\x1b[201~');
    expect(turn.prompt).not.toContain('\x1b[200~');
  });

  it('accepts tiny code-point normalization drift in paste receipt while rejecting stale counts', () => {
    // Emoji / CRLF drift: prompt length 10,020 vs TUI reporting 9,990 (0.3% diff)
    expect(freebuffPromptReceiptMatches('Pasted text (9,990 chars)', 10_020)).toBe(true);
    // Stale receipt: 1,000 vs 3,000 (67% diff) must still fail
    expect(freebuffPromptReceiptMatches('Pasted text (1,000 chars)', 3_000)).toBe(false);
    // Wrong compact form: 12k vs 7,500 must still fail
    expect(freebuffPromptReceiptMatches('📄 12k chars', 7_500)).toBe(false);
  });

  it('formats structured continuation state by dropping oldest complete steps first', () => {
    const formatted = formatFreebuffContinuation(
      [
        { kind: 'tool', text: '[tool read_file] step-one-old' },
        { kind: 'text', text: 'Middle summary that stays intact.' },
        { kind: 'tool', text: '[tool edit_file] step-three-latest' },
      ],
      80,
    );
    expect(formatted).toContain('omitted');
    expect(formatted).toContain('Middle summary that stays intact.');
    expect(formatted).toContain('[tool edit_file] step-three-latest');
    expect(formatted).not.toContain('step-one-old');
  });
});
