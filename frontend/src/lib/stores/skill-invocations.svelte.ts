import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';

export interface SkillInvocationCatalogEntry {
  name: string;
  description: string;
  source: 'personal' | 'project';
  invocationMode: 'model-invoked' | 'user-invoked';
  activation: string[];
  bundled: boolean;
  collision: boolean;
}

function createSkillInvocationStore() {
  let skills = $state<SkillInvocationCatalogEntry[]>([]);
  let loading = $state(false);
  let loaded = $state(false);
  let error = $state<string | null>(null);
  let contextKey = $state('');
  let requestRevision = 0;
  let inFlight: Promise<void> | null = null;

  async function load(nextContextKey = ''): Promise<void> {
    if (nextContextKey !== contextKey) {
      contextKey = nextContextKey;
      skills = [];
      loaded = false;
      error = null;
    }
    const revision = ++requestRevision;
    if (inFlight) await inFlight;
    if (revision !== requestRevision) return;
    loading = true;
    inFlight = (async () => {
      try {
        const response = await apiFetch(apiUrl('/api/agent/skills/invocations'));
        const payload = (await response.json()) as {
          ok?: boolean;
          data?: SkillInvocationCatalogEntry[];
          error?: string;
        };
        if (!response.ok || !payload.ok || !Array.isArray(payload.data)) {
          throw new Error(payload.error || `Skill invocation catalog returned ${response.status}`);
        }
        if (revision !== requestRevision) return;
        skills = payload.data;
        loaded = true;
        error = null;
      } catch (err) {
        if (revision === requestRevision) {
          error = err instanceof Error ? err.message : 'Could not load skill invocations';
        }
      } finally {
        if (revision === requestRevision) loading = false;
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return {
    get skills() {
      return skills;
    },
    get loading() {
      return loading;
    },
    get loaded() {
      return loaded;
    },
    get error() {
      return error;
    },
    load,
  };
}

export const skillInvocationStore = createSkillInvocationStore();
