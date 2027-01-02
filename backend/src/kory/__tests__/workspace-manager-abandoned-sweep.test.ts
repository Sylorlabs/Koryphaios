import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'bun';
import { WorkspaceManager } from '../workspace-manager';

const roots: string[] = [];
function git(root: string, ...args: string[]): string {
  const result = spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}
function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-wm-sweep-')));
  roots.push(root);
  git(root, 'init');
  git(root, 'config', 'user.name', 'Sweep Test');
  git(root, 'config', 'user.email', 'sweep@test.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, '.gitignore'), '.trees/\n.koryphaios/\n');
  writeFileSync(join(root, 'seed.txt'), 'baseline\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'baseline');
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('WorkspaceManager abandoned worktree sweep', () => {
  test('removes clean orphan and temporary worktrees, keeps dirty ones and their branches', async () => {
    const root = repo();
    const manager = new WorkspaceManager(root);
    await manager.init();

    // An ad-hoc checkout an agent created in the temporary directory and left behind.
    const tempParent = mkdtempSync(join(tmpdir(), 'kory-wm-agent-'));
    roots.push(tempParent);
    const clean = join(tempParent, 'clean-checkout');
    const dirty = join(tempParent, 'dirty-checkout');
    git(root, 'worktree', 'add', '-b', 'manual/clean', clean, 'HEAD');
    git(root, 'worktree', 'add', '-b', 'manual/dirty', dirty, 'HEAD');
    writeFileSync(join(dirty, 'seed.txt'), 'uncommitted work\n');

    // A directory in Kory's own base whose Git registration is gone.
    const orphan = join(root, '.trees', 'crashed-turn');
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, 'seed.txt'), 'leftover\n');

    const result = await manager.sweepAbandonedWorktrees();

    expect(existsSync(clean)).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(dirty)).toBe(true);
    expect(result.removed).toBe(2);
    expect(result.retained).toBe(1);
    // Removing the directory never discards committed work on its branch.
    expect(git(root, 'branch', '--list', 'manual/clean')).toContain('manual/clean');
  });
});
