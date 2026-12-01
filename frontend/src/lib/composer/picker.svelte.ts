// The composer's trigger picker: `@` file mentions and `/` commands+skills.
//
// The textarea stays owned by CommandInput — this module watches `value` and
// the caret for a trigger token, filters the mention/command/skill candidate
// lists, and applies a pick by editing the draft through the injected setters.

import { tick } from 'svelte';
import { skillInvocationStore } from '$lib/stores/skill-invocations.svelte';

export type ComposerPickerItem =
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
    };

export type ComposerTriggerContext = {
  trigger: '@' | '/';
  query: string;
  start: number;
  end: number;
};

export type ComposerPickerDeps = {
  value: () => string;
  setValue: (next: string) => void;
  /** Textarea caret (selectionStart, or end of draft when no ref). */
  caretPosition: () => number;
  fileMentions: () => string[];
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
  let selectedIndex = $state(0);

  function getTriggerContext(): ComposerTriggerContext | null {
    const value = deps.value();
    const caret = deps.caretPosition();
    const beforeCaret = value.slice(0, caret);

    const atMatch = beforeCaret.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch && atMatch.index != null) {
      return {
        trigger: '@' as const,
        query: atMatch[1] ?? '',
        start: atMatch.index + (atMatch[0].startsWith(' ') ? 1 : 0),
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

  const trigger = $derived(getTriggerContext());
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
      const skillMatches = skills.slice(0, 6).map((skill) => ({
        type: 'skill' as const,
        key: `skill:${skill.name}`,
        label: skill.name,
        value: skill.name,
        description: skill.description,
        invocationMode: skill.invocationMode,
        source: skill.source,
        bundled: skill.bundled,
        collision: skill.collision,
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
      for (const skill of skills.slice(6)) {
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
        });
      }
      return items;
    }

    return mentionPaths
      .filter((path) => !query || path.toLowerCase().includes(query))
      .slice(0, 20)
      .map((path) => ({
        type: 'file' as const,
        key: path,
        label: path.split('/').pop() || path,
        value: path,
        description: path,
      }));
  });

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
    void deps.refreshFileMentions(ctx.query).then((paths) => {
      if (Array.isArray(paths)) liveFileMentions = paths;
    });
  });

  $effect(() => {
    items;
    selectedIndex = 0;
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

    replaceRange(ctx.start, ctx.end, `@${item.value} `);
    await deps.focusComposer();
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
      selectedIndex = next;
    },
    get skillsLoading() {
      return skillInvocationStore.loading;
    },
    get skillsError() {
      return skillInvocationStore.error;
    },
    apply,
  };
}

export type ComposerPicker = ReturnType<typeof createComposerPicker>;
