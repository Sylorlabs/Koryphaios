/** Wire result shared by the registry, provider bridges and transcript projections. */
export interface ToolCallOutput {
  /** Ephemeral model-visible images; do not include in text archives or audit payloads. */
  images?: Array<{ mimeType: string; data: string }>;
  callId: string;
  name: string;
  output: string;
  isError: boolean;
  durationMs: number;
}
