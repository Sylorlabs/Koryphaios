// Dictation follows the caret. Voice mode is not a composer-only feature: while
// the push-to-talk key is held, the transcript lands in whatever text field the
// user was typing in, so a chat title, a note body, or an answer field can be
// filled by voice. The composer stays the fallback when no other field holds the
// caret.
//
// The target is captured when the hold starts, because a capture can outlive
// the caret: focus may move while the microphone opens, and the release
// transcription arrives after the key is up.

/** A text field that can receive a transcript, plus where its caret was. */
export type DictationTarget = {
  element: HTMLElement;
  /** Caret bounds for an input or textarea. Null for a contenteditable host. */
  start: number | null;
  end: number | null;
  /** Saved DOM selection for a contenteditable host, so a restored caret
   *  inserts at the place the user left instead of the start of the block. */
  range: Range | null;
};

/** Input types that hold prose a person would dictate. A number, date, color,
 *  or password field is not one of them. */
const DICTATION_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email']);

/** True when the element holds editable text: an input or a textarea. */
export function isTextEntry(
  element: Element | null,
): element is HTMLInputElement | HTMLTextAreaElement {
  if (!element) return false;
  if (element.tagName === 'TEXTAREA') {
    const field = element as HTMLTextAreaElement;
    return !field.disabled && !field.readOnly;
  }
  if (element.tagName === 'INPUT') {
    const field = element as HTMLInputElement;
    return (
      !field.disabled &&
      !field.readOnly &&
      DICTATION_INPUT_TYPES.has(field.type.toLowerCase())
    );
  }
  return false;
}

/** True when the element is a contenteditable host (a note, a rich editor). */
export function isEditableHost(element: Element | null): element is HTMLElement {
  return !!element && (element as HTMLElement).isContentEditable === true;
}

function currentDocument(): Document | null {
  return typeof document === 'undefined' ? null : document;
}

/** The caret inside a contenteditable host, or null when the selection is
 *  somewhere else on the page. */
function selectionRangeWithin(element: HTMLElement, doc: Document | null): Range | null {
  const selection = doc?.getSelection?.() ?? null;
  if (!selection || selection.rangeCount === 0) return null;
  if (!activeSelectionBelongs(element, selection)) return null;
  return selection.getRangeAt(0).cloneRange();
}

function activeSelectionBelongs(element: HTMLElement, selection: Selection): boolean {
  return !!selection.anchorNode && element.contains(selection.anchorNode);
}

function caretOf(element: HTMLInputElement | HTMLTextAreaElement): {
  start: number;
  end: number;
} {
  const length = element.value.length;
  const start = typeof element.selectionStart === 'number' ? element.selectionStart : length;
  const end = typeof element.selectionEnd === 'number' ? element.selectionEnd : start;
  return { start: Math.min(start, length), end: Math.min(Math.max(end, start), length) };
}

/** Describe an element as a dictation target at its current caret. */
export function targetFor(element: HTMLElement): DictationTarget | null {
  if (isTextEntry(element)) {
    const caret = caretOf(element);
    return { element, start: caret.start, end: caret.end, range: null };
  }
  if (isEditableHost(element)) {
    return { element, start: null, end: null, range: selectionRangeWithin(element, currentDocument()) };
  }
  return null;
}

/**
 * Capture the field the user is typing in, or null when nothing editable has
 * the caret. A button, a chat row, or the page body is not a dictation target.
 */
export function captureDictationTarget(doc: Document | null = currentDocument()): DictationTarget | null {
  const active = doc?.activeElement as HTMLElement | null;
  if (!active) return null;
  return targetFor(active);
}

/** Insert through the browser's own editing command, which keeps undo history
 *  and fires the same `input` event a keystroke would. */
function execInsertText(text: string): boolean {
  const doc = currentDocument();
  if (!doc || typeof doc.execCommand !== 'function') return false;
  try {
    return doc.execCommand('insertText', false, text);
  } catch {
    return false;
  }
}

function dispatchInput(element: HTMLElement, data: string): void {
  const doc = element.ownerDocument;
  const view = doc.defaultView as (Window & typeof globalThis) | null;
  const EventCtor = view?.InputEvent ?? (typeof InputEvent === 'function' ? InputEvent : null);
  const event: Event = EventCtor
    ? new EventCtor('input', { bubbles: true, inputType: 'insertText', data })
    : new Event('input', { bubbles: true });
  element.dispatchEvent(event);
}

/**
 * Replace a range of a text field through the prototype setter.
 *
 * Writing `element.value` directly can be swallowed by a framework's value
 * tracker, so the setter is called on the prototype and the input event below is
 * what the listener (and a Svelte `bind:value`) reads as a real edit.
 */
function replaceValueRange(
  element: HTMLInputElement | HTMLTextAreaElement,
  start: number,
  end: number,
  insert: string,
): void {
  const value = element.value;
  const next = value.slice(0, start) + insert + value.slice(end);
  const proto =
    element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(element, next);
  else element.value = next;
  element.setSelectionRange(start + insert.length, start + insert.length);
  dispatchInput(element, insert);
}

function insertIntoTextField(
  element: HTMLInputElement | HTMLTextAreaElement,
  target: DictationTarget,
  text: string,
): DictationTarget | null {
  const value = element.value;
  const start = Math.min(target.start ?? value.length, value.length);
  const end = Math.min(Math.max(target.end ?? start, start), value.length);
  // Speech carries no spacing of its own, so a heard word must not run into the
  // word already in front of the caret.
  const lead = start > 0 && !/\s$/.test(value.slice(0, start)) ? ' ' : '';
  const insert = `${lead}${text}`;
  element.setSelectionRange(start, end);
  if (!execInsertText(insert)) replaceValueRange(element, start, end, insert);
  return targetFor(element);
}

function insertIntoEditableHost(
  element: HTMLElement,
  target: DictationTarget,
  text: string,
): DictationTarget | null {
  const doc = element.ownerDocument;
  const selection = doc.getSelection();
  if (target.range && element.contains(target.range.startContainer)) {
    selection?.removeAllRanges();
    selection?.addRange(target.range);
  }
  if (execInsertText(text)) return targetFor(element);
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  if (!selection || !range || !element.contains(range.startContainer)) return null;
  range.deleteContents();
  const node = doc.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  // A notes editor reads the same native input event a keystroke would send, so
  // the document keeps the insertion instead of losing it on the next sync.
  dispatchInput(element, text);
  return targetFor(element);
}

/**
 * Insert one finished transcript segment at the captured caret and return the
 * target at its new caret, so the next segment arrives after this one. Returns
 * null when the field is gone or cannot take text, which tells the caller to
 * fall back to the composer.
 */
export function insertDictation(
  target: DictationTarget,
  transcript: string,
): DictationTarget | null {
  const text = transcript.trim();
  const element = target.element;
  if (!text || !element.isConnected) return null;
  element.focus({ preventScroll: true });
  if (isTextEntry(element)) return insertIntoTextField(element, target, text);
  if (isEditableHost(element)) return insertIntoEditableHost(element, target, text);
  return null;
}
