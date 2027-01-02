// Keep the standalone CLI bridge and in-process registry on one tool contract.
export const DEVICE_SCOPES = [
  'appearance',
  'shortcuts',
  'welcome',
  'billing',
  'spendCaps',
  'providerMemory',
] as const;
export type DeviceScope = (typeof DEVICE_SCOPES)[number];

export const SETTINGS_DESCRIPTION =
  'Use describe for editable settings and allowed values. Get or update one scope with a patch. Project behavior is the default. Scope chat changes busySendAction (steer, queue, interrupt) for future sends in this chat only. Device scopes cover appearance (themes, font, zoom), shortcuts, welcome, billing display, providerMemory (account notes) and spendCaps (whole USD cents). Permissions and routing stay user-controlled. Use manage_desktop_ui for reversible overrides.';
export const SETTINGS_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['describe', 'get', 'update'],
      description: 'Discover allowed values, read current settings or apply a patch',
    },
    scope: {
      type: 'string',
      enum: ['project', 'chat', ...DEVICE_SCOPES],
      description: 'Omit for all scopes on describe, project on get or update.',
    },
    patch: {
      type: 'object',
      description: 'Setting keys to change (update only), e.g. { "criticMode": "off" }',
    },
    keys: {
      type: 'array',
      items: { type: 'string' },
      description: 'Specific keys to return (get only); omit for all',
    },
  },
  required: ['action'],
};
