import {
  DEFAULT_NOTE_TOOL_PERMISSIONS,
  type NotesAgentPermissions,
  type NotePermissionLevel,
  type NoteToolName,
} from '../types/NoteTypes';

export function effectiveNotePermission(
  permissions: NotesAgentPermissions,
  name: NoteToolName,
  mode?: string,
): NotePermissionLevel {
  const level = permissions.overrides?.[name] ?? permissions.tools[name];
  // Block is absolute: no permission mode may widen it.
  if (level === 'block') return level;
  // YOLO is the zero-approval tier for every Kory tool surface. It never
  // widens an explicit Block, but applicable Ask choices become execution
  // consent. Guarded relaxes inherited defaults only: a user-selected Ask is
  // treated as the risky-action boundary for that Notes operation.
  if (mode === 'yolo') return 'auto';
  if (mode === 'guarded') {
    // A choice is explicit when it is recorded in `overrides` (which also picks
    // up a non-default preset) or when the stored level differs from that
    // tool's default — older configs write the level without an override row.
    const explicit =
      permissions.overrides?.[name] !== undefined || level !== DEFAULT_NOTE_TOOL_PERMISSIONS[name];
    return explicit ? level : 'auto';
  }
  return level;
}
