// Shared by API and standalone CLI bridge; no backend initialization.
export const CAPABILITY_TOOL_NAME = 'describe_capabilities';
export const CAPABILITY_DESCRIPTION =
  'Read the current chat’s role-, project-, provider- and permission-scoped Kory capabilities. Omit name for a compact inventory; use an exact tool name for its admitted schema and action-specific approval preview. Does not grant access or connect servers.';
export const CAPABILITY_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', maxLength: 160, description: 'Exact Kory tool name (optional)' },
    input: {
      type: 'object',
      additionalProperties: true,
      description: 'Optional proposed input for this tool; preview permission only, never execute.',
    },
  },
} as const;
