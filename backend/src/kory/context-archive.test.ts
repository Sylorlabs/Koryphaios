import { describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTEXT_ARCHIVE_LIMITS, ContextArchiveService } from './context-archive';
import { loadConversationToolContext } from './conversation-tool-context';

// Windows does not support Unix-style file permissions (chmod). Node.js
// reports 0o666 for files and 0o777 for directories regardless of the mode
// passed to mkdir/writeFile/chmod, so the 0o600/0o700 assertions below would
// always fail on Windows. Skip them there.
const isWindows = process.platform === 'win32';
async function expectPrivateMode(path: string, expected: number): Promise<void> {
  if (isWindows) return;
  expect((await stat(path)).mode & 0o777).toBe(expected);
}

describe('ContextArchiveService history pruning', () => {
  it('stores complete model-visible images by turn with private files and no archive preview cap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-tool-images-'));
    try {
      const archive = new ContextArchiveService(root);
      const images = [
        { mimeType: 'image/png', data: Buffer.alloc(3_100_000, 7).toString('base64') },
        { mimeType: 'image/jpeg', data: Buffer.from('second image').toString('base64') },
      ];
      await archive.recordToolImages('session', 'answer', 'view_image', images, 'cx_1');

      const restored = new ContextArchiveService(root);
      expect(await restored.listToolImageMessageIds('session')).toEqual(['answer']);
      const refs = await restored.listToolImages('session', 'answer');
      expect(refs.map(({ mimeType }) => mimeType)).toEqual(['image/png', 'image/jpeg']);
      expect(refs[0]).toMatchObject({ toolName: 'view_image', archiveId: 'cx_1' });
      for (const [index, ref] of refs.entries()) {
        expect(await restored.readToolImage('session', 'answer', ref.id)).toEqual(images[index]);
        await expectPrivateMode(
          join(
            root,
            '.koryphaios',
            'sessions',
            'session',
            'tool-images',
            'answer',
            `${ref.id}.image`,
          ),
          0o600,
        );
        expect(await restored.readToolImage('session', 'other-answer', ref.id)).toBeUndefined();
      }
      expect(await restored.listToolImages('other-session', 'answer')).toEqual([]);
      expect(await restored.readToolImage('session', 'answer', '../other')).toBeUndefined();
      restored.beginSessionErasure('session');
      expect(await restored.listToolImages('session', 'answer')).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('replays only active-turn previews and honors tool output hiding after reload', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-active-turn-'));
    try {
      const archive = new ContextArchiveService(root);
      const visible = await archive.record(
        'session',
        'tool_result',
        'read_file visible.ts',
        'visible result',
        false,
        undefined,
        undefined,
        'active',
      );
      const hidden = await archive.record(
        'session',
        'tool_result',
        'read_file hidden.ts',
        'hidden result',
        false,
        undefined,
        undefined,
        'active',
      );
      await archive.record(
        'session',
        'tool_result',
        'read_file other.ts',
        'other branch result',
        false,
        undefined,
        undefined,
        'inactive',
      );
      await archive.setPrunedForAgent('session', hidden, true);
      const context = await loadConversationToolContext({
        archive: new ContextArchiveService(root),
        history: [
          {
            id: 'active',
            sessionId: 'session',
            role: 'assistant',
            content: '',
            createdAt: Date.now(),
          },
        ],
        sessionId: 'session',
      });
      expect(context.size).toBe(1);
      expect(context.get('active')?.full).toContain(
        `[${visible}] read_file visible.ts\nvisible result`,
      );
      expect(context.get('active')?.full).toContain(`[${hidden}] read_file hidden.ts`);
      expect(context.get('active')?.full).not.toContain('hidden result');
      expect(context.get('active')?.full).not.toContain('other branch result');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('assigns unique archive ids to parallel results and restores their conversation owner', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-parallel-'));
    try {
      const archive = new ContextArchiveService(root);
      const ids = await Promise.all(
        ['a.ts', 'b.ts'].map((file) =>
          archive.record(
            'session',
            'tool_result',
            `read_file ${file}`,
            file,
            false,
            undefined,
            undefined,
            'answer-1',
          ),
        ),
      );
      expect(new Set(ids).size).toBe(2);
      const restored = new ContextArchiveService(root);
      for (const [index, id] of ids.entries()) {
        expect(await restored.get('session', id)).toMatchObject({
          messageId: 'answer-1',
          content: ['a.ts', 'b.ts'][index],
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('keeps command input separate from its clipped label across restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-input-'));
    try {
      const secret = `sk-proj-${'A'.repeat(32)}`;
      const command = `bun run verify --filter ${'project-'.repeat(30)} --token ${secret}`;
      const input = JSON.stringify({ command, workdir: '/workspace/app' });
      const archive = new ContextArchiveService(root);
      const id = await archive.record(
        'session',
        'terminal',
        `bash ${input.slice(0, 140)}`,
        'done',
        false,
        input,
      );
      const entry = await new ContextArchiveService(root).get('session', id);

      expect(entry?.content).toBe('done');
      expect(entry?.label.length).toBeLessThanOrEqual(200);
      const restored = JSON.parse(entry!.toolInput!);
      expect(restored.command).toContain('project-'.repeat(30));
      expect(restored.command).toContain('[REDACTED_KEY]');
      expect(restored.command).not.toContain(secret);
      expect(restored.workdir).toBe('/workspace/app');

      const largeId = await archive.record(
        'session',
        'terminal',
        'bash large',
        'done',
        false,
        JSON.stringify({ command: 'x'.repeat(20_000) }),
      );
      const largeEntry = await new ContextArchiveService(root).get('session', largeId);
      expect(Buffer.byteLength(largeEntry!.toolInput!)).toBeLessThanOrEqual(
        CONTEXT_ARCHIVE_LIMITS.previewBytes,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('removes tool context after the edited conversation pivot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-edit-'));
    try {
      const archive = new ContextArchiveService(root);
      const sessionId = 'session';
      const keptId = await archive.record(sessionId, 'tool_result', 'before', 'kept');
      const pivot = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 2));
      await archive.record(sessionId, 'tool_result', 'after', 'removed');

      expect(await archive.truncateAfter(sessionId, pivot)).toBe(1);
      expect((await archive.listRecent(sessionId, 10)).map((entry) => entry.id)).toEqual([keptId]);
      const persisted = await readFile(
        join(root, '.koryphaios', 'sessions', sessionId, 'context-archive.jsonl'),
        'utf8',
      );
      expect(persisted).toContain('kept');
      expect(persisted).not.toContain('removed');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('moves a reversible timeline boundary while keeping new-branch failures visible', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-timeline-'));
    try {
      const archive = new ContextArchiveService(root);
      const retainedId = await archive.record(
        'session',
        'tool_result',
        'read_file retained',
        'retained output',
        false,
      );
      const cutoffTimestamp = Date.now();
      while (Date.now() <= cutoffTimestamp) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const abandonedId = await archive.record(
        'session',
        'tool_result',
        'bash abandoned-failure',
        'failed after the checkpoint',
        true,
      );
      const abandonedTimestamp = (await archive.get('session', abandonedId))!.ts;

      // Default is unbounded: an ordinary failed turn with no later assistant
      // checkpoint remains visible until an actual conversation rewind occurs.
      expect((await archive.listRecent('session', 10)).map((entry) => entry.id)).toEqual([
        retainedId,
        abandonedId,
      ]);

      const boundary = await archive.setTimelineVisibilityBoundary('session', cutoffTimestamp);
      expect(boundary.throughCounter).toBe(1);
      expect((await archive.listRecent('session', 10)).map((entry) => entry.id)).toEqual([
        retainedId,
      ]);
      expect(await archive.get('session', abandonedId)).toBeUndefined();
      expect(await archive.search('session', 'abandoned-failure')).toEqual([]);

      while (Date.now() <= abandonedTimestamp) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const newBranchId = await archive.record(
        'session',
        'tool_result',
        'bash new-branch-failure',
        'new branch failed without an assistant response',
        true,
      );
      expect((await archive.listRecent('session', 10)).map((entry) => entry.id)).toEqual([
        retainedId,
        newBranchId,
      ]);
      expect((await archive.get('session', newBranchId))?.id).toBe(newBranchId);
      expect(
        (await archive.search('session', 'new-branch-failure')).map((entry) => entry.id),
      ).toEqual([newBranchId]);

      const restarted = new ContextArchiveService(root);
      expect(await restarted.getTimelineVisibilityBoundary('session')).toEqual(boundary);
      expect((await restarted.listRecent('session', 10)).map((entry) => entry.id)).toEqual([
        retainedId,
        newBranchId,
      ]);

      // Redo to the later checkpoint re-includes its old tool result and hides
      // the now-abandoned branch created after the rewind.
      await restarted.setTimelineVisibilityBoundary('session', abandonedTimestamp);
      expect((await restarted.listRecent('session', 10)).map((entry) => entry.id)).toEqual([
        retainedId,
        abandonedId,
      ]);
      expect((await restarted.get('session', abandonedId))?.id).toBe(abandonedId);
      expect(await restarted.get('session', newBranchId)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('persists only a bounded redacted preview with truthful metadata across restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-large-'));
    try {
      const secret = `sk-proj-${'A'.repeat(32)}`;
      const tailSentinel = 'RAW-SIX-MEGABYTE-TAIL-MUST-NEVER-PERSIST';
      const content = `authorization=Bearer ${secret}\n${'x'.repeat(6 * 1024 * 1024)}${tailSentinel}`;
      const id = await new ContextArchiveService(root).record(
        'session',
        'tool_result',
        'large build output',
        content,
      );
      const file = join(root, '.koryphaios', 'sessions', 'session', 'context-archive.jsonl');
      const persisted = await readFile(file, 'utf8');
      const reloaded = await new ContextArchiveService(root).get('session', id);
      expect(Buffer.byteLength(persisted)).toBeLessThan(10_000);
      expect(persisted).not.toContain(secret);
      expect(persisted).not.toContain(tailSentinel);
      expect(reloaded?.content).toContain('[REDACTED]');
      expect(reloaded?.content).not.toContain(secret);
      expect(Buffer.byteLength(reloaded?.content ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024);
      expect(reloaded?.originalByteCount).toBe(Buffer.byteLength(content, 'utf8'));
      expect(reloaded?.contentSha256).toBe(createHash('sha256').update(content).digest('hex'));
      expect(reloaded?.truncated).toBe(true);
      expect(reloaded?.redacted).toBe(true);
      await expectPrivateMode(file, 0o600);
      await expectPrivateMode(join(root, '.koryphaios'), 0o700);
      await expectPrivateMode(join(root, '.koryphaios', 'sessions'), 0o700);
      await expectPrivateMode(join(root, '.koryphaios', 'sessions', 'session'), 0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('persists tool failure state across restart without inventing it for legacy rows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-tool-error-'));
    try {
      const archive = new ContextArchiveService(root);
      const failedId = await archive.record(
        'session',
        'tool_result',
        'bash failing-command',
        'command failed',
        true,
      );
      const succeededId = await archive.record(
        'session',
        'tool_result',
        'bash successful-command',
        'command succeeded',
        false,
      );

      const restarted = new ContextArchiveService(root);
      expect((await restarted.get('session', failedId))?.isError).toBe(true);
      expect((await restarted.get('session', succeededId))?.isError).toBe(false);

      const persisted = await readFile(
        join(root, '.koryphaios', 'sessions', 'session', 'context-archive.jsonl'),
        'utf8',
      );
      expect(persisted).toContain('"isError":true');
      expect(persisted).toContain('"isError":false');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('persists explicit run provenance across restart and rejects mismatched refs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-run-ref-'));
    try {
      const runRef = { sessionId: 'session', runId: 'run-1', revision: 3 } as const;
      const archive = new ContextArchiveService(root);
      const id = await archive.record(
        'session',
        'tool_result',
        'run output',
        'output',
        false,
        undefined,
        runRef,
      );

      expect((await new ContextArchiveService(root).get('session', id))?.runRef).toEqual(runRef);
      await expect(
        archive.record('session', 'tool_result', 'wrong session', 'output', false, undefined, {
          sessionId: 'other-session',
          runId: 'run-1',
          revision: 3,
        }),
      ).rejects.toThrow(/invalid run provenance/);
      await expect(
        archive.record('session', 'tool_result', 'bad revision', 'output', false, undefined, {
          sessionId: 'session',
          runId: 'run-1',
          revision: -1,
        } as never),
      ).rejects.toThrow(/invalid run provenance/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('heals legacy directory and file modes without rewriting existing content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-mode-'));
    try {
      const sessionDirectory = join(root, '.koryphaios', 'sessions', 'session');
      const file = join(sessionDirectory, 'context-archive.jsonl');
      await mkdir(sessionDirectory, { recursive: true, mode: 0o775 });
      const original = `${JSON.stringify({
        id: 'cx_0',
        sessionId: 'session',
        ts: 1,
        kind: 'tool_result',
        label: 'legacy',
        content: 'existing content remains byte-for-byte intact',
        originalByteCount: 45,
        contentSha256: createHash('sha256')
          .update('existing content remains byte-for-byte intact')
          .digest('hex'),
        truncated: false,
        redacted: false,
      })}\n`;
      await writeFile(file, original, { mode: 0o664 });
      await chmod(join(root, '.koryphaios'), 0o775);
      await chmod(join(root, '.koryphaios', 'sessions'), 0o775);
      await chmod(sessionDirectory, 0o775);
      await chmod(file, 0o664);

      const entry = await new ContextArchiveService(root).get('session', 'cx_0');

      expect(entry?.content).toBe('existing content remains byte-for-byte intact');
      expect(entry?.isError).toBeUndefined();
      expect(await readFile(file, 'utf8')).toBe(original);
      await expectPrivateMode(join(root, '.koryphaios'), 0o700);
      await expectPrivateMode(join(root, '.koryphaios', 'sessions'), 0o700);
      await expectPrivateMode(sessionDirectory, 0o700);
      await expectPrivateMode(file, 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks late writes during and after deletion, but permits rollback before commit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-erasure-'));
    try {
      const archive = new ContextArchiveService(root);
      archive.beginSessionErasure('session');
      await expect(archive.record('session', 'tool_result', 'late', 'sensitive')).rejects.toThrow(
        /being deleted/,
      );
      archive.cancelSessionErasure('session');
      const id = await archive.record('session', 'tool_result', 'safe', 'stored preview');
      expect((await archive.get('session', id))?.content).toBe('stored preview');
      archive.beginSessionErasure('session');
      archive.completeSessionErasure('session');
      await expect(archive.listRecent('session')).rejects.toThrow(/being deleted/);
      await expect(
        archive.recordUsage('session', {
          used: 1,
          max: 2,
          contextKnown: true,
          ts: Date.now(),
        }),
      ).rejects.toThrow(/being deleted/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('atomically migrates legacy 6MiB raw output to a bounded redacted preview', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-legacy-'));
    try {
      const directory = join(root, '.koryphaios', 'sessions', 'session');
      const file = join(directory, 'context-archive.jsonl');
      await mkdir(directory, { recursive: true });
      const secret = `sk-proj-${'B'.repeat(40)}`;
      const tail = 'LEGACY-RAW-TAIL-MUST-BE-REMOVED';
      const rawContent = `token=${secret}\n${'z'.repeat(6 * 1024 * 1024)}${tail}`;
      await writeFile(
        file,
        `${JSON.stringify({
          id: 'cx_0',
          sessionId: 'session',
          ts: 1,
          kind: 'terminal',
          label: 'legacy terminal',
          content: rawContent,
        })}\n`,
      );

      const archive = new ContextArchiveService(root);
      const migrated = await archive.get('session', 'cx_0');
      const persisted = await readFile(file, 'utf8');

      expect(migrated?.originalByteCount).toBe(Buffer.byteLength(rawContent));
      expect(migrated?.contentSha256).toBe(createHash('sha256').update(rawContent).digest('hex'));
      expect(migrated?.truncated).toBe(true);
      expect(migrated?.redacted).toBe(true);
      expect(persisted).not.toContain(secret);
      expect(persisted).not.toContain(tail);
      expect(Buffer.byteLength(persisted)).toBeLessThan(10_000);
      await expectPrivateMode(file, 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('compacts oversized JSONL deterministically and persists retention metadata', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kory-context-retention-'));
    try {
      const directory = join(root, '.koryphaios', 'sessions', 'session');
      const file = join(directory, 'context-archive.jsonl');
      await mkdir(directory, { recursive: true });
      const content = 'r'.repeat(CONTEXT_ARCHIVE_LIMITS.previewBytes - 64);
      const digest = createHash('sha256').update(content).digest('hex');
      const rows = Array.from({ length: 600 }, (_, index) =>
        JSON.stringify({
          id: `cx_${index}`,
          sessionId: 'session',
          ts: index,
          kind: 'tool_result',
          label: `entry ${index}`,
          content,
          originalByteCount: Buffer.byteLength(content),
          contentSha256: digest,
          truncated: false,
          redacted: false,
        }),
      );
      const timelineVisibility = {
        cutoffTimestamp: 599,
        throughCounter: 599,
        updatedAt: 777,
      };
      rows.push(JSON.stringify({ type: 'timeline_visibility', boundary: timelineVisibility }));
      await writeFile(file, `${rows.join('\n')}\n`);

      const archive = new ContextArchiveService(root);
      const recent = await archive.listRecent('session', 1_000);
      const retention = await archive.getRetention('session');
      const after = await readFile(file, 'utf8');
      const restarted = new ContextArchiveService(root);

      expect(Buffer.byteLength(after)).toBeLessThanOrEqual(CONTEXT_ARCHIVE_LIMITS.durableBytes);
      expect(recent.length).toBeLessThan(600);
      expect(recent.at(-1)?.id).toBe('cx_599');
      expect(retention).toMatchObject({
        droppedEntries: 600 - recent.length,
        retainedEntries: recent.length,
        maxEntries: CONTEXT_ARCHIVE_LIMITS.durableEntries,
        maxBytes: CONTEXT_ARCHIVE_LIMITS.durableBytes,
      });
      expect(after.split('\n')[0]).toContain('"type":"retention"');
      expect(await archive.getTimelineVisibilityBoundary('session')).toEqual(timelineVisibility);
      expect((await restarted.listRecent('session', 1_000)).map((entry) => entry.id)).toEqual(
        recent.map((entry) => entry.id),
      );
      expect(await restarted.getRetention('session')).toEqual(retention);
      expect(await restarted.getTimelineVisibilityBoundary('session')).toEqual(timelineVisibility);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it('binds exact stored images to visible archive entry, owner message and integrity digest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kory-context-visible-image-'));
  try {
    const archive = new ContextArchiveService(root);
    const id = await archive.record(
      'owner',
      'tool_result',
      'view_image a.png',
      'descriptor',
      false,
      undefined,
      undefined,
      'message',
    );
    const exact = {
      mimeType: 'image/png',
      data: Buffer.from('exact model bytes').toString('base64'),
    };
    await archive.recordToolImages('owner', 'message', 'view_image', [exact], id);
    await archive.recordToolImages(
      'owner',
      'other-message',
      'view_image',
      [{ mimeType: 'image/png', data: Buffer.from('foreign').toString('base64') }],
      id,
    );
    expect(await archive.readVisibleToolResultImage('owner', id)).toEqual(exact);
    expect(await archive.readVisibleToolResultImage('other', id)).toBeUndefined();
    expect(await archive.readVisibleToolResultImage('owner', id, 1)).toBeUndefined();
    const [ref] = await archive.listToolImages('owner', 'message');
    await writeFile(
      join(root, '.koryphaios', 'sessions', 'owner', 'tool-images', 'message', `${ref!.id}.image`),
      'tampered',
    );
    expect(await archive.readVisibleToolResultImage('owner', id)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('does not release previously read bytes when the exact private image reference is removed during read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kory-context-image-ref-change-'));
  try {
    const archive = new ContextArchiveService(root);
    const id = await archive.record(
      'owner',
      'tool_result',
      'view_image a.png',
      'descriptor',
      false,
      undefined,
      undefined,
      'message',
    );
    const exact = {
      mimeType: 'image/png',
      data: Buffer.from('exact recorded bytes').toString('base64'),
    };
    await archive.recordToolImages('owner', 'message', 'view_image', [exact], id);
    const [ref] = await archive.listToolImages('owner', 'message');
    const read = archive.readToolImage.bind(archive);
    const delayed = spyOn(archive, 'readToolImage').mockImplementation(async (...args) => {
      const image = await read(...args);
      expect(image).toEqual(exact);
      await rm(
        join(root, '.koryphaios', 'sessions', 'owner', 'tool-images', 'message', `${ref!.id}.json`),
      );
      return image;
    });
    try {
      expect(await archive.readVisibleToolResultImage('owner', id)).toBeUndefined();
    } finally {
      delayed.mockRestore();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
