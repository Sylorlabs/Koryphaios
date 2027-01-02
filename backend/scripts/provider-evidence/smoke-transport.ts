// Preload before SDK initialization. The only outbound HTTP permitted here is
// catalog discovery and inference for the selected model at one pinned origin.
// In a rehearsal even that origin is rewritten to the synthetic loopback server.
export async function validateRequest(
  request: Request,
  origin: string,
  model: string,
  provider: string,
) {
  const url = new URL(request.url);
  if (url.origin !== origin || url.username || url.password)
    throw new Error('Unexpected evidence destination');
  if (request.method === 'GET' && /\/models\/?$/.test(url.pathname)) return false;
  if (request.method === 'POST') {
    const gemini = url.pathname.match(/^\/v1(?:beta)?\/models\/([^/]+):streamGenerateContent$/);
    const isGemini = provider === 'google' || provider === 'aistudio';
    if (isGemini && gemini && gemini[1] === model) return true;
    const path = provider === 'anthropic' ? /\/messages$/ : /\/(chat\/completions|responses)$/;
    if (!isGemini && path.test(url.pathname)) {
      const body = await request.clone().json();
      if (body.model === model) return true;
    }
  }
  throw new Error('Unselected operation or model');
}
