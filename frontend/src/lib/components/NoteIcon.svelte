<script lang="ts">
  import {
    Brain,
    Check,
    FileText,
    FlaskConical,
    Lightbulb,
    Link,
    Pin,
    Star,
    Target,
    Wrench,
    Zap,
  } from 'lucide-svelte';
  import { isNoteIcon, type NoteIcon } from '@koryphaios/shared';

  let { icon, size = 16 }: { icon?: NoteIcon; size?: number } = $props();

  const builtinIcons = new Map([
    ['📄', FileText],
    ['💡', Lightbulb],
    ['✅', Check],
    ['⚡', Zap],
    ['🧠', Brain],
    ['📌', Pin],
    ['🔗', Link],
    ['⭐', Star],
    ['🛠️', Wrench],
    ['🎯', Target],
    ['📝', FileText],
    ['🧪', FlaskConical],
  ]);

  let BuiltinIcon = $derived(icon?.kind === 'builtin' ? builtinIcons.get(icon.value) : undefined);
</script>

<span
  class="note-icon"
  style:width={`${size}px`}
  style:height={`${size}px`}
  title={icon?.label ?? undefined}
  aria-label={icon?.label ?? undefined}
  aria-hidden={icon?.label ? undefined : true}
>
  {#if icon && isNoteIcon(icon)}
    {#if icon.kind === 'image'}
      <img src={icon.value} alt="" />
    {:else if icon.kind === 'builtin' && BuiltinIcon}
      <BuiltinIcon {size} />
    {:else if icon.kind === 'emoji'}
      <span class="emoji" style:font-size={`${size * 0.9}px`}>{icon.value}</span>
    {:else}
      <FileText {size} />
    {/if}
  {:else}
    <FileText {size} />
  {/if}
</span>

<style>
  .note-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    line-height: 1;
    color: var(--color-text-muted);
  }

  .emoji {
    font-size: 0.9em;
    line-height: 1;
  }

  img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    border-radius: 4px;
  }
</style>
