// Run with Bun. Use an ephemeral profile and the real Elysia browser routes.
import { chromium } from '@playwright/test';
import { strict as assert } from 'node:assert';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, cp, rm } from 'node:fs/promises';
import { recordRequestPeer } from '../backend/src/auth/request-peer';
import { computerBrowserRoutes } from '../backend/src/routes/v1/computer-browser';
import { createBrowserPairing } from '../backend/src/computer-use/browser-pairing';
import { listBrowserTabs, runBrowserTabAction } from '../backend/src/computer-use/browser-tabs';
import { noteComputerActivity, endComputerActivity } from '../backend/src/computer-use/live';
import { setComputerAccent, readComputerChatRequest } from '../backend/src/computer-use/indicator';

const origin = 'https://fixture.example.test';
const sessions = [crypto.randomUUID(), crypto.randomUUID()];
const extension = await mkdtemp(join(tmpdir(), 'kory-tab-test-'));
await cp(resolve(import.meta.dirname, 'unpacked'), extension, { recursive: true });
// A test popup page does not grant activeTab. Only this temporary extension
// copy can read the synthetic origin fulfilled by Playwright below.
const path = join(extension, 'manifest.json');
const manifest = await Bun.file(path).json();
manifest.host_permissions.push(origin + '/*');
await Bun.write(path, JSON.stringify(manifest));
const broker = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request, server) {
    recordRequestPeer(request, server.requestIP(request)?.address ?? null);
    const response = await computerBrowserRoutes.handle(request);
    if (!response.ok) console.warn(new URL(request.url).pathname, response.status);
    return response;
  },
});
setComputerAccent('#123456');
let context;
try {
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  const worker =
    context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 7000 }));
  const pages = [context.pages()[0], await context.newPage()];
  const popup = await context.newPage();
  await popup.goto(new URL('popup.html', worker.url()).href);
  const send = (index, type) =>
    popup.evaluate(
      async ({ type, origin, link, index }) => {
        const [tab] = await chrome.tabs.query({ url: origin + '/' + index });
        return chrome.runtime.sendMessage({ type, origin, link, tabId: tab.id });
      },
      {
        type,
        origin,
        index,
        link:
          type === 'connect'
            ? broker.url.origin +
              '/api/v1/computer-use/browser/connect#' +
              createBrowserPairing(sessions[index])
            : undefined,
      },
    );
  await Promise.all(
    pages.map(async (page, index) => {
      await page.route(origin + '/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<title>Fixture</title><button>Example ' + index + '</button>',
        }),
      );
      await page.goto(origin + '/' + index);
      assert.equal(await send(index, 'connect'), true);
    }),
  );
  await Promise.all(
    sessions.map(async (sessionId, index) => {
      for (let n = 0; n < 50 && !listBrowserTabs(sessionId).length; n++) await Bun.sleep(100);
      const [target] = listBrowserTabs(sessionId);
      assert.equal(target?.appId, 'koryphaios.personal-browser');
      noteComputerActivity({ target, sessionId, action: 'computer_list_elements' });
      const result = await runBrowserTabAction(
        sessionId,
        { kind: 'listElements', target },
        AbortSignal.timeout(5000),
      );
      assert.equal(result.elements?.[0]?.name, 'Example ' + index);
      await pages[index].waitForFunction(
        () =>
          document.documentElement.lastElementChild.style.getPropertyValue('--accent') ===
          '#123456',
        null,
        { timeout: 3000 },
      );
    }),
  );
  assert.equal(await send(0, 'open'), true);
  assert.equal(readComputerChatRequest()?.sessionId, sessions[0]);
  // No manager turn exists in this isolated harness.
  endComputerActivity(sessions[0]);
  assert.equal(await send(0, 'stop'), true);
  assert.equal(listBrowserTabs(sessions[0]).length, 0);
  assert.equal(await send(0, 'status'), false);
  assert.equal(await send(1, 'status'), true);
  await pages[1].reload();
  for (let n = 0; n < 30 && listBrowserTabs(sessions[1]).length; n++) await Bun.sleep(100);
  assert.equal(listBrowserTabs(sessions[1]).length, 0);
  console.log(
    'Chromium paired two documents, read each separately, opened the owning chat, stopped one and disconnected the other on reload.',
  );
} finally {
  await context?.close();
  broker.stop(true);
  await rm(extension, { recursive: true, force: true });
}
