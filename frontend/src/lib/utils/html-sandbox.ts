// Renders fenced `html` / `kory-html` / `html-sandbox` blocks as sandboxed
// iframes so agents can show arbitrary HTML + CSS layouts (grids, diagrams,
// styled cards, etc.) without escaping the chat's security boundary.
//
// Pipeline:
//   1. renderer.code emits a placeholder `<div class="kory-html-sandbox"
//      data-content="<base64>"></div>` (plus optional `data-height` / `data-flush`
//      attributes). The base64 payload is UTF-8 safe and survives DOMPurify
//      (divs + data-* attributes are allowed by default).
//   2. After DOMPurify.sanitize runs on the marked output, call
//      expandHtmlSandboxes(html) to swap each placeholder for a real
//      `<iframe sandbox="" srcdoc="...">` whose document is locked down by a
//      strict CSP and the sandbox attribute (no scripts, no same-origin, no
//      forms, no navigation).

export const DEFAULT_HTML_SANDBOX_HEIGHT = 360;
export const MIN_HTML_SANDBOX_HEIGHT = 80;
export const MAX_HTML_SANDBOX_HEIGHT = 1200;
/**
 * Smallest height a content-fitted block collapses to. A one-line badge or a
 * single swatch row should not reserve a third of the viewport, but it still
 * needs enough room to be legible and click-free of scrollbars.
 */
export const FIT_HTML_SANDBOX_MIN_HEIGHT = 48;
/** Slack added to a fitted estimate for line-height rounding and wrapping. */
const FIT_SAFETY_PX = 16;

export interface HtmlSandboxOptions {
  heightPx?: number;
  flush?: boolean;
}

export interface ParsedHtmlFence extends HtmlSandboxOptions {
  isHtml: boolean;
}

const HTML_FENCE_LANGS = new Set(['html', 'kory-html', 'html-sandbox']);

const CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
  'img-src data: blob:; style-src \'unsafe-inline\'; font-src data:; ' +
  'media-src data: blob:; form-action \'none\'; base-uri \'none\'">';

// Layered base reset so agent-authored HTML snippets start with border-box
// sizing, zero default body margin, and crisp system typography instead of
// browser-default 8px margins and serif fonts. Because it lives in `@layer`,
// any unlayered CSS written by the agent always overrides it cleanly.
const BASE_STYLE =
  '<style>@layer kory-base{' +
  '*,*::before,*::after{box-sizing:border-box}' +
  'html,body{margin:0;padding:0;max-width:100%;' +
  'font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
  'line-height:1.45}' +
  'img{max-width:100%}' +
  '}</style>';

/**
 * Estimate how tall a sandboxed HTML block needs to be so the frame hugs its
 * content instead of reserving a fixed box.
 *
 * The iframe is `sandbox=""` with a script-free CSP, so it cannot report its
 * own scroll height back to the chat. The next best evidence is the source:
 * a declared height or `<meta name="kory-height">` is authoritative, and
 * otherwise the visible text length plus element count gives a bounded guess.
 * Over-estimating costs empty space, under-estimating costs a scrollbar, so the
 * estimate leans slightly generous and the frame stays resizable.
 */
export function estimateHtmlSandboxHeight(lang?: string, content?: string): number {
  const declared = resolveHtmlSandboxHeight(lang, content);
  if (declared !== undefined) return declared;
  const source = content ?? '';
  const withoutNoise = source
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const text = withoutNoise
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Count rendered boxes: block-level tags plus text lines they wrap into.
  const blockTags = (withoutNoise.match(/<(?:div|p|li|tr|h[1-6]|section|article|header|footer|table)\b/gi) ?? [])
    .length;
  const textLines = Math.ceil(text.length / 64);
  const estimated = FIT_SAFETY_PX + Math.max(blockTags, textLines) * 22;
  // Never exceed the historical default: fitting may only shrink a block. A
  // large document stays at the old, resizable box rather than guessing tall.
  return Math.min(
    DEFAULT_HTML_SANDBOX_HEIGHT,
    Math.max(FIT_HTML_SANDBOX_MIN_HEIGHT, Math.round(estimated)),
  );
}

function clampHeight(raw: number): number | undefined {
  if (!Number.isFinite(raw)) return undefined;
  return Math.min(MAX_HTML_SANDBOX_HEIGHT, Math.max(MIN_HTML_SANDBOX_HEIGHT, Math.round(raw)));
}

/**
 * Parse a Markdown fenced code info string (e.g. `html height=240 flush`) into
 * whether it targets the HTML sandbox and any validated layout options.
 */
export function parseHtmlFenceInfo(lang?: string): ParsedHtmlFence {
  const trimmed = lang?.trim();
  if (!trimmed) return { isHtml: false };
  const tokens = trimmed.split(/\s+/);
  const baseLang = tokens[0]?.toLowerCase() ?? '';
  if (!HTML_FENCE_LANGS.has(baseLang)) return { isHtml: false };

  let heightPx: number | undefined;
  let flush = false;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    const heightMatch = /^(?:height|h)=(\d{2,4})(?:px)?$/i.exec(token);
    if (heightMatch) {
      heightPx = clampHeight(Number(heightMatch[1]));
      continue;
    }
    if (/^(?:flush|borderless|padding=(?:0|none))$/i.test(token)) {
      flush = true;
    }
  }
  return {
    isHtml: true,
    ...(heightPx !== undefined ? { heightPx } : {}),
    ...(flush ? { flush: true } : {}),
  };
}

/**
 * Extract an optional height hint embedded inside HTML source via
 * `<meta name="kory-height" content="240">` or `<!-- kory-height: 240 -->`.
 */
export function extractHtmlHeightHint(content: string): number | undefined {
  const metaMatch =
    /<meta\b[^>]*\bname\s*=\s*["']kory-height["'][^>]*\bcontent\s*=\s*["'](\d{2,4})(?:px)?["'][^>]*>/i.exec(
      content,
    ) ??
    /<meta\b[^>]*\bcontent\s*=\s*["'](\d{2,4})(?:px)?["'][^>]*\bname\s*=\s*["']kory-height["'][^>]*>/i.exec(
      content,
    );
  if (metaMatch) return clampHeight(Number(metaMatch[1]));

  const commentMatch = /<!--\s*kory-height\s*:\s*(\d{2,4})(?:px)?\s*-->/i.exec(content);
  if (commentMatch) return clampHeight(Number(commentMatch[1]));

  return undefined;
}

/** Resolve the effective iframe height for an HTML block from fence info or inner hint. */
export function resolveHtmlSandboxHeight(lang?: string, content?: string): number | undefined {
  const fence = parseHtmlFenceInfo(lang);
  if (fence.heightPx !== undefined) return fence.heightPx;
  return content ? extractHtmlHeightHint(content) : undefined;
}

function encodeBase64(text: string): string {
  // UTF-8 safe base64 using TextEncoder (replaces deprecated escape/unescape).
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(encoded: string): string {
  // UTF-8 safe base64 decode using TextDecoder (replaces deprecated escape/unescape).
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** Wrap raw HTML with a strict CSP meta and a layered CSS reset so the iframe document is locked down and well-spaced. */
export function sandboxedHtml(content: string): string {
  const injected = `${CSP_META}${BASE_STYLE}`;
  return /<head[\s>]/i.test(content)
    ? content.replace(/<head([^>]*)>/i, `<head$1>${injected}`)
    : `${injected}${content}`;
}

/**
 * Produce a DOMPurify-safe placeholder for a fenced HTML block. The actual
 * iframe is materialized later by `expandHtmlSandboxes`.
 */
export function htmlSandboxPlaceholder(content: string, options?: HtmlSandboxOptions): string {
  const encoded = encodeBase64(content);
  const heightPx =
    options?.heightPx !== undefined
      ? clampHeight(options.heightPx)
      : estimateHtmlSandboxHeight(undefined, content);
  const attrs = [`class="kory-html-sandbox"`, `data-content="${encoded}"`];
  if (heightPx !== undefined) attrs.push(`data-height="${heightPx}"`);
  if (options?.flush) attrs.push('data-flush="1"');
  return `<div ${attrs.join(' ')}></div>`;
}

const SANDBOX_PLACEHOLDER_RE =
  /<div\s+(?=[^>]*\bclass="kory-html-sandbox")((?:(?:class="kory-html-sandbox"|data-(?:content|height|flush)="[^"]*")\s*)+)><\/div>/g;

/**
 * Replace every `kory-html-sandbox` placeholder with a sandboxed iframe.
 * Returns the input unchanged when no placeholders are present. A single
 * regex scan serves as both the existence check and the replacement pass.
 */
export function expandHtmlSandboxes(html: string): string {
  if (!SANDBOX_PLACEHOLDER_RE.test(html)) {
    SANDBOX_PLACEHOLDER_RE.lastIndex = 0;
    return html;
  }
  SANDBOX_PLACEHOLDER_RE.lastIndex = 0;
  return html.replace(SANDBOX_PLACEHOLDER_RE, (_, attrText: string) => {
    const contentMatch = /\bdata-content="([^"]*)"/.exec(attrText);
    if (!contentMatch) {
      return '<div class="kory-html-error">Unable to render HTML sandbox.</div>';
    }
    let content: string;
    try {
      content = decodeBase64(contentMatch[1]);
    } catch (err: unknown) {
      console.debug(
        'Failed to decode HTML sandbox content:',
        err instanceof Error ? err.message : String(err),
      );
      return '<div class="kory-html-error">Unable to render HTML sandbox.</div>';
    }
    const heightMatch = /\bdata-height="(\d{2,4})"/.exec(attrText);
    const heightPx = heightMatch ? clampHeight(Number(heightMatch[1])) : undefined;
    const flush = /\bdata-flush="1"/.test(attrText);
    const classes = flush ? 'kory-html-frame kory-html-frame--flush' : 'kory-html-frame';
    const styleAttr = heightPx !== undefined ? ` style="height: ${heightPx}px;"` : '';
    const srcdoc = escapeAttr(sandboxedHtml(content));
    return (
      `<iframe class="${classes}"${styleAttr} sandbox="" referrerpolicy="no-referrer" loading="lazy" ` +
      `title="Agent-rendered HTML" srcdoc="${srcdoc}"></iframe>`
    );
  });
}
