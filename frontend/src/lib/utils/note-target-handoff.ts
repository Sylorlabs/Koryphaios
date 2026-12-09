/**
 * Hands a note destination to the Notes panel. The panel is loaded on demand,
 * so a link clicked before it exists has to wait for it: a plain window event
 * fired in that gap is simply lost.
 */
import type { NoteLinkTarget } from './kory-link-favicon';

type Receiver = (target: NoteLinkTarget) => void;

let receiver: Receiver | null = null;
let waiting: NoteLinkTarget | null = null;

/** Opens `target` now, or as soon as the Notes panel is ready. Latest wins. */
export function sendNoteTarget(target: NoteLinkTarget): void {
  if (receiver) receiver(target);
  else waiting = target;
}

/** Registers the mounted panel and returns its unsubscribe function. */
export function receiveNoteTargets(next: Receiver): () => void {
  receiver = next;
  const queued = waiting;
  waiting = null;
  if (queued) next(queued);
  return () => {
    if (receiver === next) receiver = null;
  };
}
