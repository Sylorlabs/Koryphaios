# Desktop customization and agent settings

**Status — Current user and operator documentation**

Ask Kory to make the composer rounder, display an emoji for a provider, add a button that opens Usage, or put a code aquarium behind chat. These changes apply across chats served by this desktop backend. Open **Settings → Appearance → Desktop customizations** to inspect overrides, preview an animation or a muted video from your gallery, undo the latest change, or clear all overrides. Expand **View active overrides** and use **Reset** on one section to keep changes to other sections. Clearing them preserves the underlying theme, welcome page and shortcuts.

## Permissions

In **Settings → Agent behavior → Behavior → Advanced → Permissions & safety**, find **Tool access**. Select **Preset to customize** and open **App settings & integrations**. Each tool has its own override. Preset uses the defaults below. Ask prompts on every call, including reads. Allow skips prompts. Block denies the tool, even in YOLO. YOLO supports Allow and Block. The manager can use these tools. Workers and reviewers cannot.

| Preset              | Inspect and preview | Visual overrides                                | Buttons, provider icons, undo, reset, saved settings and connections |
| ------------------- | ------------------- | ----------------------------------------------- | -------------------------------------------------------------------- |
| Ask or Accept edits | Allow               | Ask                                             | Ask                                                                  |
| Guarded             | Allow               | Allow                                           | Ask                                                                  |
| YOLO                | Allow               | Allow                                           | Allow                                                                |
| Custom              | Allow               | Follow risky-action and automatic tool settings | Follow risky-action and automatic tool settings                      |

Read-only host contexts cannot apply changes. The agent cannot grant itself tools or change approval, sandbox or routing permissions through these settings.

## Tool contract

Use `manage_desktop_ui` with `{"action":"inspect"}` to read the current revision, overrides, saved appearance, home copy and shortcut bindings. For a dry run, send a patch with `action` set to `preview`. It returns the merged result without changing the app. For example, after inspecting a fresh installation at revision 0, send the following to apply a change.

```json
{
  "action": "apply",
  "revision": 0,
  "patch": {
    "accent": "#36B4AD",
    "composer": { "radius": 20, "tint": "#36B4AD", "fontSize": 16, "sendRadius": 18 },
    "providerIcons": [{ "provider": "codex", "glyph": "🐠" }],
    "buttons": [
      {
        "label": "Usage",
        "action": "settings",
        "section": "billing",
        "variant": "solid",
        "color": "#36B4AD",
        "radius": 14,
        "glyph": "◔"
      },
      { "label": "Review", "action": "insert", "text": "Review my pending changes." }
    ],
    "background": { "kind": "aquarium", "speed": 0.8, "count": 8 }
  }
}
```

- Include the inspected revision to reject stale updates. The desktop stores one undo snapshot in the same atomic write. `undo` consumes it. `reset` clears overrides and can itself be undone.
- `home` and `composer` merge individual fields. Arrays and the background replace their entire section. Set a section to `null` to remove its override. Colors take six-digit hexadecimal values.
- Actions require clicks. The supported actions are `insert`, `settings`, `workflows`, `models` and `focus`. Insert keeps the draft editable and never sends it. Provider icons accept one or two displayed characters, including emoji.
- A button accepts an optional `glyph`, `color`, `radius` and `variant` (`subtle`, `outline` or `solid`). The app chooses a contrasting text color on solid buttons. Under `composer`, use `sendColor` and `sendRadius` for the ordinary Send button. Stop, Interrupt, Steer and Queue retain their action-specific styling.
- Backgrounds support `aquarium`, `stars`, `glyphs` and `video`. Supply a short list of text glyphs for a custom animation. For video, inspect with `listVideos: true` and use a gallery ID as `historyId`. The gallery retains the clip. If it expires or is deleted, the original background remains visible. Videos are muted. Reduced motion and hidden tabs pause playback and animation.
- Scripts, arbitrary styles, shell commands, remote media and filesystem paths are outside the customization schema.

## Saved preferences

Use `manage_settings` with `{"action":"describe"}` to discover editable fields, allowed values and ranges. Supply `scope` to limit discovery to one section. Use `get` with an optional `keys` array to read current values, then `update` with a patch to change several values in that section together.

| Scope            | What can change                                                                                                                                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`        | Planning, research, context, critic behavior, worker notifications and reasoning display. This is the default for reads and edits. Reads include chat overrides. Writes change project defaults and preserve chat overrides. |
| `chat`           | The default action for future busy sends to a manager or worker with an unpaused queue in this chat. Set `busySendAction` to `steer`, `queue` or `interrupt`.                                                                |
| `appearance`     | Theme mode, interface font, app zoom and separate dark and light presets, base colors and primary and secondary accents.                                                                                                     |
| `shortcuts`      | Existing navigation and view bindings by action ID. Use the abstract `Mod` token, optional `Shift` or `Alt`, then one letter, digit, comma, period or slash. Duplicate bindings are rejected.                                |
| `welcome`        | Home title, subtitle, suggestion visibility and the fit, position and opacity of an existing welcome image.                                                                                                                  |
| `billing`        | Display spending, tokens or limits. Include or hide connected providers in the dashboard and sidebar. Show or hide the estimated API cost of subscription usage.                                                             |
| `providerMemory` | Read and edit dated notes for a connected provider's current account. See [Provider memory](provider-memory.md) for the required account reference and note ID.                                                              |
| `spendCaps`      | Enable or change device safety limits and the response to crossing them. Limits are in whole US cents. Zero removes a limit. Changing a limit keeps paused sessions paused.                                                  |

For example, this single edit changes the font and zoom across the app while keeping each scheme's other colors intact.

```json
{
  "action": "update",
  "scope": "appearance",
  "patch": {
    "mode": "system",
    "font": "geist",
    "zoom": 1.1,
    "dark": { "preset": "nord", "accent": "cyan" },
    "light": { "preset": "mint", "secondaryAccent": "emerald" }
  }
}
```

These device settings use the same saved preferences as the desktop controls. Connected windows refresh after changes. A desktop accent or home override takes precedence until cleared with `manage_desktop_ui`. Its undo history covers only overrides. To restore a saved preference, patch its previous value or edit it in Settings.

The settings tool exposes the listed sections. Per-window panel positions, local-only bindings, sending, voice capture, archiving, dialog dismissal, welcome image sources and suggestion prompt or execution settings remain outside its editable fields. The agent cannot run arbitrary UI code or call arbitrary settings endpoints.

## Integrations

Use `connect_custom_provider` with a label and base URL to add a new endpoint that works without credentials. Registration requires successful catalog discovery and never replaces an existing provider. For an endpoint that requires authentication, use the same tool with `{"action":"setup","label":"Example","baseUrl":"https://example.com/v1"}`. Optional `kind` can be `openai`, `anthropic` or `gemini`. Setup requests a prefilled form in the active chat without contacting the endpoint or saving a provider. An open Settings drawer or unfinished form is left alone. Review the destination in **Settings → Providers & models → Add a custom provider**, enter secrets there and click **Check catalog & add provider**. Catalog access does not confirm inference or switch the active model.

Use `manage_mcp_server` with `search` and a query to find a registry listing, then `add` with a local `name` and the exact `registryId` and `registryVersion` from the search result. Kory checks the listing again before installing. If it changed, run a new search and review the new version. Enter required secrets in MCP settings. Keep credentials out of chat, desktop overrides and tool arguments.
