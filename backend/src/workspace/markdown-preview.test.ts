import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkspaceMarkdown } from './markdown-preview';

let fixture: string;
let root: string;
beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'kory-md-preview-'));
  root = join(fixture, 'chat');
  await mkdir(root);
});
afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
});

test('reads Markdown from the exact chat checkout by relative and absolute path', async () => {
  const file = join(root, 'Café space.md');
  await writeFile(file, '# Heading\n**bold**');
  const result = { name: 'Café space.md', content: '# Heading\n**bold**' };
  expect(await readWorkspaceMarkdown(root, 'Café space.md')).toEqual(result);
  expect(await readWorkspaceMarkdown(root, file)).toEqual(result);
});
test('refuses outside-workspace files and outside-linked paths', async () => {
  const elsewhere = join(fixture, 'other.md');
  await writeFile(elsewhere, 'Different chat content');
  await expect(readWorkspaceMarkdown(root, elsewhere)).rejects.toMatchObject({ status: 404 });
  await expect(readWorkspaceMarkdown(root, '../other.md')).rejects.toMatchObject({ status: 404 });
  if (process.platform !== 'win32') {
    await symlink(elsewhere, join(root, 'link.md'));
    await expect(readWorkspaceMarkdown(root, 'link.md')).rejects.toMatchObject({ status: 404 });
  }
});
test('rejects directories, non-Markdown, oversized documents and invalid UTF-8', async () => {
  await mkdir(join(root, 'dir.md'));
  await writeFile(join(root, 'file.txt'), 'text');
  await writeFile(join(root, 'large.md'), 'a'.repeat(512 * 1024 + 1));
  await writeFile(join(root, 'binary.md'), Buffer.from([255, 0, 1]));
  await expect(readWorkspaceMarkdown(root, 'dir.md')).rejects.toMatchObject({ status: 404 });
  await expect(readWorkspaceMarkdown(root, 'file.txt')).rejects.toMatchObject({ status: 400 });
  await expect(readWorkspaceMarkdown(root, 'large.md')).rejects.toMatchObject({ status: 413 });
  await expect(readWorkspaceMarkdown(root, 'binary.md')).rejects.toMatchObject({ status: 415 });
});
