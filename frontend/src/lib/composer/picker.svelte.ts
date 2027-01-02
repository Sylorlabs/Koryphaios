// The composer's trigger picker: `@` mentions and `/` commands+skills.
//
// The textarea stays owned by CommandInput — this module watches `value` and
// the caret for a trigger token, filters the mention/command/skill candidate
// lists, and applies a pick by editing the draft through the injected setters.

import { tick, untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import {
  skillInvocationStore,
  type SkillPreviewAssessment,
} from '$lib/stores/skill-invocations.svelte';
import {
  captureWindowScreenshot,
  discoverComputerMentions,
  type ComputerMention,
  type NativeWindowMention,
} from './computer-mentions';

export type ComposerPickerItem =
  | ComputerMention
  | { type: 'command'; key: string; label: string; value: string; description: string }
  | { type: 'file'; key: string; label: string; value: string; description: string }
  | {
      type: 'skill';
      key: string;
      label: string;
      value: string;
      description: string;
      invocationMode: 'model-invoked' | 'user-invoked';
      source: 'personal' | 'project';
      bundled: boolean;
      collision: boolean;
      version?: string;
      preview?: SkillPreviewAssessment;
    };

export type ComposerTriggerContext = {
  trigger: '@' | '/';
  query: string;
  start: number;
  end: number;
};

export type WindowPreview = {
  src?: string;
  loading: boolean;
  error?: string;
};

export type ComposerPickerDeps = {
  value: () => string;
  setValue: (next: string) => void;
  /** Textarea caret (selectionStart, or end of draft when no ref). */
  caretPosition: () => number;
  fileMentions: () => string[];
  /** null disables discovery. The empty string is a new local chat. */
  computerSession: () => string | null;
  attachWindow: (item: NativeWindowMention, image: Blob) => boolean;
  slashCommands: () => Array<{ command: string; label: string; description: string }>;
  refreshFileMentions?: (query?: string) => Promise<string[] | void>;
  executeCommand?: (command: string) => Promise<boolean> | boolean;
  focusComposer: () => Promise<void>;
  setSelectionRange: (start: number, end: number) => void;
  resizeToMin: () => void;
  /** Working-directory key the skill store loads invocations for. */
  skillContextKey: () => string;
};

export function createComposerPicker(deps: ComposerPickerDeps) {
  let liveFileMentions = $state<string[]>([]);
  let selectedKey = $state('');
  let editedSession = $state<string | null>(null);
  let editedValue = $state('');
  let dismissed = $state(false);
  let computers = $state.raw<ComputerMention[]>([]);
  let discovery = $state<'idle' | 'loading' | 'failed'>('idle');
  const windowPreviews = new SvelteMap<string, WindowPreview & { image?: Blob }>();
  const pendingPreviews = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >();

  function getTriggerContext(): ComposerTriggerContext | null {
    const value = deps.value();
    const caret = deps.caretPosition();
    const beforeCaret = value.slice(0, caret);

    const atMatch = beforeCaret.match(/(?:^|\s)@( ?)([^\s]*)$/);
    if (atMatch && atMatch.index != null) {
      return {
        trigger: '@' as const,
        query: atMatch[2],
        start: caret - atMatch[1].length - atMatch[2].length - 1,
        end: caret,
      };
    }

    const slashMatch = beforeCaret.match(/(?:^|\s)\/([^\s]*)$/);
    if (slashMatch && slashMatch.index != null) {
      return {
        trigger: '/' as const,
        query: slashMatch[1] ?? '',
        start: slashMatch.index + (slashMatch[0].startsWith(' ') ? 1 : 0),
        end: caret,
      };
    }

    return null;
  }

  const trigger = $derived(dismissed ? null : getTriggerContext());
  // An input event starts discovery. Restoring a saved draft must never scan
  // windows. Filter one snapshot locally throughout this mention.
  const computerSession = $derived(
    trigger?.trigger === '@' &&
      editedValue === deps.value() &&
      editedSession === deps.computerSession()
      ? editedSession
      : null,
  );
  $effect(() => {
    const session = computerSession;
    if (session === null) return;
    const controller = new AbortController();
    discovery = 'loading';
    void discoverComputerMentions(session, controller.signal).then(
      (items) => {
        if (controller.signal.aborted) return;
        computers = items;
        discovery = 'idle';
      },
      () => {
        if (!controller.signal.aborted) discovery = 'failed';
      },
    );
    return () => {
      controller.abort();
      computers = [];
      discovery = 'idle';
      for (const key of windowPreviews.keys()) dropWindowPreview(key);
    };
  });
  const mentionPaths = $derived(
    liveFileMentions.length > 0 ? liveFileMentions : deps.fileMentions(),
  );

  const items = $derived.by<ComposerPickerItem[]>(() => {
    const ctx = trigger;
    if (!ctx) return [];
    const query = ctx.query.trim().toLowerCase();

    if (ctx.trigger === '/') {
      const skillQuery = query === 'skill' ? '' : query;
      const commands = deps
        .slashCommands()
        .filter(
          (item) =>
            !query ||
            item.command.toLowerCase().includes(query) ||
            item.label.toLowerCase().includes(query),
        );
      const skills = skillInvocationStore.skills.filter(
        (skill) =>
          !skillQuery ||
          skill.name.toLowerCase().includes(skillQuery) ||
          skill.description.toLowerCase().includes(skillQuery) ||
          skill.activation.some((term) => term.toLowerCase().includes(skillQuery)),
      );

      const commandMatches = commands.slice(0, 4).map((item) => ({
        type: 'command' as const,
        key: `command:${item.command}`,
        label: item.label,
        value: item.command,
        description: item.description,
      }));
      const skillMatches = (query === 'skill' ? skills : skills.slice(0, 6)).map((skill) => ({
        type: 'skill' as const,
        key: `skill:${skill.name}`,
        label: skill.name,
        value: skill.name,
        description: skill.description,
        invocationMode: skill.invocationMode,
        source: skill.source,
        bundled: skill.bundled,
        collision: skill.collision,
        version: skill.version,
        preview: skill.preview,
      }));
      const items: ComposerPickerItem[] = [...commandMatches, ...skillMatches];
      for (const item of commands.slice(4)) {
        if (items.length >= 10) break;
        items.push({
          type: 'command' as const,
          key: `command:${item.command}`,
          label: item.label,
          value: item.command,
          description: item.description,
        });
      }
      for (const skill of query === 'skill' ? [] : skills.slice(6)) {
        if (items.length >= 10) break;
        items.push({
          type: 'skill' as const,
          key: `skill:${skill.name}`,
          label: skill.name,
          value: skill.name,
          description: skill.description,
          invocationMode: skill.invocationMode,
          source: skill.source,
          bundled: skill.bundled,
          collision: skill.collision,
          version: skill.version,
          preview: skill.preview,
        });
      }
      return items;
    }

    const targets = computers.filter((item) =>
      [
        item.type,
        'Computer use',
        item.type === 'window' ? 'Screenshot' : '',
        item.label,
        item.description,
      ].some((text) => text.toLowerCase().includes(query)),
    );
    const files = mentionPaths
      .filter((path) => !query || path.toLowerCase().includes(query))
      .slice(0, 20)
      .map((path) => ({
        type: 'file' as const,
        key: 'file:' + path,
        label: path.split('/').pop() || path,
        value: path,
        description: path,
      }));
    if (query) return [...targets, ...files];
    return [...files.slice(0, 2), ...targets.slice(0, 3), ...files.slice(2), ...targets.slice(3)];
  });

  function dropWindowPreview(key: string) {
    pendingPreviews.get(key)?.controller.abort();
    pendingPreviews.delete(key);
    const src = windowPreviews.get(key)?.src;
    if (src) URL.revokeObjectURL(src);
    windowPreviews.delete(key);
  }

  function requestWindowPreview(item: NativeWindowMention): Promise<void> {
    const sessionId = computerSession;
    if (
      sessionId === null ||
      windowPreviews.get(item.key)?.src ||
      !items.some((candidate) => candidate.key === item.key)
    )
      return Promise.resolve();
    const pending = pendingPreviews.get(item.key);
    if (pending) return pending.promise;
    // Limit retained originals even when inspecting many results from one mention.
    if (windowPreviews.size >= 6 && !windowPreviews.has(item.key)) {
      const oldest = windowPreviews.keys().next().value;
      if (oldest) dropWindowPreview(oldest);
    }
    const controller = new AbortController();
    windowPreviews.set(item.key, { loading: true });
    const promise = captureWindowScreenshot(item, sessionId, controller.signal)
      .then((image) => {
        if (controller.signal.aborted) return;
        if (!image.size) throw new Error('The window preview was empty');
        windowPreviews.set(item.key, { loading: false, image, src: URL.createObjectURL(image) });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          windowPreviews.set(item.key, {
            loading: false,
            error: error instanceof Error ? error.message : 'Window preview unavailable',
          });
        }
      })
      .finally(() => {
        if (pendingPreviews.get(item.key)?.controller === controller)
          pendingPreviews.delete(item.key);
      });
    pendingPreviews.set(item.key, { controller, promise });
    return promise;
  }

  $effect(() => {
    const query = trigger?.query;
    if (computerSession === null || query === undefined) return;
    const windows = items.filter((item): item is NativeWindowMention => item.type === 'window');
    const matches = new Set(windows.map((item) => item.key));
    untrack(() => {
      for (const key of pendingPreviews.keys()) {
        if (!matches.has(key)) dropWindowPreview(key);
      }
    });
    if (windows.length === 0) return;
    let cancelled = false;
    // Debounce typing and capture a few results sequentially through the
    // window-only capture path. Each image lives only as long as the picker.
    const timer = setTimeout(() => {
      void (async () => {
        for (const item of windows.slice(0, query ? 4 : 2)) {
          if (cancelled) return;
          const pending = pendingPreviews.get(item.key);
          if (pending) await pending.promise;
          else if (!windowPreviews.has(item.key)) await requestWindowPreview(item);
        }
      })();
    }, 160);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  const selectedIndex = $derived(
    selectedKey
      ? Math.max(
          0,
          items.findIndex((item) => item.key === selectedKey),
        )
      : 0,
  );

  const open = $derived(
    !!trigger &&
      (trigger.trigger === '@' ||
        items.length > 0 ||
        (trigger.trigger === '/' && skillInvocationStore.loading)),
  );

  const slashPickerActive = $derived(trigger?.trigger === '/');

  $effect(() => {
    if (!slashPickerActive) return;
    void skillInvocationStore.load(deps.skillContextKey());
  });

  $effect(() => {
    if (deps.fileMentions().length > 0) liveFileMentions = deps.fileMentions();
  });

  $effect(() => {
    const ctx = trigger;
    if (!ctx || ctx.trigger !== '@' || !deps.refreshFileMentions) return;
    let active = true;
    void deps.refreshFileMentions(ctx.query).then((paths) => {
      if (active && Array.isArray(paths)) liveFileMentions = paths;
    });
    return () => {
      active = false;
    };
  });

  $effect(() => {
    if (!trigger) {
      editedSession = null;
      editedValue = '';
    }
    selectedKey = '';
  });

  function replaceRange(start: number, end: number, nextText: string) {
    deps.setValue(deps.value().slice(0, start) + nextText + deps.value().slice(end));
  }

  async function apply(item: ComposerPickerItem): Promise<void> {
    const ctx = trigger;
    if (!ctx) return;

    if (item.type === 'command') {
      deps.setValue('');
      await deps.executeCommand?.(`/${item.value}`);
      deps.resizeToMin();
      return;
    }

    if (item.type === 'skill') {
      if (item.preview && !item.preview.automaticAllowed) return;
      const value = deps.value();
      const pin = `/skill ${item.value} `;
      const beforeTrigger = value.slice(0, ctx.start);
      let afterTrigger = value.slice(ctx.end);
      if (beforeTrigger.endsWith(' ') && afterTrigger.startsWith(' ')) {
        afterTrigger = afterTrigger.slice(1);
      }
      deps.setValue(pin + (beforeTrigger + afterTrigger).trim());
      await tick();
      await deps.focusComposer();
      deps.setSelectionRange(pin.length, pin.length);
      return;
    }

    const mention = `@${item.value} `;
    replaceRange(ctx.start, ctx.end, mention);
    await tick();
    await deps.focusComposer();
    const end = ctx.start + mention.length;
    deps.setSelectionRange(end, end);
  }

  async function attachWindowPreview(item: NativeWindowMention): Promise<boolean> {
    const ctx = trigger;
    const preview = windowPreviews.get(item.key);
    if (
      computerSession === null ||
      ctx?.trigger !== '@' ||
      !items.some((candidate) => candidate.key === item.key) ||
      !preview?.image ||
      !deps.attachWindow(item, preview.image)
    )
      return false;
    const value = deps.value();
    const duplicateSpace =
      (ctx.start === 0 || value[ctx.start - 1] === ' ') && value[ctx.end] === ' ';
    replaceRange(ctx.start, ctx.end + (duplicateSpace ? 1 : 0), '');
    dismissed = true;
    await tick();
    await deps.focusComposer();
    deps.setSelectionRange(ctx.start, ctx.start);
    return true;
  }

  return {
    get items() {
      return items;
    },
    get open() {
      return open;
    },
    get trigger() {
      return trigger;
    },
    get selectedIndex() {
      return selectedIndex;
    },
    set selectedIndex(next: number) {
      selectedKey = items[next]?.key ?? '';
    },
    onInput(value: string) {
      editedValue = value;
      dismissed = false;
      editedSession = deps.computerSession();
    },
    dismiss() {
      dismissed = true;
    },
    get discoveringTargets() {
      return computerSession !== null;
    },
    get discovery() {
      return discovery;
    },
    get skillsLoading() {
      return skillInvocationStore.loading;
    },
    get skillsError() {
      return skillInvocationStore.error;
    },
    windowPreview: (item: NativeWindowMention): WindowPreview | undefined =>
      computerSession === null ? undefined : windowPreviews.get(item.key),
    requestWindowPreview,
    attachWindowPreview,
    apply,
  };
}

export type ComposerPicker = ReturnType<typeof createComposerPicker>;
