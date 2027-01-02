import { test, expect } from '@playwright/test';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

test('sandbox demos fit their contents and only answer through the chosen label', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const { bearerToken } = await createAuthSession(request);
  const api = new ApiClient(request, E2E_BACKEND_URL, bearerToken);
  const title = `Visual question ${Date.now()}`;
  const sessionId = await api.createSession(title);
  const questionId = 'visual-demo';
  const answers: unknown[] = [];
  // Replace the idle-session question projection. Keep the real session,
  // socket and app, without starting a provider turn or sending test answers.
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const sent = JSON.parse(String(message));
      if (sent.type === 'user_input') answers.push(sent);
      else server.send(message);
    });
    server.onMessage((message) => {
      const event = JSON.parse(String(message));
      if (event.sessionId === sessionId && event.type === 'kory.ask_user_resolved') {
        socket.send(
          JSON.stringify({
            type: 'kory.ask_user',
            sessionId,
            timestamp: Date.now(),
            payload: {
              questionId,
              question:
                'Which layout do you prefer?\n\n```html\n<button style="width:72px;height:24px">Save</button>\n```',
              options: ['Minimal', 'Detailed', 'Stacked'],
              optionPreviews: [
                '<button style="width:80px;height:28px">Save</button>',
                '<details><summary>Details</summary>Two fields</details>',
                '<section style="height:65px;background:var(--color-surface-3)">Stacked</section>',
              ],
              allowOther: true,
            },
          }),
        );
      } else socket.send(message);
    });
  });
  await injectAuthIntoPage(page, bearerToken);
  await page.goto('/');
  await waitForAppShell(page);
  await page.getByRole('button', { name: `Open session ${title}` }).click();
  const card = page.getByTestId('question-card');
  const markdownFrame = card.locator('.question iframe');
  // Chromium can report fractional computed widths at compact zoom. Check
  // the assigned layout size and the scaled size actually rendered on screen.
  const expectLayout = async (frame: typeof markdownFrame, width: number) => {
    await expect.poll(() => frame.evaluate((el) => el.clientWidth)).toBe(width);
    await expect
      .poll(() =>
        frame.evaluate((el, width) => {
          const zoom = Number(getComputedStyle(el).getPropertyValue('--app-css-zoom')) || 1;
          const rect = el.getBoundingClientRect();
          return Math.abs(rect.width - width * zoom) < 0.1 && rect.height / zoom < 40;
        }, width),
      )
      .toBe(true);
  };
  await expectLayout(markdownFrame, 72);
  const frames = card.locator('.preview iframe');
  await expect(frames).toHaveCount(3);
  await expect(card.locator('button iframe')).toHaveCount(0);
  const compact = frames.first();
  await expect(compact).toHaveAttribute('sandbox', '');
  await expectLayout(compact, 80);
  await expect(compact).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  // A mismatched parent scheme used to produce an opaque black canvas,
  // despite the transparent CSS background of both documents.
  const scheme = (await compact.getAttribute('data-scheme'))!;
  await card.evaluate((el, scheme) => {
    el.style.colorScheme = scheme === 'dark' ? 'light' : 'dark';
  }, scheme);
  await expect(compact).toHaveCSS('color-scheme', scheme);
  await expect(markdownFrame).toHaveCSS('color-scheme', scheme);
  for (const zoom of [1.25, 1, 0.65]) {
    const rule = await page.addStyleTag({
      content: `html { --app-css-zoom: ${zoom} !important; }`,
    });
    await expectLayout(markdownFrame, 72);
    await expectLayout(compact, 80);
    await rule.evaluate((el) => el.remove());
  }
  // A CSS-scaled shell uses different coordinates than an opaque child
  // document. Use a real pointer at the disclosure's position in the frame.
  const preview = frames.nth(1);
  const demo = preview.contentFrame();
  await preview.scrollIntoViewIfNeeded();
  const box = await preview.boundingBox();
  expect(box).not.toBeNull();
  const center = await demo.locator('summary').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      x: (r.x + r.width / 2) / window.innerWidth,
      y: (r.y + r.height / 2) / window.innerHeight,
    };
  });
  await page.mouse.click(box!.x + box!.width * center.x, box!.y + box!.height * center.y);
  await expect(demo.locator('details')).toHaveAttribute('open', '');
  await expect
    .poll(() =>
      demo
        .locator('details')
        .evaluate((element) => element.getBoundingClientRect().bottom <= window.innerHeight),
    )
    .toBe(true);
  expect(answers).toEqual([]);

  await page.setViewportSize({ width: 390, height: 800 });
  await expectLayout(markdownFrame, 72);
  await expectLayout(compact, 80);
  await expect.poll(async () => card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await expect(card.getByRole('button', { name: 'Custom response' })).toBeVisible();
  await card.getByRole('button', { name: 'Detailed' }).click();
  await expect
    .poll(() => answers)
    .toEqual([expect.objectContaining({ sessionId, questionId, selection: 'Detailed' })]);
  await expect(card).toHaveCount(0);
});
