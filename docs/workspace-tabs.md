# Workspace tabs

**Status — Current user documentation**

In a project chat, use **+** in the top row to open a side chat, terminal,
note, file, plan, browser, simulator, app window or Git changes. Select a worker or plan in the same
row to follow it alongside the conversation. Drag the divider to resize the
panel. **Full view** gives the tab the entire workspace. When space is tight,
use **Return to main chat** to get back to the conversation.

**View changes** and **Advanced view** in the chat's Git controls open the
same tab. Select a file to inspect its diff. Staging and unstaging here change
the project's Git index.

## Customize sidebar names and icons

Open **Settings → Names & icons**. Choose **Projects**, **Workspaces** or
**Machines**, then search for the item. You can also right-click an item
in the sidebar. Editing a different project keeps your current chat open.
The preview shows the icon at sidebar size before you save.

Machines use the detected operating system logo by default. When Linux
reports a recognized distribution, its logo appears automatically. Other
Linux machines use Tux. Under **System icon**, choose a logo manually or
select **Automatic** to resume detection. You can also use letters, an emoji,
a cropped picture or a solid color. **Reset to default** restores both the
original name and the default icon.

Local project changes sync to other clients connected to that project.
Workspace, machine and linked folder customizations stay on this device.
They leave folder paths and registered device names unchanged. The local
machine is always available here, even when the sidebar hides its row.

Hover over the dot beside a machine name to check its status. Green means
**Online**, red means **Offline**, and orange means **Sign-in required**.
Expand an orange row for help reconnecting. A rejected relay login affects
all desktops using that relay. A rejected compute pairing affects only
that machine.

## Preview local files

Choose **+ → Open files…**, drop files on the tab bar, or paste a file with
a tab focused. Each file opens in its own tab. Switching tabs pauses playback.
Closing the tab or switching chats releases the preview.

Images have fit and zoom controls. Video and audio support depends on the
desktop webview's codecs. Text previews show up to 512 KiB. HTML opens as
source text. Binary previews show the first 4 KiB in hexadecimal. Opening a
preview keeps the file local. To share a file with an agent, attach it in
the chat composer separately.

## Browse a site

**+ → New browser tab** opens a private Tauri webview in the desktop app.
Sign in directly on the site. There is no cookie import. To use an existing
browser profile, enter the address and choose **Open in**. The list comes
from the operating system's registered web handlers.

Use **Remote browser** with the HTTP or HTTPS live-view link from your remote
browser service. A debugging WebSocket URL will not work here.

Open **Browser profiles** or **Remote browser profiles** and choose **New profile**
to save a name and public start page on this computer. Use a complete HTTP or
HTTPS address without credentials, query parameters or fragments. Keep private
links out of profiles. Select a profile to rename it, change its start page,
or delete it. **Save profile** stores the settings. **Open** loads the page.
These profiles do not store cookies or logins.

## Preview an app window

Choose **+ → Show app window**. Use **One-time preview** or create a named
profile with a size and frame rate. Select **Choose window** and pick a single
app window in the system picker. The preview is local, muted and read-only.
Use the original window to interact with the app. This requires a browser or
desktop webview that supports sharing and identifying individual windows.

Switching tabs pauses the preview while sharing stays on. **Stop sharing**
or close the tab to release the stream. Each new share requires picking a
window again. When sharing is off, use the pencil to edit or rename the
selected profile, or the trash button to delete it.

## Connect a simulator

In the desktop app, choose **+ → iOS Simulator** or **+ → Android Emulator**.
Pick a device and start it if needed. The preview is read-only. Enter a web
address and select **Open on device** to send the URL to the device. Use the
simulator or emulator window for taps and typing. If the device browser
shows a first-run screen, finish setup there and send the URL again.

To keep several setups, open **Simulator settings** in the panel and choose
**New profile**. Give it a name and specify the tools for that setup.

- **iOS on macOS** — Select the Xcode installation that has your runtime.
  You can also paste an absolute path such as `/Applications/Xcode-beta.app`
  or choose its `Contents/Developer` directory. If you use a separate
  CoreSimulator device set, choose its root folder. Leave the field blank
  for the default set. This choice leaves the system's Xcode selection alone.
- **Android** — Select the SDK folder containing `platform-tools`. Starting a
  configured virtual device also requires the SDK's emulator tool. The picker
  uses the default local ADB server and excludes physical devices.

Use **Find devices** to check the paths. Choose a preferred device, then
**Apply**. The desktop app remembers profiles locally across chats. Use
**Refresh devices** after adding a device.

Switch setups with **Simulator profile** in the panel. **Automatic** uses
the default installation. Open settings to edit a setup or its name and
apply your changes. **Delete profile** asks for confirmation and removes
only the saved settings. Your installed tools, runtimes and devices stay
in place.
