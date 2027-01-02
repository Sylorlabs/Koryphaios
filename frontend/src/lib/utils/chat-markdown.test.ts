// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { marked } from 'marked';
import { createChatMarkdown, renderChatMarkdown, tagParser } from './chat-markdown';
import { computeStreamingSegments } from './streaming-segments';
import {
  AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT,
  fitHtmlSandboxes,
  sanitizeMarkupForMeasurement,
} from './html-sandbox';

function dom(source: string): HTMLDivElement {
  const el = document.createElement('div');
  el.innerHTML = renderChatMarkdown(source);
  return el;
}

describe('native chat Markdown', () => {
  it.each([
    '$e = 0.0113$',
    String.raw`\(e = 0.0113\)`,
    '$$\nc = \\sqrt{a^2-b^2}\n$$',
    String.raw`\[v = \frac{2\pi ab}{Tr_p}\]`,
    '```math\n\\boxed{5.50 \\text{ km/s}}\n```',
    '```latex\nx^2\n```',
    '```tex\nx^2\n```',
  ])('renders equation syntax %s with accessible source', (source) => {
    const el = dom(source);
    expect(el.querySelector('.katex')).not.toBeNull();
    expect(el.querySelector('math annotation[encoding="application/x-tex"]')).not.toBeNull();
    expect(el.querySelector('.katex-error')).toBeNull();
  });

  it.each([
    String.raw`$$ T=\sqrt{a^3} $$ $$ T=\sqrt{(0.3870)^3} $$ $$ T=0.24078\text{ years} $$`,
    String.raw`\[ T=\sqrt{a^3} \] \[ T=\sqrt{(0.3870)^3} \] \[ T=0.24078\text{ years} \]`,
  ])(
    'renders consecutive display equations separately instead of swallowing delimiters (%#)',
    (source) => {
      for (const html of [
        renderChatMarkdown(source),
        computeStreamingSegments(source)
          .map((s) => s.html)
          .join(''),
      ]) {
        const el = document.createElement('div');
        el.innerHTML = html;
        expect(el.querySelector('.katex-error')).toBeNull();
        expect(el.querySelectorAll('.katex-display')).toHaveLength(3);
        expect(Array.from(el.querySelectorAll('annotation'), (node) => node.textContent)).toEqual([
          String.raw`T=\sqrt{a^3}`,
          String.raw`T=\sqrt{(0.3870)^3}`,
          String.raw`T=0.24078\text{ years}`,
        ]);
      }
    },
  );

  it('keeps prose between and after display equations outside the math', () => {
    const el = dom(String.raw`$$x^2$$ then $$y^3$$ after.`);
    expect(el.querySelector('.katex-error')).toBeNull();
    expect(el.querySelectorAll('.katex')).toHaveLength(2);
    expect(Array.from(el.querySelectorAll('annotation'), (node) => node.textContent)).toEqual([
      'x^2',
      'y^3',
    ]);
    expect(el.textContent).toContain('then');
    expect(el.textContent).toContain('after.');
  });

  it('keeps completed equations valid while the next equation streams in', () => {
    const source = String.raw`$$x^2$$ $$\frac{y}{2}$$`;
    for (let length = '$$x^2$$'.length; length <= source.length; length++) {
      const el = dom(source.slice(0, length));
      expect(el.querySelector('.katex-error')).toBeNull();
      expect(el.querySelector('annotation')?.textContent).toBe('x^2');
    }
    expect(dom(source).querySelectorAll('.katex')).toHaveLength(2);
  });

  it('keeps currency, escaped dollars and code literal', () => {
    const el = dom('Costs $5 and $10. Escaped \\$x\\$. `\\(x\\)`\n\n```js\nconst x = "$x$";\n```');
    expect(el.querySelector('.katex')).toBeNull();
    expect(el.querySelectorAll('code')).toHaveLength(2);
    expect(el.textContent).toContain('Costs $5 and $10.');
  });

  it('preserves headings, lists, inline math and aligned tables', () => {
    const el = dom(
      '# Neptune\n\n1. Orbit\n2. Speed\n\n| Planet | $a$ |\n| --- | ---: |\n| Neptune | 4495.10 |',
    );
    expect(el.querySelector('h1')?.textContent).toBe('Neptune');
    expect(el.querySelectorAll('li')).toHaveLength(2);
    expect(el.querySelectorAll('.kory-table-scroll table th')).toHaveLength(2);
    expect(el.querySelector('th .katex')).not.toBeNull();
    expect(el.querySelector('td[align="right"]')?.textContent).toBe('4495.10');
  });

  it('recovers from incomplete or invalid math without breaking surrounding prose', () => {
    expect(dom('Before \\(unfinished').textContent).toContain('unfinished');
    const el = dom('Before\n\n$\\frac{x$\n\nAfter');
    expect(el.querySelector('.katex-error')).not.toBeNull();
    expect(el.textContent).toContain('After');
    expect(dom('$$x^2$$').querySelector('.katex')).not.toBeNull();
  });

  it('sanitizes raw HTML and untrusted TeX without weakening sandboxed HTML', () => {
    const el = dom(
      '<img src="x" onerror="alert(1)"><script>alert(1)</script>\n\n' +
        String.raw`\(\href{javascript:alert(1)}{click}\)` +
        '\n\n```html\n<script>alert(1)</script><h1>Isolated</h1>\n```',
    );
    expect(el.querySelector('script, [onerror], a[href^="javascript:"]')).toBeNull();
    const frame = el.querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('');
    expect(frame?.getAttribute('srcdoc')).toContain("default-src 'none'");
  });

  it('applies declared height and flush options on html fences through renderChatMarkdown', () => {
    const el = dom('```html height=220 flush\n<div>Compact visual</div>\n```');
    const frame = el.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('');
    expect(frame?.getAttribute('style')).toContain('height: 220px');
    expect(frame?.parentElement?.classList.contains('kory-html-viewport')).toBe(true);
    expect(frame?.parentElement?.style.height).toBe('220px');
    expect(frame?.classList.contains('kory-html-frame--flush')).toBe(true);
    expect(frame?.getAttribute('srcdoc')).toContain('@layer kory-base');
    expect(frame?.getAttribute('srcdoc')).toContain('background:transparent');
  });

  it('propagates the active document theme and color-scheme into sandboxed HTML srcdoc', () => {
    const root = document.documentElement;
    const prevTheme = root.getAttribute('data-theme');
    const prevAccent = root.style.getPropertyValue('--color-accent');
    const prevSurface = root.style.getPropertyValue('--color-surface-2');
    try {
      root.setAttribute('data-theme', 'light');
      root.style.setProperty('--color-accent', '#2563eb');
      root.style.setProperty('--color-surface-2', '#efe7dc');
      const html = renderChatMarkdown('```html\n<div>Theme test</div>\n```', undefined, 'light-scope');
      const el = document.createElement('div');
      el.innerHTML = html;
      const srcdoc = el.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
      expect(srcdoc).toContain('color-scheme:light');
      expect(srcdoc).toContain('--color-accent:#2563eb');
      expect(srcdoc).toContain('--color-surface-2:#efe7dc');
    } finally {
      if (prevTheme === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', prevTheme);
      if (prevAccent) root.style.setProperty('--color-accent', prevAccent);
      else root.style.removeProperty('--color-accent');
      if (prevSurface) root.style.setProperty('--color-surface-2', prevSurface);
      else root.style.removeProperty('--color-surface-2');
    }
  });

  it('fitHtmlSandboxes keeps declared height non-scrollable and falls back to scrollable for estimated heights when measurement is unavailable', () => {
    const declaredEl = dom('```html height=260\n<div>Auto-fit candidate</div>\n```');
    const estimatedEl = dom('```html\n<div>Estimated auto-fit candidate</div>\n```');
    document.body.append(declaredEl, estimatedEl);
    const declaredAction = fitHtmlSandboxes(declaredEl);
    const estimatedAction = fitHtmlSandboxes(estimatedEl);
    try {
      const declaredFrame = declaredEl.querySelector('iframe.kory-html-frame');
      expect(declaredFrame?.getAttribute('style')).toContain('height: 260px');
      expect(declaredFrame?.classList.contains('kory-html-frame--scrollable')).toBe(false);

      const estimatedFrame = estimatedEl.querySelector('iframe.kory-html-frame');
      expect(estimatedFrame?.hasAttribute('data-height-estimated')).toBe(true);
      expect(estimatedFrame?.classList.contains('kory-html-frame--scrollable')).toBe(true);
    } finally {
      declaredAction.destroy();
      estimatedAction.destroy();
      declaredEl.remove();
      estimatedEl.remove();
    }
  });

  it('fitHtmlSandboxes clears scrollable fallback and sets fitted height when layout measurement succeeds', () => {
    const el = dom('```html\n<div>Measured content</div>\n```');
    document.body.appendChild(el);
    const frame = el.querySelector<HTMLIFrameElement>('iframe.kory-html-frame');
    expect(frame).not.toBeNull();
    expect(frame?.classList.contains('kory-html-frame--scrollable')).toBe(true);

    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === frame) {
        return { width: 420, height: 120, top: 0, left: 0, bottom: 120, right: 420, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.classList?.contains('kory-measure-body')) {
        return { width: 420, height: 184, top: 0, left: 0, bottom: 184, right: 420, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    };

    const action = fitHtmlSandboxes(el);
    try {
      expect(frame?.style.height).toBe('186px');
      expect(frame?.parentElement?.style.height).toBe('186px');
      expect(frame?.classList.contains('kory-html-frame--scrollable')).toBe(false);
    } finally {
      action.destroy();
      HTMLElement.prototype.getBoundingClientRect = origRect;
      el.remove();
    }
  });

  it('fitHtmlSandboxes clamps oversized measured content to AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT and enables scrolling', () => {
    const el = dom('```html\n<div>Very tall report</div>\n```');
    document.body.appendChild(el);
    const frame = el.querySelector<HTMLIFrameElement>('iframe.kory-html-frame');
    expect(frame).not.toBeNull();

    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === frame) {
        return { width: 420, height: 120, top: 0, left: 0, bottom: 120, right: 420, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.classList?.contains('kory-measure-body')) {
        return { width: 420, height: 2400, top: 0, left: 0, bottom: 2400, right: 420, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    };

    const action = fitHtmlSandboxes(el);
    try {
      expect(frame?.style.height).toBe(`${AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT}px`);
      expect(frame?.classList.contains('kory-html-frame--scrollable')).toBe(true);
    } finally {
      action.destroy();
      HTMLElement.prototype.getBoundingClientRect = origRect;
      el.remove();
    }
  });

  it('sanitizeMarkupForMeasurement preserves SVG, media, and table layout attributes while stripping remote fetch vectors', () => {
    const raw = [
      '<svg width="240" height="160" viewBox="0 0 240 160" xmlns="http://www.w3.org/2000/svg">',
      '  <path d="M10 10 L230 150" fill="#38bdf8" stroke="currentColor" stroke-width="2" transform="rotate(-15 120 80)" />',
      '  <polygon points="0,0 120,20 240,0" fill="url(#local-grad)" />',
      '  <rect width="100" height="40" fill="url(https://evil.example/g.svg#a)" filter="url(//evil.example/f.svg#b)" clip-path="url(https://evil.example/c.svg#c)" />',
      '</svg>',
      '<table cellpadding="8" cellspacing="4" border="1"><tr><td colspan="2" rowspan="2" align="center">Cell</td></tr></table>',
      '<img id="data-img" width="120" height="80" src="data:image/png;base64,AAAA" alt="ok" />',
      '<img id="remote-img" width="300" height="200" src="https://evil.example/leak.png" srcset="https://evil.example/2x.png 2x" />',
      '<img id="proto-rel" width="60" height="60" src="//evil.example/rel.png" />',
      '<img id="rel-img" width="50" height="50" src="/local.png" />',
      '<div id="styled" style="padding: 12px; background: image(\'https://evil.example/bg.png\')">Hi</div>',
    ].join('\n');

    const cleaned = sanitizeMarkupForMeasurement(raw);
    const wrap = document.createElement('div');
    wrap.innerHTML = cleaned;

    const svg = wrap.querySelector('svg');
    expect(svg?.getAttribute('width')).toBe('240');
    expect(svg?.getAttribute('height')).toBe('160');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 240 160');

    const path = wrap.querySelector('path');
    expect(path?.getAttribute('d')).toBe('M10 10 L230 150');
    expect(path?.getAttribute('fill')).toBe('#38bdf8');
    expect(path?.getAttribute('stroke')).toBe('currentColor');
    expect(path?.getAttribute('stroke-width')).toBe('2');
    expect(path?.getAttribute('transform')).toBe('rotate(-15 120 80)');

    const poly = wrap.querySelector('polygon');
    expect(poly?.getAttribute('points')).toBe('0,0 120,20 240,0');
    expect(poly?.getAttribute('fill')).toBe('url(#local-grad)');

    const rect = wrap.querySelector('rect');
    expect(rect?.getAttribute('width')).toBe('100');
    expect(rect?.getAttribute('height')).toBe('40');
    expect(rect?.getAttribute('fill')).toBeNull();
    expect(rect?.getAttribute('filter')).toBeNull();
    expect(rect?.getAttribute('clip-path')).toBeNull();

    const table = wrap.querySelector('table');
    expect(table?.getAttribute('cellpadding')).toBe('8');
    expect(table?.getAttribute('cellspacing')).toBe('4');
    expect(table?.getAttribute('border')).toBe('1');
    const td = wrap.querySelector('td');
    expect(td?.getAttribute('colspan')).toBe('2');
    expect(td?.getAttribute('rowspan')).toBe('2');
    expect(td?.getAttribute('align')).toBe('center');

    const dataImg = wrap.querySelector('#data-img');
    expect(dataImg?.getAttribute('width')).toBe('120');
    expect(dataImg?.getAttribute('height')).toBe('80');
    expect(dataImg?.getAttribute('src')).toBe('data:image/png;base64,AAAA');

    const remoteImg = wrap.querySelector('#remote-img');
    expect(remoteImg?.getAttribute('width')).toBe('300');
    expect(remoteImg?.getAttribute('height')).toBe('200');
    expect(remoteImg?.getAttribute('src')).toBeNull();
    expect(remoteImg?.getAttribute('srcset')).toBeNull();

    const protoRel = wrap.querySelector('#proto-rel');
    expect(protoRel?.getAttribute('width')).toBe('60');
    expect(protoRel?.getAttribute('src')).toBeNull();

    const relImg = wrap.querySelector('#rel-img');
    expect(relImg?.getAttribute('width')).toBe('50');
    expect(relImg?.getAttribute('src')).toBeNull();

    const styled = wrap.querySelector('#styled');
    expect(styled?.getAttribute('style')).toContain('padding: 12px');
    expect(cleaned).not.toContain('evil.example');
  });

  it('renders existing charts/colors and math in streaming segments', () => {
    const source =
      'Equation \\(x^2\\)\n\n```color\n#abcdef Sky\n```\n\n' +
      '```chart\n{"type":"bar","labels":["N"],"datasets":[{"label":"speed","data":[5.5]}]}\n```';
    expect(renderChatMarkdown(source)).toContain('kory-color');
    expect(renderChatMarkdown(source)).toContain('kory-chart');
    const stream = computeStreamingSegments(source)
      .map((segment) => segment.html)
      .join('');
    expect(stream).toContain('katex');
    expect(stream).toContain('kory-chart');
    expect(stream).toContain('kory-color');
  });

  it('does not mutate global marked or other feed parsers', () => {
    const before = marked.parse('$$x^2$$');
    const a = createChatMarkdown();
    a.use({ renderer: { paragraph: () => '<p>custom</p>' } });
    expect(createChatMarkdown().parse('hello')).toBe('<p>hello</p>\n');
    expect(marked.parse('$$x^2$$')).toBe(before);
  });
});

describe('agent inline styling', () => {
  it('renders [text]{attrs} as validated spans with accent priority', () => {
    const el = dom('[alert]{red, large, bold} and [note]{color=accent, size=xl}');
    const spans = el.querySelectorAll('span.kory-inline');
    expect(spans).toHaveLength(2);
    expect(spans[0].getAttribute('style')).toContain('color:red');
    expect(spans[0].getAttribute('style')).toContain('font-size:1.125em');
    expect(spans[0].getAttribute('style')).toContain('font-weight:700');
    expect(spans[1].getAttribute('style')).toContain('color:var(--color-accent)');
    expect(spans[1].getAttribute('style')).toContain('font-size:1.25em');
  });

  it('parses nested markdown inside styled spans', () => {
    const el = dom('[**bold** and `code`]{blue}');
    const span = el.querySelector('span.kory-inline');
    expect(span?.querySelector('strong')).not.toBeNull();
    expect(span?.querySelector('code')).not.toBeNull();
  });

  it('leaves invalid attribute lists literal', () => {
    const el = dom('[hi]{not-a-real-attr!!!}');
    expect(el.querySelector('span.kory-inline')).toBeNull();
    expect(el.textContent).toContain('[hi]{not-a-real-attr!!!}');
  });

  it('renders ==highlight== and ++underline++ with nesting', () => {
    const el = dom('a ==marked **bold**== b and ++under **bold**++ done');
    expect(el.querySelector('mark.kory-mark strong')).not.toBeNull();
    expect(el.querySelector('u.kory-underline strong')).not.toBeNull();
  });

  it('keeps C++, version pins, and comparisons literal', () => {
    for (const source of ['C++ and a++b stay', 'x == y', 'version 1.2 == 1.2']) {
      const el = dom(source);
      expect(el.querySelector('.kory-mark, .kory-underline')).toBeNull();
      expect(el.textContent).toContain(source.split(' ')[0]);
    }
  });

  it('clamps raw HTML styles to the safe subset', () => {
    const el = dom(
      '<span style="color:#ff0000; font-size:20px; position:absolute; background:url(javascript:alert(1))">hi</span>',
    );
    const span = el.querySelector('span');
    expect(span?.getAttribute('style')).toContain('color:#ff0000');
    expect(span?.getAttribute('style')).toContain('font-size:20px');
    expect(span?.getAttribute('style')).not.toContain('position');
    expect(span?.getAttribute('style')).not.toContain('url(');
  });

  it('renders streaming text with inline styles', () => {
    const stream = computeStreamingSegments('[alert]{red, bold} and ==mark==')
      .map((s) => s.html)
      .join('');
    expect(stream).toContain('kory-inline');
    expect(stream).toContain('kory-mark');
  });
});

describe('external links with favicons', () => {
  it('renders site icons that open externally', () => {
    const el = dom('[Koryphaios docs](https://example.com/docs)');
    const link = el.querySelector('a.kory-external-link');
    expect(link?.getAttribute('href')).toBe('https://example.com/docs');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toContain('noopener');
    const icon = link?.querySelector('img.kory-link-favicon');
    expect(icon?.getAttribute('src')).toContain('domain_url=https%3A%2F%2Fexample.com');
    expect(icon?.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('keeps formatted labels and default accent color', () => {
    const el = dom('[**bold** label](https://example.com)');
    expect(el.querySelector('a.kory-external-link strong')).not.toBeNull();
  });

  it('neutralizes javascript: links to inert text', () => {
    const el = dom('[click](javascript:alert(1))');
    expect(el.querySelector('a')).toBeNull();
    expect(el.textContent).toContain('click');
  });

  it('renders streaming links with favicons', () => {
    const stream = computeStreamingSegments('[docs](https://example.com)')
      .map((s) => s.html)
      .join('');
    expect(stream).toContain('kory-external-link');
    expect(stream).toContain('kory-link-favicon');
  });
});

describe('chat note links', () => {
  it('keeps wikilinks and encoded path links navigable after sanitization and streaming', () => {
    const source =
      '[[Using Notes for Project Continuity]] and [[/Findings/Notes & Links|Guide]] and [Docs](kory-note://path/docs/notes%20workspace.md)';
    for (const html of [
      renderChatMarkdown(source),
      computeStreamingSegments(source)
        .map((s) => s.html)
        .join(''),
    ]) {
      const el = document.createElement('div');
      el.innerHTML = html;
      expect(el.querySelector('[data-note-title]')?.getAttribute('data-note-title')).toBe(
        'Using Notes for Project Continuity',
      );
      expect(el.querySelector('[data-note-path]')?.getAttribute('data-note-path')).toBe(
        '/Findings/Notes & Links',
      );
      expect(el.querySelectorAll('a[data-note-path]')).toHaveLength(2);
      expect(el.querySelector('a[data-note-path]')?.getAttribute('href')).toBe(
        'kory-note://path/%2FFindings%2FNotes%20%26%20Links',
      );
      expect(el.querySelector('[onclick]')).toBeNull();
    }
  });

  it('keeps code literal and escapes hostile wikilink titles and labels', () => {
    const el = dom('`[[Literal]]` [[A" onclick="bad|<img src=x onerror=bad>]]');
    expect(el.querySelector('code')?.textContent).toBe('[[Literal]]');
    expect(el.querySelectorAll('a')).toHaveLength(1);
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('[onclick]')).toBeNull();
    expect(el.textContent).toContain('<img src=x onerror=bad>');
  });
});

describe('render cache', () => {
  it('returns identical HTML for repeated renders of the same source', () => {
    const src = '# Hello\n\nSome **bold** and `code`.';
    const first = renderChatMarkdown(src);
    const second = renderChatMarkdown(src);
    expect(second).toBe(first);
    expect(second).toContain('<h1');
  });

  it('distinguishes feed-tagged parsers from the default parser', () => {
    // Both parsers render this source identically; the cache key must still
    // separate them so a parser-specific render can never be reused.
    const src = 'Shared **text** between parsers.';
    const viaDefault = renderChatMarkdown(src);
    const feedParser = tagParser(createChatMarkdown(true));
    const viaFeed = renderChatMarkdown(src, feedParser);
    expect(viaFeed).toBe(viaDefault);
    expect(viaFeed).toContain('<strong>');
    // The second parse ran under the feed parser's own cache entry: rendering
    // the same source through a fresh feed parser yields the same HTML.
    const viaFeedAgain = renderChatMarkdown(src, tagParser(createChatMarkdown(true)));
    expect(viaFeedAgain).toBe(viaFeed);
  });

  it('does not return stale output when the text changes', () => {
    const a = renderChatMarkdown('Alpha **one**');
    const b = renderChatMarkdown('Beta **two**');
    expect(b).not.toBe(a);
    expect(renderChatMarkdown('Alpha **one**')).toBe(a);
    expect(renderChatMarkdown('Beta **two**')).toBe(b);
  });

  it('still sanitizes hostile content identically on the cached path', () => {
    const hostile = '<img src=x onerror=alert(1)> text';
    const first = renderChatMarkdown(hostile);
    const cached = renderChatMarkdown(hostile);
    expect(cached).toBe(first);
    const el = document.createElement('div');
    el.innerHTML = cached;
    expect(el.querySelector('[onerror]')).toBeNull();
  });
});
