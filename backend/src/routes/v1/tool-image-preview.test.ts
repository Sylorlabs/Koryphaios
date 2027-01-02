import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Elysia } from 'elysia';
import { getContextArchive, initContextArchive } from '../../kory/context-archive';
import { setContext } from '../../context';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { errorHandler } from '../../middleware/error-handling';
import { sessionRoutes } from './sessions';

describe('authenticated session tool image preview', () => {
  let root: string;
  let token: string;
  let authId: string;
  let archiveId: string;
  let visible = true;
  let ownerExists = true;
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aChsAAAAASUVORK5CYII=',
    'base64',
  );
  const app = new Elysia().onError(errorHandler).use(sessionRoutes);
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'kory-image-preview-'));
    const archive = initContextArchive(root);
    archiveId = await archive.record(
      'owner',
      'tool_result',
      'view_image screenshot.png',
      'preview descriptor',
      false,
      undefined,
      undefined,
      'answer',
    );
    await archive.recordToolImages(
      'owner',
      'answer',
      'view_image',
      [{ mimeType: 'image/png', data: bytes.toString('base64') }],
      archiveId,
    );
    const unrelated = await archive.record(
      'owner',
      'tool_result',
      'view_image other.png',
      'other',
      false,
      undefined,
      undefined,
      'other-answer',
    );
    await archive.recordToolImages(
      'owner',
      'other-answer',
      'view_image',
      [{ mimeType: 'image/png', data: Buffer.from('other').toString('base64') }],
      unrelated,
    );
    setContext({
      sessions: {
        get: async (id: string) =>
          id === 'other' || (id === 'owner' && ownerExists) ? { id } : null,
      },
      messages: {
        getActiveLineageMessage: async (id: string, messageId: string) =>
          visible && id === 'owner' && messageId === 'answer'
            ? { id: messageId, sessionId: id }
            : undefined,
      },
    } as never);
    const auth = localAuth.createSession(['*']);
    authId = auth.sessionId;
    token = buildLocalBearerToken(auth);
  });
  afterAll(async () => {
    localAuth.revokeSession(authId);
    await rm(root, { recursive: true, force: true });
  });
  function request(id: string, pinned?: string, authenticated = true, selectedArchive = archiveId) {
    return new Request(`http://localhost/api/sessions/${id}/context/${selectedArchive}/image`, {
      headers: {
        ...(authenticated ? { authorization: token } : {}),
        ...(pinned ? { 'x-koryphaios-session': pinned } : {}),
      },
    });
  }
  test('returns only the exact recorded agent-visible bytes with private no-store response', async () => {
    const response = await app.handle(request('owner', 'owner'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });
  test('refuses anonymous, missing or mismatched chat identity, sibling chat and hidden lineage', async () => {
    for (const [input, status] of [
      [request('owner', 'owner', false), 401],
      [request('owner'), 400],
      [request('owner', 'other'), 400],
      [request('other', 'other'), 404],
      [request('missing', 'missing'), 404],
    ] as const)
      expect((await app.handle(input)).status).toBe(status);
    visible = false;
    try {
      expect((await app.handle(request('owner', 'owner'))).status).toBe(404);
    } finally {
      visible = true;
    }
  });

  test('rejects a correctly signed scoped token even with the caller-selected session header', async () => {
    const scoped = localAuth.createSession(['sessions:read']);
    try {
      const input = request('owner', 'owner');
      input.headers.set('authorization', buildLocalBearerToken(scoped));
      expect((await app.handle(input)).status).toBe(403);
    } finally {
      localAuth.revokeSession(scoped.sessionId);
    }
  });

  test('refuses returning bytes if the session or active lineage changes during the read', async () => {
    const archive = getContextArchive()!;
    const read = archive.readVisibleToolResultImage.bind(archive);
    for (const invalidate of [
      () => {
        visible = false;
      },
      () => {
        ownerExists = false;
      },
    ]) {
      const delayed = spyOn(archive, 'readVisibleToolResultImage').mockImplementation(
        async (...args) => {
          const image = await read(...args);
          expect(image?.data).toBe(bytes.toString('base64'));
          invalidate();
          return image;
        },
      );
      try {
        const response = await app.handle(request('owner', 'owner'));
        expect(response.status).toBe(404);
        expect(response.headers.get('content-type')).not.toBe('image/png');
      } finally {
        delayed.mockRestore();
        visible = true;
        ownerExists = true;
      }
    }
  });

  test('refuses bytes when the original wildcard bearer is revoked during the read', async () => {
    const caller = localAuth.createSession(['*']);
    const input = request('owner', 'owner');
    input.headers.set('authorization', buildLocalBearerToken(caller));
    const archive = getContextArchive()!;
    const read = archive.readVisibleToolResultImage.bind(archive);
    const delayed = spyOn(archive, 'readVisibleToolResultImage').mockImplementation(
      async (...args) => {
        const image = await read(...args);
        expect(image?.data).toBe(bytes.toString('base64'));
        expect(localAuth.revokeSession(caller.sessionId)).toBe(true);
        return image;
      },
    );
    try {
      const response = await app.handle(input);
      expect(response.status).toBe(401);
      expect(response.headers.get('content-type')).not.toBe('image/png');
    } finally {
      delayed.mockRestore();
      localAuth.revokeSession(caller.sessionId);
    }
  });

  test('refuses returning bytes if the archive timeline is rewound during the read', async () => {
    const archive = getContextArchive()!;
    const read = archive.readVisibleToolResultImage.bind(archive);
    const delayed = spyOn(archive, 'readVisibleToolResultImage').mockImplementation(
      async (...args) => {
        const image = await read(...args);
        expect(image?.data).toBe(bytes.toString('base64'));
        await archive.setTimelineVisibilityBoundary('owner', 0);
        return image;
      },
    );
    try {
      const response = await app.handle(request('owner', 'owner'));
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).not.toBe('image/png');
    } finally {
      delayed.mockRestore();
    }
  });
});
