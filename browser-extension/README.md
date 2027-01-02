# Koryphaios Tab

This opt-in Chromium extension shares one document with a local Koryphaios chat. It uses the same fixed browser actions as the built-in browser. Each tab needs its own pairing link.

## Install and connect

1. From the repository root, run `bun browser-extension/build.ts`.
2. Open your Chromium browser’s extension manager, turn on Developer mode, choose **Load unpacked**, and select `browser-extension/unpacked`.
3. Open the intended chat in the desktop app. Enable Computer Use, allow the personal browser under the applicable policy, and choose **Copy pairing link** in Computer Use settings.
4. On the intended HTTP or HTTPS page, select the extension. Verify the displayed site, paste the private link within two minutes, and choose **Share this tab**. Local control pages cannot be shared.
5. Choose the shared tab in the chat. **Open chat** returns to its owner. **Stop** disconnects this tab and stops its active chat run. The extension popup offers the same controls if the page covers the indicator.

The link is single use. Never paste it into a web page or message. The extension sends the site origin and title to the local app. During authorized actions it can read page text and controls and interact with the shared document. Share only pages you trust. Leaving or reloading the document ends sharing. A browser worker restart also requires a fresh link.

## Test

After building, run `bun browser-extension/smoke.mjs` with the repository’s Playwright Chromium installed. This uses an isolated browser profile, the real browser routes on a temporary loopback server, and two synthetic pages. A temporary extension copy receives permission for the fixture origin because the harness opens the popup directly. No personal browser profile or live chat is used.
