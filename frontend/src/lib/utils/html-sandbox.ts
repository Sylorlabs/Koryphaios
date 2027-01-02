// Renders fenced `html` / `kory-html` / `html-sandbox` blocks as sandboxed
// iframes so agents can show arbitrary HTML + CSS layouts (grids, diagrams,
// styled cards, etc.) without escaping the chat's security boundary.
//
// Pipeline:
//   1. renderer.code emits a placeholder `<div class="kory-html-sandbox"
//      data-content="<base64>"></div>` (plus optional `data-height` / `data-flush`
//      / `data-framed` attributes). The base64 payload is UTF-8 safe and survives
//      DOMPurify (divs + data-* attributes are allowed by default).
//   2. After DOMPurify.sanitize runs on the marked output, call
//      expandHtmlSandboxes(html) to swap each placeholder for a real
//      `<iframe sandbox="" srcdoc="...">` whose document is locked down by a
//      strict CSP and the sandbox attribute (no scripts, no same-origin, no
//      forms, no navigation).
//   3. `sandboxedHtml` injects the active Koryphaios theme's `color-scheme` and
//      CSS custom properties into `@layer kory-base` with a transparent canvas,
//      so previews sit directly on the chat surface without forcing an opaque
//      background.
//   4. In the live DOM, `fitHtmlSandboxes` measures each iframe's rendered
//      bounds using an inert, sanitized closed Shadow DOM clone at the iframe's
//      real width so previews flow naturally in chat without nested scrollbars.

import DOMPurify from 'dompurify';

export const DEFAULT_HTML_SANDBOX_HEIGHT = 360;
export const MIN_HTML_SANDBOX_HEIGHT = 80;
export const MAX_HTML_SANDBOX_HEIGHT = 1200;
/**
 * Smallest height a content-fitted block collapses to. A one-line badge or a
 * single swatch row should not reserve a third of the viewport, but it still
 * needs enough room to be legible and click-free of scrollbars.
 */
export const FIT_HTML_SANDBOX_MIN_HEIGHT = 48;
/** Bounds for live DOM auto-sizing so natural previews never trap a scrollbar. */
export const AUTO_FIT_MIN_HTML_SANDBOX_HEIGHT = 1;
/**
 * Maximum live auto-fitted height. Shared with `estimateHtmlSandboxHeight` and
 * `MAX_HTML_SANDBOX_HEIGHT` so unrendered VirtualList estimates and live
 * browser measurements stay aligned without multi-thousand-pixel scroll jumps.
 * Previews taller than this cap fall back to scrolling inside the frame.
 */
export const AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT = MAX_HTML_SANDBOX_HEIGHT;
/** Slack added to a fitted estimate for line-height rounding and wrapping. */
const FIT_SAFETY_PX = 16;
/** Small subpixel buffer added to live DOM measurements to prevent 1px scrollbars. */
const LIVE_FIT_BUFFER_PX = 2;

export interface HtmlSandboxOptions {
  heightPx?: number;
  flush?: boolean;
  framed?: boolean;
}

export interface ParsedHtmlFence extends HtmlSandboxOptions {
  isHtml: boolean;
}

export interface SandboxThemeSnapshot {
  scheme: 'dark' | 'light';
  vars: Record<string, string>;
}

const HTML_FENCE_LANGS = new Set(['html', 'kory-html', 'html-sandbox']);

const CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
  "img-src data: blob:; style-src 'unsafe-inline'; font-src data:; " +
  "media-src data: blob:; form-action 'none'; base-uri 'none'\">";

const DARK_FALLBACK_THEME_VARS: Record<string, string> = {
  '--color-surface-0': '#0d0b0a',
  '--color-surface-1': '#151210',
  '--color-surface-2': '#1d1916',
  '--color-surface-3': '#26211d',
  '--color-surface-4': '#332c27',
  '--color-border': 'rgba(213, 178, 97, 0.18)',
  '--color-border-bright': 'rgba(213, 178, 97, 0.42)',
  '--color-text-primary': '#f6efe2',
  '--color-text-secondary': 'rgba(235, 226, 212, 0.8)',
  '--color-text-muted': 'rgba(214, 206, 192, 0.66)',
  '--color-accent': '#d5b261',
  '--color-accent-hover': '#f1dbab',
  '--color-accent-rgb': '213, 178, 97',
  '--color-on-accent': '#000000',
  '--color-accent-secondary': '#d5b261',
  '--color-accent-secondary-hover': '#f1dbab',
  '--color-accent-secondary-rgb': '213, 178, 97',
  '--color-on-accent-secondary': '#000000',
  '--color-success': '#22c55e',
  '--color-success-bg': 'rgba(34, 197, 94, 0.15)',
  '--color-error': '#ef4444',
  '--color-error-bg': 'rgba(239, 68, 68, 0.15)',
  '--color-warning': '#f59e0b',
  '--color-warning-bg': 'rgba(245, 158, 11, 0.15)',
  '--color-info': '#3b82f6',
  '--color-info-bg': 'rgba(59, 130, 246, 0.15)',
  '--font-sans': "'Geist Sans', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
  '--font-mono': "'JetBrains Mono', 'SF Mono', 'Fira Code', monospace",
  '--radius-sm': '4px',
  '--radius-md': '6px',
  '--radius-lg': '10px',
  '--radius-xl': '14px',
};

const LIGHT_FALLBACK_THEME_VARS: Record<string, string> = {
  ...DARK_FALLBACK_THEME_VARS,
  '--color-surface-0': '#ffffff',
  '--color-surface-1': '#f8f9fa',
  '--color-surface-2': '#f1f3f5',
  '--color-surface-3': '#e9ecef',
  '--color-surface-4': '#dee2e6',
  '--color-border': '#bec5cd',
  '--color-border-bright': '#7c8794',
  '--color-text-primary': '#212529',
  '--color-text-secondary': '#495057',
  '--color-text-muted': '#868e96',
};

const SAFE_CSS_VAR_VALUE_RE = /^[a-zA-Z0-9#(),.%'"\s/_-]+$/;

function sanitizeCssVarValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240) return null;
  if (!SAFE_CSS_VAR_VALUE_RE.test(trimmed)) return null;
  if (
    /(?:-(?:webkit|moz|ms|o)-)?(?:url|src|image|image-set|cross-fade|element|paint|expression|attr)\s*\(|@import|@font-face/i.test(
      trimmed,
    )
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Snapshot the active Koryphaios theme from the host document root so
 * sandboxed iframes inherit matching `color-scheme`, transparent backgrounds,
 * typography, and semantic color tokens.
 */
export function readActiveSandboxTheme(): SandboxThemeSnapshot {
  if (typeof document === 'undefined' || !document.documentElement) {
    return { scheme: 'dark', vars: { ...DARK_FALLBACK_THEME_VARS } };
  }
  const root = document.documentElement;
  const scheme: 'dark' | 'light' =
    root.getAttribute('data-theme') === 'light' || root.style.colorScheme === 'light'
      ? 'light'
      : 'dark';
  const fallbacks = scheme === 'light' ? LIGHT_FALLBACK_THEME_VARS : DARK_FALLBACK_THEME_VARS;
  const computed = typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;
  const vars: Record<string, string> = {};
  for (const [key, fallback] of Object.entries(fallbacks)) {
    const inline = root.style.getPropertyValue(key).trim();
    const raw = inline || computed?.getPropertyValue(key).trim() || '';
    vars[key] = sanitizeCssVarValue(raw) ?? fallback;
  }
  return { scheme, vars };
}

/**
 * Layered base reset + active Koryphaios theme tokens. Matching `color-scheme`
 * prevents WebKit/Chromium from painting an opaque white canvas over a
 * transparent iframe in dark mode, and `@layer kory-base` ensures explicit
 * unlayered author CSS still overrides cleanly when intentional.
 */
function buildBaseStyle(theme?: SandboxThemeSnapshot): string {
  const snapshot = theme ?? readActiveSandboxTheme();
  const varDecls = Object.entries(snapshot.vars)
    .map(([key, value]) => {
      const safe = sanitizeCssVarValue(value);
      return safe ? `${key}:${safe}` : '';
    })
    .filter(Boolean)
    .join(';');
  return (
    '<style>@layer kory-base{' +
    `:root{color-scheme:${snapshot.scheme};${varDecls}}` +
    '*,*::before,*::after{box-sizing:border-box}' +
    'html,body{margin:0;padding:0;max-width:100%;' +
    'background:transparent;color:var(--color-text-primary);' +
    'font-family:var(--font-sans,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);' +
    'line-height:1.45;overflow-x:hidden}' +
    'body{display:flow-root}' +
    'img,svg{max-width:100%}' +
    '}</style>'
  );
}

/**
 * Estimate how tall a sandboxed HTML block needs to be before live DOM
 * measurement runs so unrendered VirtualList rows and first-paint iframes
 * closely match the rendered height across the full auto-fit range.
 *
 * A declared height or `<meta name="kory-height">` is authoritative for the
 * initial/static estimate. Otherwise visible text lines, vertical block tags,
 * layout flow hints (grid/flex), and explicit `<svg>`/`<img>` height attributes
 * produce a content-based estimate bounded by `AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT`
 * (the exact same ceiling enforced by `fitHtmlSandboxes`).
 */
export function estimateHtmlSandboxHeight(lang?: string, content?: string): number {
  const declared = resolveHtmlSandboxHeight(lang, content);
  if (declared !== undefined) return declared;
  const source = content ?? '';
  const isHorizontalLayout = /grid-template-columns\s*:|display\s*:\s*(?:inline-)?flex\b/i.test(
    source,
  );
  const withoutNoise = source
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const text = withoutNoise
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Count vertical block rows separately from `<div>` containers, which often
  // sit side-by-side inside CSS grid/flex card layouts.
  const verticalBlocks = (
    withoutNoise.match(
      /<(?:p|li|tr|h[1-6]|section|article|header|footer|table|figure|blockquote|pre)\b/gi,
    ) ?? []
  ).length;
  const divBlocks = (withoutNoise.match(/<div\b/gi) ?? []).length;
  const blockRows = verticalBlocks + Math.ceil(divBlocks * (isHorizontalLayout ? 0.5 : 1));
  const textLines = Math.ceil(text.length / 64);

  // Account for explicit pixel height attributes on `<svg>` and `<img>`
  // graphics so diagrams without prose don't collapse to the minimum estimate.
  let mediaSum = 0;
  let maxMediaHeight = 0;
  const mediaRe = /<(?:svg|img)\b[^>]*\bheight\s*=\s*["']?(\d{1,4})(?:px)?["']?[^>]*>/gi;
  for (const match of withoutNoise.matchAll(mediaRe)) {
    const h = Number(match[1]);
    if (Number.isFinite(h) && h > 0) {
      const clamped = Math.min(AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT, h);
      mediaSum += clamped;
      if (clamped > maxMediaHeight) maxMediaHeight = clamped;
    }
  }
  const mediaHeight = isHorizontalLayout ? maxMediaHeight : mediaSum;

  const estimated = FIT_SAFETY_PX + Math.max(blockRows, textLines) * 22 + mediaHeight;
  return Math.min(
    AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT,
    Math.max(FIT_HTML_SANDBOX_MIN_HEIGHT, Math.round(estimated)),
  );
}

function clampHeight(raw: number): number | undefined {
  if (!Number.isFinite(raw)) return undefined;
  return Math.min(MAX_HTML_SANDBOX_HEIGHT, Math.max(MIN_HTML_SANDBOX_HEIGHT, Math.round(raw)));
}

function clampEstimatedHeight(raw: number): number | undefined {
  if (!Number.isFinite(raw)) return undefined;
  return Math.min(
    AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT,
    Math.max(FIT_HTML_SANDBOX_MIN_HEIGHT, Math.round(raw)),
  );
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
  let framed = false;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    const heightMatch = /^(?:height|h)=(\d{2,4})(?:px)?$/i.exec(token);
    if (heightMatch) {
      heightPx = clampHeight(Number(heightMatch[1]));
      continue;
    }
    if (/^(?:flush|borderless|padding=(?:0|none))$/i.test(token)) {
      flush = true;
      continue;
    }
    if (/^(?:framed|bordered)$/i.test(token)) {
      framed = true;
    }
  }
  return {
    isHtml: true,
    ...(heightPx !== undefined ? { heightPx } : {}),
    ...(flush ? { flush: true } : {}),
    ...(framed ? { framed: true } : {}),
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

/**
 * Wrap raw HTML with a strict CSP meta and a layered theme-matched CSS reset so
 * the iframe document is locked down, transparent, and seamlessly styled.
 */
export function sandboxedHtml(content: string, theme?: SandboxThemeSnapshot): string {
  const injected = `${CSP_META}${buildBaseStyle(theme)}`;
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
  const declaredHeight =
    options?.heightPx !== undefined
      ? clampHeight(options.heightPx)
      : extractHtmlHeightHint(content);
  const heightPx = declaredHeight ?? estimateHtmlSandboxHeight(undefined, content);
  const attrs = [`class="kory-html-sandbox"`, `data-content="${encoded}"`];
  if (heightPx !== undefined) attrs.push(`data-height="${heightPx}"`);
  if (declaredHeight === undefined) attrs.push('data-height-estimated="1"');
  if (options?.flush) attrs.push('data-flush="1"');
  if (options?.framed) attrs.push('data-framed="1"');
  return `<div ${attrs.join(' ')}></div>`;
}

const SANDBOX_PLACEHOLDER_RE =
  /<div\s+(?=[^>]*\bclass="kory-html-sandbox")((?:(?:class="kory-html-sandbox"|data-(?:content|height|height-estimated|flush|framed)="[^"]*")\s*)+)><\/div>/g;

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
    const heightEstimated = /\bdata-height-estimated="1"/.test(attrText);
    const heightPx = heightMatch
      ? heightEstimated
        ? clampEstimatedHeight(Number(heightMatch[1]))
        : clampHeight(Number(heightMatch[1]))
      : undefined;
    const flush = /\bdata-flush="1"/.test(attrText);
    const framed = /\bdata-framed="1"/.test(attrText);
    const classParts = ['kory-html-frame'];
    if (flush) classParts.push('kory-html-frame--flush');
    if (framed && !flush) classParts.push('kory-html-frame--framed');
    // Estimated heights start scrollable so first paint and unfitted or
    // non-measurable environments never silently clip taller content;
    // `fitHtmlSandboxes` clears this class once live measurement succeeds.
    if (heightEstimated) classParts.push('kory-html-frame--scrollable');
    const styleAttr = heightPx !== undefined ? ` style="height: ${heightPx}px;"` : '';
    const estimatedAttr = heightEstimated ? ' data-height-estimated="1"' : '';
    const theme = readActiveSandboxTheme();
    const srcdoc = escapeAttr(sandboxedHtml(content, theme));
    return (
      `<span class="kory-html-viewport"${styleAttr}>` +
      `<iframe class="${classParts.join(' ')}"${estimatedAttr}${styleAttr} data-scheme="${theme.scheme}" sandbox="" referrerpolicy="no-referrer" loading="lazy" ` +
      `title="Agent-rendered HTML" srcdoc="${srcdoc}"></iframe></span>`
    );
  });
}

// ─── Safe live height measurement for sandboxed HTML iframes ─────────────────

const GROUPING_AT_RULE_RE = /^@(?:media|supports|layer|container|scope|document)\b/i;

function rewriteMeasurementSelectors(selectorList: string): string {
  return selectorList
    .replace(/:root\b/gi, '.kory-measure-html')
    .replace(/(?<![.#\-_:\w])html(?![\-_\w])/gi, '.kory-measure-html')
    .replace(/(?<![.#\-_:\w])body(?![\-_\w])/gi, '.kory-measure-body');
}

function findMatchingBrace(css: string, openIndex: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = openIndex; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote || ch === '\n' || ch === '\r') {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return css.length;
}

function rewriteCssForMeasurement(css: string): string {
  let out = '';
  let i = 0;
  const len = css.length;
  while (i < len) {
    let quote: '"' | "'" | null = null;
    let braceIdx = -1;
    for (let j = i; j < len; j++) {
      const ch = css[j];
      if (quote) {
        if (ch === '\\') {
          j++;
        } else if (ch === quote || ch === '\n' || ch === '\r') {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        braceIdx = j;
        break;
      }
    }
    if (braceIdx === -1) {
      out += css.slice(i);
      break;
    }
    const rawPrelude = css.slice(i, braceIdx);
    const closeIdx = findMatchingBrace(css, braceIdx);
    const blockBody = css.slice(braceIdx + 1, closeIdx);

    const lastSemi = rawPrelude.lastIndexOf(';');
    const prefix = lastSemi === -1 ? '' : rawPrelude.slice(0, lastSemi + 1);
    const prelude = lastSemi === -1 ? rawPrelude : rawPrelude.slice(lastSemi + 1);
    const trimmedPrelude = prelude.trim();

    if (trimmedPrelude.startsWith('@')) {
      if (GROUPING_AT_RULE_RE.test(trimmedPrelude)) {
        out += `${prefix}${prelude}{${rewriteCssForMeasurement(blockBody)}}`;
      } else {
        out += `${prefix}${prelude}{${blockBody}}`;
      }
    } else {
      out += `${prefix}${rewriteMeasurementSelectors(prelude)}{${blockBody}}`;
    }
    i = closeIdx + 1;
  }
  return out;
}

function decodeCssEscapes(css: string): string {
  // Collapse CSS line continuations (backslash + newline) before single-pass
  // escape decoding so consecutive escapes cannot re-encode each other.
  const joined = css.replace(/\\(?:\r\n|\r|\n|\f)/g, '');
  return joined.replace(
    /\\(?:([0-9a-f]{1,6})[ \t\r\n\f]?|([^\r\n\f]))/gi,
    (_match, hex: string | undefined, literal: string | undefined) => {
      let ch: string;
      if (hex !== undefined) {
        const code = parseInt(hex, 16);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
        ch = String.fromCodePoint(code);
      } else {
        ch = literal ?? '';
      }
      // Never emit raw quotes or backslashes from escapes so downstream
      // tokenizers cannot suffer quote-state desynchronization.
      if (ch === '"' || ch === "'" || ch === '\\') return ' ';
      return ch;
    },
  );
}

const DANGEROUS_CSS_FUNCTION_RE =
  /(^|[^a-zA-Z0-9_-])((?:-(?:webkit|moz|ms|o)-)?(?:url|src|image-set|image|cross-fade|element|paint|expression|attr))\s*\(/gi;

const BLOCKED_AT_RULE_RE = /@(import|font-face)(?![a-zA-Z0-9_-])/gi;

function findCssFunctionEnd(css: string, openParenIdx: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = openParenIdx; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === quote || ch === '\n' || ch === '\r') {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
    } else if (depth === 1 && (ch === ';' || ch === '}')) {
      return i;
    }
  }
  return css.length;
}

function stripBlockedCssAtRules(css: string): string {
  BLOCKED_AT_RULE_RE.lastIndex = 0;
  let match = BLOCKED_AT_RULE_RE.exec(css);
  if (!match) return css;
  let out = '';
  let cursor = 0;
  while (match) {
    const ruleStart = match.index;
    const kind = match[1].toLowerCase();
    out += css.slice(cursor, ruleStart);
    let end = match.index + match[0].length;
    if (kind === 'font-face') {
      let quote: '"' | "'" | null = null;
      let braceIdx = -1;
      for (let i = end; i < css.length; i++) {
        const ch = css[i];
        if (quote) {
          if (ch === quote || ch === '\n' || ch === '\r') quote = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '{') {
          braceIdx = i;
          break;
        } else if (ch === ';') {
          end = i + 1;
          break;
        } else if (ch === '}') {
          end = i;
          break;
        }
      }
      if (braceIdx !== -1) {
        end = Math.min(css.length, findMatchingBrace(css, braceIdx) + 1);
      }
    } else {
      // @import statement ends at `;`, `}` (not consumed), or EOF.
      let quote: '"' | "'" | null = null;
      let parenDepth = 0;
      let i = end;
      for (; i < css.length; i++) {
        const ch = css[i];
        if (quote) {
          if (ch === quote || ch === '\n' || ch === '\r') quote = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '(') {
          parenDepth++;
        } else if (ch === ')' && parenDepth > 0) {
          parenDepth--;
        } else if (parenDepth === 0 && ch === ';') {
          i++;
          break;
        } else if (parenDepth === 0 && ch === '}') {
          break;
        }
      }
      end = i;
    }
    cursor = end;
    BLOCKED_AT_RULE_RE.lastIndex = cursor;
    match = BLOCKED_AT_RULE_RE.exec(css);
  }
  out += css.slice(cursor);
  return out;
}

function stripDangerousCssFunctions(css: string): string {
  let current = css;
  for (let pass = 0; pass < 4; pass++) {
    DANGEROUS_CSS_FUNCTION_RE.lastIndex = 0;
    let match = DANGEROUS_CSS_FUNCTION_RE.exec(current);
    if (!match) break;
    let out = '';
    let cursor = 0;
    while (match) {
      const prefix = match[1] ?? '';
      const fnStart = match.index + prefix.length;
      const openParenIdx = match.index + match[0].length - 1;
      out += current.slice(cursor, fnStart) + ' none ';
      cursor = findCssFunctionEnd(current, openParenIdx);
      DANGEROUS_CSS_FUNCTION_RE.lastIndex = cursor;
      match = DANGEROUS_CSS_FUNCTION_RE.exec(current);
    }
    out += current.slice(cursor);
    current = out;
  }
  return current;
}

function stripMeasurementCssHazards(raw: string): string {
  const decoded = decodeCssEscapes(raw.replace(/\/\*[\s\S]*?\*\//g, ''));
  const withoutAtRules = stripBlockedCssAtRules(decoded);
  return stripDangerousCssFunctions(withoutAtRules)
    .replace(/(?:-moz-binding|behavior)\s*:[^;{}]+;?/gi, '')
    .replace(/progid\s*:[^;{}]+/gi, 'none');
}

/**
 * Scrub untrusted CSS before using it inside an off-screen closed ShadowRoot
 * for layout-height measurement: removes comments, decodes CSS backslash
 * escapes without permitting quote desynchronization, strips `@import`,
 * `@font-face`, all resource-fetching/active CSS functions (`url()`, `src()`,
 * `image()`, `image-set()`, `cross-fade()`, `element()`, `paint()`,
 * `expression()`, `attr()`, including vendor-prefixed variants and nested
 * parentheses), and legacy active CSS properties so zero network fetches or
 * script evaluations can occur, then maps `:root`/`html`/`body` selectors onto
 * the measurement container classes.
 */
export function sanitizeCssForMeasurement(css: string): string {
  return rewriteCssForMeasurement(stripMeasurementCssHazards(css));
}

export function sanitizeInlineStyleForMeasurement(style: string): string {
  return stripMeasurementCssHazards(style);
}

const MEASURE_FORBID_TAGS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'form',
  'audio',
  'video',
  'source',
  'track',
  'portal',
  'template',
  'noscript',
  'style',
  'feimage',
  'animate',
  'set',
  'animatemotion',
  'animatetransform',
];

const MEASURE_FORBID_ATTR = [
  'srcset',
  'imagesrcset',
  'srcdoc',
  'href',
  'xlink:href',
  'xml:base',
  'action',
  'formaction',
  'poster',
  'background',
  'ping',
  'dynsrc',
  'lowsrc',
  'data',
  'cite',
  'longdesc',
  'usemap',
  'icon',
  'manifest',
  'archive',
  'codebase',
  'profile',
  'itemtype',
  'itemid',
];

const MEASURE_FORBID_ATTR_SET = new Set(MEASURE_FORBID_ATTR);

/**
 * Allows `data:image/` and `blob:` URIs plus non-URI attribute values (numbers,
 * colors, SVG path commands, viewBox coordinates, table layout attributes, etc.)
 * while rejecting `http(s):`, `ftp:`, `file:`, `javascript:`, and `data:text/`.
 *
 * DOMPurify tests every non-`URI_SAFE_ATTRIBUTES` attribute (including `width`,
 * `height`, `viewBox`, `d`, `points`, `fill`, `stroke`, `colspan`, `cellpadding`)
 * against `ALLOWED_URI_REGEXP`; a strict `^(?:data:image/|blob:)` pattern would
 * strip those layout attributes and distort height measurements. Relative and
 * protocol-relative `src` values and SVG `url(...)` references are scrubbed on
 * the detached `<template>` below before any node enters the live document.
 */
const MEASURE_ALLOWED_URI_REGEXP =
  /^(?:(?:data:image\/|blob:)|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

const MEASURE_PLAIN_TEXT_ATTRS = new Set([
  'alt',
  'title',
  'placeholder',
  'value',
  'aria-label',
  'aria-description',
  'aria-valuetext',
]);

const ATTR_URI_FUNCTION_RE =
  /(?:-(?:webkit|moz|ms|o)-)?(?:url|src|image-set|image|cross-fade|element|paint|expression|attr)\s*\(/i;

const LOCAL_SVG_FRAGMENT_URL_RE = /^\s*url\(\s*['"]?#[a-zA-Z0-9_-]+['"]?\s*\)\s*$/i;

function prepareMeasurementTemplate(rawBodyHtml: string): HTMLTemplateElement | null {
  if (typeof document === 'undefined' || typeof DOMPurify?.sanitize !== 'function') {
    return null;
  }
  const sanitizedBody = DOMPurify.sanitize(rawBodyHtml, {
    FORBID_TAGS: MEASURE_FORBID_TAGS,
    FORBID_ATTR: MEASURE_FORBID_ATTR,
    ALLOWED_URI_REGEXP: MEASURE_ALLOWED_URI_REGEXP,
  });

  // Parse sanitized markup into a detached template before adopting into the
  // measurement shadow root so non-data/blob `src` values, inline styles, and
  // external SVG `url(...)` attributes are scrubbed before entering the live DOM.
  const template = document.createElement('template');
  template.innerHTML = sanitizedBody;
  for (const el of template.content.querySelectorAll('*')) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value;
      if (name === 'style') {
        const cleaned = sanitizeInlineStyleForMeasurement(value);
        if (cleaned !== value) {
          if (cleaned.trim()) el.setAttribute(attr.name, cleaned);
          else el.removeAttribute(attr.name);
        }
        continue;
      }
      if (name === 'src') {
        if (!/^(?:data:image\/|blob:)/i.test(value.trim())) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (MEASURE_FORBID_ATTR_SET.has(name)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        MEASURE_PLAIN_TEXT_ATTRS.has(name) ||
        name.startsWith('data-') ||
        name === 'xmlns' ||
        name.startsWith('xmlns:')
      ) {
        continue;
      }
      const decoded = decodeCssEscapes(value.replace(/\/\*[\s\S]*?\*\//g, ''));
      if (ATTR_URI_FUNCTION_RE.test(decoded)) {
        if (!LOCAL_SVG_FRAGMENT_URL_RE.test(decoded)) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (/(?:https?:|\/\/)/i.test(decoded)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return template;
}

/**
 * Sanitize HTML body markup for off-screen height measurement while preserving
 * non-URI layout attributes (SVG geometry, media dimensions, table layout) and
 * blocking all network-fetching attributes and CSS functions.
 */
export function sanitizeMarkupForMeasurement(rawBodyHtml: string): string {
  const template = prepareMeasurementTemplate(rawBodyHtml);
  return template ? template.innerHTML : '';
}

/**
 * Measure a sandboxed HTML document at the available column width
 * using an inert `DOMParser` + `DOMPurify` + closed ShadowRoot clone that can
 * neither execute scripts nor trigger network requests. Returns `null` when
 * layout measurement is unavailable (SSR, jsdom, or zero-width hidden element).
 */
function measureSandboxedHtml(
  srcdoc: string,
  widthPx: number,
): { width: number; height: number } | null {
  if (
    !srcdoc ||
    widthPx <= 0 ||
    typeof document === 'undefined' ||
    typeof DOMParser === 'undefined' ||
    !document.body ||
    typeof DOMPurify?.sanitize !== 'function'
  ) {
    return null;
  }

  let parsed: Document;
  try {
    parsed = new DOMParser().parseFromString(srcdoc, 'text/html');
  } catch {
    return null;
  }

  const styles = Array.from(parsed.querySelectorAll('style'))
    .map((el) => el.textContent ?? '')
    .filter(Boolean)
    .map(sanitizeCssForMeasurement)
    .join('\n');

  const htmlInlineStyle = sanitizeInlineStyleForMeasurement(
    parsed.documentElement?.getAttribute('style') ?? '',
  );
  const bodyInlineStyle = sanitizeInlineStyleForMeasurement(
    parsed.body?.getAttribute('style') ?? '',
  );

  const template = prepareMeasurementTemplate(parsed.body?.innerHTML ?? '');
  if (!template) return null;

  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.inert = true;
  host.style.cssText =
    `position:fixed;top:-99999px;left:-99999px;width:${Math.floor(widthPx)}px;` +
    // Range measurements use viewport pixels. Cancel the shell's CSS zoom
    // in this inert clone to assign sizes in layout pixels. The real frame
    // then scales exactly once along with the rest of the chat.
    'zoom:calc(1 / var(--app-css-zoom, 1));' +
    'visibility:hidden;pointer-events:none;contain:layout style;font-size:16px;';

  const shadow = host.attachShadow({ mode: 'closed' });
  if (styles) {
    const styleEl = document.createElement('style');
    styleEl.textContent = styles;
    shadow.appendChild(styleEl);
  }

  const measureHtml = document.createElement('div');
  measureHtml.className = 'kory-measure-html';
  if (htmlInlineStyle) measureHtml.setAttribute('style', htmlInlineStyle);

  const measureBody = document.createElement('div');
  measureBody.className = 'kory-measure-body';
  if (bodyInlineStyle) measureBody.setAttribute('style', bodyInlineStyle);
  measureBody.appendChild(template.content);
  // A scriptless opaque iframe cannot report toggles. Reserve enough room
  // for native disclosures in the clone only, leaving the real state intact.
  for (const details of measureBody.querySelectorAll('details')) {
    details.removeAttribute('name');
    details.open = true;
  }

  measureHtml.appendChild(measureBody);
  shadow.appendChild(measureHtml);

  document.body.appendChild(host);
  try {
    // A range covers text and inline boxes without counting their full-width
    // flow root. Block layouts keep the available width. Respect alignment,
    // page padding and margins rather than shifting centered or inset content.
    const range = document.createRange();
    range.selectNodeContents(measureBody);
    const rect = range.getBoundingClientRect?.();
    const root = measureHtml.getBoundingClientRect();
    const body = measureBody.getBoundingClientRect();
    let width = widthPx;
    if (rect?.width && Math.abs(rect.left - root.left) < 0.5 && rect.width < widthPx) {
      const bodyStyle = getComputedStyle(measureBody);
      const last = measureBody.lastElementChild;
      if (
        bodyStyle.display === 'flow-root' &&
        bodyStyle.paddingRight === '0px' &&
        bodyStyle.marginRight === '0px' &&
        bodyStyle.borderRightWidth === '0px' &&
        (!last || getComputedStyle(last).marginRight === '0px')
      ) {
        // A percentage-sized box would shrink a second time in a narrower
        // iframe. Only accept dimensions that remain stable at the new width.
        const candidate = Math.ceil(rect.width);
        host.style.width = `${candidate}px`;
        const resized = range.getBoundingClientRect();
        if (Math.abs(resized.width - rect.width) < 0.5 && resized.height === rect.height) {
          width = candidate;
        } else {
          host.style.width = `${Math.floor(widthPx)}px`;
        }
      }
    }
    const rectHeight = Math.ceil(body.height);
    const measured = Math.max(measureHtml.scrollHeight, measureBody.scrollHeight, rectHeight);
    if (!Number.isFinite(measured) || measured <= 0) return null;
    const fitted = Math.ceil(measured) + LIVE_FIT_BUFFER_PX;
    const height = Math.min(
      AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT,
      Math.max(AUTO_FIT_MIN_HTML_SANDBOX_HEIGHT, fitted),
    );
    return { width, height };
  } finally {
    host.remove();
  }
}

export function measureSandboxedHtmlHeight(srcdoc: string, widthPx: number): number | null {
  return measureSandboxedHtml(srcdoc, widthPx)?.height ?? null;
}

/**
 * Svelte action that auto-fits every `iframe.kory-html-frame` inside `node` to
 * its rendered dimensions at the chat column's current width, eliminating
 * nested scrollbars and dead whitespace while keeping `sandbox=""` untouched.
 */
export function fitHtmlSandboxes(node: HTMLElement): { destroy: () => void } {
  if (typeof window === 'undefined') return { destroy: () => {} };

  const fitted = new WeakMap<HTMLIFrameElement, { srcdoc: string; width: number }>();
  let resizeObserver: ResizeObserver | null = null;
  let rafId: number | null = null;

  const ensureResizeObserver = (hasFrames: boolean) => {
    if (!hasFrames) {
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      return;
    }
    if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => scheduleFit());
      resizeObserver.observe(node);
    }
  };

  const fitAll = () => {
    rafId = null;
    const frames = node.querySelectorAll<HTMLIFrameElement>('iframe.kory-html-frame');
    ensureResizeObserver(frames.length > 0);
    if (frames.length === 0) return;

    for (const frame of frames) {
      const srcdoc = frame.getAttribute('srcdoc');
      if (!srcdoc) continue;
      const isEstimated = frame.hasAttribute('data-height-estimated');
      const viewport = frame.parentElement?.classList.contains('kory-html-viewport')
        ? frame.parentElement
        : undefined;
      const available = (viewport ?? frame).parentElement?.clientWidth || node.clientWidth;
      const prev = fitted.get(frame);
      if (prev && prev.srcdoc === srcdoc && prev.width === available) continue;
      // Restore the responsive CSS width before measuring after a resize.
      viewport?.style.removeProperty('width');
      frame.style.removeProperty('width');
      const width =
        frame.clientWidth || Math.floor(frame.getBoundingClientRect().width) || available;
      if (width <= 0) {
        if (isEstimated) frame.classList.add('kory-html-frame--scrollable');
        continue;
      }

      const size = measureSandboxedHtml(srcdoc, width);
      if (size === null) {
        if (isEstimated) frame.classList.add('kory-html-frame--scrollable');
        continue;
      }

      fitted.set(frame, { srcdoc, width: available });
      const borderX = frame.offsetWidth - frame.clientWidth;
      const borderY = frame.offsetHeight - frame.clientHeight;
      if (size.width < width) frame.style.width = `${size.width + borderX}px`;
      frame.style.height = `${size.height + borderY}px`;
      if (viewport) {
        viewport.style.width = frame.style.width;
        viewport.style.height = frame.style.height;
      }
      frame.classList.toggle(
        'kory-html-frame--scrollable',
        size.height >= AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT,
      );
    }
  };

  const scheduleFit = () => {
    if (rafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(fitAll);
    } else {
      fitAll();
    }
  };

  const mutationObserver =
    typeof MutationObserver !== 'undefined' ? new MutationObserver(() => scheduleFit()) : null;
  mutationObserver?.observe(node, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['srcdoc'],
  });

  // Run an initial synchronous pass so mounted rows settle on the first frame.
  fitAll();

  return {
    destroy() {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
    },
  };
}
