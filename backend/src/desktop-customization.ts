import { z } from 'zod/v4';
import {
  DESKTOP_SETTINGS_TARGETS,
  type DesktopCustomization,
  type DesktopCustomizationState,
} from '@koryphaios/shared';

// The renderer owns layout and behavior. No CSS, URLs, paths or script handlers.
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const plain = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/);
const glyph = plain(16).refine(
  (s) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].length <= 2,
  'Use one or two characters',
);
const composer = z.strictObject({
  tint: color.optional(),
  sendColor: color.optional(),
  sendRadius: z.int().min(0).max(24).optional(),
  border: color.optional(),
  radius: z.int().min(0).max(32).optional(),
  fontSize: z.int().min(12).max(24).optional(),
  font: z.enum(['mono', 'interface']).optional(),
  padding: z.int().min(4).max(24).optional(),
  placeholder: plain(120).optional(),
});
const home = z.strictObject({
  title: plain(160).optional(),
  subtitle: plain(300).optional(),
  suggestions: z.boolean().optional(),
});
const buttonFace = {
  label: plain(32),
  glyph: glyph.optional(),
  variant: z.enum(['subtle', 'solid', 'outline']).optional(),
  color: color.optional(),
  radius: z.int().min(0).max(24).optional(),
};
const buttons = z
  .array(
    z.union([
      z.strictObject({
        ...buttonFace,
        action: z.literal('insert'),
        text: z.string().min(1).max(1000),
      }),
      z.strictObject({
        ...buttonFace,
        action: z.literal('settings'),
        section: z.enum(DESKTOP_SETTINGS_TARGETS),
      }),
      z.strictObject({ ...buttonFace, action: z.enum(['workflows', 'models', 'focus']) }),
    ]),
  )
  .max(8);
const providerIcons = z
  .array(
    z.strictObject({
      provider: z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,95}$/),
      glyph,
      color: color.optional(),
    }),
  )
  .max(32)
  .refine(
    (list) => new Set(list.map((item) => item.provider)).size === list.length,
    'Duplicate provider',
  );
const motion = {
  opacity: z.number().min(0.03).max(0.45).optional(),
  speed: z.number().min(0.25).max(2).optional(),
};
const background = z.union([
  z.strictObject({
    kind: z.enum(['aquarium', 'stars', 'glyphs']),
    ...motion,
    color: color.optional(),
    glyphs: z.array(plain(20)).min(1).max(12).optional(),
    count: z.int().min(1).max(36).optional(),
  }),
  z.strictObject({
    kind: z.enum(['aurora', 'orbital', 'tidal']),
    ...motion,
    color: color.optional(),
  }),
  z.strictObject({ kind: z.literal('video'), historyId: z.uuid(), ...motion }),
]);
const customization = z
  .strictObject({
    accent: color,
    composer,
    providerIcons,
    buttons,
    background,
    home,
  })
  .partial() satisfies z.ZodType<DesktopCustomization>;

const state = z.strictObject({
  revision: z.int().min(0),
  current: customization,
  previous: customization.optional(),
});

export function readCustomization(value: unknown): DesktopCustomizationState | undefined {
  return state.safeParse(value).data;
}
const patch = z
  .strictObject({
    accent: color.nullable(),
    composer: composer.nullable(),
    home: home.nullable(),
    buttons: buttons.nullable(),
    providerIcons: providerIcons.nullable(),
    background: background.nullable(),
  })
  .partial();

export const desktopUiInput = z.strictObject({
  action: z.enum(['inspect', 'preview', 'apply', 'undo', 'reset']),
  revision: z.int().min(0).optional(),
  patch: patch.optional(),
  listVideos: z.boolean().optional(),
});

export const connectProviderInput = z.strictObject({
  action: z.enum(['connect', 'setup']).optional(),
  label: plain(64),
  baseUrl: z.string().min(1).max(500),
  kind: z.enum(['openai', 'anthropic', 'gemini']).optional(),
});

export function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _, ...json } = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  return json;
}

export function nextCustomization(
  previous: DesktopCustomizationState | undefined,
  input: z.infer<typeof desktopUiInput>,
): DesktopCustomizationState {
  const { current, revision } = previous ?? { current: {} as DesktopCustomization, revision: 0 };
  if (input.revision !== undefined && input.revision !== revision)
    throw new Error('Desktop settings changed. Inspect the current revision and retry.');
  if (input.action === 'undo') {
    if (!previous?.previous) throw new Error('No desktop change to undo.');
    return { revision: revision + 1, current: previous.previous };
  }
  let next: DesktopCustomization = {};
  if (input.action !== 'reset') {
    if (!input.patch || !Object.keys(input.patch).length)
      throw new Error('Supply a nonempty patch.');
    const merged = { ...current, ...input.patch };
    if (input.patch.composer) merged.composer = { ...current.composer, ...input.patch.composer };
    if (input.patch.home) merged.home = { ...current.home, ...input.patch.home };
    next = customization.parse(
      Object.fromEntries(Object.entries(merged).filter(([, v]) => v != null)),
    );
  }
  if (JSON.stringify(next) === JSON.stringify(current)) return previous ?? { revision, current };
  return { revision: revision + 1, current: next, previous: current };
}
