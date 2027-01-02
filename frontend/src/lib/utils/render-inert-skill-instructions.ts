import { marked } from 'marked';
import DOMPurify from 'dompurify';

/** Reading and split-preview display only. Keep authored/exact prompt bytes
 * separately; no live image fetch, navigation, stylesheet, scripts, form,
 * or embedded content from a skill representation. */
export function renderInertSkillInstructions(source: string, format: 'markdown' | 'html' = 'markdown'): string {
  const html = format === 'markdown' ? marked.parse(source, { async: false }) as string : source;
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['p','h1','h2','h3','h4','h5','h6','ul','ol','li','strong','b','em','i','del','code','pre',
      'blockquote','hr','br','table','thead','tbody','tfoot','tr','th','td','kbd','abbr','details','summary','span','a'],
    ALLOWED_ATTR: ['colspan','rowspan','start','title'],
  });
}
