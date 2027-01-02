import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';
import { desktopUiInput, inputSchema, nextCustomization } from '../desktop-customization';
import { loadAppearanceSettings } from '../appearance-settings';
import { loadDesktopUiSettings, updateDesktopCustomization } from '../desktop-ui-settings';
import { listVideoHistory, videoHistoryFile } from '../images/video-history';

export class ManageDesktopUiTool implements Tool {
  readonly name = 'manage_desktop_ui';
  readonly role = 'manager' as const;
  readonly description =
    'Inspect desktop settings, preview a proposed patch without applying it, apply it, undo the last change or reset UI overrides on this device. ' +
    'Inspect first and include revision to protect concurrent edits. Composer and home merge, lists and background replace. Null clears a section. ' +
    'Use #RRGGBB colors, short glyphs or emoji for icons. Style custom buttons with variant, color, glyph and radius. Buttons require a click. Insert only edits the draft. Set listVideos on inspect to discover local gallery IDs. Never include secrets.';
  readonly inputSchema = inputSchema(desktopUiInput);

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = performance.now();
    const done = (output: string, isError = false) => ({
      name: this.name,
      callId: call.id,
      output,
      isError,
      durationMs: performance.now() - started,
    });
    const parsed = desktopUiInput.safeParse(call.input);
    if (!parsed.success)
      return done(
        'Invalid desktop settings. ' +
          parsed.error.issues
            .map((i) => i.path.join('.') + ' ' + i.message)
            .join(', ')
            .slice(0, 500),
        true,
      );
    const input = parsed.data;
    try {
      ctx.signal?.throwIfAborted();
      if (
        input.patch?.background?.kind === 'video' &&
        !videoHistoryFile(input.patch.background.historyId)
      )
        return done('Choose a video available in the local gallery.', true);
      if (input.action === 'inspect' || input.action === 'preview') {
        const { customization, welcome, shortcuts } = loadDesktopUiSettings();
        const saved = loadAppearanceSettings();
        const appearance =
          saved &&
          ('mode' in saved
            ? {
                mode: saved.mode,
                font: saved.font,
                dark: { preset: saved.dark?.preset, accent: saved.dark?.accent },
                light: { preset: saved.light?.preset, accent: saved.light?.accent },
              }
            : { preset: saved.preset, font: saved.font, accent: saved.accent });
        const preview =
          input.action === 'preview' ? nextCustomization(customization, input).current : undefined;
        return done(
          JSON.stringify({
            scope: 'device',
            revision: customization?.revision ?? 0,
            current: customization?.current ?? {},
            canUndo: !!customization?.previous,
            preview,
            saved: false,
            permissionMode: ctx.permissionPolicy?.mode,
            appearance,
            homeDefaults: {
              title: welcome.homeTitle,
              subtitle: welcome.homeSubtitle,
              suggestions: welcome.enabled.suggestions,
              background: !!welcome.background,
            },
            shortcuts: shortcuts.map(({ id, keys }) => ({ id, keys })),
            videos: input.listVideos
              ? (await listVideoHistory(24)).map(({ id, ts, duration, resolution }) => ({
                  id,
                  ts,
                  duration,
                  resolution,
                }))
              : undefined,
          }),
        );
      }
      const saved = updateDesktopCustomization(input);
      return done(
        JSON.stringify({
          scope: 'device',
          revision: saved.customization?.revision ?? 0,
          current: saved.customization?.current ?? {},
          canUndo: !!saved.customization?.previous,
        }),
      );
    } catch (err) {
      return done(
        err instanceof Error && !('code' in err)
          ? err.message.slice(0, 500)
          : 'Could not update desktop settings.',
        true,
      );
    }
  }
}
