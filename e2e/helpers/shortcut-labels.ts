/**
 * Platform-correct chord labels for Playwright assertions.
 *
 * The shortcuts UI renders chords through `formatChord()`, so a literally-bound
 * Ctrl reads `⌃` on macOS and `Ctrl` on Windows/Linux. Hard-coding either
 * spelling in an assertion makes the suite pass on one runner and fail on the
 * other, so every chord label has to be composed here instead.
 */
const MAC = process.platform === 'darwin';
const WINDOWS = process.platform === 'win32';

const KEYS: Record<string, string> = {
  Mod: MAC ? '⌘' : 'Ctrl',
  Ctrl: MAC ? '⌃' : 'Ctrl',
  Meta: MAC ? '⌘' : WINDOWS ? 'Win' : 'Super',
  Alt: MAC ? '⌥' : 'Alt',
  Shift: MAC ? '⇧' : 'Shift',
  Enter: MAC ? '↵' : 'Enter',
  Esc: MAC ? 'esc' : 'Esc',
  Escape: MAC ? 'esc' : 'Esc',
  Backspace: MAC ? '⌫' : 'Backspace',
  Delete: MAC ? '⌦' : 'Del',
  Tab: MAC ? '⇥' : 'Tab',
  ' ': MAC ? '␣' : 'Space',
  ArrowUp: MAC ? '↑' : 'Up',
  ArrowDown: MAC ? '↓' : 'Down',
  ArrowLeft: MAC ? '←' : 'Left',
  ArrowRight: MAC ? '→' : 'Right',
  fn: 'fn',
};

/** Mirrors `formatChord` in `frontend/src/lib/utils/platform.ts`. */
export function chordLabel(...keys: string[]): string {
  return keys
    .map((key) => (key.toLowerCase() === 'fn' ? 'fn' : (KEYS[key] ?? key)))
    .join(MAC ? '' : '+');
}
