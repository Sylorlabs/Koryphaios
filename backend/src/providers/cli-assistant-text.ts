interface AssistantTextBlock {
  type: string;
  text?: string;
}

/** Reconcile append-only text already sent live with the message's full
 * content blocks. The CLI may omit deltas for an individual block or request. */
export class CliAssistantText {
  private readonly live = new Map<number, string>();
  private blockIndex?: number;
  private lastSnapshotId?: string;

  reset(): void {
    this.live.clear();
    this.blockIndex = undefined;
  }

  startBlock(index: number | undefined): void {
    this.blockIndex = index;
  }

  stopBlock(index: number | undefined): void {
    if (index === undefined) return;
    this.live.delete(index);
    if (this.blockIndex === index) this.blockIndex = undefined;
  }

  append(index: number | undefined, text: string): void {
    const key = index ?? 0;
    this.live.set(key, (this.live.get(key) ?? '') + text);
  }

  finish(
    blocks: readonly AssistantTextBlock[],
    snapshotId?: string,
    detached = false,
  ): Map<number, string> {
    const missing = new Map<number, string>();
    if (snapshotId && this.lastSnapshotId === snapshotId) return missing;
    this.lastSnapshotId = snapshotId;
    // Claude emits one assistant envelope per completed block while the API
    // uses the index of that block in its enclosing message. Older streams can
    // omit start/stop frames, leaving only the index on the text delta.
    const singleIndex = blocks.length === 1
      ? this.blockIndex ?? (this.live.size === 1 ? this.live.keys().next().value : undefined)
      : undefined;
    for (const [index, block] of blocks.entries()) {
      if (block.type !== 'text') continue;
      const key = singleIndex ?? index;
      const complete = block.text ?? '';
      const streamed = detached ? '' : this.live.get(key) ?? '';
      // Already-visible text cannot be rewritten. Only append the verified
      // missing suffix, and let a block without deltas supply its full text.
      const tail = complete.startsWith(streamed) ? complete.slice(streamed.length) : '';
      if (tail) missing.set(index, tail);
      if (!detached && this.blockIndex !== undefined) this.live.set(key, streamed + tail);
    }
    if (!detached && this.blockIndex === undefined) this.live.clear();
    return missing;
  }
}
