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
  // Fresh Guarded and YOLO relax inherited defaults only. Explicit Notes
  // Ask/Block is the owner's separate action-specific permission, not an
  // implicit preset prompt. Legacy non-default values remain explicit.
  if (mode === 'guarded' || mode === 'yolo') {
    const explicit =
      permissions.overrides?.[name] !== undefined || level !== DEFAULT_NOTE_TOOL_PERMISSIONS[name];
    return explicit ? level : 'auto';
  }
  return level;
}
