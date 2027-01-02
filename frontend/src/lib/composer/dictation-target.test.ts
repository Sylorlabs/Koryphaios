// @vitest-environment jsdom
import { describe, expect, it, afterEach } from 'vitest';
import {
  captureDictationTarget,
  insertDictation,
  targetFor,
} from './dictation-target';

function field(type = 'text', value = ''): HTMLInputElement {
  const input = document.createElement('input');
  input.type = type;
  input.value = value;
  document.body.appendChild(input);
  return input;
}

function textarea(value = ''): HTMLTextAreaElement {
  const element = document.createElement('textarea');
  element.value = value;
  document.body.appendChild(element);
  return element;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('dictation caret target', () => {
  it('captures the caret of the field the user is typing in', () => {
    const input = field('text', 'Rename chat');
    input.focus();
    input.setSelectionRange(4, 4);

    const target = captureDictationTarget();
    expect(target?.element).toBe(input);
    expect(target?.start).toBe(4);
    expect(target?.end).toBe(4);
  });

  it('has no target when the caret is not in a text field', () => {
    const button = document.createElement('button');
    document.body.appendChild(button);
    button.focus();

    expect(captureDictationTarget()).toBeNull();
  });

  it('does not treat a number input as prose', () => {
    const number = field('number', '12');
    expect(targetFor(number)).toBeNull();
    expect(captureDictationTarget()).toBeNull();
  });

  it('inserts at the caret and carries the new caret forward', () => {
    const element = textarea('Hello');
    element.focus();
    element.setSelectionRange(5, 5);

    const next = insertDictation(targetFor(element)!, 'world');
    expect(element.value).toBe('Hello world');
    expect(next?.element).toBe(element);
    expect(next?.start).toBe('Hello world'.length);

    // A second segment continues after the first instead of overwriting it.
    insertDictation(next!, 'again');
    expect(element.value).toBe('Hello world again');
  });

  it('replaces the selected text instead of appending after it', () => {
    const element = textarea('say this twice');
    element.focus();
    element.setSelectionRange(4, 8);

    insertDictation(targetFor(element)!, 'that');
    expect(element.value).toBe('say that twice');
  });

  it('drops a target whose field was removed during the capture', () => {
    const element = textarea('gone');
    const target = targetFor(element)!;
    element.remove();

    expect(insertDictation(target, 'nothing')).toBeNull();
  });
});
