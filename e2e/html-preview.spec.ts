import { expect, test } from '@playwright/test';

// The shell's CSS zoom and the frame's canvas both affect the rendered pixels.
// An iframe can have transparent computed styles yet paint a solid rectangle.
test('an HTML preview keeps its intrinsic width and shows the chat canvas at every zoom', async ({
  page,
}) => {
  await page.route('**/__html-preview-layout', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body><main></main></body></html>',
    }),
  );
  await page.goto('/__html-preview-layout');
  await page.addStyleTag({
    content:
      'html{zoom:var(--app-css-zoom)} main{display:flow-root;background:rgb(43,106,135);width:440px}',
  });
  const frame = page.locator('iframe');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(async (theme) => {
      const css = '/src/lib/utils/chat-markdown.css';
      const helpers = '/src/lib/utils/html-sandbox.ts';
      await import(css);
      const { expandHtmlSandboxes, htmlSandboxPlaceholder, fitHtmlSandboxes } = await import(
        helpers
      );
      const main = document.querySelector('main')!;
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = theme;
      main.style.colorScheme = theme === 'dark' ? 'light' : 'dark';
      main.innerHTML = expandHtmlSandboxes(
        htmlSandboxPlaceholder('<button style="width:72px;height:24px">Save</button>') +
          htmlSandboxPlaceholder('<section style="height:64px">Details</section>'),
      );
      if (theme === 'light') fitHtmlSandboxes(main);
    }, theme);
    await expect(frame.last()).toHaveAttribute('data-scheme', theme);
    await expect(frame.last().contentFrame().locator('section')).toBeVisible();
    for (const scale of [0.65, 1, 1.25]) {
      await page.evaluate(
        (scale) => document.documentElement.style.setProperty('--app-css-zoom', String(scale)),
        scale,
      );
      await expect.poll(() => frame.first().evaluate((f) => f.clientWidth)).toBe(72);
      const box = (await frame.last().boundingBox())!;
      expect(Math.abs(box.width - 440 * scale)).toBeLessThan(1);
      expect(Math.abs(box.height - 66 * scale)).toBeLessThan(1);
      // Read a single pixel well inside the transparent right half of the
      // section. No scripts or same-origin access inside the preview.
      const sample = await page.screenshot({
        clip: {
          x: Math.floor(box.x + box.width * 0.8),
          y: Math.floor(box.y + box.height * 0.68),
          width: 1,
          height: 1,
        },
        scale: 'css',
      });
      const pixel = await page.evaluate(
        async (bytes) => {
          const bitmap = await createImageBitmap(
            new Blob([Uint8Array.from(bytes)], { type: 'image/png' }),
          );
          const ctx = document.createElement('canvas').getContext('2d')!;
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          return Array.from(ctx.getImageData(0, 0, 1, 1).data);
        },
        [...sample],
      );
      expect(pixel).toEqual([43, 106, 135, 255]);
    }
  }
});
