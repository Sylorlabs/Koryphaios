import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectMailbox from './ProjectMailbox.svelte';

const { fetchMail } = vi.hoisted(() => ({ fetchMail: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: fetchMail }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { error: vi.fn() } }));

const held = {
  id: 'message',
  fromSessionId: 's1',
  toSessionId: 's2',
  fromLabel: 'Library',
  toLabel: 'Frontend',
  subject: 'Review API',
  body: 'Project changed',
  status: 'pending_approval',
};
const response = (messages: object[]) => Response.json({ ok: true, data: { messages } });

describe('Project mailbox', () => {
  beforeEach(() => fetchMail.mockReset());
  it('approves a held outgoing message against its captured session only', async () => {
    fetchMail.mockResolvedValueOnce(
      response([held, { ...held, id: 'other', fromSessionId: 's3', subject: 'Private' }]),
    );
    fetchMail.mockResolvedValueOnce(response([]));
    render(ProjectMailbox, { props: { sessionId: 's1' } });
    const approve = await screen.findByRole('button', { name: 'Approve message' });
    expect(screen.queryByText('Private')).toBeNull();
    await fireEvent.click(approve);
    expect(fetchMail).toHaveBeenCalledWith(
      '/api/v1/agent-messages/message/approve',
      expect.objectContaining({
        method: 'POST',
        body: '{"approved":true}',
        headers: expect.objectContaining({ 'X-Koryphaios-Session': 's1' }),
      }),
    );
    await waitFor(() => expect(screen.queryByText('Review API')).toBeNull());
  });
  it('live notices are scoped to the open chat and clear after the agent acknowledges them', async () => {
    fetchMail.mockResolvedValueOnce(response([]));
    render(ProjectMailbox, { props: { sessionId: 's2' } });
    const update = async (sessionId: string, statusReason: string) =>
      fireEvent(
        window,
        new CustomEvent('kory:agent-mail', {
          detail: { sessionId, message: { ...held, status: 'delivered', statusReason } },
        }),
      );
    await update('s1', 'Awaiting agent acknowledgement');
    expect(screen.queryByText('Review API')).toBeNull();
    await update('s2', 'Awaiting agent acknowledgement');
    expect(await screen.findByText('Review API')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve message' })).toBeNull();
    await update('s2', 'Acknowledged by recipient');
    expect(screen.queryByText('Review API')).toBeNull();
  });
});
