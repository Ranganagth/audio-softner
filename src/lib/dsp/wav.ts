import type { AudioData } from "./audio";

export type BitDepth = 16 | 24 | 32;

/** Decodes PCM (8/16/24/32-bit int) and IEEE float (32/64-bit) WAV, incl. WAVE_FORMAT_EXTENSIBLE. */
export function decodeWav(buf: Uint8Array): AudioData {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (buf.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Not a RIFF/WAVE file");

  let offset = 12;
  let format = 0, numChannels = 0, sampleRate = 0, bitsPerSample = 0, blockAlign = 0;
  let dataOffset = -1, dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = tag(offset);
    let size = dv.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      format = dv.getUint16(body, true);
      numChannels = dv.getUint16(body + 2, true);
      sampleRate = dv.getUint32(body + 4, true);
      blockAlign = dv.getUint16(body + 12, true);
      bitsPerSample = dv.getUint16(body + 14, true);
      if (format === 0xfffe && size >= 40) format = dv.getUint16(body + 24, true);
    } else if (id === "data") {
      dataOffset = body;
      if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body;
      dataSize = size;
      break;
    }
    offset = body + size + (size & 1);
  }
  if (!numChannels || !sampleRate || !bitsPerSample) throw new Error("WAV file is missing a valid fmt chunk");
  if (dataOffset < 0) throw new Error("WAV file has no data chunk");
  if (format !== 1 && format !== 3) throw new Error(`Unsupported WAV encoding (format tag ${format})`);

  const bytes = bitsPerSample / 8;
  const frameBytes = blockAlign || bytes * numChannels;
  const frames = Math.floor(dataSize / frameBytes);
  const channels = Array.from({ length: numChannels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const p = dataOffset + i * frameBytes + c * bytes;
      let v: number;
      if (format === 3) {
        if (bitsPerSample === 32) v = dv.getFloat32(p, true);
        else if (bitsPerSample === 64) v = dv.getFloat64(p, true);
        else throw new Error(`Unsupported float bit depth ${bitsPerSample}`);
      } else if (bitsPerSample === 8) v = (buf[p] - 128) / 128;
      else if (bitsPerSample === 16) v = dv.getInt16(p, true) / 32768;
      else if (bitsPerSample === 24) {
        let x = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
        if (x & 0x800000) x |= ~0xffffff;
        v = x / 8388608;
      } else if (bitsPerSample === 32) v = dv.getInt32(p, true) / 2147483648;
      else throw new Error(`Unsupported PCM bit depth ${bitsPerSample}`);
      channels[c][i] = Number.isFinite(v) ? v : 0;
    }
  }
  return { sampleRate, channels };
}

/** Encodes WAV: 16/24-bit PCM (16-bit gets TPDF dither) or 32-bit IEEE float. */
export function encodeWav(audio: AudioData, bitDepth: BitDepth = 32): Buffer {
  const { sampleRate, channels } = audio;
  const nc = channels.length;
  const frames = nc ? channels[0].length : 0;
  const bytes = bitDepth / 8;
  const isFloat = bitDepth === 32;
  const dataSize = frames * nc * bytes;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(isFloat ? 3 : 1, 20);
  buf.writeUInt16LE(nc, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * nc * bytes, 28);
  buf.writeUInt16LE(nc * bytes, 32);
  buf.writeUInt16LE(bitDepth, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  let p = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nc; c++) {
      const s = channels[c][i];
      if (isFloat) buf.writeFloatLE(Number.isFinite(s) ? s : 0, p);
      else if (bitDepth === 16) {
        const dither = (Math.random() - Math.random()) / 32768;
        const v = Math.max(-1, Math.min(1, s + dither));
        buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), p);
      } else {
        const v = Math.max(-1, Math.min(1, s));
        buf.writeIntLE(Math.max(-8388608, Math.min(8388607, Math.round(v * 8388607))), p, 3);
      }
      p += bytes;
    }
  }
  return buf;
}
