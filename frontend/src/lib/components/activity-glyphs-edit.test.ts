import { render } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import { pencilFrame } from './quick-notes';
import ToolActivityIcon from './ToolActivityIcon.svelte';
import type { FeedEntryLocal } from '$lib/types';

it('keeps the lead on the newest stroke and all barrel corners inside the icon for the full loop', () => {
  for (let i = 0; i < 160; i++) {
    const { transform, ink } = pencilFrame(i);
    expect(transform).not.toBe(pencilFrame(i + 1).transform);
    expect(transform).toContain('translate(' + ink[0].slice(1).split('L')[0] + ')');
    for (let j = 1; j < ink.length; j++) {
      expect(ink[j].slice(1).split('L')[0]).toBe(ink[j - 1].split('L').at(-1));
    }
    const [x, y, degrees] = transform.match(/-?[\d.]+/g)!.map(Number);
    const angle = (degrees * Math.PI) / 180;
    for (const h of [-1.54, 1.54]) {
      const u = x + 15.8 * Math.cos(angle) - h * Math.sin(angle);
      const v = y + 15.8 * Math.sin(angle) + h * Math.cos(angle);
      expect(Math.min(x, y, u, v)).toBeGreaterThan(0);
      expect(Math.max(x, y, u, v)).toBeLessThan(24);
    }
  }
  expect(pencilFrame(160)).toBe(pencilFrame(0));
});

it('animates only visible, running edits and restores idle ink on completion', async () => {
  let visible!: (entries: { isIntersecting: boolean }[]) => void;
  let tick!: FrameRequestCallback;
  const cancel = vi.fn();
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => motion);
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof visible) {
        visible = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    tick = fn;
    return 7;
  });
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const entry = {
    id: 'edit',
    type: 'tool_call',
    timestamp: 1,
    text: '',
    agentName: 'Kory',
    agentId: 'kory',
    glowClass: '',
    metadata: { toolCall: { id: 'call', name: 'edit_file', input: { path: 'sample.ts' } } },
  } as FeedEntryLocal;
  try {
    const { container, rerender, unmount } = render(ToolActivityIcon, { entry });
    const pencil = () => container.querySelector('.agi-pencil')?.getAttribute('transform');
    expect(container.querySelector<HTMLElement>('.activity-icon')?.style.width).toBe('20px');
    expect(pencil()).toBe(pencilFrame(0).transform);
    visible([{ isIntersecting: true }]);
    tick(500);
    expect(pencil()).toBe(pencilFrame(16).transform);
    expect(container.querySelector('.agi-ink path')?.getAttribute('d')).toBe(
      pencilFrame(16).ink[0],
    );
    visible([{ isIntersecting: false }]);
    expect(cancel).toHaveBeenCalledWith(7);
    motion.matches = true;
    motion.dispatchEvent(new Event('change'));
    expect(pencil()).toBe(pencilFrame(0).transform);
    motion.matches = false;
    visible([{ isIntersecting: true }]);
    tick(1000);
    expect(pencil()).toBe(pencilFrame(32).transform);
    await rerender({ entry: { ...entry, type: 'tool_result' }, size: 13 });
    expect(pencil()).toBe(pencilFrame(0).transform);
    expect(container.querySelector<HTMLElement>('.activity-icon')?.style.width).toBe('13px');
    unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});
