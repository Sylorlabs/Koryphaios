import { describe, expect, it } from 'vitest';
import { normalizeProjectPath, projectDisplayName, sameProjectPath } from './project-path';

describe('projectDisplayName', () => {
  it.each([
    ['/home/micah/Desktop/Sylorlabs/Koryphaios', 'Koryphaios'],
    ['/home/micah/Desktop/Sylorlabs/Koryphaios/', 'Koryphaios'],
    ['C:\\Users\\micah\\Koryphaios', 'Koryphaios'],
    ['relative-project', 'relative-project'],
  ])('shows only the final folder name for %s', (path, expected) => {
    expect(projectDisplayName(path)).toBe(expected);
  });

  it('returns an empty label when a session has no working directory', () => {
    expect(projectDisplayName(undefined)).toBe('');
    expect(projectDisplayName(null)).toBe('');
  });
});

describe('project path equality', () => {
  it('ignores trailing separators and surrounding whitespace', () => {
    expect(normalizeProjectPath('  /projects/alpha/  ')).toBe('/projects/alpha');
    expect(sameProjectPath('/projects/alpha', '/projects/alpha/')).toBe(true);
    expect(sameProjectPath('/projects/alpha', '/projects/beta')).toBe(false);
  });

  it('treats Windows drive paths case-insensitively', () => {
    expect(sameProjectPath('C:\\Projects\\Alpha', 'c:\\projects\\alpha\\')).toBe(true);
  });

  it('never matches an empty path', () => {
    expect(sameProjectPath('', '')).toBe(false);
    expect(sameProjectPath(null, undefined)).toBe(false);
  });
});
