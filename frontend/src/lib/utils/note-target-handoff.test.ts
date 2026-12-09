import { describe, expect, it, vi } from 'vitest';
import { receiveNoteTargets, sendNoteTarget } from './note-target-handoff';

describe('note target handoff', () => {
  it('holds the latest destination until the Notes panel is ready', () => {
    sendNoteTarget({ id: 'first' });
    sendNoteTarget({ id: 'second' });
    const receiver = vi.fn();
    const stop = receiveNoteTargets(receiver);
    expect(receiver.mock.calls).toEqual([[{ id: 'second' }]]);

    sendNoteTarget({ title: 'Live' });
    expect(receiver).toHaveBeenLastCalledWith({ title: 'Live' });
    stop();

    sendNoteTarget({ id: 'while-closed' });
    expect(receiver).toHaveBeenCalledTimes(2);
    receiveNoteTargets(receiver)();
    expect(receiver).toHaveBeenLastCalledWith({ id: 'while-closed' });
  });
});
