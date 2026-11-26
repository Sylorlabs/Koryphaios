import { describe, expect, it } from 'vitest';
import { buildTerminalTheme } from './terminal-theme';

describe('terminal theme', () => {
  it('derives every color from Koryphaios theme tokens', () => {
    const seen: string[] = [];
    const theme = buildTerminalTheme((expression) => {
      seen.push(expression);
      return `resolved(${expression})`;
    }, true);
    expect(theme.background).toBe('resolved(var(--color-surface-0))');
    expect(theme.foreground).toBe('resolved(var(--color-text-primary))');
    expect(theme.red).toBe('resolved(var(--color-error))');
    expect(theme.green).toBe('resolved(var(--color-success))');
    for (const expression of seen) {
      expect(expression).toMatch(/var\(--color-/);
      expect(expression).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  });

  it('uses different base colors for light and dark schemes', () => {
    const id = (e: string) => e;
    expect(buildTerminalTheme(id, true).black).not.toBe(buildTerminalTheme(id, false).black);
  });
});
