import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('overlay scrollbar layout', () => {
  it('suppresses background scrollbar painting without removing its layout space', () => {
    const source = readFileSync(join(process.cwd(), 'src/app.css'), 'utf8');
    const start = source.indexOf('/* WebKit can composite native overlay scrollbars');
    const end = source.indexOf('/* Code */', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const overlayRules = source.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');

    expect(overlayRules).toContain('visibility: hidden');
    expect(overlayRules).not.toMatch(/scrollbar-width\s*:\s*none/);
    expect(overlayRules).not.toMatch(/display\s*:\s*none/);
  });
});
