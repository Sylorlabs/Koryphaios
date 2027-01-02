import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessionStore: {
    activeSessionId: 'session-1' as string | null,
    sessions: [{ id: 'session-1', title: 'Test chat' }],
  },
  pendingQuestion: null as {
    question: string;
    options: string[];
    optionPreviews?: string[];
    allowOther: boolean;
    allowKeepChatting?: boolean;
    questionId?: string;
  } | null,
  sendUserInput: vi.fn(),
}));

vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: mocks.sessionStore }));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    get pendingQuestion() {
      return mocks.pendingQuestion;
    },
    sendUserInput: mocks.sendUserInput,
  },
}));

import QuestionCard from './QuestionCard.svelte';

describe('QuestionCard', () => {
  afterEach(cleanup);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessionStore.activeSessionId = 'session-1';
    mocks.pendingQuestion = null;
  });

  it('submits a real option containing "another" instead of opening the text box', async () => {
    mocks.pendingQuestion = {
      question: 'Which approach?',
      options: ['Use SQLite (Recommended)', 'Use another library'],
      allowOther: true,
    };
    render(QuestionCard);

    await fireEvent.click(screen.getByRole('button', { name: 'Use another library' }));
    expect(mocks.sendUserInput).toHaveBeenCalledWith('session-1', 'Use another library');
    expect(screen.queryByPlaceholderText('Type your own answer...')).toBeNull();
  });

  it('opens the free-text box only for an "Other" style option', async () => {
    mocks.pendingQuestion = {
      question: 'Which approach?',
      options: ['Use SQLite (Recommended)', 'Other'],
      allowOther: true,
    };
    render(QuestionCard);

    expect(screen.queryByPlaceholderText('Type your own answer...')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Other' }));

    const input = await screen.findByPlaceholderText('Type your own answer...');
    await fireEvent.input(input, { target: { value: 'Use an embedded store' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(mocks.sendUserInput).toHaveBeenCalledWith('session-1', 'Use an embedded store');
  });

  it('docks in the page without a dialog and can be minimized without answering', async () => {
    mocks.pendingQuestion = {
      question: 'Which approach?',
      options: ['Use SQLite (Recommended)'],
      allowOther: true,
    };
    render(QuestionCard);

    expect(screen.queryByRole('dialog')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Minimize question' }));
    expect(screen.queryByRole('button', { name: 'Use SQLite (Recommended)' })).toBeNull();
    expect(screen.getByText('Which approach?')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Show answers' }));
    expect(screen.getByRole('button', { name: 'Use SQLite (Recommended)' })).toBeTruthy();
    expect(mocks.sendUserInput).not.toHaveBeenCalled();
  });

  it('offers only the given choices for a binary approval', () => {
    mocks.pendingQuestion = {
      question: 'Allow this command?',
      options: ['Approve', 'Reject'],
      allowOther: false,
      allowKeepChatting: false,
    };
    render(QuestionCard);

    expect(screen.queryByRole('button', { name: 'Custom response' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Keep chatting' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('renders the text input for a question with no options', async () => {
    mocks.pendingQuestion = {
      question: 'What should I do next?',
      options: [],
      allowOther: true,
    };
    render(QuestionCard);

    await screen.findByPlaceholderText('Type your own answer...');
  });

  it('tracks expanded vs minimized state on the card and preserves declared html visual heights', async () => {
    mocks.pendingQuestion = {
      question: 'Pick a layout:\n\n```html height=240 flush\n<div>Preview A | Preview B</div>\n```',
      options: ['Layout A (Recommended)', 'Layout B'],
      allowOther: true,
    };
    render(QuestionCard);

    const card = screen.getByTestId('question-card');
    expect(card.getAttribute('data-collapsed')).toBe('false');
    const frame = card.querySelector('iframe.kory-html-frame');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('style')).toContain('height: 240px');
    expect(frame?.classList.contains('kory-html-frame--flush')).toBe(true);

    await fireEvent.click(screen.getByRole('button', { name: 'Minimize question' }));
    expect(card.getAttribute('data-collapsed')).toBe('true');
  });

  it('keeps demos isolated from answer buttons and submits just the chosen label', async () => {
    mocks.pendingQuestion = {
      question: 'Which layout?',
      options: ['Roomy', 'Compact', 'Stacked'],
      optionPreviews: ['Roomy', 'Compact', 'Stacked'].map(
        (name) => `<button>${name}</button><script>window.invalid=true</script>`,
      ),
      allowOther: true,
    };
    render(QuestionCard);
    const card = screen.getByTestId('question-card');
    const frames = card.querySelectorAll('iframe');
    expect(frames).toHaveLength(3);
    expect(card.querySelector('button iframe, script')).toBeNull();
    expect(frames[1]?.getAttribute('sandbox')).toBe('');
    expect(frames[1]?.getAttribute('srcdoc')).toContain("default-src 'none'");
    expect(frames[1]?.getAttribute('srcdoc')).toContain('<button>Compact</button>');
    await fireEvent.click(screen.getByRole('button', { name: 'Compact' }));
    expect(mocks.sendUserInput).toHaveBeenCalledWith('session-1', 'Compact');
  });

  it('renders sandboxed HTML previews inside option labels with theme injection', () => {
    mocks.pendingQuestion = {
      question: 'Choose an icon:',
      options: [
        'Option A\n\n```html height=96 flush\n<div>Option A preview</div>\n```',
        'Option B',
      ],
      allowOther: false,
    };
    render(QuestionCard);

    const card = screen.getByTestId('question-card');
    const optionFrame = card.querySelector('.option-label iframe.kory-html-frame');
    expect(optionFrame).not.toBeNull();
    expect(optionFrame?.getAttribute('sandbox')).toBe('');
    expect(optionFrame?.getAttribute('style')).toContain('height: 96px');
    expect(optionFrame?.getAttribute('srcdoc')).toContain('@layer kory-base');
    expect(optionFrame?.getAttribute('srcdoc')).toContain('background:transparent');
  });
});
