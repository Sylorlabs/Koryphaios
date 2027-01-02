/**
 * The last model list each provider actually reported.
 *
 * CLI catalogs are discovered after launch, and some are re-probed from empty,
 * so a provider briefly reported no models and vanished from the picker. The
 * previous list stands in until discovery answers again. It only ever repeats
 * what a provider really reported; it never invents a catalog.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { ModelDef, ProviderName } from '@koryphaios/shared';

export class ModelCatalogMemory {
  private readonly catalogs = new Map<string, ModelDef[]>();
  private readonly signatures = new Map<string, string>();

  /** `path` persists the memory across launches; omit it to keep it in memory. */
  constructor(private readonly path?: string) {
    if (!path) return;
    try {
      const stored = JSON.parse(readFileSync(path, 'utf8')) as Record<string, ModelDef[]>;
      for (const [name, models] of Object.entries(stored)) {
        if (Array.isArray(models)) this.catalogs.set(name, models);
      }
    } catch {
      // No cache yet, or an unreadable one: discovery rebuilds it.
    }
  }

  /** The live list when there is one, otherwise the last one reported. */
  resolve(name: ProviderName, live: ModelDef[]): ModelDef[] {
    if (!live.length) return this.catalogs.get(name) ?? live;
    const signature = live.map((model) => model.id).join('\n');
    if (this.signatures.get(name) !== signature) {
      this.signatures.set(name, signature);
      this.catalogs.set(name, live);
      this.persist();
    }
    return live;
  }

  private persist(): void {
    if (!this.path) return;
    try {
      const temporary = `${this.path}.tmp`;
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.catalogs)), { mode: 0o600 });
      renameSync(temporary, this.path);
    } catch {
      // A cache that cannot be written only costs the next launch its head start.
    }
  }
}
