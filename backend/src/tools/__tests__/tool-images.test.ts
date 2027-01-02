import { describe, expect, test } from 'bun:test';
import { toolResultDisplayImages, withoutToolImages } from '../tool-images';

const smallPng = Buffer.from('tiny-png-bytes').toString('base64');

describe('toolResultDisplayImages', () => {
  test('passes bounded images through for chat display', () => {
    const out = toolResultDisplayImages({
      isError: false,
      images: [{ mimeType: 'image/png', data: smallPng }],
    });
    expect(out).toEqual([{ mimeType: 'image/png', data: smallPng }]);
  });

  test('errored results never display images', () => {
    expect(
      toolResultDisplayImages({
        isError: true,
        images: [{ mimeType: 'image/png', data: smallPng }],
      }),
    ).toEqual([]);
  });

  test('oversized images are dropped instead of bloating the chat payload', () => {
    const huge = Buffer.alloc(4_000_000, 7).toString('base64');
    expect(
      toolResultDisplayImages({
        isError: false,
        images: [{ mimeType: 'image/png', data: huge }],
      }),
    ).toEqual([]);
  });

  test('non-image mime types are rejected by validation', () => {
    expect(
      toolResultDisplayImages({
        isError: false,
        images: [{ mimeType: 'image/svg+xml', data: smallPng }],
      }),
    ).toEqual([]);
  });

  test('missing images yield an empty list', () => {
    expect(toolResultDisplayImages({ isError: false })).toEqual([]);
  });
});

describe('withoutToolImages', () => {
  test('strips images but keeps the text result intact', () => {
    const stripped = withoutToolImages({
      callId: '1',
      name: 'view_image',
      output: '{"path":"/x.png"}',
      isError: false,
      durationMs: 5,
      images: [{ mimeType: 'image/png', data: smallPng }],
    });
    expect(stripped).toEqual({
      callId: '1',
      name: 'view_image',
      output: '{"path":"/x.png"}',
      isError: false,
      durationMs: 5,
    });
  });
});
