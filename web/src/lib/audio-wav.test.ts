import { describe, expect, it } from "vitest";

import { encodePcmWav } from "./audio-wav";

function blobBytes(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

function parseWav(blob: Blob) {
  return blobBytes(blob).then((buffer) => {
    const view = new DataView(buffer);
    const ascii = (offset: number, length: number) =>
      Array.from({ length }, (_, index) =>
        String.fromCharCode(view.getUint8(offset + index)),
      ).join("");
    return {
      riff: ascii(0, 4),
      wave: ascii(8, 4),
      fmt: ascii(12, 4),
      format: view.getUint16(20, true),
      channels: view.getUint16(22, true),
      sampleRate: view.getUint32(24, true),
      bits: view.getUint16(34, true),
      data: ascii(36, 4),
      dataSize: view.getUint32(40, true),
      samples: Array.from(
        { length: (buffer.byteLength - 44) / 2 },
        (_, index) => view.getInt16(44 + index * 2, true),
      ),
    };
  });
}

describe("encodePcmWav", () => {
  it("writes a mono 16-bit PCM WAV header", async () => {
    const wav = await parseWav(
      encodePcmWav(new Float32Array([0, 0.5]), 24_000),
    );

    expect(wav.riff).toBe("RIFF");
    expect(wav.wave).toBe("WAVE");
    expect(wav.fmt).toBe("fmt ");
    expect(wav.format).toBe(1);
    expect(wav.channels).toBe(1);
    expect(wav.sampleRate).toBe(24_000);
    expect(wav.bits).toBe(16);
    expect(wav.data).toBe("data");
    expect(wav.dataSize).toBe(4);
  });

  it("clamps samples and keeps silence at zero", async () => {
    const wav = await parseWav(
      encodePcmWav(new Float32Array([0, 2, -2, -1]), 24_000),
    );

    expect(wav.samples).toEqual([0, 32767, -32768, -32768]);
  });
});
