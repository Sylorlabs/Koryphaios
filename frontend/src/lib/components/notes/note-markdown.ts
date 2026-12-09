import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import markedKatex from 'marked-katex-extension';
import 'katex/dist/katex.min.css';
import type { NoteAttachment, NoteWithLinks } from '@koryphaios/shared';
import { renderDataviewQuery, type DataviewNote } from '$lib/utils/dataview';
import { notePlugins } from '$lib/utils/note-plugins';
import {
  isExactAttachmentFilename,
  NOTE_PREVIEW_URI_PATTERN,
  noteAttachmentReferenceStart,
  renderNoteAttachmentReference,
  tokenizeNoteAttachmentReference,
} from '$lib/utils/note-attachment-references';

/**
 * Live sources the preview renderer reads at parse time. Getters (not values)
 * because marked tokenizes on every re-render and must see the current
 * attachment/object-url/note sets, not the ones present at setup.
 */
export interface NoteMarkdownSources {
  attachments: () => NoteAttachment[];
  attachmentUrl: (attachmentId: string) => string | undefined;
  notes: () => DataviewNote[];
}

// Isolated markdown renderer for the notes preview: renders [[wikilinks]] as
// clickable spans and leaves the global `marked` config (chat) untouched.
export function createNoteMarked(sources: NoteMarkdownSources): Marked {
  const noteMarked = new Marked({
    extensions: [
      {
        name: 'noteAttachment',
        level: 'inline',
        start(src: string) {
          return noteAttachmentReferenceStart(src);
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        tokenizer(src: string): any {
          const token = tokenizeNoteAttachmentReference(src, sources.attachments());
          if (!token) return;
          return {
            type: 'noteAttachment',
            ...token,
          };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        renderer(token: any) {
          return renderNoteAttachmentReference(
            token,
            sources.attachmentUrl(String(token.attachmentId)),
          );
        },
      },
      {
        name: 'wikilink',
        level: 'inline',
        start(src: string) {
          return src.indexOf('[[');
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        tokenizer(src: string): any {
          const m = /^!?\[\[([^\]|#]+?)(?:[|#]([^\]]+?))?\]\]/.exec(src);
          if (m)
            return {
              type: 'wikilink',
              raw: m[0],
              text: (m[2] || m[1]).trim(),
              target: m[1].trim(),
            };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        renderer(token: any) {
          const t = String(token.target).replace(/"/g, '&quot;');
          return `<a class="wikilink" data-note-title="${t}" href="#">${token.text}</a>`;
        },
      },
    ],
  });
  // $…$ / $$…$$ math via KaTeX (nonStandard = Obsidian-style, no space needed).
  noteMarked.use(markedKatex({ throwOnError: false, nonStandard: true }));
  // Fenced ```mermaid → diagram placeholder (rendered post-mount); ```dataview /
  // ```query → live query table; everything else falls back to default code.
  noteMarked.use({
    renderer: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      code(this: any, token: any): string | false {
        const lang = String(token?.lang ?? '')
          .trim()
          .split(/\s+/)[0]
          .toLowerCase();
        const text = String(token?.text ?? '');
        if (lang === 'mermaid') {
          // base64 keeps the source intact through DOMPurify + HTML attributes.
          const enc = btoa(unescape(encodeURIComponent(text)));
          return `<div class="mermaid-block" data-mermaid="${enc}"></div>`;
        }
        if (lang === 'dataview' || lang === 'query') {
          return renderDataviewQuery(text, sources.notes());
        }
        return false;
      },
    },
  });
  return noteMarked;
}

// Live Markdown preview: resolve ![[transclusions]] from loaded notes (depth
// 1), then render + sanitize. Wikilinks become clickable via noteMarked.
// A preview renders on every typing pause; index a large vault once per list.
const titleIndexes = new WeakMap<object, Map<string, unknown>>();

function notesByTitle<T extends { title: string }>(notes: readonly T[]): Map<string, T> {
  let index = titleIndexes.get(notes) as Map<string, T> | undefined;
  if (!index) {
    index = new Map(notes.map((note) => [note.title.toLowerCase(), note]));
    titleIndexes.set(notes, index);
  }
  return index;
}

export function renderNoteMarkdownPreview(args: {
  content: string;
  currentNote: NoteWithLinks | null;
  sources: NoteMarkdownSources;
  marked: Marked;
}): string {
  const { content, currentNote, sources, marked } = args;
  if (!currentNote || currentNote.format === 'html') return '';
  const byTitle = notesByTitle(sources.notes());
  const transcluded = content.replace(/!\[\[([^\]|#]+?)(?:[|#][^\]]+?)?\]\]/g, (raw, title) => {
    const reference = String(title).trim();
    // Exact attachment filenames win over note-title transclusion. This
    // keeps ![[diagram.png]] stable even when a note shares that title.
    if (isExactAttachmentFilename(reference, sources.attachments())) return raw;
    const target = byTitle.get(reference.toLowerCase());
    if (!target || target.id === currentNote.id) return raw;
    return `\n> **${target.title}**\n>\n${String(target.content).replace(/^/gm, '> ')}\n`;
  });
  try {
    // Plugin markdown transforms run before parse; HTML post-processors after.
    const src = notePlugins.transformMarkdown(transcluded);
    const html = notePlugins.postProcessHtml(marked.parse(src, { async: false }) as string);
    return DOMPurify.sanitize(html, {
      ADD_ATTR: ['data-note-title', 'data-mermaid'],
      ADD_TAGS: ['foreignobject'],
      // Attachment URLs are capability-style object URLs created only from
      // authenticated attachment responses by AttachmentObjectUrlRegistry.
      ALLOWED_URI_REGEXP: NOTE_PREVIEW_URI_PATTERN,
    });
  } catch (err: unknown) {
    console.debug(
      'Markdown preview render failed:',
      err instanceof Error ? err.message : String(err),
    );
    return '';
  }
}

/** Wrap raw HTML note source with the sandbox CSP before it becomes srcdoc. */
export function buildHtmlNotePreview(content: string, format: string | undefined): string {
  if (format !== 'html') return '';
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'">`;
  return /<head[\s>]/i.test(content)
    ? content.replace(/<head([^>]*)>/i, `<head$1>${csp}`)
    : `${csp}${content}`;
}
