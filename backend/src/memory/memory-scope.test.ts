import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  getMemoryScope,
  getWorkspaceMemoryScope,
  registerWorkspaceRoot,
  readWorkspaceMemory,
  writeProjectMemory,
  writeSessionMemory,
  writeWorkspaceMemory,
  readProjectMemory,
  readSessionMemory,
  assembleMemoryContext,
  formatMemoryForContext,
  resolveMemoryRoot,
  writeScopedWorkflowPreferences,
  initializeProjectMemory,
  isUnfilledMemoryTemplate,
  normalizeMemorySettings,
} from './unified-memory';
import { effectiveWorkflowPreferences } from '../agent-settings';
import { canonicalizePath } from '../runtime/platform';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
test('simultaneous exact project/workspace memory and legacy preferences preserve independently', () => {
  const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'knowledge-scope-')));
  const w = canonicalizePath(fixtureRoot);
  roots.push(w);
  const a = join(w, 'Alpha');
  const b = join(w, 'Beta');
  mkdirSync(a);
  mkdirSync(b);
  mkdirSync(join(w, '.koryphaios'));
  writeFileSync(join(w, '.koryphaios/workspace.json'), JSON.stringify({ workspace: true }));
  mkdirSync(join(w, '.koryphaios/memory'));
  writeFileSync(join(w, '.koryphaios/memory/project.md'), 'LEGACY_SHARED_SENTINEL');
  writeFileSync(join(w, '.koryphaios/preferences.md'), 'LEGACY_WORKFLOW_SENTINEL');
  expect(getMemoryScope(a)).toEqual({ kind: 'project', name: 'Alpha' });
  expect(getWorkspaceMemoryScope(a)?.name).toBe(basename(w));
  expect(resolveMemoryRoot(a)).toBe(w);
  // The original fixture spelling may be a Windows short-name alias.
  expect(resolveMemoryRoot(join(fixtureRoot, 'Alpha'))).toBe(w);
  expect(readProjectMemory(a).exists).toBe(false);
  expect(readWorkspaceMemory(a)?.content).toBe('LEGACY_SHARED_SENTINEL');
  expect(isUnfilledMemoryTemplate(initializeProjectMemory(a).content)).toBe(true);
  writeProjectMemory(a, 'ALPHA_ONLY');
  expect(resolveMemoryRoot(a)).toBe(w); // new memory directory does not change legacy config
  writeProjectMemory(b, 'BETA_ONLY');
  writeSessionMemory(a, 'alpha-session', 'ALPHA_CHAT');
  writeSessionMemory(a, 'another-session', 'OTHER_CHAT');
  expect(readSessionMemory(b, 'alpha-session').exists).toBe(false);
  writeScopedWorkflowPreferences(a, 'project', 'ALPHA_WORKFLOW', null);
  expect(effectiveWorkflowPreferences(a)).toContain('LEGACY_WORKFLOW_SENTINEL');
  expect(effectiveWorkflowPreferences(a)).toContain('ALPHA_WORKFLOW');
  expect(effectiveWorkflowPreferences(b)).not.toContain('ALPHA_WORKFLOW');
  expect(readFileSync(join(w, '.koryphaios/preferences.md'), 'utf8')).toBe(
    'LEGACY_WORKFLOW_SENTINEL',
  );
  expect(readFileSync(join(w, '.koryphaios/memory/project.md'), 'utf8')).toBe(
    'LEGACY_SHARED_SENTINEL',
  );
  const prompt = formatMemoryForContext(assembleMemoryContext(a, 'alpha-session'));
  expect(prompt).toContain('LEGACY_SHARED_SENTINEL');
  expect(prompt).toContain('ALPHA_ONLY');
  expect(prompt).toContain('ALPHA_CHAT');
  expect(prompt).not.toContain('BETA_ONLY');
  expect(prompt).not.toContain('OTHER_CHAT');
  const disabledWorkspace = formatMemoryForContext(
    assembleMemoryContext(
      a,
      'alpha-session',
      normalizeMemorySettings({ workspaceMemoryEnabled: false }),
    ),
  );
  expect(disabledWorkspace).not.toContain('LEGACY_SHARED_SENTINEL');
  expect(disabledWorkspace).toContain('ALPHA_ONLY');
  expect(normalizeMemorySettings({ projectMemoryEnabled: false }).workspaceMemoryEnabled).toBe(
    false,
  );
  writeProjectMemory(w, 'ROOT_PROJECT_ONLY');
  expect(readWorkspaceMemory(w)?.content).toBe('LEGACY_SHARED_SENTINEL');
  expect(readProjectMemory(w).content).toBe('ROOT_PROJECT_ONLY');
  const rev = readWorkspaceMemory(b)!.revision;
  writeWorkspaceMemory(b, 'UPDATED_SHARED', rev);
  expect(readWorkspaceMemory(a)?.content).toBe('UPDATED_SHARED');
  expect(() => writeWorkspaceMemory(a, 'STALE', rev)).toThrow();
});
test('a separate workspace and symlinked data path cannot select another owner', () => {
  const w = canonicalizePath(mkdtempSync(join(tmpdir(), 'memory-isolation-')));
  roots.push(w);
  const a = join(w, 'Alpha');
  const other = join(w, 'Separate');
  mkdirSync(a);
  mkdirSync(other);
  registerWorkspaceRoot(w);
  registerWorkspaceRoot(other);
  writeWorkspaceMemory(w, 'OUTER');
  writeWorkspaceMemory(other, 'INNER');
  expect(readWorkspaceMemory(a)?.content).toBe('OUTER');
  expect(readWorkspaceMemory(other)?.content).toBe('INNER');
  symlinkSync(join(w, '.koryphaios'), join(a, '.koryphaios'));
  expect(() => writeProjectMemory(a, 'DO_NOT_FOLLOW')).toThrow();
  expect(readWorkspaceMemory(w)?.content).toBe('OUTER');
});

test('registering a new workspace does not reclassify previously private root memory or preferences', () => {
  const w = canonicalizePath(mkdtempSync(join(tmpdir(), 'memory-new-workspace-')));
  roots.push(w);
  const child = join(w, 'Child');
  mkdirSync(child);
  writeProjectMemory(w, 'ORIGINAL_PRIVATE_ROOT');
  writeScopedWorkflowPreferences(w, 'project', 'ORIGINAL_PRIVATE_PREF', null);
  registerWorkspaceRoot(w);
  expect(readWorkspaceMemory(child)?.exists).toBe(false);
  expect(readProjectMemory(w).content).toBe('ORIGINAL_PRIVATE_ROOT');
  expect(effectiveWorkflowPreferences(child)).not.toContain('ORIGINAL_PRIVATE_PREF');
  expect(effectiveWorkflowPreferences(w)).toContain('ORIGINAL_PRIVATE_PREF');
  writeWorkspaceMemory(child, 'NEW_SHARED_ROOT', null);
  writeScopedWorkflowPreferences(child, 'workspace', 'NEW_SHARED_PREF', null);
  expect(readWorkspaceMemory(w)?.content).toBe('NEW_SHARED_ROOT');
  expect(readProjectMemory(w).content).toBe('ORIGINAL_PRIVATE_ROOT');
  expect(effectiveWorkflowPreferences(child)).toContain('NEW_SHARED_PREF');
  expect(effectiveWorkflowPreferences(w)).toContain('NEW_SHARED_PREF');
  expect(readFileSync(join(w, '.koryphaios/preferences.md'), 'utf8')).toBe('ORIGINAL_PRIVATE_PREF');
});
