import { describe, expect, it } from 'bun:test';
import {
  USAGE_LIMIT_TEXT,
  classifyProviderDiagnostic,
  isContextLimitFailureMessage,
  isTransientStreamErrorText,
  providerStreamFailure,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
  safeUpstreamDetail,
  transientExhaustedMessage,
} from '../provider-diagnostics';
import { isParameterRejectionError } from '../openai';
import { isRetriableProviderFailure } from '../provider-retry';

describe('provider diagnostics upstream detail', () => {
  it('extracts and bounds the upstream reason from an OpenAI SDK error', () => {
    const err = new Error(
      "400 status code (no body) - {'error': {'message': 'reasoning_effort is not supported for this model'}}",
    );
    const detail = safeUpstreamDetail(err);
    expect(detail).toContain('reasoning_effort is not supported');
    expect(detail.length).toBeLessThanOrEqual(221);
  });

  it('redacts secret-looking tokens', () => {
    const detail = safeUpstreamDetail(
      'auth failed for key sk-proj-abcdefgh12345678 and xai-abcdefgh1234567890',
    );
    expect(detail).not.toContain('sk-proj-abcdefgh');
    expect(detail).not.toContain('xai-abcdefgh');
    expect(detail).toContain('[redacted]');
  });

  it('does not redact plain prose that uses the word authorization', () => {
    const detail = safeUpstreamDetail(
      'Error:MCP server Antinuous requires authorization before it can be used',
    );
    expect(detail).toContain('requires authorization before it can be used');
    expect(detail).not.toContain('[redacted]');
  });

  it('redacts an authorization assignment', () => {
    const detail = safeUpstreamDetail('rejected authorization: Bearer abcdef123456');
    expect(detail).not.toContain('abcdef123456');
  });

  it('includes the upstream detail in the invalid_request failure message', () => {
    const err = new Error("400 - {'error': {'message': 'Model not found grok-4.6'}}");
    (err as { status?: number }).status = 400;
    const diagnostic = safeProviderDiagnostic('xai', 'sdk', err);
    expect(diagnostic.category).toBe('invalid_request');
    expect(diagnostic.upstreamDetail).toContain('Model not found');
    const message = safeProviderFailureMessage('xai', diagnostic);
    expect(message).toContain('SpaceXSI rejected the request');
    expect(message).toContain('provider said:');
  });

  it('omits the detail clause when nothing readable is available', () => {
    const diagnostic = safeProviderDiagnostic('xai', 'http', '', { status: 400 });
    const message = safeProviderFailureMessage('xai', diagnostic);
    expect(message).not.toContain('provider said:');
  });

  it('surfaces the entitlement reason behind a bare 403 permission failure', () => {
    // Command Code answers every request on a non-API plan with an identical
    // 403, so "check the provider account" is unactionable without the reason.
    const err = new Error(
      "403 Your Go plan doesn't include API access. Upgrade to Provider or higher at https://commandcode.ai/billing to use these endpoints.",
    );
    Object.assign(err, { status: 403, code: 'upgrade_required' });
    const diagnostic = safeProviderDiagnostic('commandcode', 'sdk', err);
    expect(diagnostic.category).toBe('permission');
    const message = safeProviderFailureMessage('commandcode', diagnostic);
    expect(message).toContain("doesn't include API access");
  });

  it.each([
    ['authentication', 401],
    ['rate_limit', 429],
    ['permission', 403],
    ['timeout', 408],
  ] as const)('carries the upstream reason for %s failures', (category, status) => {
    const err = new Error(`${status} upstream account detail`);
    Object.assign(err, { status });
    const diagnostic = safeProviderDiagnostic('custom:gateway', 'sdk', err, { status });
    expect(diagnostic.category).toBe(category);
    expect(safeProviderFailureMessage('custom:gateway', diagnostic)).toContain(
      'upstream account detail',
    );
  });

  it('classifies an expired CLI login as authentication so routing trust is dropped', () => {
    // The CodeBuddy upstream wording after a login expires. The registry
    // uses this classification to delete the verified record, so an expired
    // login stops outranking verified providers in Auto routing and is
    // never retried as a transient.
    const text =
      'Authentication required. Please use /login command to sign in to your account Refresh the CLI login with `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT=internal codebuddy /login`, then reconnect the CodeBuddy provider.';
    expect(classifyProviderDiagnostic(text)).toBe('authentication');
    const diagnostic = safeProviderDiagnostic('codebuddy', 'stream', text);
    expect(diagnostic.category).toBe('authentication');
    expect(diagnostic.transient).toBe(false);
    expect(isRetriableProviderFailure(text)).toBe(false);
  });

  it('carries the upstream reason when a CLI adapter fails to launch', () => {
    const err = new Error('spawn claude ENOENT upstream account detail');
    const diagnostic = safeProviderDiagnostic('claude', 'spawn', err);
    expect(diagnostic.category).toBe('unavailable');
    expect(safeProviderFailureMessage('claude', diagnostic)).toContain('upstream account detail');
  });

  it('still redacts secrets carried in the detail clause', () => {
    const err = new Error('403 forbidden for key sk-proj-abcdefgh12345678');
    Object.assign(err, { status: 403 });
    const diagnostic = safeProviderDiagnostic('openai', 'sdk', err);
    const message = safeProviderFailureMessage('openai', diagnostic);
    expect(message).toContain('provider said:');
    expect(message).not.toContain('sk-proj-abcdefgh');
  });

  it('classifies 422 as invalid_request', () => {
    expect(classifyProviderDiagnostic(new Error('validation failed'), 422)).toBe('invalid_request');
  });

  it('classifies a gateway payload rejection that arrives without a status', () => {
    // Gwarden answers an already-open stream with this text and no HTTP status,
    // so the request used to fall through to "retry or inspect provider status".
    const diagnostic = safeProviderDiagnostic(
      'gwarden',
      'stream',
      new Error('Error:The request is invalid. Please check the parameters.'),
    );
    expect(diagnostic.category).toBe('invalid_request');
    const message = safeProviderFailureMessage('gwarden', diagnostic);
    expect(message).toContain('rejected the request');
    expect(message).not.toContain('inspect provider status');
  });

  it('classifies the opaque "could not be processed" rejection as a retryable upstream fault', () => {
    // Live probe against Gwarden (2026-12-08): the identical body returns
    // {"error":{"type":"upstream_error"}} with 402/502 and then succeeds
    // unchanged seconds later. The text names no offending parameter, so it is
    // the gateway's own outage, not a request the user must reconfigure.
    const diagnostic = safeProviderDiagnostic(
      'gwarden',
      'stream',
      new Error('Error:The request could not be processed.'),
    );
    expect(diagnostic.category).toBe('provider_failure');
    expect(diagnostic.transient).toBe(true);
    const message = safeProviderFailureMessage('gwarden', diagnostic);
    expect(message).toContain('temporary upstream service error');
    expect(message).not.toContain('Check the selected model and provider settings');
    // The gateway mislabels the same outage as 402; a funded account must not
    // be told it hit a usage limit.
    const withStatus = safeProviderDiagnostic(
      'gwarden',
      'sdk',
      new Error('Error:The request could not be processed.'),
      { status: 402 },
    );
    expect(withStatus.category).toBe('provider_failure');
    expect(withStatus.transient).toBe(true);
  });

  it('reads an upstream_error envelope as retryable even without status', () => {
    const err = new Error(
      'Error:The model is temporarily unreachable. Please retry. {"type":"upstream_error","code":"upstream_unreachable"}',
    );
    const diagnostic = safeProviderDiagnostic('gwarden', 'sdk', err);
    expect(diagnostic.transient).toBe(true);
    expect(isRetriableProviderFailure(err)).toBe(true);
  });

  it('classifies a gateway overload/rate-limit frame as rate_limit, not a settings problem', () => {
    // Live Gwarden text: no HTTP status, and "rate limited" did not match the
    // old "rate limit" pattern, so the user was told to inspect provider
    // settings instead of being told to retry.
    const detail = 'Error:The model is overloaded or rate limited. Please retry shortly.';
    const diagnostic = safeProviderDiagnostic('gwarden', 'sdk', new Error(detail));
    expect(diagnostic.category).toBe('rate_limit');
    const message = safeProviderFailureMessage('gwarden', diagnostic);
    expect(message).toContain('rate limit or quota was reached');
    expect(message).toContain('Retry later');
    expect(message).not.toContain('inspect provider status');
  });

  it('classifies an empty balance (HTTP 402) as a usage limit with the top-up reason', () => {
    // Live Gwarden text. It arrived with status 402 and was reported as a
    // generic provider failure, sending the user to Settings instead of the
    // account top-up page named in the provider's own message.
    const err = new Error(
      '402 Your balance is $0.00. Top up or subscribe to keep the same models: $5/month at https://gwarden.su/cabinet, or open @GwardenAIBot.',
    );
    Object.assign(err, { status: 402, code: 'insufficient_quota' });
    const diagnostic = safeProviderDiagnostic('gwarden', 'sdk', err);
    expect(diagnostic.category).toBe('usage_limit');
    expect(diagnostic.transient).toBe(false);
    const message = safeProviderFailureMessage('gwarden', diagnostic);
    expect(message).toContain('usage limit');
    expect(message).toContain('Top up or subscribe');
    expect(isRetriableProviderFailure(err)).toBe(false);
  });

  it('classifies a conduit-style 413 route-limit envelope as context_limit', () => {
    const err = new Error(
      'Error:413 {"type":"error","error": {"type":"invalid_request_error","message":"The request exceeds this model route context limit. Reduce the request or select a model with a larger verified context window.","code":"contex...',
    );
    (err as { status?: number }).status = 413;
    const diagnostic = safeProviderDiagnostic('custom:conduit', 'sdk', err);
    expect(diagnostic.category).toBe('context_limit');
    const message = safeProviderFailureMessage('custom:conduit', diagnostic);
    expect(message).toContain('context limit');
    expect(message).not.toContain('invalid_request_error');
    expect(isContextLimitFailureMessage(message)).toBe(true);
  });

  it('detects context-limit text without a status code', () => {
    expect(
      classifyProviderDiagnostic(
        new Error('The request exceeds this model route context limit. Reduce the request.'),
      ),
    ).toBe('context_limit');
    expect(
      isContextLimitFailureMessage('Model reported the request exceeds its context limit'),
    ).toBe(true);
    expect(isContextLimitFailureMessage('Model not found grok-4.6')).toBe(false);
  });
});

describe('transient stream error detection', () => {
  // Reported verbatim from a custom Anthropic-kind route: the SDK throws this
  // from an open `event: error` frame, so there is no HTTP status to retry on.
  const SSE_API_ERROR =
    'SSE Error: {"type":"error","error":{"type":"api_error","message":"Temporary service interruption. Retry the last turn; your conversation and tool state are preserved."}}';
  const AUTH_ENVELOPE =
    'SSE Error: {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';
  const REJECTION_ENVELOPE =
    'SSE Error: {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 4096 > 1024, too large"}}';

  it('treats a statusless in-stream api_error as retryable', () => {
    const err = new Error(`Error:{"type":"error","error":{"type":"api_error"}}:${SSE_API_ERROR}`);
    expect((err as { status?: number }).status).toBeUndefined();
    expect(isTransientStreamErrorText(err)).toBe(true);
    expect(isTransientStreamErrorText(SSE_API_ERROR)).toBe(true);
  });

  it('matches the untyped gateway prose for the same condition', () => {
    expect(isTransientStreamErrorText('Temporary service interruption. Retry the turn.')).toBe(
      true,
    );
    expect(isTransientStreamErrorText('{"type":"overloaded_error"}')).toBe(true);
    expect(isTransientStreamErrorText('Please try again later')).toBe(true);
  });

  it('recognizes Omnirush’s temporary 426 outage wording as retryable', () => {
    expect(
      isTransientStreamErrorText(
        'omnirush API error (426): 426 Omnirush is briefly unavailable and could not complete this request (tried 1 time, waited 1s) — please retry in a moment. [ref omr-b2b64215]',
      ),
    ).toBe(true);
  });

  it('leaves rejections and empty text alone', () => {
    expect(
      isTransientStreamErrorText(
        '{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens is too large"}}',
      ),
    ).toBe(false);
    expect(
      isTransientStreamErrorText(
        'The request exceeds this model route context limit. Reduce the request.',
      ),
    ).toBe(false);
    expect(isTransientStreamErrorText('')).toBe(false);
    expect(isTransientStreamErrorText(undefined)).toBe(false);
  });

  it('sends the user back to the turn instead of to Settings', () => {
    const diagnostic = safeProviderDiagnostic('custom:conduit', 'sdk', new Error(SSE_API_ERROR));
    expect(diagnostic.category).toBe('provider_failure');
    const message = safeProviderFailureMessage('custom:conduit', diagnostic);
    expect(message).toContain('temporary upstream service error');
    expect(message).not.toContain('inspect provider status');
    expect(message).toContain('Retry the turn');
  });

  it('records the retry verdict even when the detail clause is truncated', () => {
    // The decisive token sits past the 220-char display bound, so a consumer that
    // re-matched `upstreamDetail` would lose the retry.
    const padded = `${SSE_API_ERROR} ${'trace=abcdefghij '.repeat(40)}`;
    const diagnostic = safeProviderDiagnostic('custom:conduit', 'sdk', new Error(padded));
    expect(diagnostic.upstreamDetail?.length).toBeLessThanOrEqual(221);
    expect(diagnostic.transient).toBe(true);
    expect(safeProviderFailureMessage('custom:conduit', diagnostic)).toContain(
      'temporary upstream service error',
    );
  });

  it('marks credential and request rejections as not transient', () => {
    expect(safeProviderDiagnostic('anthropic', 'sdk', new Error(AUTH_ENVELOPE)).transient).toBe(
      false,
    );
    expect(safeProviderDiagnostic('custom:x', 'sdk', new Error(REJECTION_ENVELOPE)).transient).toBe(
      false,
    );
  });

  it('builds a ready-to-yield event that carries the flag from the raw error', () => {
    const failure = providerStreamFailure('custom:conduit', 'sdk', new Error(SSE_API_ERROR));
    expect(failure.event.type).toBe('error');
    expect(failure.event.errorTransient).toBe(true);
    expect(failure.diagnostic.transient).toBe(true);

    const rejected = providerStreamFailure('custom:conduit', 'sdk', new Error(REJECTION_ENVELOPE));
    expect(rejected.event.errorTransient).toBe(false);

    // A 5xx status is transient even when the body is empty.
    const empty5xx = providerStreamFailure('custom:conduit', 'http', '', { status: 503 });
    expect(empty5xx.event.errorTransient).toBe(true);
  });

  it('states the attempt count when the retry budget is spent', () => {
    const message = transientExhaustedMessage('Gateway dropped the stream.', 3);
    expect(message).toContain('Gateway dropped the stream.');
    expect(message).toContain('3 attempts');
    expect(transientExhaustedMessage('Gateway dropped the stream.', 1)).toContain('1 attempt ');
  });

  it('does not retry a Devin empty turn as a transport blip', () => {
    // Live text: the model produced nothing this attempt. The CLI asks for
    // another MESSAGE; re-sending the identical prompt is not that, so this
    // must not consume the registry's same-model retry budget (that is what
    // produced "retried 3 attempts without success" for one empty turn).
    const text =
      'Error: Agent error: The model ended its turn without a response. Send a message to continue.';
    const diagnostic = safeProviderDiagnostic('devin', 'stderr', text, { exitCode: 1 });
    expect(diagnostic.transient).toBe(false);
    expect(isTransientStreamErrorText(text)).toBe(false);
    expect(isRetriableProviderFailure(text)).toBe(false);
    // The redacted reason still reaches the caller, so the empty turn is not
    // reported as an unexplained failure.
    expect(diagnostic.upstreamDetail).toContain('ended its turn without a response');
  });

  it('strips ANSI escapes from the upstream detail', () => {
    expect(safeUpstreamDetail('Run \u001b[1mdevin\u001b[0m to get started. Error: boom')).toBe(
      'Run devin to get started. Error: boom',
    );
  });
});

describe('parameter rejection detection', () => {
  it('detects 400/422 statuses', () => {
    const err = Object.assign(new Error('Bad request'), { status: 400 });
    expect(isParameterRejectionError(err)).toBe(true);
    expect(isParameterRejectionError(Object.assign(new Error('x'), { status: 422 }))).toBe(true);
  });

  it('detects unsupported-parameter messages without a status', () => {
    expect(
      isParameterRejectionError(new Error("Extra inputs are not permitted: 'reasoning_effort'")),
    ).toBe(true);
    expect(isParameterRejectionError(new Error('reasoning_effort is not supported'))).toBe(true);
  });

  it('does not misclassify rate limits or auth failures', () => {
    expect(
      isParameterRejectionError(Object.assign(new Error('rate limited'), { status: 429 })),
    ).toBe(false);
    expect(
      isParameterRejectionError(Object.assign(new Error('unauthorized'), { status: 401 })),
    ).toBe(false);
  });
});

describe('usage-limit classification', () => {
  const liveText = 'Internal error: Free usage limit reached. Free models work in…';

  it('classifies provider usage caps as usage_limit, never transient', () => {
    expect(classifyProviderDiagnostic(liveText)).toBe('usage_limit');
    expect(isTransientStreamErrorText(liveText)).toBe(false);
    // A cap wrapped in a 500-class status is still not retryable.
    expect(isTransientStreamErrorText(liveText, 500)).toBe(false);
    expect(classifyProviderDiagnostic('insufficient credits on account')).toBe('usage_limit');
    expect(classifyProviderDiagnostic('quota exceeded for this model')).toBe('usage_limit');
  });

  it('emits the switch-provider message and stays non-retriable', () => {
    const diagnostic = safeProviderDiagnostic('opencode', 'stderr', liveText);
    expect(diagnostic.category).toBe('usage_limit');
    expect(diagnostic.transient).toBe(false);
    const message = safeProviderFailureMessage('opencode', diagnostic);
    expect(message).toContain('OpenCode reports a usage limit for this model');
    expect(message).toContain('"Internal error: Free usage limit reached');
    expect(message).toContain('Pick another model or provider, or wait for the limit to reset.');
    expect(message).not.toContain('temporary upstream service error');
    expect(isRetriableProviderFailure(liveText)).toBe(false);
    expect(isRetriableProviderFailure(Object.assign(new Error(liveText), { status: 500 }))).toBe(
      false,
    );
  });

  it('keeps true rate limits and unrelated transient blips unchanged', () => {
    expect(classifyProviderDiagnostic('too many requests', 429)).toBe('rate_limit');
    expect(isTransientStreamErrorText('Internal error: temporary service interruption')).toBe(true);
  });

  it('classifies hard caps phrased as exhausted/too-low as usage_limit, never transient', () => {
    // Live Devin text: a weekly cap, wrapped in CLI login chatter that also
    // carries "try again" prose from the CLI itself.
    const devin =
      'Devin request failed. Retry or inspect provider status in Settings. — provider said: ' +
      '"✓ Logged in as someone@example.com. ✓ Organization: example ✓ You\'re all set. ' +
      'Error: Agent error: Your weekly usage quota has been exhausted. ' +
      'Visit https://app.devin.ai/settings/usage for details. Please try again later."';
    expect(USAGE_LIMIT_TEXT.test(devin)).toBe(true);
    expect(classifyProviderDiagnostic(devin)).toBe('usage_limit');
    expect(isTransientStreamErrorText(devin)).toBe(false);
    expect(isRetriableProviderFailure(devin)).toBe(false);

    for (const text of [
      'Your weekly usage quota has been exhausted.',
      'usage quota exhausted for this plan',
      'Your credit balance is too low to access the API.',
      "You've reached your usage limit. It will reset at 3pm.",
      'You have reached your plan limit',
      'insufficient_quota',
      'out of quota',
      'no credits remaining',
    ]) {
      expect(USAGE_LIMIT_TEXT.test(text)).toBe(true);
      expect(isTransientStreamErrorText(text)).toBe(false);
    }
  });

  it('does not read a quota progress line or a plain rate limit as a hard cap', () => {
    expect(USAGE_LIMIT_TEXT.test('weekly quota remaining 40%')).toBe(false);
    expect(USAGE_LIMIT_TEXT.test('quota resets in 2 hours')).toBe(false);
    expect(USAGE_LIMIT_TEXT.test('too many requests')).toBe(false);
    // A 429 stays its own category: the rate_limit path owns backoff, so it is
    // not the same-model transient retry this predicate answers.
    expect(classifyProviderDiagnostic('too many requests', 429)).toBe('rate_limit');
    expect(isTransientStreamErrorText('too many requests', 429)).toBe(false);
  });
});
