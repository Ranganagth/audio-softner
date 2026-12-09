import type { AudioData } from "./audio";
import { decodeWav } from "./wav";

export type AudioFormat = "wav" | "mp3" | "flac" | "m4a";

/** Detects the container from magic bytes (file extensions are not trusted). */
export function detectFormat(buf: Uint8Array): AudioFormat | null {
  const s = (o: number, n: number) => String.fromCharCode(...buf.subarray(o, o + n));
  if (buf.length >= 12 && s(0, 4) === "RIFF" && s(8, 4) === "WAVE") return "wav";
  if (buf.length >= 4 && s(0, 4) === "fLaC") return "flac";
  if (buf.length >= 12 && s(4, 4) === "ftyp") return "m4a";
  if (buf.length >= 3 && s(0, 3) === "ID3") return "mp3";
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return "mp3";
  return null;
}

export async function decodeAudio(buf: Uint8Array): Promise<{ audio: AudioData; format: AudioFormat }> {
  const format = detectFormat(buf);
  if (!format) throw new Error("Unsupported or corrupted audio file. Accepted formats: WAV, MP3, FLAC, M4A.");
  let audio: AudioData;
  if (format === "wav") {
    audio = decodeWav(buf);
  } else if (format === "mp3") {
    const { MPEGDecoder } = await import("mpg123-decoder");
    const dec = new MPEGDecoder();
    await dec.ready;
    try {
      const r = dec.decode(buf);
      audio = { sampleRate: r.sampleRate, channels: r.channelData.map((c: Float32Array) => c.slice(0, r.samplesDecoded)) };
    } finally {
      dec.free();
    }
  } else if (format === "flac") {
    const { FLACDecoder } = await import("@wasm-audio-decoders/flac");
    const dec = new FLACDecoder();
    await dec.ready;
    try {
      const r = await dec.decodeFile(buf);
      audio = { sampleRate: r.sampleRate, channels: r.channelData.map((c: Float32Array) => c.slice(0, r.samplesDecoded)) };
    } finally {
      dec.free();
    }
  } else {
    const { default: decodeMp4 } = await import("@audio/decode-mp4");
    try {
      const decoded = await decodeMp4(buf);
      audio = { sampleRate: decoded.sampleRate, channels: decoded.channelData };
    } catch (e) {
      const detail = e instanceof Error ? e.message : "unknown decoding error";
      throw new Error(`Could not decode M4A audio: ${detail}`);
    }
  }
  if (!audio.channels.length || !audio.sampleRate || audio.channels[0].length === 0) {
    throw new Error("Audio file decoded to zero samples (corrupted or empty file).");
  }
  for (const ch of audio.channels) for (let i = 0; i < ch.length; i++) if (!Number.isFinite(ch[i])) ch[i] = 0;
  return { audio, format };
}
