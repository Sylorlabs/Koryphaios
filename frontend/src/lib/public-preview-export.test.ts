import { afterEach, expect, it, vi } from 'vitest';
import ts from 'typescript';

vi.mock('$lib/demo-flags', () => ({
  PUBLIC_PREVIEW_MODEL: 'codex:gpt-6.3-astra',
  PUBLIC_PREVIEW_REASONING: 'medium',
  isPublicPreview: true,
}));

import { applyPreviewExportArtifacts, demoFetch, resetPreviewWorkspace } from './demo-api';

afterEach(() => resetPreviewWorkspace());

it('creates a syntactically valid fictional export helper with the selected default scope', async () => {
  const path = '/api/workspace/raw?path=src/lib/exportRows.ts';
  resetPreviewWorkspace();
  expect(demoFetch(path).status).toBe(404);
  for (const visibleOnly of [true, false]) {
    applyPreviewExportArtifacts(visibleOnly);
    const response = demoFetch(path);
    expect(response.status).toBe(200);
    const source = await response.text();
    expect(source).toContain('visibleOnly = ' + visibleOnly);
    expect(source).toContain('visibleOnly ? rows.filter((row) => row.visible) : rows');
    expect(source).toContain('const body = scoped.map');
    expect(source).toContain("return [header, ...body].join('\\n') + '\\n';");
    const diagnostics =
      ts.transpileModule(source, {
        fileName: 'exportRows.ts',
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).diagnostics ?? [];
    expect(diagnostics.filter((item) => item.category === ts.DiagnosticCategory.Error)).toEqual([]);
  }
});
