import { render } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import NoteIcon from './NoteIcon.svelte';

describe('NoteIcon', () => {
  it('renders curated built in icons with the shared Lucide icon set', () => {
    const { container } = render(NoteIcon, {
      props: { icon: { kind: 'builtin', value: '📄', label: 'Document' }, size: 18 },
    });

    expect(container.querySelector('.note-icon svg')).not.toBeNull();
    expect(container.querySelector('.note-icon .emoji')).toBeNull();
    expect(container.querySelector('.note-icon')).toHaveAttribute('aria-label', 'Document');
  });

  it('preserves user selected emoji with a consistent bounded size', () => {
    const { container } = render(NoteIcon, {
      props: { icon: { kind: 'emoji', value: '🧑🏽‍💻', label: 'Code' }, size: 18 },
    });
    const emoji = container.querySelector('.note-icon .emoji');

    expect(emoji).toHaveTextContent('🧑🏽‍💻');
    expect(emoji).toHaveStyle({ fontSize: '16.2px' });
    expect(container.querySelector('.note-icon')).toHaveAttribute('aria-label', 'Code');
  });

  it('renders uploaded images and falls back to the app document icon for invalid values', () => {
    const image = render(NoteIcon, {
      props: { icon: { kind: 'image', value: 'data:image/png;base64,aGVsbG8=' } },
    });
    expect(image.container.querySelector('.note-icon img')).not.toBeNull();
    image.unmount();

    const fallback = render(NoteIcon, { props: { icon: { kind: 'emoji', value: 'not emoji' } } });
    expect(fallback.container.querySelector('.note-icon svg')).not.toBeNull();
    expect(fallback.container.querySelector('.note-icon')?.textContent).not.toContain('not emoji');
  });
});
