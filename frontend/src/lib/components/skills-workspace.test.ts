import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  join(process.cwd(), 'src/lib/components/SkillsWorkspace.svelte'),
  'utf8',
);
const settingsSource = readFileSync(
  join(process.cwd(), 'src/lib/components/AgentSettings.svelte'),
  'utf8',
);
const visualEditorSource = readFileSync(
  join(process.cwd(), 'src/lib/components/SkillVisualEditor.svelte'),
  'utf8',
);
const drawerSource = readFileSync(
  join(process.cwd(), 'src/lib/components/SettingsDrawer.svelte'),
  'utf8',
);
const pageSource = readFileSync(join(process.cwd(), 'src/routes/+page.svelte'), 'utf8');
const editorSource = readFileSync(
  join(process.cwd(), 'src/lib/components/DocumentEditor.svelte'),
  'utf8',
);

describe('Skills workspace contracts', () => {
  it('is the live Skills settings branch rather than a dormant preview', () => {
    expect(settingsSource).not.toContain('Skills library');
    expect(settingsSource).not.toContain('<SkillsWorkspace');
    expect(drawerSource).toContain('open && settingsShell.skillsVisited');
    expect(drawerSource).toContain("active={activeTab === 'skills'}");
    expect(drawerSource).toContain("active={open && activeTab === 'agent'}");
    expect(drawerSource).toContain('Keep skill drafts mounted');
  });

  it('keeps the large library searchable, grouped, and readable', () => {
    expect(source).toContain('Search all skills');
    expect(source).toContain("'Needs attention'");
    expect(source).toContain('grid-template-columns: 280px minmax(0, 1fr)');
    expect(source).toMatch(
      /@media \(max-width: 1100px\)[\s\S]*?\.workspace-body \{[\s\S]*?display: block;/,
    );
    expect(source).toContain('min-height: 44px');
    expect(source).not.toMatch(/text-\[(?:9|10)px\]/);
  });

  it('preserves per-revision buffers and keyboard save while navigating', () => {
    expect(source).toContain('buffers = $state<Record<string, DraftBuffer>>');
    expect(source).toContain('buffers[revisionKey(skill)]?.dirty');
    expect(source).toContain('${skill.state}:${skill.hash}');
    expect(source).toContain('hasDirtySkillBuffer(selectedSkill)');
    expect(source).toContain("event.key.toLowerCase() === 's'");
    expect(source).toContain('if (!active) return');
    expect(source).toContain("window.addEventListener('beforeunload', beforeUnload)");
  });

  it('provides semantic tabs, source/split editing, comparisons, and focused routing', () => {
    expect(source).not.toContain('<main class:hidden-on-narrow');
    expect(source).toContain('aria-label="Skill detail workspace"');
    expect(source).toContain('role="tablist"');
    expect(source).toContain('role="tab"');
    expect(source).toContain("type EditorMode = 'visual' | 'source' | 'split'");
    expect(source).toContain('Active and draft comparison');
    expect(source).toContain('Update (replace mine)');
    expect(source).toContain("applyBundledUpdate('merge-with-agent')");
    expect(source).toContain('Preview conversion');
    expect(source).toContain('Create converted draft');
    expect(source).toContain('Test routing');
    expect(source).toContain('<DocumentEditor');
    expect(editorSource).toContain('<SkillCodeEditor');
    expect(editorSource).toContain('<SkillVisualEditor');
    expect(source).toContain("{ id: 'health', label: 'Health' }");
    expect(source).toContain('Skill library health');
    expect(source).toContain('Routing precision');
    expect(source).toContain('open regressions');
    // Steward display was deliberately removed from the UI (backend
    // stewardship contract untouched) — assert it stays gone.
    expect(source).not.toContain('steward?.displayLabel');
    expect(source).not.toContain('Steward info');
    // Koryphaios-native skills carry an in-border badge.
    expect(source).toContain('Koryphaios native skill');
  });

  it('uses Kory controls and a locked-down HTML preview for every native format', () => {
    expect(source).toContain('type SkillFormatKind');
    expect(source).toContain("{ value: 'custom', label: 'Custom extension' }");
    expect(source).toContain('<KorySelect');
    expect(source).toContain('<NumberStepper');
    expect(source).not.toMatch(/<select\b|type="(?:checkbox|number|range)"/);
    expect(editorSource).toContain('sandbox=""');
    expect(editorSource).toContain("default-src 'none'");
    expect(editorSource).toContain("script-src 'none'");
    expect(editorSource).toContain("form-action 'none'");
    expect(visualEditorSource).toContain('Raw source protected');
    expect(visualEditorSource).toContain('data-testid="locked-raw-source"');
  });

  it('keeps guided creation in the detail pane while the library remains mounted', () => {
    expect(source).toContain('{@render creatorPane()}');
    expect(source).toContain('{#snippet creatorPane()}');
    expect(source).toContain('class="creator-workspace"');
    expect(source).not.toContain('{#if creatorOpen}<div class="tool-overlay"');
  });

  it('uses computed contrast tokens for solid primary actions', () => {
    expect(source).toContain('color: var(--color-on-accent)');
    expect(source).toContain('color: var(--color-on-success)');
  });

  it('routes Settings closure and narrow focus through the unsaved-work guard', () => {
    expect(drawerSource).toContain('requestSettingsCloseWith');
    expect(drawerSource).toContain('pendingSettingsCloseAction');
    expect(drawerSource).toContain(
      'let loadedAgentProject: string | null | undefined = undefined;',
    );
    expect(drawerSource).toContain('settingsSearchInput?.getClientRects().length');
    expect(pageSource).not.toMatch(
      /shortcutStore\.matches\('close', e\)[\s\S]{0,80}showSettings\s*=\s*false/,
    );
  });

  it('presents the update conflict menu with keep, replace, cherry-pick, and agent options', () => {
    expect(source).toContain('Update conflict for');
    expect(source).toContain('Keep my current version');
    expect(source).toContain('Update (replace mine)');
    expect(source).toContain('Cherry-pick sections');
    expect(source).toContain('Let an agent handle it');
    expect(source).toContain('Choose a source for each section');
    expect(source).toContain('Apply cherry-picked draft');
    expect(source).not.toMatch(/[—–]/);
  });

  it('hands conflicts to a new prefilled chat without auto-sending', () => {
    expect(source).toContain('sessionStore.newChat()');
    expect(source).toContain('saveComposerDraft(sessionId, prompt, [])');
    expect(source).toContain('Ask me before discarding anything I added');
    expect(source).toContain("new CustomEvent('kory:close-settings')");
    expect(source).toContain("new CustomEvent('kory:focus-input')");
    expect(pageSource).toContain("window.addEventListener('kory:close-settings', handleCloseSettings)");
  });

  it('traps every routing result control and restores comparison focus after actions', () => {
    expect(source).toContain('textarea:not(:disabled), summary, [tabindex]');
    expect(source).toMatch(/applyBundledSkillUpdate[\s\S]+closeComparison\(\)/);
  });
});
