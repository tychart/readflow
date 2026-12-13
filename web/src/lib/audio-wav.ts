/**
 * Reference-audio preparation.
 *
 * The server accepts exactly one thing: a bounded PCM WAV plus its exact
 * transcript. Browsers record WebM/Opus (or whatever the device codec is) and
 * a user may upload an MP3, so the client decodes and re-encodes to mono
 * 24 kHz PCM WAV before sending. That keeps the inference contract strict
 * (one validated format) without making the UI fussy about input containers.
 */

/** TTS reference audio is speech; 24 kHz mono is plenty and keeps files small. */
export const REFERENCE_SAMPLE_RATE = 24_000;
export const MIN_REFERENCE_SECONDS = 3;
export const MAX_REFERENCE_SECONDS = 60;

/** 16-bit PCM WAV from mono float samples in [-1, 1]. */
export function encodePcmWav(samples: Float32Array, sampleRate: number): Blob {
  const bytesPerSample = 2;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // format: PCM
  view.setUint16(22, 1, true); // channels: mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true); // byte rate
  view.setUint16(32, bytesPerSample, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (const sample of samples) {
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(
      offset,
      clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
      true,
    );
    offset += bytesPerSample;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export interface PreparedReference {
  file: File;
  seconds: number;
}

function audioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  );
}

/**
 * Decode any browser-supported audio and re-encode it as mono 24 kHz PCM WAV.
 *
 * The duration returned is the rendered duration, which is what the UI shows
 * and validates against the 3–60 second window.
 */
export async function prepareReferenceAudio(
  source: Blob,
): Promise<PreparedReference> {
  const AudioContextClass = audioContextCtor();
  if (!AudioContextClass) {
    throw new Error("This browser cannot decode audio.");
  }
  const bytes = await source.arrayBuffer();
  const decodeContext = new AudioContextClass();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeContext.decodeAudioData(bytes);
  } catch {
    throw new Error("That file is not audio this browser can decode.");
  } finally {
    await decodeContext.close().catch(() => undefined);
  }

  const frames = Math.max(
    1,
    Math.ceil(decoded.duration * REFERENCE_SAMPLE_RATE),
  );
  const renderContext = new OfflineAudioContext(
    1,
    frames,
    REFERENCE_SAMPLE_RATE,
  );
  const player = renderContext.createBufferSource();
  player.buffer = decoded;
  player.connect(renderContext.destination);
  player.start();
  const rendered = await renderContext.startRendering();
  const wav = encodePcmWav(rendered.getChannelData(0), rendered.sampleRate);
  return {
    file: new File([wav], "reference.wav", { type: "audio/wav" }),
    seconds: rendered.duration,
  };
}
