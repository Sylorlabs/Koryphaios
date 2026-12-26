<script module lang="ts">
  import {
    createChatMarkdown,
    renderChatMarkdown,
    renderKatex,
    tagParser,
  } from '$lib/utils/chat-markdown';
  import { Renderer } from 'marked';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import hljs from 'highlight.js/lib/core';
  import bash from 'highlight.js/lib/languages/bash';
  import cpp from 'highlight.js/lib/languages/cpp';
  import css from 'highlight.js/lib/languages/css';
  import diff from 'highlight.js/lib/languages/diff';
  import go from 'highlight.js/lib/languages/go';
  import java from 'highlight.js/lib/languages/java';
  import javascript from 'highlight.js/lib/languages/javascript';
  import json from 'highlight.js/lib/languages/json';
  import markdown from 'highlight.js/lib/languages/markdown';
  import python from 'highlight.js/lib/languages/python';
  import rust from 'highlight.js/lib/languages/rust';
  import scss from 'highlight.js/lib/languages/scss';
  import sql from 'highlight.js/lib/languages/sql';
  import typescript from 'highlight.js/lib/languages/typescript';
  import xml from 'highlight.js/lib/languages/xml';
  import yaml from 'highlight.js/lib/languages/yaml';
  import { wrapCodeBlock } from '$lib/utils/code-block';
  import { authStore } from '$lib/stores/auth.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import { renderKoryChart } from '$lib/utils/chart-renderer';
  import { renderKoryColors } from '$lib/utils/color-renderer';
  import {
    estimateHtmlSandboxHeight,
    extractHtmlHeightHint,
    fitHtmlSandboxes,
    htmlSandboxPlaceholder,
    parseHtmlFenceInfo,
    sandboxedHtml,
  } from '$lib/utils/html-sandbox';
  import { theme } from '$lib/stores/theme.svelte';

  // Everything in this block is per-module state. FeedEntry mounts once per
  // visible row, and a virtualized transcript mounts and unmounts rows while
  // the reader scrolls. Registering the language grammars, building the parser
  // and tagging it per instance meant every remount rebuilt the highlight.js
  // registry and minted a new parser id, which also defeated the render cache
  // (keyed by parser id) — so every scroll-in row re-parsed, re-sanitized and
  // re-highlighted. One shared parser registers the grammars once and lets a
  // row that leaves and re-enters the window reuse its rendered HTML.
  hljs.registerLanguage('bash', bash);
  hljs.registerLanguage('cpp', cpp);
  hljs.registerLanguage('css', css);
  hljs.registerLanguage('diff', diff);
  hljs.registerLanguage('go', go);
  hljs.registerLanguage('java', java);
  hljs.registerLanguage('javascript', javascript);
  hljs.registerLanguage('json', json);
  hljs.registerLanguage('markdown', markdown);
  hljs.registerLanguage('python', python);
  hljs.registerLanguage('rust', rust);
  hljs.registerLanguage('scss', scss);
  hljs.registerLanguage('sql', sql);
  hljs.registerLanguage('typescript', typescript);
  hljs.registerLanguage('xml', xml);
  hljs.registerLanguage('yaml', yaml);

  const languageAliases: Record<string, string> = {
    c: 'cpp',
    h: 'cpp',
    hpp: 'cpp',
    html: 'xml',
    js: 'javascript',
    jsx: 'javascript',
    md: 'markdown',
    py: 'python',
    rs: 'rust',
    sh: 'bash',
    ts: 'typescript',
    tsx: 'typescript',
    yml: 'yaml',
  };

  /** Local/relative image paths route through the authed backend renderer. */
  function rawImageUrl(path: string): string {
    const params = new URLSearchParams({ path });
    if (authStore.token) params.set('auth', authStore.token);
    const sessionId = sessionStore.activeSessionId;
    const sessions = sessionStore.sessions;
    const session = Array.isArray(sessions)
      ? sessions.find((item) => item.id === sessionId)
      : undefined;
    if (sessionId) params.set('sessionId', sessionId);
    const source = session?.workingDirectory ?? projectStore.requestPath;
    if (source) params.set('project', source);
    return apiUrl(`/api/workspace/raw?${params}`);
  }

  // Shared chat Markdown owns safe note links across complete and streaming rows.
  const feedParser = tagParser(createChatMarkdown(true));

  // Feed-only renderer overrides layered onto the shared parser. Built from the
  // default Renderer purely as a typed bag of overrides; `feedParser.use`
  // merges these over createChatMarkdown's own renderers.
  const renderer = new Renderer();
  renderer.code = ({ text, lang }: { text: string; lang?: string }) => {
    const requestedLanguage = lang?.trim().toLowerCase();
    // createChatMarkdown's own code renderer owns these; the feed overrides
    // code for highlighting, so the math fence has to be honoured here too.
    if (
      requestedLanguage === 'math' ||
      requestedLanguage === 'latex' ||
      requestedLanguage === 'tex'
    ) {
      return renderKatex(text, true);
    }
    if (requestedLanguage === 'chart' || requestedLanguage === 'kory-chart') {
      const chart = renderKoryChart(text);
      if (chart) return chart;
    }
    if (requestedLanguage === 'color' || requestedLanguage === 'kory-color') {
      const colors = renderKoryColors(text);
      if (colors) return colors;
    }
    const htmlFence = parseHtmlFenceInfo(lang);
    if (htmlFence.isHtml) {
      return htmlSandboxPlaceholder(text, htmlFence);
    }
    const language = requestedLanguage
      ? hljs.getLanguage(requestedLanguage)
        ? requestedLanguage
        : languageAliases[requestedLanguage]
      : undefined;
    const highlighted = language
      ? hljs.highlight(text, { language }).value
      : hljs.highlightAuto(text).value;
    return wrapCodeBlock(
      `<pre><code class="hljs language-${language ?? 'plaintext'}">${highlighted}</code></pre>`,
      requestedLanguage || language,
    );
  };
  renderer.image = ({ href, text }: { href?: string | null; text?: string | null }) => {
    let src = href ?? '';
    if (src && !/^(https?:|data:|blob:)/i.test(src)) {
      src = rawImageUrl(src);
    }
    const alt = (text ?? '').replace(/"/g, '&quot;');
    return `<img src="${src}" alt="${alt}" loading="lazy" style="max-width:100%;max-height:420px;border-radius:12px;margin:8px 0;display:block;" />`;
  };
  feedParser.use({ renderer });
</script>

<script lang="ts">
  import MessageSquare from 'lucide-svelte/icons/message-square';
  import Send from 'lucide-svelte/icons/send';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import ChevronLeft from 'lucide-svelte/icons/chevron-left';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import EyeOff from 'lucide-svelte/icons/eye-off';
  import Eye from 'lucide-svelte/icons/eye';
  import Copy from 'lucide-svelte/icons/copy';
  import BookmarkPlus from 'lucide-svelte/icons/bookmark-plus';
  import Check from 'lucide-svelte/icons/check';
  import Volume2 from 'lucide-svelte/icons/volume-2';
  import Square from 'lucide-svelte/icons/square';
  import Terminal from 'lucide-svelte/icons/terminal';
  import Undo from 'lucide-svelte/icons/undo';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import GitFork from 'lucide-svelte/icons/git-fork';
  import X from 'lucide-svelte/icons/x';
  import FileText from 'lucide-svelte/icons/file-text';
  import Folder from 'lucide-svelte/icons/folder';
  import FilePlus from 'lucide-svelte/icons/file-plus';
  import Bot from 'lucide-svelte/icons/bot';
  import Palette from 'lucide-svelte/icons/palette';
  import Server from 'lucide-svelte/icons/server';
  import ShieldCheck from 'lucide-svelte/icons/shield-check';
  import FlaskConical from 'lucide-svelte/icons/flask-conical';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import { untrack } from 'svelte';
  import { fly, fade } from 'svelte/transition';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { runStateStore } from '$lib/stores/run-state.svelte';
  import { checklistStore } from '$lib/stores/checklists.svelte';
  import ChecklistList from './ChecklistList.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { copyText } from '$lib/utils/clipboard';
  import { requestExpandAnchor } from '$lib/utils/expand-anchor';
  import { openAgentThread } from '$lib/utils/agent-thread-navigation';
  import { portalToBody } from '$lib/utils/portal';
  import AnimatedStatusIcon from './AnimatedStatusIcon.svelte';
  import ThinkingBlock from './ThinkingBlock.svelte';
  import ToolActivity from './ToolActivity.svelte';
  import ToolActivityIcon from './ToolActivityIcon.svelte';
  import MediaAttachment from './MediaAttachment.svelte';
  import GeneratedVideo from './GeneratedVideo.svelte';
  import { chatMediaKind, chatMediaMimeType } from '@koryphaios/shared';
  import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';
  import 'highlight.js/styles/atom-one-dark.css';
  import type { FeedEntryLocal, FeedEntryType } from '$lib/types';
  import type { Note } from '@koryphaios/shared';
  import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import {
  computeStreamingSegmentsIncrementalFast,
  type StreamingSegmentsSnapshot,
} from '$lib/utils/streaming-segments';
  import { playVoiceResponse, stopVoicePlayback } from '$lib/utils/voice-playback';
  import { exactModelSelection, observedRunOutcome } from '$lib/utils/message-variants';
  import FallbackHopNotice, { fallbackHopDetail } from './fallback-chain/FallbackHopNotice.svelte';

  /** For view_image tool results: the viewed image's absolute path, or null. */
  function viewImagePath(meta?: Record<string, unknown>): string | null {
    const tr = meta?.toolResult as
      { name?: string; output?: string; isError?: boolean } | undefined;
    if (!tr || tr.name !== 'view_image' || tr.isError) return null;
    try {
      const parsed = JSON.parse(tr.output ?? '') as { path?: string; previewPath?: string };
      // Prefer the durable workspace copy: the original may be a staged
      // attachment that no longer exists once its turn finished.
      return parsed.previewPath ?? parsed.path ?? null;
    } catch (err: unknown) {
      console.debug(
        'Failed to parse view_image tool result:',
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  /** Bounded display images a tool result carried (generated media,
   *  screenshots). Null when the result has none — history reloads rely on
   *  the persisted assistant-message attachments instead. */
  function toolResultImages(
    meta?: Record<string, unknown>,
  ): Array<{ mimeType: string; data: string }> | null {
    const tr = meta?.toolResult as
      | { isError?: boolean; images?: Array<{ mimeType?: unknown; data?: unknown }> }
      | undefined;
    if (!tr || tr.isError || !Array.isArray(tr.images)) return null;
    const images = tr.images.filter(
      (img): img is { mimeType: string; data: string } =>
        typeof img?.mimeType === 'string' &&
        img.mimeType.startsWith('image/') &&
        typeof img.data === 'string' &&
        img.data.length > 0 &&
        img.data.length < 20_000_000,
    );
    return images.length ? images : null;
  }

  function generatedVideoId(meta?: Record<string, unknown>): string | null {
    const result = meta?.toolResult as { name?: string; output?: string; isError?: boolean } | undefined;
    if (result?.name !== 'generate_video' || result.isError) return null;
    try {
      const parsed = JSON.parse(result.output ?? '');
      return typeof parsed.historyId === 'string' && parsed.historyId ? parsed.historyId : null;
    } catch { return null; }
  }


  type ResponseVariant = {
    id: string;
    content: string;
    model?: string;
    provider?: string;
    index: number;
    isActive?: boolean;
    attachments?: Array<{
      type: 'image' | 'file';
      data: string;
      name: string;
      mimeType?: string;
    }>;
  };

  type VisibleMessageTarget = {
    messageId?: string;
    model?: string;
    provider?: string;
  };

  let {
    entry,
    isSelected,
    isExpanded,
    isStreaming = false,
    onSelect,
    onToggleGroup,
    onDelete,
    onUserVisibilityChanged,
    forkAnchorMessageId,
  } = $props<{
    entry: FeedEntryLocal;
    isSelected: boolean;
    isExpanded: boolean;
    isStreaming?: boolean;
    onSelect: (e: MouseEvent) => void;
    onToggleGroup: () => void;
    onDelete: (e: MouseEvent, target?: VisibleMessageTarget) => void | Promise<void>;
    onUserVisibilityChanged?: () => void;
    /** For a row with no message of its own (a failed turn's error): the
     *  persisted message it follows, so "Fork from here" still has a point. */
    forkAnchorMessageId?: string;
  }>();

  let copied = $state(false);
  let voicePlaying = $state(false);
  let wasStreaming = $state(false);
  let entryElement = $state<HTMLDivElement>();
  let regenerating = $state(false);
  let activatingVariant = $state(false);
  let deleting = $state(false);
  let forking = $state(false);
  let pendingRegeneration = $state<{ sessionId: string; runId: string } | null>(null);
  let selectedVariant = $state(-1);
  let selectedVariantKey = $state('');
  let toolDetailsOpen = $state(false);
  let skillExpanded = $state(false);
  let isToolActivity = $derived(entry.type === 'tool_call' || entry.type === 'tool_result' || entry.type === 'tool_group');

  function skillRepresentationLabel(representation: unknown): string {
    if (representation === 'full') return 'Full instructions';
    if (representation === 'compact') return 'Compact instructions';
    if (representation === 'minimal') return 'Key points only';
    if (representation === 'reminder') return 'Reminder';
    return '';
  }

  function skillRepresentationTitle(representation: unknown): string {
    if (representation === 'full')
      return "The skill's complete instructions were included in this turn's prompt. Click to read them.";
    if (representation === 'compact')
      return 'A shortened version of the skill instructions was included in this turn’s prompt. Click to read what was included.';
    if (representation === 'minimal')
      return 'Only the core key points of this skill were included in this turn’s prompt. Click to read what was included.';
    if (representation === 'reminder')
      return 'This skill is already in the agent’s context in full, so only a short reminder was included. Click to read it.';
    return 'Click to read the skill guidance included in this turn’s prompt.';
  }
  const detailsId = $props.id();
  let contextMenu = $state<{ x: number; y: number } | null>(null);
  // Capture the live text selection at context-menu-open time.  Clicking the
  // "Copy" button in the menu moves focus to the button and clears the
  // selection, so reading it inside the click handler always returned null
  // and we fell back to the full message text — copying the wrong content.
  let contextMenuSelection: string | null = null;
  let zoomedImage = $state<string | null>(null);
  let zoomedImageMimeType = $state('image/png');
  // Zoom for backend-served images (view_image results) — a URL, not base64.
  let zoomedRawImage = $state<string | null>(null);
  let renderedNotes = $state<Record<string, Note | null>>({});
  const pendingNoteRenders = new Set<string>();
  // Inline checklists render from the live store, not a per-message fetch, so a
  // tick by an agent mid-run repaints the transcript without re-requesting it.
  let checklistRenderIds = $derived.by(() => {
    if (entry.type !== 'content' && entry.type !== 'user_message' && entry.type !== 'thought') return [];
    // Most rows have no inline checklist directive. A substring check keeps the
    // regex off every row mounted during a scroll.
    if (!debouncedText.includes('{{checklist:')) return [];
    const ids: string[] = [];
    for (const match of debouncedText.matchAll(/\{\{checklist:([^}\s]+)\}\}/g))
      ids.push(match[1]);
    return [...new Set(ids)];
  });
  let responseVariants = $derived(
    (entry.metadata?.responseVariants as ResponseVariant[] | undefined) ?? [],
  );
  let activeVariantId = $derived(
    typeof entry.metadata?.activeVariantId === 'string'
      ? entry.metadata.activeVariantId
      : (responseVariants.find((variant) => variant.isActive)?.id ?? null),
  );
  let currentVariant = $derived(
    selectedVariant >= 0 && responseVariants[selectedVariant]
      ? responseVariants[selectedVariant]
      : undefined,
  );
  let currentText = $derived(currentVariant ? currentVariant.content : entry.text);
  let currentAttachments = $derived(
    currentVariant ? currentVariant.attachments : entry.metadata?.attachments,
  );
  let currentMessageId = $derived(
    currentVariant?.id ??
      (typeof entry.metadata?.messageId === 'string' ? entry.metadata.messageId : undefined),
  );
  // A row's own message, else the message a failed turn's error follows.
  let forkMessageId = $derived(currentMessageId ?? forkAnchorMessageId);
  let currentModel = $derived(
    currentVariant?.model ??
      (typeof entry.metadata?.model === 'string' ? entry.metadata.model : undefined),
  );
  let currentProvider = $derived(
    currentVariant?.provider ??
      (typeof entry.metadata?.provider === 'string' ? entry.metadata.provider : undefined),
  );
  let variantIdentityAuthoritative = $derived(
    entry.metadata?.variantIdentityAuthoritative === true,
  );
  // Token usage for an imported row: recorded by the source CLI when it kept
  // it, otherwise estimated by Koryphaios at import (chars/4). Display-only:
  // it is never part of spend caps or analytics.
  let importedUsage = $derived(
    entry.metadata?.importedUsage as
      | {
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          estimated?: boolean;
        }
      | undefined,
  );
  let importedUsageLabel = $derived.by(() => {
    if (!importedUsage) return null;
    const total =
      (importedUsage.input ?? 0) +
      (importedUsage.output ?? 0) +
      (importedUsage.cacheRead ?? 0) +
      (importedUsage.cacheWrite ?? 0);
    if (total <= 0) return null;
    const rounded = total >= 1000 ? `${(total / 1000).toFixed(1).replace(/\.0$/, '')}k` : `${total}`;
    return `${importedUsage.estimated ? '~' : ''}${rounded} tok`;
  });
  let importedUsageTitle = $derived.by(() => {
    if (!importedUsage) return null;
    const parts: string[] = [];
    if (importedUsage.input) parts.push(`${importedUsage.input.toLocaleString()} in`);
    if (importedUsage.output) parts.push(`${importedUsage.output.toLocaleString()} out`);
    const cached = (importedUsage.cacheRead ?? 0) + (importedUsage.cacheWrite ?? 0);
    if (cached) parts.push(`${cached.toLocaleString()} cached`);
    if (parts.length === 0) return null;
    const source = importedUsage.estimated
      ? 'estimated by Koryphaios (the source CLI recorded no usage)'
      : 'recorded by the source CLI';
    return `${parts.join(' · ')} tokens ${source} — not counted toward usage limits`;
  });
  let gutterTitle = $derived(
    [
      entry.timeUnknown ? 'The source recorded no time for this message' : null,
      importedUsageTitle,
    ]
      .filter(Boolean)
      .join('\n') || undefined,
  );
  let isImageResponse = $derived(
    Array.isArray(currentAttachments) &&
      currentAttachments.some((a) => (a as { type?: string }).type === 'image'),
  );
  let compactionExpanded = $state(false);
  // Some CLI harnesses return their worker transcript as a final assistant
  // message. It is operational telemetry, not a human answer, and it was the
  // source of the giant “Task … finished with output” blocks in the feed.
  let rawTaskTranscript = $derived(
    /^Task\s+[\w-]+\/task-\d+\s+finished with output:/i.test(
      typeof currentText === 'string' ? currentText.trim() : '',
    ) ||
      /^Created At:.*(?:Task:|Task logs are available)/ims.test(
        typeof currentText === 'string' ? currentText.trim() : '',
      ),
  );

  // Sub-agent rows in the manager feed are a progress log, not a transcript.
  // Collapsing whitespace and capping the length keeps one verbose tool dump
  // from rendering as thousands of wrapped lines inside the feed.
  const SUB_AGENT_SUMMARY_LIMIT = 220;
  function summarizeSubAgentText(text: string): string {
    const flat = (text ?? '').replace(/\s+/g, ' ').trim();
    return flat.length > SUB_AGENT_SUMMARY_LIMIT
      ? `${flat.slice(0, SUB_AGENT_SUMMARY_LIMIT)}…`
      : flat;
  }

  function openContextMenu(event: MouseEvent) {
    event.preventDefault();
    // Snapshot the selection BEFORE the menu opens — any subsequent click
    // (including the Copy button) will clear it.
    contextMenuSelection = selectedEntryText();
    contextMenu = {
      x: Math.min(event.clientX, window.innerWidth - 224),
      y: Math.min(event.clientY, window.innerHeight - 220),
    };
  }

  function selectedEntryText(): string | null {
    if (typeof window === 'undefined' || !entryElement) return null;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selection.toString().trim()) return null;
    // Prefer the actual highlighted text if any part of the selection is
    // inside this entry. Previously we required BOTH endpoints inside the
    // entry, which dropped cross-entry selections entirely.
    const range = selection.getRangeAt(0);
    if (entryElement.contains(range.startContainer) || entryElement.contains(range.endContainer)) {
      return selection.toString();
    }
    return null;
  }

  async function copyEntryText() {
    // Use the selection captured at context-menu-open time; clicking the
    // Copy button clears the live selection, so we can't read it here.
    // Fall back to the full entry text only if nothing was highlighted.
    await copyText(contextMenuSelection ?? currentText);
    copied = true;
    contextMenu = null;
    contextMenuSelection = null;
    setTimeout(() => (copied = false), 2000);
  }

  $effect(() => {
    if (entry.type !== 'content' || responseVariants.length === 0) return;
    const key = `${entry.metadata?.variantGroupId ?? ''}:${activeVariantId ?? 'unknown'}:${responseVariants.map((variant) => variant.id).join(',')}`;
    if (
      selectedVariantKey === key &&
      selectedVariant >= 0 &&
      selectedVariant < responseVariants.length
    )
      return;
    selectedVariantKey = key;
    const authoritativeIndex = activeVariantId
      ? responseVariants.findIndex((variant) => variant.id === activeVariantId)
      : -1;
    // Legacy arrays have no trustworthy branch identity. Display their first
    // stable sibling instead of pretending the newest response is active.
    selectedVariant = authoritativeIndex >= 0 ? authoritativeIndex : 0;
  });

  async function refreshAuthoritativeHistory(sessionId: string): Promise<void> {
    const messages = await sessionStore.fetchMessages(sessionId);
    await wsStore.loadSessionMessages(sessionId, messages);
  }

  $effect(() => {
    const pending = pendingRegeneration;
    if (!pending) return;
    const outcome = observedRunOutcome(runStateStore.states.get(pending.sessionId), pending.runId);
    if (outcome.kind === 'pending') return;
    pendingRegeneration = null;
    if (outcome.kind === 'complete') {
      void refreshAuthoritativeHistory(pending.sessionId)
        .catch((error) => {
          const detail = error instanceof Error ? error.message : 'Chat history refresh failed.';
          toastStore.error(`The response completed, but the refreshed history failed: ${detail}`);
        })
        .finally(() => {
          regenerating = false;
        });
      return;
    }
    regenerating = false;
    if (outcome.kind === 'cancelled') toastStore.info(outcome.reason);
    else toastStore.error(outcome.reason);
  });

  async function regenerateResponse() {
    const sessionId = entry.metadata?.sessionId as string | undefined;
    const messageId = currentMessageId;
    if (!sessionId || !messageId || regenerating) return;
    const model = exactModelSelection(currentProvider, currentModel);
    regenerating = true;
    contextMenu = null;
    zoomedImage = null;
    zoomedRawImage = null;
    // Regeneration replays the prompt without adding a second user row. Close
    // the previous turn explicitly so incoming deltas cannot append to it.
    wsStore.closeStreamTurn(sessionId, 'kory-manager');
    wsStore.invalidateManagerContextUsage(sessionId);
    try {
      const response = await apiFetch(apiUrl('/api/messages/regenerate'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          messageId,
          model,
        }),
      });
      const result = await parseJsonResponse<{
        ok?: boolean;
        error?: string;
        data?: { runId?: string; groupId: string; index: number };
      }>(response);
      if (!response.ok || !result.ok || !result.data?.runId)
        throw new Error(result.error || 'Regeneration failed');
      // The durable SessionRun owns completion. History is fetched exactly
      // once after its matching runId reaches a terminal success state.
      pendingRegeneration = { sessionId, runId: result.data.runId };
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Regeneration failed.';
      console.error('Failed to regenerate response:', error);
      toastStore.error(detail);
      regenerating = false;
    }
  }

  async function activateVariant(index: number) {
    const variant = responseVariants[index];
    if (!variant || activatingVariant || regenerating || deleting) return;

    // Selecting a response is the branch switch. There is no separate
    // confirmation state: the response shown in the picker is the one that
    // becomes the context sent on the next turn.
    const previousVariant = selectedVariant;
    selectedVariant = index;
    const sessionId = entry.metadata?.sessionId as string | undefined;
    const expectedActiveMessageId = entry.metadata?.activeMessageId;
    const expectedProviderConversationRevision = entry.metadata?.providerConversationRevision;
    const conversationRevision = entry.metadata?.conversationRevision;
    if (!sessionId || !variant.id || variant.id === activeVariantId) return;
    if (
      !variantIdentityAuthoritative ||
      typeof expectedActiveMessageId !== 'string' ||
      typeof expectedProviderConversationRevision !== 'number' ||
      typeof conversationRevision !== 'number'
    ) {
      selectedVariant = previousVariant;
      toastStore.error(
        'This chat does not have authoritative branch metadata yet. Reload after updating the backend; no branch was changed.',
      );
      return;
    }

    activatingVariant = true;
    try {
      const response = await apiFetch(apiUrl('/api/messages/variant'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          messageId: variant.id,
          expectedActiveMessageId,
          expectedProviderConversationRevision,
        }),
      });
      const result = await parseJsonResponse<{ ok?: boolean; error?: string }>(response);
      if (!response.ok || result.ok !== true) {
        throw new Error(
          result.error ||
            (response.status === 404
              ? 'This backend cannot activate response branches yet. Nothing changed.'
              : `Response branch activation failed (${response.status}).`),
        );
      }
      // The previous usage measurement belongs to the old active lineage.
      // Clear it before the history/context refresh so the meter cannot show
      // option 1 while option 2 (or 3) is now the selected branch.
      wsStore.invalidateManagerContextUsage(sessionId);
      await refreshAuthoritativeHistory(sessionId);
    } catch (error) {
      selectedVariant = previousVariant;
      const detail = error instanceof Error ? error.message : 'Response branch activation failed.';
      toastStore.error(detail);
    } finally {
      activatingVariant = false;
    }
  }

  async function forkChat() {
    const sessionId =
      (entry.metadata?.sessionId as string | undefined) ?? sessionStore.activeSessionId;
    // Fork at the response currently shown. When the picker is on a sibling
    // variant, that variant (not the active branch) becomes the fork's head.
    const messageId = forkMessageId;
    if (!sessionId || !messageId || forking) return;
    forking = true;
    contextMenu = null;
    try {
      // The store opens the fork and offers a toast link back to this chat.
      await sessionStore.forkSession(sessionId, messageId);
    } finally {
      forking = false;
    }
  }

  function collectArchiveIds(target: FeedEntryLocal, out: string[] = []): string[] {
    const id = (target.metadata as { toolResult?: { archiveId?: string } } | undefined)?.toolResult
      ?.archiveId;
    if (typeof id === 'string' && id && !out.includes(id)) out.push(id);
    for (const child of target.entries ?? []) collectArchiveIds(child, out);
    return out;
  }

  // Archive ids for this row and any grouped children — enables the three
  // visibility modes (hide-from-agent / hide-from-me / delete).
  let archiveIds = $derived(collectArchiveIds(entry));

  async function applyAgentHidden(hidden: boolean): Promise<void> {
    const sid = sessionStore.activeSessionId;
    if (!sid || archiveIds.length === 0) return;
    for (const archiveId of archiveIds) {
      const response = await apiFetch(
        apiUrl(`/api/sessions/${sid}/context/${archiveId}/visibility`),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hiddenFromAgent: hidden }),
        },
      );
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(
          payload?.error || `Could not update agent context visibility (${response.status}).`,
        );
      }
    }
    // Patch the row and its children so grouped rows reflect the new state.
    const patchIds = new Set<string>();
    const collectIds = (target: FeedEntryLocal) => {
      patchIds.add(target.id);
      for (const child of target.entries ?? []) collectIds(child);
    };
    collectIds(entry);
    for (const id of patchIds) wsStore.setEntryVisibility(sid, id, { agentHidden: hidden });
  }

  async function setAgentHidden(e: MouseEvent, hidden: boolean) {
    e.stopPropagation();
    if (archiveIds.length === 0) return;
    try {
      await applyAgentHidden(hidden);
    } catch (err) {
      const detail =
        err instanceof Error ? err.message : 'Could not update agent context visibility.';
      toastStore.error(detail);
    }
  }

  async function deleteFromBothViews(event: MouseEvent) {
    event.stopPropagation();
    if (deleting) return;
    deleting = true;
    try {
      if (archiveIds.length > 0) {
        try {
          await applyAgentHidden(true);
        } catch (err) {
          const detail =
            err instanceof Error ? err.message : 'Could not hide this item from the agent.';
          toastStore.error(detail);
          return;
        }
      }
      await onDelete(event, {
        messageId: isToolActivity ? undefined : currentMessageId,
        model: currentModel,
        provider: currentProvider,
      });
    } catch (err) {
      console.error('Failed to delete feed entry:', err);
    } finally {
      deleting = false;
    }
  }

  function toggleUserHidden(e: MouseEvent) {
    e.stopPropagation();
    void hideEntryFromUser();
  }

  async function hideEntryFromUser() {
    try {
      await wsStore.setUserEntryVisibility(entry, !entry.userHidden);
      onUserVisibilityChanged?.();
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Could not save feed visibility.';
      toastStore.error(detail);
    }
  }

  async function copyToClipboard() {
    try {
      await copyText(currentText);
      copied = true;
      setTimeout(() => {
        copied = false;
      }, 2000);
    } catch (err) {
      console.error('Failed to copy text: ', err);
    }
  }

  /** Suggest a note title from the response's first meaningful line. */
  function findingTitle(text: string): string {
    const line =
      text
        .split('\n')
        .map((row) => row.replace(/^#+\s*/, '').replace(/[`*_>]/g, '').trim())
        .find((row) => row.length > 0) ?? 'Chat finding';
    return line.length > 120 ? `${line.slice(0, 117)}...` : line;
  }

  /** Capture this response as a sourced note; the host records the provenance. */
  function saveAsNote() {
    const sessionId = (entry.metadata?.sessionId as string | undefined) ?? sessionStore.activeSessionId;
    if (!sessionId || !currentText) return;
    window.dispatchEvent(
      new CustomEvent('kory-notes-save-finding', {
        detail: {
          title: findingTitle(currentText),
          body: currentText,
          source: {
            sessionId,
            messageId: currentMessageId ?? undefined,
            role: 'assistant',
            provider: (entry.metadata?.provider as string | undefined) ?? undefined,
            model: (entry.metadata?.model as string | undefined) ?? undefined,
          },
        },
      }),
    );
  }

  function base64ToBlob(base64: string, mimeType: string): Blob {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mimeType });
  }

  async function copyImageToClipboard() {
    const img = (
      currentAttachments as Array<{ type: string; data: string; mimeType?: string }> | undefined
    )?.find((a) => a.type === 'image');
    if (!img?.data) return;
    const mimeType = img.mimeType ?? 'image/png';
    try {
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        const blob = base64ToBlob(img.data, mimeType);
        await navigator.clipboard.write([new ClipboardItem({ [mimeType]: blob })]);
      } else {
        const blob = base64ToBlob(img.data, mimeType);
        const url = URL.createObjectURL(blob);
        try {
          const res = await fetch(url);
          const b = await res.blob();
          await navigator.clipboard.write([new ClipboardItem({ [b.type || mimeType]: b })]);
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      copied = true;
      setTimeout(() => (copied = false), 2000);
    } catch (err) {
      console.error('Failed to copy image:', err);
      try {
        const blob = base64ToBlob(img.data, mimeType);
        const url = URL.createObjectURL(blob);
        window.open(url, '_blank');
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } catch {}
    }
  }

  async function toggleVoicePlayback() {
    if (voicePlaying) {
      stopVoicePlayback();
      voicePlaying = false;
      return;
    }
    voicePlaying = true;
    try {
      await playVoiceResponse(entry.id, currentText);
    } catch (error) {
      console.error('Voice playback failed:', error);
    } finally {
      voicePlaying = false;
    }
  }

  async function autoReadReply() {
    const response = await apiFetch(apiUrl('/api/voice/settings'));
    const result = await response.json();
    if (response.ok && result.data?.autoReadFinalReplies) await toggleVoicePlayback();
  }

  $effect(() => {
    if (isStreaming) {
      wasStreaming = true;
      return;
    }
    if (!wasStreaming || entry.type !== 'content' || !currentText) return;
    wasStreaming = false;
    void autoReadReply();
  });

  // ── Streaming text: render arriving tokens as chunks that fade from
  // translucent to full opacity — text "settles" as it lands. ──
  let streamChunks = $state<Array<{ id: number; text: string }>>([]);
  let chunkCounter = 0;
  let lastStreamText = '';

  $effect(() => {
    if (!(isStreaming && entry.type === 'content')) {
      if (streamChunks.length) {
        streamChunks = [];
        lastStreamText = '';
      }
      return;
    }
    const t = currentText;
    if (t === lastStreamText) return;
    if (t.startsWith(lastStreamText)) {
      const delta = t.slice(lastStreamText.length);
      if (delta) streamChunks = [...streamChunks, { id: chunkCounter++, text: delta }];
    } else {
      streamChunks = [{ id: chunkCounter++, text: t }];
    }
    lastStreamText = t;
  });

  // Debounced markdown parsing for performance
  //
  // Persisted rows already hold their complete text, so start from it: the
  // row renders its markdown on the first pass instead of once empty and again
  // after the effect below fills it in, which made every row mounted during a
  // scroll do two render passes. A live stream still starts empty and fills in
  // through the debounce.
  let debouncedText = $state<string>(untrack(() => (isStreaming ? '' : (currentText ?? ''))));
  let timer: ReturnType<typeof setTimeout>;

  $effect(() => {
    // Persisted chat rows are already complete: render them immediately. Only
    // live token streams need the small debounce that prevents markdown from
    // being reparsed on every token.
    if (currentText !== debouncedText) {
      clearTimeout(timer);
      if (!isStreaming) {
        debouncedText = currentText;
        return;
      }
      timer = setTimeout(() => {
        debouncedText = currentText;
      }, 32); // 32ms debounce for smoother streaming
    }
    return () => clearTimeout(timer);
  });

  // While streaming, render plain text — markdown parse only after stream completes
  let noteRenderIds = $derived.by(() => {
    if (entry.type !== 'content' && entry.type !== 'user_message' && entry.type !== 'thought') return [];
    // Same cheap check as the checklist scan: most rows carry no note directive.
    if (!debouncedText.includes('{{render_note:')) return [];
    const ids: string[] = [];
    for (const match of debouncedText.matchAll(/\{\{render_note:([^}\s]+)\}\}/g))
      ids.push(match[1]);
    return [...new Set(ids)];
  });

  $effect(() => {
    for (const id of noteRenderIds) {
      if (Object.hasOwn(renderedNotes, id) || pendingNoteRenders.has(id)) continue;
      pendingNoteRenders.add(id);
      void apiFetch(apiUrl(`/api/notes/${encodeURIComponent(id)}`))
        .then(async (response) => {
          const data = await response.json();
          renderedNotes = {
            ...renderedNotes,
            [id]: response.ok && data.ok ? (data.data as Note) : null,
          };
        })
        .catch(() => {
          renderedNotes = { ...renderedNotes, [id]: null };
        })
        .finally(() => pendingNoteRenders.delete(id));
    }
  });

  // Cache scope for rendered feed HTML. Image URLs inside a render embed the
  // current auth token, session and project, and HTML sandboxes embed the
  // active chat theme's color-scheme and CSS custom properties, so a cached
  // render is only valid within that context.
  let renderCacheScope = $derived.by(() => {
    const sessionId = sessionStore.activeSessionId;
    const sessions = sessionStore.sessions;
    const session = Array.isArray(sessions)
      ? sessions.find((item) => item.id === sessionId)
      : undefined;
    return `${authStore.token ?? ''}\u0001${sessionId ?? ''}\u0001${session?.workingDirectory ?? projectStore.requestPath ?? ''}\u0001${theme.renderKey}`;
  });

  function renderedMarkdown(content: string): string {
    return renderChatMarkdown(content, feedParser, renderCacheScope);
  }

  function renderedHtmlNote(content: string): string {
    void renderCacheScope;
    return sandboxedHtml(content);
  }

  let parsedHtml = $derived.by(() => {
    if (!debouncedText) return '';
    // Only these row types render as Markdown. Skipping the parse for tool,
    // skill, compaction and system rows avoids Markdown, sanitize and highlight
    // work whose result the template never shows.
    if (entry.type !== 'user_message' && entry.type !== 'content' && entry.type !== 'thought') return '';
    try {
      const withoutRenderDirectives = debouncedText
        .replace(/\{\{render_note:[^}\s]+\}\}/g, '')
        .replace(/\{\{checklist:[^}\s]+\}\}/g, '')
        .trim();
      return renderChatMarkdown(withoutRenderDirectives, feedParser, renderCacheScope);
    } catch (err: unknown) {
      console.debug('Markdown parse failed:', err instanceof Error ? err.message : String(err));
      return debouncedText;
    }
  });

  // Streaming segments: split the live text into completed rich blocks
  // (rendered immediately as HTML) and raw text (everything else, including
  // incomplete fences). This lets color/chart/html blocks render the moment
  // their closing fence arrives — mid-stream — instead of waiting for the
  // full response to complete.
  let streamingSegmentsSnapshot: StreamingSegmentsSnapshot | null = null;
  let streamingSegmentsThemeKey = '';
  let streamingSegments = $derived.by(() => {
    if (!(isStreaming && entry.type === 'content')) {
      streamingSegmentsSnapshot = null;
      streamingSegmentsThemeKey = '';
      return [];
    }
    const currentThemeKey = theme.renderKey;
    if (streamingSegmentsThemeKey !== currentThemeKey) {
      streamingSegmentsSnapshot = null;
      streamingSegmentsThemeKey = currentThemeKey;
    }
    // Reuse completed rich blocks and parse only the unstable tail. The
    // debounced text also prevents a full Markdown pass for every token.
    streamingSegmentsSnapshot = computeStreamingSegmentsIncrementalFast(
      streamingSegmentsSnapshot,
      debouncedText,
    );
    return streamingSegmentsSnapshot.segments;
  });

  function getEntryColor(type: FeedEntryType): string {
    switch (type) {
      case 'user_message':
        return 'feed-user-text font-medium';
      case 'thought':
        return 'text-[var(--color-warning)]';
      case 'content':
        return 'text-text-primary';
      case 'thinking':
        return 'text-[var(--color-info)]/70';
      case 'tool_call':
        return 'text-accent';
      case 'tool_result':
        return isToolError(entry.metadata) ? 'text-[var(--color-error)]' : 'text-[var(--color-success)]';
      case 'routing':
        return 'text-[var(--color-warning)]';
      case 'error':
        return 'text-[var(--color-error)]';
      case 'system':
        return 'text-text-muted';
      case 'tool_group':
        return 'text-[var(--color-info)] font-medium italic';
      case 'agent_group':
        return 'text-[var(--color-accent-secondary)] font-medium';
      default:
        return 'text-text-secondary';
    }
  }

  function isToolError(meta?: Record<string, unknown>): boolean {
    return Boolean(
      (meta as { toolResult?: { isError?: boolean } } | undefined)?.toolResult?.isError,
    );
  }

  const DOMAIN_STYLES: Record<string, { color: string; label: string }> = {
    frontend: { color: 'text-[var(--color-info)]', label: 'Frontend' },
    ui: { color: 'text-[var(--color-info)]', label: 'UI' },
    backend: { color: 'text-[var(--color-success)]', label: 'Backend' },
    review: { color: 'text-[var(--color-warning)]', label: 'Review' },
    critic: { color: 'text-[var(--color-warning)]', label: 'Critic' },
    test: { color: 'text-[var(--color-accent-secondary)]', label: 'Test' },
    general: { color: 'text-[var(--color-accent-secondary)]', label: 'Agent' },
  };
  function agentDomain(meta?: Record<string, unknown>): string {
    return (meta?.domain as string) ?? 'general';
  }
  function domainStyle(meta?: Record<string, unknown>) {
    return DOMAIN_STYLES[agentDomain(meta)] ?? DOMAIN_STYLES.general;
  }
  const DOMAIN_ICONS: Record<string, typeof Bot> = {
    frontend: Palette,
    ui: Palette,
    backend: Server,
    review: ShieldCheck,
    critic: ShieldCheck,
    test: FlaskConical,
    general: Bot,
  };
  function domainIcon(meta?: Record<string, unknown>): typeof Bot {
    return DOMAIN_ICONS[agentDomain(meta)] ?? Bot;
  }

  function getStatusForType(
    type: FeedEntryType,
    meta?: Record<string, unknown>,
  ): import('@koryphaios/shared').AgentStatus {
    switch (type) {
      case 'user_message':
        return 'idle';
      case 'thought': {
        // Kory status lines ("Analyzing…", "Routing…") are NOT model
        // reasoning — the icon must match the actual activity, never the
        // thinking bulb. The bulb is reserved for type 'thinking'.
        const phase = meta?.phase as string | undefined;
        if (phase === 'routing') return 'verifying';
        if (phase === 'synthesizing') return 'streaming';
        return 'analyzing';
      }
      case 'content':
        return 'streaming';
      case 'thinking':
        return 'thinking';
      case 'tool_call':
        return 'tool_calling';
      case 'tool_result':
        return isToolError(meta) ? 'error' : 'done';
      case 'routing':
        return 'verifying';
      case 'error':
        return 'error';
      case 'system':
        return 'idle';
      case 'tool_group':
        return 'reading';
      case 'agent_group':
        return 'tool_calling';
      default:
        return 'idle';
    }
  }
</script>

<div bind:this={entryElement} class="flex flex-col group">
  {#if entry.userHidden}
    <button
      type="button"
      class="flex items-center gap-2 py-1 px-[var(--space-md)] -mx-[var(--space-md)] rounded text-[11px] opacity-40 hover:opacity-80 transition-opacity text-left"
      style="color: var(--color-text-muted);"
      onclick={toggleUserHidden}
      title="Hidden from your view. Click to show (agent still has it unless also hidden from agent)"
    >
      <EyeOff size={11} />
      <span class="truncate">Hidden — {entry.type.replace('_', ' ')} (click to show)</span>
    </button>
  {:else}
    <div
      class="relative flex items-start gap-2 py-1.5 text-sm leading-relaxed rounded px-2 -mx-2 transition-colors cursor-default
           {isSelected
        ? 'bg-[var(--color-accent)]/10 ring-1 ring-[var(--color-accent)]/30'
        : 'hover:bg-surface-2/30'}"
      onclick={(e) => {
        if (entry.type === 'agent_group') {
          requestExpandAnchor(e.currentTarget);
        }
        entry.type === 'agent_group'
          ? onToggleGroup()
          : onSelect(e);
      }}
      onkeydown={(e) => {
        // Nested buttons own their keyboard activation; do not also toggle the row.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (entry.type === 'agent_group') {
            requestExpandAnchor(e.currentTarget);
          }
          entry.type === 'agent_group'
            ? onToggleGroup()
            : onSelect(e as unknown as MouseEvent);
        }
      }}
      oncontextmenu={openContextMenu}
      role="row"
      aria-expanded={entry.type === 'agent_group' ? isExpanded : undefined}
      aria-controls={entry.type === 'agent_group' && isExpanded ? `${detailsId}-agent` : undefined}
      tabindex="0"
    >
      <span
        class="w-12 shrink-0 text-[11px] tabular-nums {entry.timeUnknown && !isToolActivity
          ? 'entry-time-unknown leading-tight pt-1'
          : 'whitespace-nowrap leading-6'}"
        style="color: var(--feed-chrome-fg, var(--color-text-muted))"
        aria-hidden={isToolActivity}
        title={isToolActivity ? undefined : gutterTitle}
      >
        <!-- An imported row whose source recorded no time: its timestamp only
             orders it, so it must not claim a clock time. -->
        {#if !isToolActivity}{#if entry.timeUnknown}Time unknown{:else}{new Date(entry.timestamp).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })}{/if}{#if importedUsageLabel}<span class="block text-[10px] leading-tight opacity-80 whitespace-nowrap">{importedUsageLabel}</span>{/if}{/if}
      </span>

      {#if entry.type === 'user_message'}
        <div class="shrink-0 flex items-center justify-center w-5 h-6">
          <Send size={14} class="text-accent" />
        </div>
      {:else if isToolActivity || entry.type === 'skill'}
        <div class="shrink-0 flex items-center justify-center w-5 h-7">
          <ToolActivityIcon {entry} />
        </div>
      {:else if entry.type === 'agent_group'}
        {@const ds = domainStyle(entry.metadata)}
        {@const DIcon = domainIcon(entry.metadata)}
        <div class="shrink-0 flex items-center gap-1 h-6">
          {#if isExpanded}
            <ChevronDown size={14} class={ds.color} />
          {:else}
            <ChevronRight size={14} class={ds.color} />
          {/if}
          <DIcon size={13} class={ds.color} />
        </div>
      {:else}
        <div class="shrink-0 flex items-center justify-center w-5 h-6">
          <AnimatedStatusIcon
            status={getStatusForType(entry.type, entry.metadata)}
            size={14}
            isManager={entry.agentId === 'kory-manager'}
            isStatic={!isStreaming}
          />
        </div>
      {/if}

      <div class="flex-1 min-w-0 {entry.type === 'content' ? 'markdown-content' : ''}">
        {#if entry.agentHidden}
          <span
            class="inline-flex items-center gap-1 mr-2 py-0.5 text-xs text-[var(--color-warning)]"
            title="This is stubbed out of the agent's context (recoverable via fetch_context)"
          >
            <Bot size={9} /> hidden from agent
          </span>
        {/if}
        <!-- Only identify distinct speakers; the user's icon and manager's
             transcript already establish their roles. Errors identify their source below. -->
        {#if (entry.type === 'content' || entry.type === 'thought') && entry.agentId !== 'kory-manager' && entry.agentName}
          <span
            class="text-xs font-medium text-[var(--color-text-secondary)]"
          >
            {entry.agentName}
          </span>
        {/if}
        {#if entry.type === 'compaction'}
          {@const compaction = entry.metadata as
            | {
                phase?: string;
                progress?: number;
                provider?: string;
                model?: string;
                automatic?: boolean;
                sourceMessages?: number;
                sourceTokens?: number;
                checkpointTokens?: number;
                error?: string;
              }
            | undefined}
          <div
            class="w-full px-1 py-1"
          >
            <button
              type="button"
              class="flex w-full items-center gap-2 text-left"
              onclick={(event) => {
                event.stopPropagation();
                requestExpandAnchor(event.currentTarget);
                compactionExpanded = !compactionExpanded;
              }}
              aria-expanded={compactionExpanded}
            >
              {#if compactionExpanded}<ChevronDown
                  size={14}
                  class="text-[var(--color-accent)]"
                />{:else}<ChevronRight size={14} class="text-[var(--color-accent)]" />{/if}
              <span class="flex-1 text-xs font-semibold text-[var(--color-text-primary)]"
                >{compaction?.phase === 'failed'
                  ? 'Compaction failed'
                  : compaction?.phase === 'complete'
                    ? 'Context compacted'
                    : 'Compacting context…'}</span
              >
              <span class="text-[11px] tabular-nums text-[var(--color-text-muted)]"
                >{Math.max(0, Math.min(100, compaction?.progress ?? 100))}%</span
              >
            </button>
            <div
              class="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-3)]"
              role="progressbar"
              aria-label="Compaction progress"
              aria-valuemin="0"
              aria-valuemax="100"
              aria-valuenow={Math.max(0, Math.min(100, compaction?.progress ?? 100))}
            >
              <div
                class="h-full rounded-full transition-all duration-500"
                style="width: {Math.max(
                  0,
                  Math.min(100, compaction?.progress ?? 100),
                )}%; background: var(--color-accent);"
              ></div>
            </div>
            {#if compactionExpanded}
              <div
                class="mt-3 space-y-2 text-[11px] leading-relaxed text-[var(--color-text-muted)]"
              >
                <div>{currentText}</div>
                {#if compaction?.model}<div>
                    Model: {compaction.provider
                      ? `${compaction.provider}:`
                      : ''}{formatModelDisplayName(compaction.model, {
                      provider: compaction.provider,
                    })}{compaction.automatic ? ' · automatic' : ''}
                  </div>{/if}
                {#if compaction?.sourceMessages}<div>
                    {compaction.sourceMessages} source messages{compaction.sourceTokens
                      ? ` · ${compaction.sourceTokens} source tokens`
                      : ''}{compaction.checkpointTokens
                      ? ` → ${compaction.checkpointTokens} checkpoint tokens`
                      : ''}
                  </div>{/if}
                {#if compaction?.error}<div class="text-[var(--color-error)]">{compaction.error}</div>{/if}
              </div>
            {/if}
          </div>
        {:else if entry.type === 'agent_group'}
          <div class="mt-1 flex flex-wrap items-center gap-3">
            <span class={getEntryColor(entry.type)}>{currentText}</span>
            {#if entry.metadata?.domain === 'critic'}
              <button
                type="button"
                class="agent-chat-button"
                onclick={(event) => {
                  event.stopPropagation();
                  const sessionId = typeof entry.metadata?.sessionId === 'string'
                    ? entry.metadata.sessionId : sessionStore.activeSessionId;
                  if (sessionId) openAgentThread(sessionId, entry.agentId);
                }}
              ><MessageSquare size={12} /> Open Critic chat</button>
            {/if}
          </div>
        {:else if entry.type === 'thinking'}
          <ThinkingBlock
            text={currentText}
            durationMs={entry.durationMs}
            thinkingStartedAt={entry.thinkingStartedAt}
            agentName={entry.agentName}
            defaultExpanded={agentSettingsStore.settings.reasoningExpandedByDefault ?? false}
            finalized={entry.thinkingFinalized ?? false}
            thinkingTokens={entry.metadata?.thinkingTokens as number | undefined}
            timeUnknown={entry.durationUnknown === true}
            stepMs={entry.metadata?.stepMs as number | undefined}
          />
        {:else if entry.type === 'tool_group'}
          <ToolActivity {entry} bind:open={toolDetailsOpen} showIcon={false} />
        {:else if entry.type === 'tool_result' && toolResultImages(entry.metadata)}
          {@const resultImages = toolResultImages(entry.metadata)!}
          <div class="mt-1 flex flex-wrap gap-2">
            {#each resultImages as img, imgIndex (imgIndex)}
              <button
                type="button"
                class="relative block overflow-hidden rounded-xl p-0 transition-transform hover:scale-[1.01] active:scale-[0.99]"
                style="border: none; background: transparent; max-width: min(100%, 42rem); width: auto; cursor: zoom-in; line-height: 0;"
                onclick={(e) => {
                  e.stopPropagation();
                  zoomedImage = img.data;
                  zoomedImageMimeType = img.mimeType;
                }}
              >
                <img
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt=""
                  class="block h-auto w-auto max-w-full rounded-xl"
                  style="max-height: min(70vh, 42rem); object-fit: contain;"
                />
              </button>
            {/each}
          </div>
        {:else if entry.type === 'tool_result' && generatedVideoId(entry.metadata)}
          <GeneratedVideo historyId={generatedVideoId(entry.metadata)!} />
        {:else if entry.type === 'tool_result' && viewImagePath(entry.metadata)}
          {@const imgPath = viewImagePath(entry.metadata)!}
          <div class="mt-1 flex flex-col gap-1">
            <div class="flex items-center gap-1.5 text-[11px]">
              <span class="opacity-40 font-medium text-text-secondary">Viewed image</span>
              <span class="text-text-muted opacity-50 truncate max-w-xs" title={imgPath}
                >{imgPath.split('/').pop()}</span
              >
            </div>
            <button
              type="button"
              class="self-start rounded-xl overflow-hidden border transition-transform hover:scale-[1.02]"
              style="border-color: var(--color-border); max-width: min(420px, 100%); cursor: zoom-in;"
              onclick={(e) => {
                e.stopPropagation();
                zoomedRawImage = imgPath;
              }}
            >
              <img
                src={rawImageUrl(imgPath)}
                alt={imgPath}
                loading="lazy"
                class="block w-full h-auto"
              />
            </button>
          </div>
        {:else if entry.type === 'tool_call' || entry.type === 'tool_result'}
          <ToolActivity {entry} bind:open={toolDetailsOpen} showIcon={false} />
        {:else if entry.type === 'user_message' || entry.type === 'content' || entry.type === 'thought'}
          {#if regenerating && entry.type === 'content'}
            <div
              class="mt-1 flex items-center gap-2 text-[var(--color-text-muted)]"
              role="status"
              aria-live="polite"
            >
              <RotateCcw size={12} class="animate-spin" />
              Regenerating response…
            </div>
          {:else}
          {#if rawTaskTranscript}
            <ToolActivity {entry} bind:open={toolDetailsOpen} transcript={currentText} />
          {:else}<div class="{getEntryColor(entry.type)} break-words mt-1 markdown-content" use:fitHtmlSandboxes>
              {#if isStreaming && entry.type === 'content'}
                {#if streamingSegments.length > 0}
                  {#each streamingSegments as seg (seg.id)}
                    <!-- Both segment kinds carry rendered HTML: 'text' is prose
                         (which may include TeX) and 'block' is a complete rich
                         block. Reading seg.text for prose dropped the rendered
                         markup, so inline/display math never appeared mid-stream. -->
                    {#if seg.kind === 'block'}
                      {@html seg.html}
                    {:else}
                      <span class="whitespace-pre-wrap stream-chunk">{@html seg.html ?? ''}</span>
                    {/if}
                  {/each}
                {:else if parsedHtml}
                  {@html parsedHtml}
                {:else}
                  <span class="whitespace-pre-wrap"
                    >{#each streamChunks as c (c.id)}<span class="stream-chunk">{c.text}</span
                      >{/each}</span
                  >
                {/if}
              {:else if isStreaming}
                {currentText}
              {:else}
                {@html parsedHtml}
              {/if}
            </div>{/if}

          {#if !isStreaming && checklistRenderIds.length > 0}
            <div class="mt-3 space-y-2">
              {#each checklistRenderIds as checklistId (checklistId)}
                {@const inline = checklistStore.get(checklistId)}
                {#if inline === undefined}
                  <p class="text-[11px] text-[var(--color-text-muted)]">Loading checklist…</p>
                {:else}
                  <!-- Live and interactive: a human can tick a box here and the
                       agent's next read sees it. Flat rules, no card chrome. -->
                  <ChecklistList checklist={inline} />
                {/if}
              {/each}
            </div>
          {/if}

          {#if !isStreaming && noteRenderIds.length > 0}
            <div class="mt-3 space-y-3">
              {#each noteRenderIds as noteId (noteId)}
                {@const note = renderedNotes[noteId]}
                <section
                  class="overflow-hidden border-y"
                  style="border-color: var(--color-border);"
                >
                  {#if note === undefined}
                    <div class="px-4 py-3 text-xs" style="color: var(--color-text-muted);">
                      Loading rendered note…
                    </div>
                  {:else if note === null}
                    <div class="px-4 py-3 text-xs text-[var(--color-error)]">Unable to render this note.</div>
                  {:else}
                    <div
                      class="flex items-center gap-2 border-b px-4 py-2"
                      style="border-color: var(--color-border);"
                    >
                      <FileText size={12} style="color: var(--color-accent);" />
                      <span class="text-xs font-semibold" style="color: var(--color-text-primary);"
                        >{note.title}</span
                      >
                      {#if note.sourcePath}<span
                          class="ml-auto truncate font-mono text-[11px]"
                          style="color: var(--color-text-muted);">{note.sourcePath}</span
                        >{/if}
                    </div>
                    {#if note.format === 'html'}
                      {@const noteDeclaredHeight = extractHtmlHeightHint(note.content)}
                      <div class="w-full" use:fitHtmlSandboxes>
                        <iframe
                          class="kory-html-frame kory-html-frame--flush w-full border-0 bg-transparent"
                          class:kory-html-frame--scrollable={noteDeclaredHeight === undefined}
                          data-height-estimated={noteDeclaredHeight === undefined ? '1' : undefined}
                          style={`height: ${noteDeclaredHeight ?? estimateHtmlSandboxHeight('html', note.content)}px;`}
                          title={`Rendered ${note.title}`}
                          sandbox=""
                          referrerpolicy="no-referrer"
                          srcdoc={renderedHtmlNote(note.content)}
                        ></iframe>
                      </div>
                    {:else}
                      <div
                        class="markdown-content max-h-[520px] overflow-auto px-5 py-4"
                        style="color: var(--color-text-primary);"
                        use:fitHtmlSandboxes
                      >
                        {@html renderedMarkdown(note.content)}
                      </div>
                    {/if}
                  {/if}
                </section>
              {/each}
            </div>
          {/if}

          {#if currentAttachments && Array.isArray(currentAttachments) && currentAttachments.length > 0}
            <div
              class="mt-3 flex flex-wrap gap-2 {entry.type === 'content' && isImageResponse
                ? 'items-start'
                : ''}"
            >
              {#each currentAttachments as attachment}
                {#if attachment.type === 'image' || chatMediaKind(chatMediaMimeType(attachment.name, attachment.mimeType)) === 'image'}
                  {#if entry.type === 'content'}
                    <button
                      type="button"
                      class="relative block overflow-hidden rounded-xl p-0 transition-transform hover:scale-[1.01] active:scale-[0.99]"
                      style="border: none; background: transparent; max-width: min(100%, 42rem); width: auto; cursor: zoom-in; line-height: 0;"
                      onclick={(e) => {
                        e.stopPropagation();
                        zoomedImage = attachment.data;
                        zoomedImageMimeType = attachment.mimeType ?? 'image/png';
                      }}
                    >
                      <img
                        src={`data:${chatMediaMimeType(attachment.name, attachment.mimeType) ?? 'image/png'};base64,${attachment.data}`}
                        alt={attachment.name}
                        class="block h-auto w-auto max-w-full rounded-xl"
                        style="max-height: min(70vh, 42rem); object-fit: contain;"
                      />
                    </button>
                  {:else}
                    <button
                      type="button"
                      class="relative overflow-hidden rounded-lg border transition-transform hover:scale-[1.01] active:scale-[0.99]"
                      style="border-color: var(--color-border); width: 80px; height: 80px; cursor: zoom-in;"
                      onclick={(e) => {
                        e.stopPropagation();
                        zoomedImage = attachment.data;
                        zoomedImageMimeType = attachment.mimeType ?? 'image/png';
                      }}
                    >
                      <img
                        src={`data:${chatMediaMimeType(attachment.name, attachment.mimeType) ?? 'image/png'};base64,${attachment.data}`}
                        alt={attachment.name}
                        class="h-full w-full object-cover"
                      />
                    </button>
                  {/if}
                {:else}
                  <MediaAttachment data={attachment.data} name={attachment.name} mimeType={attachment.mimeType} />
                {/if}
              {/each}
            </div>
          {/if}

          {#if (entry.type === 'content' || entry.type === 'user_message') && !isStreaming && !regenerating && currentText}
            <div class="response-actions mt-2 flex flex-wrap items-center gap-1" in:fade>
              <button
                type="button"
                class="response-action"
                class:copied
                onclick={(e) => {
                  e.stopPropagation();
                  if (isImageResponse) void copyImageToClipboard();
                  else void copyToClipboard();
                }}
                title={isImageResponse
                  ? 'Copy this image to the clipboard'
                  : entry.type === 'content'
                    ? 'Copy this response to the clipboard'
                    : 'Copy this message to the clipboard'}
              >
                {#if copied}
                  <Check size={10} />
                  Copied
                {:else if isImageResponse}
                  <Copy size={10} />
                  Copy image
                {:else}
                  <Copy size={10} />
                  {entry.type === 'content' ? 'Copy response' : 'Copy'}
                {/if}
              </button>

              {#if entry.type === 'content' && !isImageResponse}
                <button
                  type="button"
                  class="response-action"
                  onclick={(e) => {
                    e.stopPropagation();
                    saveAsNote();
                  }}
                  title="Save this chat finding as a sourced note"
                >
                  <BookmarkPlus size={10} />
                  Save as note
                </button>
              {/if}

              {#if !isImageResponse}
                <button
                  type="button"
                  class="response-action"
                  onclick={(event) => {
                    event.stopPropagation();
                    void toggleVoicePlayback();
                  }}
                  aria-pressed={voicePlaying}
                  title={voicePlaying
                    ? `Stop reading this ${entry.type === 'content' ? 'response' : 'message'} aloud`
                    : `Read this ${entry.type === 'content' ? 'response' : 'message'} aloud`}
                >
                  {#if voicePlaying}<Square size={10} /> Stop{:else}<Volume2 size={10} /> Listen{/if}
                </button>
              {/if}

              {#if currentMessageId}
                <button
                  type="button"
                  class="response-action disabled:opacity-40"
                  onclick={(e) => {
                    e.stopPropagation();
                    void forkChat();
                  }}
                  disabled={forking || regenerating || activatingVariant || deleting}
                  title="Start a new chat that continues from this point, leaving this chat unchanged"
                  aria-label="Fork from here"
                  data-testid="fork-chat"
                >
                  {#if forking}
                    <LoaderCircle size={10} class="animate-spin" />
                  {:else}
                    <GitFork size={10} />
                  {/if}
                  Fork from here
                </button>
              {/if}

              {#if entry.type === 'content' && currentMessageId}
                <button
                  type="button"
                  class="response-action disabled:opacity-40"
                  onclick={(e) => {
                    e.stopPropagation();
                    void regenerateResponse();
                  }}
                  disabled={regenerating || activatingVariant || deleting}
                  title="Regenerate the response currently shown"
                >
                  <RotateCcw size={10} class={regenerating ? 'animate-spin' : ''} />
                  {regenerating ? 'Regenerating' : 'Regenerate'}
                </button>
              {/if}

              {#if entry.type === 'content' && responseVariants.length > 1}
                <div
                  class="flex items-center text-[var(--color-text-muted)]"
                >
                  <button
                     type="button"
                     class="p-1 hover:text-[var(--color-text-primary)] disabled:opacity-30"
                     disabled={selectedVariant <= 0 || activatingVariant || regenerating}
                     onclick={(e) => {
                       e.stopPropagation();
                       void activateVariant(Math.max(0, selectedVariant - 1));
                     }}
                    aria-label="Previous response"
                  >
                    <ChevronLeft size={12} />
                  </button>
                  <span class="min-w-8 text-center tabular-nums text-xs"
                    >{selectedVariant + 1}/{responseVariants.length}</span
                  >
                  <button
                     type="button"
                     class="p-1 hover:text-[var(--color-text-primary)] disabled:opacity-30"
                     disabled={
                       selectedVariant >= responseVariants.length - 1 ||
                       activatingVariant ||
                       regenerating
                     }
                     onclick={(e) => {
                       e.stopPropagation();
                       void activateVariant(
                         Math.min(responseVariants.length - 1, selectedVariant + 1),
                       );
                     }}
                    aria-label="Next response"
                  >
                    <ChevronRight size={12} />
                  </button>
                </div>
               {/if}

              {#if entry.type === 'content' && entry.ghostHash}
                <button
                  type="button"
                  class="response-action disabled:opacity-40"
                  onclick={(e) => {
                    e.stopPropagation();
                    void wsStore.rewind(entry.ghostHash!);
                  }}
                  disabled={!!wsStore.rewindPreviewLoadingHash ||
                    runStateStore.isBusy(sessionStore.activeSessionId)}
                  title="Preview restoring this session to this point"
                >
                  {#if wsStore.rewindPreviewLoadingHash === entry.ghostHash}
                    <LoaderCircle size={10} class="animate-spin" />
                    Loading preview
                  {:else}
                    <Undo size={10} />
                    Rewind to here
                  {/if}
                </button>
              {/if}
            </div>
          {/if}
          {/if}
        {:else if entry.type === 'skill'}
          {@const skillReason = typeof entry.metadata?.reason === 'string' ? entry.metadata.reason : ''}
          {@const skillContent = typeof entry.metadata?.content === 'string' ? entry.metadata.content : ''}
          {@const representationLabel = skillRepresentationLabel(entry.metadata?.representation)}
          <div class="mt-0.5 text-[13px] leading-6">
            <button
              type="button"
              class="flex flex-wrap items-baseline gap-x-1.5 text-left rounded transition-colors hover:bg-surface-2/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)]"
              aria-expanded={skillExpanded}
              aria-controls={`${detailsId}-skill`}
              title={entry.metadata?.representation
                ? skillRepresentationTitle(entry.metadata.representation)
                : skillReason || entry.text}
              onclick={(event) => {
                event.stopPropagation();
                skillExpanded = !skillExpanded;
              }}
            >
              <span style="color: var(--feed-chrome-fg, var(--color-text-muted))">Used skill</span>
              <span class="font-medium" style="color: var(--color-text-primary)">“{entry.text}”</span>
              {#if representationLabel}
                <span
                  class="inline-flex items-center gap-0.5 text-[11px]"
                  style="color: var(--feed-chrome-fg, var(--color-text-muted))"
                >
                  {representationLabel}
                  {#if skillExpanded}
                    <ChevronDown size={11} />
                  {:else}
                    <ChevronRight size={11} />
                  {/if}
                </span>
              {:else}
                {#if skillExpanded}
                  <ChevronDown size={11} style="color: var(--feed-chrome-fg, var(--color-text-muted))" />
                {:else}
                  <ChevronRight size={11} style="color: var(--feed-chrome-fg, var(--color-text-muted))" />
                {/if}
              {/if}
            </button>

            {#if skillExpanded}
              <div
                id={`${detailsId}-skill`}
                class="mt-1.5 rounded-lg border px-3 py-2"
                style="border-color: var(--color-border); background: var(--color-surface-1);"
              >
                {#if skillReason}
                  <p class="mb-1.5 text-[11px]" style="color: var(--color-text-muted)">
                    Why it was used: {skillReason}
                  </p>
                {/if}
                {#if skillContent}
                  <pre
                    class="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed"
                    style="color: var(--color-text-secondary); margin: 0;"
                  >{skillContent}</pre>
                {:else}
                  <p class="text-[11px]" style="color: var(--color-text-muted)">
                    The contents of this skill were not recorded for this turn.
                  </p>
                {/if}
              </div>
            {/if}
          </div>
        {:else if entry.type === 'error'}
          <section
            class="mt-1 overflow-hidden rounded-r-md border-l-2"
            style="border-color: var(--color-error); background: color-mix(in srgb, var(--color-error) 6%, transparent);"
          >
            <div
              class="flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-[var(--color-error)]"
            >
              <AlertTriangle size={12} />
              <span>{entry.agentName ? `${entry.agentName} failed` : 'System error'}</span>
              <span class="ml-auto font-mono font-normal normal-case opacity-60"
                >{entry.metadata?.source ?? 'runtime'}</span
              >
            </div>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <pre class="error-box-body" tabindex="0" aria-label="Error details">{currentText || 'No error details were provided.'}</pre>
            {#if forkAnchorMessageId && !currentMessageId}
              <div class="response-actions flex flex-wrap items-center gap-1 px-3 pb-1.5">
                <button
                  type="button"
                  class="response-action disabled:opacity-40"
                  onclick={(e) => {
                    e.stopPropagation();
                    void forkChat();
                  }}
                  disabled={forking}
                  title="Start a new chat from the last finished message before this failure"
                  aria-label="Fork from here"
                  data-testid="fork-chat-failed-turn"
                >
                  {#if forking}<LoaderCircle size={10} class="animate-spin" />{:else}<GitFork size={10} />{/if}
                  Fork from here
                </button>
              </div>
            {/if}
          </section>
        {:else if entry.type === 'system' && fallbackHopDetail(entry.metadata)}
          {@const hopDetail = fallbackHopDetail(entry.metadata)}
          {#if hopDetail}
            <div class="mt-0.5"><FallbackHopNotice detail={hopDetail} text={currentText} /></div>
          {/if}
        {:else}
          <div class="{getEntryColor(entry.type)} break-words mt-1">
            {currentText}
          </div>
        {/if}
      </div>

      <div
        class="shrink-0 flex items-center gap-0.5 opacity-0 group-hover:opacity-60 group-focus-within:opacity-100 hover:!opacity-100 transition-opacity {isToolActivity ? 'absolute right-2 top-1.5 bg-[var(--color-surface-1)] rounded' : ''}"
      >
        {#if archiveIds.length > 0}
          <button
            class="p-1.5 rounded flex items-center justify-center hover:bg-[var(--color-surface-3)] {entry.agentHidden
              ? 'text-[var(--color-warning)]'
              : ''}"
            style={entry.agentHidden ? '' : 'color: var(--color-text-muted);'}
            onclick={(e) => setAgentHidden(e, !entry.agentHidden)}
            title={entry.agentHidden
              ? 'Hidden from agent. Click to restore to its context'
              : 'Hide from agent (frees its context; you still see it)'}
          >
            <Bot size={14} />
          </button>
        {/if}
        <button
          class="p-1.5 rounded flex items-center justify-center hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-muted);"
          onclick={toggleUserHidden}
          title="Hide from my view (agent keeps it)"
        >
          <EyeOff size={14} />
        </button>
        <button
          class="p-1.5 rounded flex items-center justify-center hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-muted);"
          disabled={deleting}
          onclick={(event) => void deleteFromBothViews(event)}
          title="Delete from your view and the agent's context"
        >
          {#if deleting}<LoaderCircle size={14} class="animate-spin" />{:else}<Trash2
              size={14}
            />{/if}
        </button>
      </div>
    </div>
  {/if}

  {#if entry.type === 'agent_group' && isExpanded}
    <!-- Sub-agent activity: collapsed by default and always clamped. The
         manager feed is a summary surface — a worker that dumps a 200-line
         tool log must not scroll the whole conversation away. The unclamped
         text stays one click away in that worker's own transcript. -->
    {@const bds = domainStyle(entry.metadata)}
    <!-- Scrollable activity must be reachable with the keyboard. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      id={`${detailsId}-agent`}
      role="region"
      aria-label={`${entry.agentName} activity`}
      tabindex="0"
      class="ml-14 border-l pl-3 py-1 space-y-1 my-1 {bds.color} max-h-56 overflow-y-auto agent-group-scroll"
      style="border-color: currentColor;"
      transition:fly={{ y: -10, duration: 200 }}
    >
      {#each entry.entries || [] as subEntry (subEntry.id)}
        <div
          class="flex items-start gap-2 text-[12px] opacity-85 hover:opacity-100 transition-opacity"
        >
          <span
            class="w-10 shrink-0"
            style="color: var(--feed-chrome-fg, var(--color-text-muted))"
          >
            {#if subEntry.timeUnknown}Time unknown{:else}{new Date(subEntry.timestamp).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}{/if}
          </span>
          <div class="flex-1 min-w-0">
            <span
              class="{getEntryColor(subEntry.type)} block truncate"
              >{summarizeSubAgentText(subEntry.text)}</span
            >
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

{#if contextMenu}
  <button
    type="button"
    class="fixed inset-0 z-[150] cursor-default"
    use:portalToBody
    aria-label="Close message actions"
    onclick={() => (contextMenu = null)}
    oncontextmenu={(event) => {
      event.preventDefault();
      contextMenu = null;
    }}
  ></button>
  <div
    class="fixed z-[151] w-52 overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-1.5 shadow-2xl shadow-black/50"
    use:portalToBody
    style={`left:${contextMenu.x}px;top:${contextMenu.y}px;`}
    role="menu"
    aria-label="Message actions"
    tabindex="-1"
  >
    <button
      type="button"
      role="menuitem"
      class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]"
      onclick={() => void copyEntryText()}><Copy size={13} /> Copy</button
    >
    {#if forkMessageId}
      <button
        type="button"
        role="menuitem"
        class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]"
        onclick={() => {
          contextMenu = null;
          void forkChat();
        }}><GitFork size={13} /> Fork from here</button
      >
    {/if}
    {#if isToolActivity || rawTaskTranscript}
      <button
        type="button"
        role="menuitem"
        class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]"
        onclick={() => {
          toolDetailsOpen = !toolDetailsOpen;
          contextMenu = null;
        }}><Terminal size={13} /> {toolDetailsOpen ? 'Hide details' : 'View details'}</button
      >
    {/if}
    <button
      type="button"
      role="menuitem"
      class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]"
      onclick={() => {
        void hideEntryFromUser();
        contextMenu = null;
      }}><EyeOff size={13} /> Hide from me</button
    >
    <button
      type="button"
      role="menuitem"
      class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-[var(--color-error)] hover:bg-[var(--color-error-bg)]"
      disabled={deleting}
      onclick={(event) => {
        contextMenu = null;
        void deleteFromBothViews(event);
      }}
      >{#if deleting}<LoaderCircle size={13} class="animate-spin" />{:else}<Trash2 size={13} />{/if}
      Delete</button
    >
  </div>
{/if}

{#if zoomedImage || zoomedRawImage}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm cursor-zoom-out"
    data-scrollbar-overlay
    use:portalToBody
    transition:fade={{ duration: 150 }}
    onclick={(e) => {
      e.stopPropagation();
      zoomedImage = null;
      zoomedRawImage = null;
    }}
  >
    <button
      class="absolute top-4 right-4 p-2 text-white/70 hover:text-white bg-black/50 hover:bg-black/80 rounded-full transition-colors"
      onclick={(e) => {
        e.stopPropagation();
        zoomedImage = null;
        zoomedRawImage = null;
      }}
    >
      <X size={24} />
    </button>
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="max-w-full max-h-full" onclick={(e) => e.stopPropagation()}>
      <img
        src={zoomedRawImage
          ? rawImageUrl(zoomedRawImage)
          : `data:${zoomedImageMimeType};base64,${zoomedImage}`}
        alt="Zoomed attachment"
        class="max-w-full max-h-full object-contain rounded shadow-2xl"
      />
    </div>
  </div>
{/if}

<style>
  /* The user's own turns keep the accent identity, mixed toward the primary
     text so a pale accent stays legible on light themes. */
  :global(.feed-user-text) {
    color: color-mix(in srgb, var(--color-accent) 62%, var(--color-text-primary));
  }

  .agent-chat-button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-size: 11px;
  }
  .agent-chat-button:hover {
    background: var(--color-surface-3);
    color: var(--color-accent);
  }
  .agent-chat-button:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }

  /* Expanded sub-agent group: bounded, softly scrollable. Keeps a long worker
     activity log from turning the manager feed into a wall of text. */
  .agent-group-scroll {
    scrollbar-width: thin;
  }
  .agent-group-scroll::-webkit-scrollbar {
    width: 4px;
  }
  .agent-group-scroll::-webkit-scrollbar-thumb {
    background: var(--color-surface-4);
    border-radius: var(--radius-full);
  }

  /* Errors remain bounded and identifiable without a second nested surface. */
  .error-box-body {
    margin: 0;
    background: transparent;
    border: 0;
    border-radius: 0;
    padding: 10px 12px;
    max-height: 20rem;
    overflow: auto;
    font-size: 12px;
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
    color: color-mix(in srgb, var(--color-error) 30%, var(--color-text-primary));
  }

  .response-action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
    padding: 4px 8px;
    border-radius: var(--radius-sm);
    font-size: var(--text-sm);
    font-weight: 400;
    color: var(--feed-chrome-fg, var(--color-text-muted));
  }
  .response-action.copied {
    color: var(--color-success);
  }
  .response-action:hover {
    color: var(--feed-chrome-fg-hover, var(--color-text-primary));
    background: var(--feed-chrome-hover-bg, var(--color-surface-2));
  }
  .response-action-icon {
    justify-content: center;
    min-width: 28px;
    padding: 4px;
  }
  .response-action-icon:hover:not(:disabled) {
    color: var(--color-accent);
  }
  .response-action-icon :global(svg) {
    transition: transform 150ms ease;
  }
  .response-action-icon:hover:not(:disabled) :global(svg) {
    transform: scale(1.12);
  }
  .response-actions button:focus-visible,
  .error-box-body:focus-visible,
  .agent-group-scroll:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: -2px;
  }
  /* Rendered Markdown (tables, charts, swatches, sandboxed HTML, links)
     is styled by $lib/utils/chat-markdown.css, imported by the root layout. */

  /* Streaming text: each arriving chunk starts translucent and settles to
     full opacity — the newest words read as "landing" smoothly. */
  .stream-chunk {
    animation: chunk-settle 0.6s ease-out forwards;
  }

  @keyframes chunk-settle {
    from {
      opacity: 0.25;
    }
    to {
      opacity: 1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .stream-chunk {
      animation: none;
      opacity: 1;
    }
  }

</style>
