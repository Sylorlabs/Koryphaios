/** Parse git status --porcelain=v1 -z --untracked-files=all. The rename/copy
 * record stores the destination path first and then a NUL-delimited source.
 * One record represents one changed path, even if both index and worktree differ. */
export function parseGitPorcelain(output: string) {
  const fields = output.split('\0');
  const entries: Array<{ x: string; y: string; path: string; originalPath?: string }> = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    const x = field[0],
      y = field[1],
      path = field.slice(3);
    if (!path || field[2] !== ' ') continue;
    const originalPath = /[RC]/.test(x + y) ? fields[++i] : undefined;
    entries.push({ x, y, path, ...(originalPath ? { originalPath } : {}) });
  }
  return entries;
}
