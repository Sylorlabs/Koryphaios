import { describe, expect, it } from 'vitest';
import { movePickerDisplayKey, pickerDisplayOrder, type PickerDropSide } from './picker-display-order';

const rows = Object.freeze([
  Object.freeze({ value: 'a', label: 'First' }),
  Object.freeze({ value: 'b', label: 'Second' }),
  Object.freeze({ value: 'c', label: 'Third' }),
]);
const keyOf = (row: (typeof rows)[number]) => row.value;

describe('picker display preferences', () => {
  it('keeps the canonical order without a preference, in a separate array', () => {
    const result = pickerDisplayOrder(rows, [], keyOf);
    expect(result).toEqual(rows);
    expect(result).not.toBe(rows);
  });

  it('ignores stale or repeated keys and appends new rows in canonical order', () => {
    const preference = Object.freeze(['b', 'removed', 'b']);
    const result = pickerDisplayOrder(rows, preference, keyOf);
    expect(result.map(keyOf)).toEqual(['b', 'a', 'c']);
    expect(result[0]).toBe(rows[1]);
    expect(result[1]).toBe(rows[0]);
    expect(result[2]).toBe(rows[2]);
    expect(rows.map(keyOf)).toEqual(['a', 'b', 'c']);
    expect(preference).toEqual(['b', 'removed', 'b']);
  });

  it('moves exact identities before and after anchors without mutating inputs', () => {
    const canonical = Object.freeze(['a', 'b', 'c']);
    const preferred = Object.freeze(['c', 'a', 'b']);
    expect(movePickerDisplayKey(canonical, preferred, 'b', 'c', 'before')).toEqual([
      'b', 'c', 'a',
    ]);
    expect(movePickerDisplayKey(canonical, preferred, 'c', 'b', 'after')).toEqual([
      'a', 'b', 'c',
    ]);
    expect(canonical).toEqual(['a', 'b', 'c']);
    expect(preferred).toEqual(['c', 'a', 'b']);
  });

  it('refuses missing keys, invalid sides, same-key, and unchanged moves', () => {
    const canonical = ['a', 'b', 'c'];
    expect(movePickerDisplayKey(canonical, [], 'removed', 'b', 'before')).toBeNull();
    expect(movePickerDisplayKey(canonical, [], 'a', 'outside', 'after')).toBeNull();
    expect(movePickerDisplayKey(canonical, [], 'c', 'a', 'sideways' as PickerDropSide)).toBeNull();
    expect(movePickerDisplayKey(canonical, [], 'c', 'a', 'before')).toEqual(['c', 'a', 'b']);
    expect(movePickerDisplayKey(canonical, [], 'b', 'b', 'before')).toBeNull();
    expect(movePickerDisplayKey(canonical, [], 'a', 'b', 'before')).toBeNull();
  });

  it('handles an empty list without inventing display rows or moves', () => {
    expect(pickerDisplayOrder([] as (typeof rows)[number][], ['a'], keyOf)).toEqual([]);
    expect(movePickerDisplayKey([], ['a'], 'a', 'b', 'after')).toBeNull();
  });

  it('refuses ambiguous canonical keys and never drops the original rows', () => {
    const ambiguous = [rows[0], rows[0], rows[1]];
    expect(pickerDisplayOrder(ambiguous, ['b', 'a'], keyOf)).toEqual(ambiguous);
    expect(movePickerDisplayKey(['a', 'a', 'b'], [], 'b', 'a', 'before')).toBeNull();
    expect(movePickerDisplayKey(['', 'b'], [], 'b', '', 'before')).toBeNull();
  });
});
