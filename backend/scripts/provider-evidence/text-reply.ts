// Synthetic model shared by CLI and desktop fixtures. Require the actual
// declaration and correlated result to reach the transport on separate calls.
export function textReply(prompt: string): string {
  const name = /- (evidence_(?:manager|worker)_probe): Fixture/.exec(prompt)?.[1];
  if (
    !name ||
    prompt.includes('unavailable_tool') ||
    !prompt.includes('"step":{"type":"integer"}') ||
    !prompt.includes('<<TOOL_CALL>>') ||
    !prompt.includes('<<END_TOOL_CALL>>')
  )
    throw new Error('Missing or overbroad managed declaration');
  if (!prompt.includes('returned-value')) {
    return `<<TOOL_CALL>>{"tool":"${name}","arguments":{"step":1}}<<END_TOOL_CALL>>`;
  }
  const id =
    /"id":"([^"]+)","tool":"evidence_(manager|worker)_probe","arguments":\{"step":1\}/.exec(
      prompt,
    )?.[1];
  if (!id || !prompt.includes(`[Tool Result ${id}] returned-value`)) {
    throw new Error('Unpaired tool result');
  }
  return 'fixture-ok';
}
