import { describe, expect, it } from 'vitest';
import {
  htmlSandboxPlaceholder,
  expandHtmlSandboxes,
  sandboxedHtml,
  parseHtmlFenceInfo,
  extractHtmlHeightHint,
  resolveHtmlSandboxHeight,
  estimateHtmlSandboxHeight,
  sanitizeCssForMeasurement,
  sanitizeInlineStyleForMeasurement,
  DEFAULT_HTML_SANDBOX_HEIGHT,
  FIT_HTML_SANDBOX_MIN_HEIGHT,
  MIN_HTML_SANDBOX_HEIGHT,
  MAX_HTML_SANDBOX_HEIGHT,
  AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT,
} from './html-sandbox';

describe('html-sandbox', () => {
  it('emits a DOMPurify-safe placeholder with base64 content', () => {
    const placeholder = htmlSandboxPlaceholder('<h1>Hi</h1>');
    expect(placeholder).toContain('class="kory-html-sandbox"');
    expect(placeholder).toContain('data-content="');
    expect(placeholder).not.toContain('<h1>');
  });

  it('round-trips Unicode content through encode/decode', () => {
    const placeholder = htmlSandboxPlaceholder('<p>✨ café — 你好</p>');
    const expanded = expandHtmlSandboxes(placeholder);
    expect(expanded).toContain('<iframe');
    expect(expanded).toContain('sandbox=""');
    expect(expanded).toContain('srcdoc="');
    // The decoded UTF-8 text survives inside the srcdoc (HTML-escaped tags).
    expect(expanded).toContain('✨ café — 你好');
    expect(expanded).toContain('&lt;p&gt;');
  });

  it('injects a strict CSP meta into the sandboxed document', () => {
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder('<b>x</b>'));
    expect(expanded).toContain("Content-Security-Policy");
    expect(expanded).toContain("default-src 'none'");
  });

  it('escapes the srcdoc payload so attribute injection cannot occur', () => {
    const malicious = '<img src=x onerror="alert(1)">';
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // The raw quote must not appear unescaped inside the srcdoc attribute.
    expect(expanded).toContain('&quot;');
    expect(expanded.slice(expanded.indexOf('srcdoc="') + 8)).not.toContain('"onerror');
  });

  it('leaves HTML without placeholders untouched', () => {
    const html = '<p>nothing to expand here</p>';
    expect(expandHtmlSandboxes(html)).toBe(html);
  });

  it('sandboxedHtml injects CSP into an existing <head> or prepends it', () => {
    expect(sandboxedHtml('<html><head><title>t</title></head></html>')).toContain(
      '<head><meta http-equiv="Content-Security-Policy"',
    );
    expect(sandboxedHtml('<div>no head</div>').startsWith('<meta')).toBe(true);
  });

  // DOMPurify can't run in bun (no DOM), so this test verifies the contract
  // structurally: the placeholder must be a bare <div> with only a class and
  // a data-* attribute — no nested elements, no event handlers, no scripts.
  // DOMPurify's default config allows <div> and data-* attributes, so this
  // shape passes through sanitize() unchanged. If this contract breaks, the
  // sandbox iframes will silently vanish after sanitization in FeedEntry.
  it('placeholder is sanitizer-safe by construction (DOMPurify contract)', () => {
    const placeholder = htmlSandboxPlaceholder('<script>alert(1)</script><b>hi</b>');

    // Must be a single <div> element with no children.
    expect(placeholder.startsWith('<div ')).toBe(true);
    expect(placeholder.endsWith('></div>')).toBe(true);

    // Must contain only class and data-content attributes — no event handlers,
    // no style, no src, no href, no script tags inside the div itself.
    expect(placeholder).not.toContain('<script');
    expect(placeholder).not.toMatch(/\son\w+=/i);
    expect(placeholder).not.toContain('src=');
    expect(placeholder).not.toContain('href=');
    expect(placeholder).not.toContain('style=');

    // The raw HTML payload must NOT appear in the placeholder — only base64.
    expect(placeholder).not.toContain('<script>alert');
    expect(placeholder).not.toContain('<b>hi</b>');

    // Verify the base64 decodes back to the original (round-trip integrity).
    const match = /data-content="([^"]*)"/.exec(placeholder);
    expect(match).not.toBeNull();
    const expanded = expandHtmlSandboxes(placeholder);
    expect(expanded).toContain('&lt;script&gt;');
  });

  it('expandHtmlSandboxes handles multiple placeholders in one document', () => {
    const html =
      htmlSandboxPlaceholder('<p>first</p>') +
      '<div>middle</div>' +
      htmlSandboxPlaceholder('<p>second</p>');
    const expanded = expandHtmlSandboxes(html);
    expect((expanded.match(/<iframe/g) ?? []).length).toBe(2);
    expect(expanded).toContain('first');
    expect(expanded).toContain('second');
    expect(expanded).toContain('<div>middle</div>');
  });

  it('parses height and flush options from fence info strings and clamps bounds', () => {
    expect(parseHtmlFenceInfo('html')).toEqual({ isHtml: true });
    expect(parseHtmlFenceInfo('html height=240')).toEqual({ isHtml: true, heightPx: 240 });
    expect(parseHtmlFenceInfo('kory-html h=180px flush')).toEqual({
      isHtml: true,
      heightPx: 180,
      flush: true,
    });
    expect(parseHtmlFenceInfo('html-sandbox height=20 borderless')).toEqual({
      isHtml: true,
      heightPx: MIN_HTML_SANDBOX_HEIGHT,
      flush: true,
    });
    expect(parseHtmlFenceInfo('html height=9999')).toEqual({
      isHtml: true,
      heightPx: MAX_HTML_SANDBOX_HEIGHT,
    });
    expect(parseHtmlFenceInfo('typescript height=240')).toEqual({ isHtml: false });
  });

  it('extracts height hints from meta tags and comments, with fence info taking precedence', () => {
    const withMeta = '<meta name="kory-height" content="260px"><div>card</div>';
    expect(extractHtmlHeightHint(withMeta)).toBe(260);
    expect(extractHtmlHeightHint('<!-- kory-height: 190 --><div>card</div>')).toBe(190);
    expect(resolveHtmlSandboxHeight('html height=310', withMeta)).toBe(310);
    expect(resolveHtmlSandboxHeight('html', withMeta)).toBe(260);
  });

  it('materializes declared height and flush class on the iframe while keeping placeholders sanitizer-safe', () => {
    const placeholder = htmlSandboxPlaceholder('<div>card</div>', { heightPx: 220, flush: true });
    expect(placeholder).not.toContain('style=');
    expect(placeholder).toContain('data-height="220"');
    expect(placeholder).toContain('data-flush="1"');

    const expanded = expandHtmlSandboxes(placeholder);
    expect(expanded).toContain('class="kory-html-frame kory-html-frame--flush"');
    expect(expanded).toContain('style="height: 220px;"');
    expect(expanded).toContain('sandbox=""');
    expect(expanded).toContain('@layer kory-base');
  });

  it('expands placeholders even when a sanitizer reorders attributes', () => {
    const placeholder = htmlSandboxPlaceholder('<b>ok</b>', { heightPx: 210 });
    const contentMatch = /data-content="([^"]*)"/.exec(placeholder);
    const reordered = `<div data-height="210" data-content="${contentMatch?.[1]}" class="kory-html-sandbox"></div>`;
    const expanded = expandHtmlSandboxes(reordered);
    expect(expanded).toContain('<iframe');
    expect(expanded).toContain('style="height: 210px;"');
  });

  it('fits an undeclared block to its visible content across the full auto-fit range', () => {
    // A tiny badge should stay compact and not reserve the default iframe height.
    const tiny = estimateHtmlSandboxHeight(undefined, '<div class="chip">Ready</div>');
    expect(tiny).toBeLessThan(DEFAULT_HTML_SANDBOX_HEIGHT);
    expect(tiny).toBeGreaterThanOrEqual(FIT_HTML_SANDBOX_MIN_HEIGHT);

    // Compact estimated height is preserved on first paint instead of being inflated to 80px.
    const compactExpanded = expandHtmlSandboxes(
      htmlSandboxPlaceholder('<div class="chip">Ready</div>'),
    );
    expect(compactExpanded).toContain(`style="height: ${tiny}px;"`);

    // Explicit SVG/image height attributes contribute to the pre-measurement estimate.
    const svgDiagram = estimateHtmlSandboxHeight(
      undefined,
      '<svg width="320" height="240" viewBox="0 0 320 240"><rect width="320" height="240"/></svg>',
    );
    expect(svgDiagram).toBeGreaterThanOrEqual(240);

    // Medium undeclared blocks grow past the historical 360px default to match live auto-fit.
    const mediumSource = Array.from(
      { length: 24 },
      (_, index) => `<p>Row ${index} with descriptive text</p>`,
    ).join('');
    const medium = estimateHtmlSandboxHeight(undefined, mediumSource);
    expect(medium).toBeGreaterThan(DEFAULT_HTML_SANDBOX_HEIGHT);
    expect(medium).toBeLessThan(AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT);

    // A dense document clamps at AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT (shared with fitHtmlSandboxes).
    const denseSource = Array.from(
      { length: 400 },
      (_, index) => `<p>Row ${index} with some descriptive text</p>`,
    ).join('');
    const dense = estimateHtmlSandboxHeight(undefined, denseSource);
    expect(dense).toBe(AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT);
    expect(AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT).toBe(MAX_HTML_SANDBOX_HEIGHT);

    // More content never estimates smaller than less content.
    const small = estimateHtmlSandboxHeight(undefined, '<p>one line</p>');
    const larger = estimateHtmlSandboxHeight(undefined, '<p>one line</p>'.repeat(6));
    expect(larger).toBeGreaterThanOrEqual(small);

    // An explicit height still wins over the content estimate.
    expect(estimateHtmlSandboxHeight('html height=520', '<p>x</p>')).toBe(520);
  });

  it('keeps style and script text out of the visible-content estimate', () => {
    const styled = estimateHtmlSandboxHeight(
      undefined,
      '<style>.a{color:red}</style><div>Hi</div>',
    );
    const noisy = estimateHtmlSandboxHeight(
      undefined,
      `<style>${'.a{color:red}'.repeat(200)}</style><div>Hi</div>`,
    );
    expect(noisy).toBe(styled);
  });
});

describe('adversarial XSS and CSP bypass attempts', () => {
  it('neutralizes data: URL injection in srcdoc', () => {
    const malicious = '<iframe srcdoc="data:text/html,<script>alert(1)</script>"></iframe>';
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // The malicious payload is HTML-escaped inside the outer srcdoc attribute,
    // so the inner data: URL cannot execute as a nested browsing context.
    expect(expanded).toContain('<iframe');
    expect(expanded).not.toContain('srcdoc="data:text/html');
    // No unescaped <script> reaches the output.
    expect(expanded).not.toContain('<script>alert(1)</script>');
  });

  it('preserves strict CSP against meta tag override attempts', () => {
    // Attacker tries to inject a permissive CSP meta to weaken the sandbox.
    const malicious = `<meta http-equiv="Content-Security-Policy" content="default-src 'unsafe-inline'">`;
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // The strict CSP is always injected first (sandboxedHtml prepends it).
    // Browsers enforce multiple CSP metas additively (most restrictive wins),
    // so the strict `default-src 'none'` still holds even if the attacker's
    // meta is rendered as a real tag inside the iframe.
    expect(expanded).toContain("default-src 'none'");
    const cspIdx = expanded.indexOf("default-src 'none'");
    // The attacker's meta is HTML-escaped within srcdoc (no unescaped <meta).
    expect(expanded).not.toContain('<meta http-equiv="Content-Security-Policy"');
    // The strict CSP must appear before any attacker-controlled content.
    const attackerIdx = expanded.indexOf("unsafe-inline'");
    if (attackerIdx !== -1) expect(cspIdx).toBeLessThan(attackerIdx);
  });

  it('neutralizes CSS expression() injection via sandbox + CSP', () => {
    const malicious = '<div style="width:expression(alert(1))">x</div>';
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // expression() has no HTML metacharacters so it survives as text inside
    // the escaped srcdoc. It is neutralized by the sandbox attribute (no
    // scripts) and CSP (default-src 'none'), not by string removal.
    expect(expanded).toContain('sandbox=""');
    expect(expanded).toContain("default-src 'none'");
    // No unescaped <div or style attribute breaks out of the srcdoc boundary.
    expect(expanded).not.toContain('<div style="width:expression');
    const afterSrcdoc = expanded.slice(expanded.indexOf('srcdoc="') + 8);
    // No unescaped double-quote that could close the srcdoc attribute early.
    expect(afterSrcdoc).not.toContain('"x</div>');
  });

  it('renders CSS @import injection as inert escaped text', () => {
    const malicious = `<style>@import 'evil.css'</style>`;
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // The @import is escaped inside srcdoc; even if rendered, the strict CSP
    // (default-src 'none') blocks stylesheet fetches. Verify no break-out.
    expect(expanded).not.toContain(`<style>@import 'evil.css'</style>`);
    // No unescaped quote that could close the srcdoc attribute early.
    const afterSrcdoc = expanded.slice(expanded.indexOf('srcdoc="') + 8);
    expect(afterSrcdoc).not.toContain(`'<`);
  });

  it('neutralizes CSS url(javascript:) injection via sandbox + CSP', () => {
    const malicious = `<div style="background:url(javascript:alert(1))">x</div>`;
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // url(javascript:) has no HTML metacharacters so it survives as text in
    // the escaped srcdoc. It is neutralized by CSP (default-src 'none') and
    // the sandbox attribute (no scripts), not by string removal.
    expect(expanded).toContain('sandbox=""');
    expect(expanded).toContain("default-src 'none'");
    // No unescaped <div breaks out of the srcdoc attribute boundary.
    expect(expanded).not.toContain('<div style="background:url(javascript');
    const afterSrcdoc = expanded.slice(expanded.indexOf('srcdoc="') + 8);
    // No unescaped double-quote that could close srcdoc early.
    expect(afterSrcdoc).not.toContain('"x</div>');
  });

  it('does not allow __proto__ pollution to alter the placeholder', () => {
    // The placeholder is base64-encoded, so JSON-shaped __proto__ payloads are
    // just encoded bytes — they cannot reach the prototype chain.
    const malicious = JSON.stringify({ __proto__: { polluted: true }, value: 'x' });
    const placeholder = htmlSandboxPlaceholder(malicious);
    expect(placeholder).not.toContain('__proto__');
    expect(placeholder).not.toContain('polluted');
    // Verify the global prototype is untouched after encoding.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('handles a very long payload (1MB+) without crashing or hanging', () => {
    const big = '<div>' + 'A'.repeat(1024 * 1024) + '</div>';
    const start = Date.now();
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(big));
    const elapsed = Date.now() - start;
    expect(expanded).toContain('<iframe');
    // Should complete quickly (well under 5s) — no pathological regex.
    expect(elapsed).toBeLessThan(5000);
  });

  it('neutralizes Unicode bidi override characters wrapping a script', () => {
    // U+202E (RIGHT-TO-LEFT OVERRIDE) attempts to visually disguise a script.
    const malicious = `\u202e<script>alert(1)</script>`;
    const placeholder = htmlSandboxPlaceholder(malicious);
    // The bidi char is just encoded bytes; the script must not appear raw.
    expect(placeholder).not.toContain('<script>alert(1)</script>');
    const expanded = expandHtmlSandboxes(placeholder);
    expect(expanded).not.toContain('<script>alert(1)</script>');
    expect(expanded).toContain('&lt;script&gt;');
  });

  it('escapes form elements so they cannot submit inside the sandbox', () => {
    const malicious = `<form action="http://evil.com"><input type="submit"></form>`;
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // The iframe has sandbox="" (no forms) AND form-action 'none' in CSP.
    // The form markup is escaped within srcdoc so it cannot break out.
    expect(expanded).not.toContain(`<form action="http://evil.com">`);
    // No unescaped quote that could close srcdoc early.
    const afterSrcdoc = expanded.slice(expanded.indexOf('srcdoc="') + 8);
    expect(afterSrcdoc).not.toContain(`"action="http://evil.com`);
  });

  it('escapes SVG onload handlers so they cannot fire', () => {
    const malicious = `<svg onload="alert(1)">x</svg>`;
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // The <svg and onload are HTML-escaped within srcdoc; even when the
    // browser unescapes them, the sandbox attribute (no scripts) and CSP
    // prevent the onload handler from firing.
    expect(expanded).toContain('sandbox=""');
    expect(expanded).toContain("default-src 'none'");
    // No unescaped <svg onload reaches the raw output.
    expect(expanded).not.toContain('<svg onload="alert(1)">');
    // No unescaped double-quote that could close the srcdoc attribute early.
    const afterSrcdoc = expanded.slice(expanded.indexOf('srcdoc="') + 8);
    expect(afterSrcdoc).not.toContain('">x</svg>');
  });

  it('escapes iframe src javascript: injection attempts', () => {
    const malicious = `<iframe src="javascript:alert(1)">`;
    const expanded = expandHtmlSandboxes(htmlSandboxPlaceholder(malicious));
    // The inner iframe markup is escaped; only the outer sandbox iframe is real.
    expect(expanded).not.toContain(`<iframe src="javascript:alert(1)">`);
    const afterSrcdoc = expanded.slice(expanded.indexOf('srcdoc="') + 8);
    expect(afterSrcdoc).not.toContain(`"src="javascript:alert(1)`);
  });
});

describe('theme-native canvas and measurement sanitization', () => {
  it('injects matching color-scheme, transparent canvas, flow-root body, and theme tokens into @layer kory-base', () => {
    const darkDoc = sandboxedHtml('<div>card</div>', {
      scheme: 'dark',
      vars: {
        '--color-surface-1': '#151210',
        '--color-text-primary': '#f6efe2',
        '--color-accent': '#d5b261',
      },
    });
    expect(darkDoc).toContain('@layer kory-base{');
    expect(darkDoc).toContain('color-scheme:dark;');
    expect(darkDoc).toContain('--color-surface-1:#151210');
    expect(darkDoc).toContain('--color-text-primary:#f6efe2');
    expect(darkDoc).toContain('--color-accent:#d5b261');
    expect(darkDoc).toContain('background:transparent;color:var(--color-text-primary)');
    expect(darkDoc).toContain('body{display:flow-root}');

    const lightDoc = sandboxedHtml('<div>card</div>', {
      scheme: 'light',
      vars: {
        '--color-surface-1': '#f8f9fa',
        '--color-text-primary': '#212529',
      },
    });
    expect(lightDoc).toContain('color-scheme:light;');
    expect(lightDoc).toContain('--color-text-primary:#212529');
  });

  it('rejects unsafe theme variable values during sandbox style injection', () => {
    const doc = sandboxedHtml('<div>x</div>', {
      scheme: 'dark',
      vars: {
        '--color-accent': '#d5b261',
        '--color-evil': 'red; } body { background: url(https://evil.example/leak) }',
        '--color-img': 'image("https://evil.example/i.png")',
        '--color-src': 'src("https://evil.example/s.png")',
      },
    });
    expect(doc).toContain('--color-accent:#d5b261');
    expect(doc).not.toContain('evil.example');
    expect(doc).not.toContain('--color-evil');
    expect(doc).not.toContain('--color-img');
    expect(doc).not.toContain('--color-src');
  });

  it('supports opt-in framed fence attribute while defaulting to frameless and marking estimated heights scrollable', () => {
    expect(parseHtmlFenceInfo('html framed')).toEqual({ isHtml: true, framed: true });
    expect(parseHtmlFenceInfo('html bordered h=200')).toEqual({
      isHtml: true,
      heightPx: 200,
      framed: true,
    });

    const defaultFrame = expandHtmlSandboxes(htmlSandboxPlaceholder('<div>plain</div>'));
    expect(defaultFrame).toContain('class="kory-html-frame kory-html-frame--scrollable"');
    expect(defaultFrame).toContain('data-height-estimated="1"');
    expect(defaultFrame).not.toContain('kory-html-frame--framed');

    const metaHeightFrame = expandHtmlSandboxes(
      htmlSandboxPlaceholder('<meta name="kory-height" content="210"><div>sized</div>'),
    );
    expect(metaHeightFrame).toContain('class="kory-html-frame"');
    expect(metaHeightFrame).toContain('style="height: 210px;"');
    expect(metaHeightFrame).not.toContain('data-height-estimated');
    expect(metaHeightFrame).not.toContain('kory-html-frame--scrollable');

    const framed = expandHtmlSandboxes(
      htmlSandboxPlaceholder('<div>boxed</div>', { heightPx: 180, framed: true }),
    );
    expect(framed).toContain('class="kory-html-frame kory-html-frame--framed"');
    expect(framed).not.toContain('data-height-estimated');
  });

  it('scrubs network fetches and active CSS from measurement styles while mapping root/html/body selectors', () => {
    const rawCss = [
      '/* comment */',
      '@import url("https://evil.example/a.css");',
      '@font-face { font-family: leak; src: url("https://evil.example/f.woff2"); }',
      '@layer kory-base { :root { --gap: 8px; } html, body { margin: 0; } }',
      'body { padding: 12px; background: url("https://evil.example/bg.png"); }',
      '.card-body, tbody, #html-wrap { width: expression(alert(1)); }',
      '.grid { width: calc(100% - 16px); background: linear-gradient(135deg, red, blue); }',
      '@media (max-width: 600px) { body { padding: 6px; content: "body html"; } }',
    ].join('\n');

    const sanitized = sanitizeCssForMeasurement(rawCss);
    expect(sanitized).not.toContain('@import');
    expect(sanitized).not.toContain('@font-face');
    expect(sanitized).not.toContain('evil.example');
    expect(sanitized).not.toContain('expression(');
    expect(sanitized).toContain('.kory-measure-html { --gap: 8px; }');
    expect(sanitized).toContain('.kory-measure-html, .kory-measure-body { margin: 0; }');
    expect(sanitized).toContain('.kory-measure-body { padding: 12px;');
    // Unrelated selectors containing html/body substrings must stay untouched.
    expect(sanitized).toContain('.card-body, tbody, #html-wrap');
    // Legitimate layout and gradient functions stay intact.
    expect(sanitized).toContain('calc(100% - 16px)');
    expect(sanitized).toContain('linear-gradient(135deg, red, blue)');
    // String literals inside declarations must stay untouched.
    expect(sanitized).toContain('content: "body html"');

    // CSS escape obfuscation cannot smuggle @import or url(...) past measurement scrubbing.
    const obfuscated = sanitizeCssForMeasurement(
      '@\\69 mport "https://evil.example/leak.css"; body { background: \\75 rl("https://evil.example/p.png"); }',
    );
    expect(obfuscated).not.toContain('evil.example');
    expect(obfuscated).not.toContain('@import');
  });

  it('strips CSS Images 4/5 string-URL functions, nested image-sets, paint/element, and quote-desync escapes', () => {
    const vectors = [
      'body{background:image("https://evil.example/x.png")}',
      'body{background:src("https://evil.example/s.png")}',
      'body{background:image-set(linear-gradient(red, blue) 1x, "https://evil.example/a)b.png" 2x)}',
      'body{background:-webkit-image-set("https://evil.example/w.png" 1x)}',
      'body{background:cross-fade(50% "https://evil.example/c1.png", image("https://evil.example/c2.png"))}',
      'body{background:-webkit-cross-fade("https://evil.example/wc.png", "https://evil.example/wc2.png", 50%)}',
      'body{background:element(#leak); mask:paint(evilWorklet); content:attr(data-u url)}',
      'body{background:-moz-element(#leak)}',
      'body{background:im\\61 ge("https://evil.example/hex.png")}',
      'body{background:\\73\\72\\63("https://evil.example/src-hex.png")}',
      'body{--x:"\\"";background:image("https://evil.example/quote-desync.png")}',
    ];

    for (const css of vectors) {
      const sanitized = sanitizeCssForMeasurement(css);
      expect(sanitized).not.toContain('evil.example');
      expect(sanitized).not.toMatch(/\b(?:image|src|image-set|cross-fade|element|paint|attr)\s*\(/i);
    }

    const inline = sanitizeInlineStyleForMeasurement(
      'padding: 8px; background: image("https://evil.example/inline.png"); mask-image: src("https://evil.example/m.png");',
    );
    expect(inline).toContain('padding: 8px');
    expect(inline).not.toContain('evil.example');
    expect(inline).not.toMatch(/\b(?:image|src)\s*\(/i);
  });
});
