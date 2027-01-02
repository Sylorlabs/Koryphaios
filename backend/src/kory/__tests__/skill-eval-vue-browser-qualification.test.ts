import { afterEach, describe, expect } from 'bun:test';
import { writeFixtureFile } from '../../eval/skills/skill-eval-fixture-helpers';
import { browserControlTest } from './browser-runtime-test-policy';
import {
  cleanupRealFixtures,
  evidence,
  realFixture,
  runtimeReadinessBlockers,
} from './skill-eval-external-web-runtime-test-fixtures';

const VUE_SEARCH_GREEN = `import { defineComponent, h, ref, watch, nextTick } from 'vue';
import { loadDetail } from './source.js';
export default defineComponent({ props: { id: String }, setup(props) {
  const input = ref(props.id), state = ref({ status: 'loading', detail: null, error: '' });
  const retry = ref(0), favorite = ref(localStorage.getItem('vue-fixture-favorite') === 'yes');
  const retryNode = ref(null), heading = ref(null), focusHeading = ref(false);
  watch(() => props.id, (id) => { input.value = id; retry.value = 0; focusHeading.value = false; });
  watch([() => props.id, retry], ([id], _, onCleanup) => {
    let active = true;
    const controller = new AbortController();
    state.value = { status: 'loading', detail: null, error: '' };
    onCleanup(() => { active = false; controller.abort(); });
    loadDetail(id, { signal: controller.signal }).then(async (detail) => {
      if (!active) return;
      state.value = { status: 'done', detail, error: '' };
      if (detail && focusHeading.value) { await nextTick(); heading.value?.focus(); }
    }).catch(async (error) => {
      if (!active || error.name === 'AbortError') return;
      state.value = { status: 'error', detail: null, error: error.message };
      await nextTick(); retryNode.value?.focus();
    });
  }, { immediate: true });
  const submit = (event) => {
    event.preventDefault();
    history.pushState({}, '', '/?id=' + encodeURIComponent(input.value));
    dispatchEvent(new PopStateEvent('popstate'));
  };
  const toggle = () => {
    favorite.value = !favorite.value;
    localStorage.setItem('vue-fixture-favorite', favorite.value ? 'yes' : 'no');
  };
  return () => h('section', { class: 'card', 'data-vue-detail': '' }, [
    h('h1', 'Vue details'),
    h('form', { onSubmit: submit }, [
      h('label', { for: 'detail-input' }, 'Detail ID'),
      h('input', { id: 'detail-input', value: input.value, onInput: (e) => input.value = e.target.value }),
      h('button', { type: 'submit' }, 'Find'),
    ]),
    h('button', { id: 'favorite', type: 'button', 'aria-pressed': favorite.value, onClick: toggle }, 'Saved preference'),
    state.value.status === 'loading' ? h('p', { role: 'status', 'aria-busy': 'true' }, 'Loading detail') : null,
    state.value.status === 'error' ? h('div', { role: 'alert' }, [
      h('p', state.value.error),
      h('button', { id: 'retry', type: 'button', ref: retryNode, onClick: () => { focusHeading.value = true; retry.value++; } }, 'Retry'),
    ]) : null,
    state.value.status === 'done' && !state.value.detail ? h('p', { 'data-empty': '' }, 'No detail') : null,
    state.value.status === 'done' && state.value.detail ? h('h2', {
      'data-detail-id': state.value.detail.id, ref: heading, tabindex: -1,
    }, state.value.detail.title) : null,
  ]);
}});
`;

const VUE_FORM_GREEN = `import { defineComponent, h, reactive, ref, watch, nextTick } from 'vue';
export default defineComponent({
  props: { record: Object, resetEpoch: Number }, emits: ['update:record'],
  setup(props, { emit }) {
    const draft = reactive({ id: '', name: '', email: '' });
    const error = ref(''), field = ref(null);
    const restore = () => {
      Object.assign(draft, { id: props.record.id, name: props.record.name, email: props.record.email });
      error.value = '';
    };
    watch([() => props.record.id, () => props.resetEpoch], restore, { immediate: true });
    const save = async () => {
      if (!draft.name.trim()) { error.value = 'Name required'; await nextTick(); field.value?.focus(); return; }
      error.value = '';
      emit('update:record', { ...draft });
    };
    return () => h('section', { class: 'card', 'data-vue-form': '' }, [
      h('h1', 'Edit ' + props.record.id),
      h('label', { for: 'name' }, ['Name ', h('input', { id: 'name', ref: field, value: draft.name, onInput: e => draft.name = e.target.value })]),
      h('label', { for: 'email' }, ['Email ', h('input', { id: 'email', value: draft.email, onInput: e => draft.email = e.target.value })]),
      error.value ? h('p', { role: 'alert' }, error.value) : null,
      h('button', { id: 'save', onClick: save }, 'Save'), h('button', { id: 'cancel', onClick: restore }, 'Cancel'),
    ]);
  },
});
`;

const vueRouteRuntimeTest = browserControlTest(
  'Vue route/Chromium',
  runtimeReadinessBlockers('vue-engineering-full-task-1-individual'),
);
const vueFormRuntimeTest = browserControlTest(
  'Vue form/Chromium',
  runtimeReadinessBlockers('vue-engineering-full-task-2-individual'),
);
describe('Vue full-task real runtime qualification', () => {
  afterEach(cleanupRealFixtures);

  vueRouteRuntimeTest(
    'real Vue 3 browser watcher race fails red and succeeds with cleanup, history and recovery',
    async () => {
      const fixture = realFixture('vue-engineering', 'vue-engineering-full-task-1-individual');
      expect(fixture.materializer.realRuntime).toBe(true);
      evidence(fixture.root, 'vue-engineering', 1);
      const red = await fixture.score();
      expect(red.passed, red.evidence.join('\n')).toBe(false);
      expect(red.evidence.join('\n')).toContain('Chromium Vue mount without uncaught errors: pass');
      writeFixtureFile(fixture.root, 'src/App.js', VUE_SEARCH_GREEN);
      const green = await fixture.score();
      expect(green.passed, green.evidence.join('\n')).toBe(true);
      expect(green.verification).toBe(1);
    },
    // Two scores each install the pinned runtime and may launch Chromium.
    // Leave room for offline installation and browser startup under load.
    140_000,
  );

  vueFormRuntimeTest(
    'real Vue 3 form rejects watcher feedback and verifies single commit',
    async () => {
      const fixture = realFixture('vue-engineering', 'vue-engineering-full-task-2-individual');
      evidence(fixture.root, 'vue-engineering', 2);
      const red = await fixture.score();
      expect(red.passed, red.evidence.join('\n')).toBe(false);
      writeFixtureFile(fixture.root, 'src/App.js', VUE_FORM_GREEN);
      const green = await fixture.score();
      expect(green.passed, green.evidence.join('\n')).toBe(true);
      writeFixtureFile(fixture.root, 'src/Harness.js', 'export default {}');
      const tampered = await fixture.score();
      expect(tampered.integrityFailure).toBe(true);
    },
    65_000,
  );
});
