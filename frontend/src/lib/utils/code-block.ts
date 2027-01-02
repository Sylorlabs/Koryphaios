// Fenced code block chrome for rendered chat Markdown: a language label and a
// copy button overlaid on the block (styles in chat-markdown.css).
//
// The button is plain markup inside sanitized HTML, so it cannot carry a
// Svelte handler. A single delegated click listener (installed by the root
// layout) recognises it by `data-kory-copy-code` and copies the sibling
// `<pre>`'s text.

const COPY_ATTR = 'data-kory-copy-code';
const COPIED_ATTR = 'data-copied';
const COPY_FAILED_ATTR = 'data-copy-failed';
const COPIED_RESET_MS = 1500;

// Icon-only chrome: the button never carries text, so the state is shown by the
// copy / check / x glyph and announced through `aria-label`. Inline SVG here
// because the button lives inside sanitized HTML (no Svelte component).
const SVG_ATTRS =
  'viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor"' +
  ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' +
  ' aria-hidden="true" focusable="false"';

const LANGUAGE_LABELS: Record<string, string> = {
  bash: 'Bash',
  sh: 'Shell',
  shell: 'Shell',
  zsh: 'Shell',
  cpp: 'C++',
  c: 'C',
  css: 'CSS',
  scss: 'SCSS',
  diff: 'Diff',
  go: 'Go',
  java: 'Java',
  javascript: 'JavaScript',
  js: 'JavaScript',
  jsx: 'JSX',
  json: 'JSON',
  markdown: 'Markdown',
  md: 'Markdown',
  python: 'Python',
  py: 'Python',
  rust: 'Rust',
  rs: 'Rust',
  sql: 'SQL',
  typescript: 'TypeScript',
  ts: 'TypeScript',
  tsx: 'TSX',
  xml: 'XML',
  html: 'HTML',
  svelte: 'Svelte',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  swift: 'Swift',
  kotlin: 'Kotlin',
  ruby: 'Ruby',
  plaintext: 'Text',
  text: 'Text',
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Human label for a fence language; unknown languages keep their own name. */
export function codeLanguageLabel(language: string | undefined | null): string {
  const key = (language ?? '').trim().toLowerCase();
  if (!key) return 'Text';
  return LANGUAGE_LABELS[key] ?? key;
}

/**
 * Wraps an already-rendered `<pre>` block with the label + copy chrome.
 * `preHtml` must be trusted renderer output (it is not escaped here); the
 * language is escaped because it comes from the fence info string.
 */
export function wrapCodeBlock(preHtml: string, language?: string | null): string {
  const label = escapeHtml(codeLanguageLabel(language));
  return (
    `<div class="kory-code-block" data-language="${label}">` +
    `<div class="kory-code-tools">` +
    `<span class="kory-code-lang">${label}</span>` +
    `<button type="button" class="kory-code-copy" ${COPY_ATTR}="" aria-label="Copy ${label} code" title="Copy ${label} code">` +
    copyIconMarkup() +
    `</button>` +
    `</div>${preHtml}</div>`
  );
}

function copyIconMarkup(): string {
  return (
    `<svg class="kory-code-copy-glyph" data-state="copy" ${SVG_ATTRS}>` +
    `<rect width="11" height="11" x="9" y="9" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>` +
    `</svg>` +
    `<svg class="kory-code-copy-glyph" data-state="copied" ${SVG_ATTRS}>` +
    `<path d="M20 6 9 17l-5-5"/>` +
    `</svg>` +
    `<svg class="kory-code-copy-glyph" data-state="failed" ${SVG_ATTRS}>` +
    `<path d="M18 6 6 18"/><path d="m6 6 12 12"/>` +
    `</svg>`
  );
}

type ClipboardWriter = (text: string) => Promise<void>;

function defaultWriter(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  return Promise.reject(new Error('Clipboard unavailable'));
}

/**
 * Delegated click handler. Returns true when the click was a code-copy click
 * (so the caller can stop handling it), false otherwise.
 */
export function handleCodeCopyClick(
  event: Pick<MouseEvent, 'target' | 'preventDefault' | 'stopPropagation'>,
  write: ClipboardWriter = defaultWriter,
): boolean {
  const target = event.target as Element | null;
  const button = target?.closest?.(`[${COPY_ATTR}]`) as HTMLElement | null;
  if (!button) return false;
  event.preventDefault();
  // The feed row behind the block is itself clickable (selection); a copy
  // click must not also select the row.
  event.stopPropagation();
  const block = button.closest('.kory-code-block');
  const code = block?.querySelector('pre code') ?? block?.querySelector('pre');
  const text = code?.textContent ?? '';
  void write(text.replace(/\n$/, '')).then(
    () => {
      setCopyState(button, COPIED_ATTR);
    },
    () => {
      setCopyState(button, COPY_FAILED_ATTR);
    },
  );
  return true;
}

// One reset timer per button: a second click must not be cleared by the first
// click's stale timeout.
const resetTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function setCopyState(button: HTMLElement, attr: string): void {
  const pending = resetTimers.get(button);
  if (pending) clearTimeout(pending);
  button.removeAttribute(COPIED_ATTR);
  button.removeAttribute(COPY_FAILED_ATTR);
  button.setAttribute(attr, '');
  const copied = attr === COPIED_ATTR;
  button.setAttribute('aria-label', copied ? 'Copied' : 'Copy failed');
  resetTimers.set(
    button,
    setTimeout(() => {
      resetTimers.delete(button);
      button.removeAttribute(COPIED_ATTR);
      button.removeAttribute(COPY_FAILED_ATTR);
      button.setAttribute('aria-label', button.getAttribute('title') ?? 'Copy code');
    }, COPIED_RESET_MS),
  );
}
