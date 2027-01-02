// PCM/audio helpers shared by the composer voice capture and the media
// attachment paths (audio attachments are transcribed through the same
// local-model pipeline as microphone dictation).

/** First MediaRecorder mime type this runtime can capture. */
export function audioMimeType(): string | undefined {
  return ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((type) =>
    MediaRecorder.isTypeSupported(type),
  );
}

export function blobBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the recording'));
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '');
    reader.readAsDataURL(blob);
  });
}

export function combineAudioChunks(chunks: Float32Array[]): Float32Array {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const combined = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return combined;
}

export function resampleTo16Khz(input: Float32Array, sampleRate: number): Float32Array {
  if (!input.length || sampleRate === 16_000) return input;
  const ratio = sampleRate / 16_000;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);
  for (let index = 0; index < outputLength; index += 1) {
    const sourcePosition = index * ratio;
    const leftIndex = Math.floor(sourcePosition);
    const rightIndex = Math.min(leftIndex + 1, input.length - 1);
    const mix = sourcePosition - leftIndex;
    output[index] = input[leftIndex] * (1 - mix) + input[rightIndex] * mix;
  }
  return output;
}

export async function pcm16Base64(samples: Float32Array): Promise<string> {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(index * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
  }
  return blobBase64(new Blob([bytes.buffer], { type: 'application/octet-stream' }));
}
