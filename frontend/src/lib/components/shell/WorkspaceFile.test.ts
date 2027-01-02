import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import WorkspaceFile from './WorkspaceFile.svelte';
import { fileMedia, previewFile } from './workspace-file';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('uses the extension for media files with no system MIME association', () => {
  const source = new File(['abc'], 'clip.MOV');
  const media = fileMedia(source);
  expect(media?.kind).toBe('video');
  expect(media?.blob.type).toBe('video/quicktime');
  expect(media?.blob.size).toBe(source.size);
  expect(fileMedia(new File(['abc'], 'sound.mp3'))?.kind).toBe('audio');
  expect(fileMedia(new File(['abc'], 'unfamiliar'))).toBeUndefined();
});

it('shows local markup as text, including when an image fails to decode', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
  const release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const file = new File(['<h1>read me</h1>'], 'test.png');
  const view = render(WorkspaceFile, { file, active: true });
  await fireEvent.error(await view.findByAltText(file.name));
  expect(await view.findByText('<h1>read me</h1>')).toBeTruthy();
  expect(view.container.querySelector('h1')).toBeNull();
  expect(release).toHaveBeenCalledWith('blob:test');
});

it('creates media only for a visited tab, pauses when hidden and releases on close', async () => {
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:clip');
  const release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const file = new File(['clip'], 'test.mp4');
  const view = render(WorkspaceFile, { file, active: false });
  expect(create).not.toHaveBeenCalled();
  await view.rerender({ active: true });
  const video = await view.findByLabelText('test.mp4', { selector: 'video' });
  expect(video.getAttribute('src')).toBe('blob:clip');
  await view.rerender({ active: false });
  await waitFor(() => expect(pause).toHaveBeenCalled());
  await view.rerender({ active: true });
  expect(create).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  view.unmount();
  expect(release).toHaveBeenCalledWith('blob:clip');
});

it('bounds binary data, parses UTF-16 and handles empty files', async () => {
  const binary = await previewFile(new File([new Uint8Array(8000)], 'dump'));
  expect(binary.format).toBe('Bytes');
  expect(binary.truncated).toBe(true);
  expect(binary.content.split('\n')).toHaveLength(256);
  const unicode = new File([new Uint8Array([255, 254, 104, 0, 105, 0])], 'name');
  expect((await previewFile(unicode)).content).toBe('hi');
  const view = render(WorkspaceFile, { file: new File([], 'blank.txt'), active: true });
  expect(await view.findByText('This file is empty.')).toBeTruthy();
});

it('does not mistake a partial Unicode character at the size limit for binary data', async () => {
  const sample = 'a'.repeat(512 * 1024 - 1);
  const preview = await previewFile(new File([sample + '🌍'], 'text'));
  expect(preview).toEqual({ format: 'Text', content: sample, truncated: true });
});

it('renders Markdown headings and bold, with an explicit source toggle', async () => {
  const file = new File(['# Heading\n\n**bold**\n\n<script>not executable</script>'], 'Guide.MD');
  const view = render(WorkspaceFile, { file, active: true });
  expect(await view.findByRole('heading', { name: 'Heading' })).toBeTruthy();
  expect(view.container.querySelector('strong')?.textContent).toBe('bold');
  expect(view.container.querySelector('script')).toBeNull();
  await fireEvent.click(view.getByRole('button', { name: 'Source' }));
  expect(view.container.querySelector('pre')?.textContent).toContain('# Heading');
  await fireEvent.click(view.getByRole('button', { name: 'Preview' }));
  expect(await view.findByRole('heading', { name: 'Heading' })).toBeTruthy();
});
