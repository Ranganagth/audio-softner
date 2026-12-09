import { durationSec, loudestWindowStart, sliceAudio, type AudioData } from "../dsp/audio";
import { decodeAudio, type AudioFormat } from "../dsp/decode";
import { preprocess, runPipeline, type PipelineResult } from "../dsp/pipeline";
import { resample } from "../dsp/resample";
import { encodeWav, type BitDepth } from "../dsp/wav";
import type { ProcessSettings } from "../settings";

export type WorkerRequest =
  | { id: number; type: "load"; bytes: ArrayBuffer }
  | { id: number; type: "process"; settings: ProcessSettings; preview: boolean; start: number | null }
  | { id: number; type: "export"; kind: "original" | "cleaned" | "difference"; bitDepth: BitDepth; sampleRate: number };

export type WorkerResponse =
  | { id: number; type: "loaded"; audio: AudioData; format: AudioFormat; originalSampleRate: number }
  | { id: number; type: "progress"; progress: number; stage: string }
  | { id: number; type: "processed"; result: PipelineResult; isPreview: boolean; previewStart: number | null }
  | { id: number; type: "exported"; bytes: ArrayBuffer }
  | { id: number; type: "error"; message: string };

let input: AudioData | null = null;
let output: PipelineResult | null = null;

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  const send = (response: WorkerResponse, transfer: Transferable[] = []) => self.postMessage(response, { transfer });
  try {
    if (request.type === "load") {
      const decoded = await decodeAudio(new Uint8Array(request.bytes));
      if (durationSec(decoded.audio) > 15 * 60) throw new Error("Audio longer than 15 minutes is not supported.");
      input = preprocess(decoded.audio);
      output = null;
      send({ id: request.id, type: "loaded", audio: input, format: decoded.format, originalSampleRate: decoded.audio.sampleRate });
    } else if (request.type === "process") {
      if (!input) throw new Error("Choose an audio file first.");
      const start = request.preview
        ? Math.max(0, Math.min(request.start ?? loudestWindowStart(input, 10), Math.max(0, durationSec(input) - 10)))
        : null;
      const audio = start === null ? input : sliceAudio(input, start, 10);
      output = await runPipeline(audio, request.settings, (progress, stage) =>
        send({ id: request.id, type: "progress", progress, stage }));
      send({ id: request.id, type: "processed", result: output, isPreview: request.preview, previewStart: start });
    } else {
      if (!output) throw new Error("Process the audio before exporting.");
      const audio = output[request.kind];
      const channels = audio.sampleRate === request.sampleRate
        ? audio.channels
        : audio.channels.map((channel) => resample(channel, audio.sampleRate, request.sampleRate));
      const bytes = encodeWav({ sampleRate: request.sampleRate, channels }, request.bitDepth);
      send({ id: request.id, type: "exported", bytes: bytes.buffer }, [bytes.buffer]);
    }
  } catch (error) {
    send({ id: request.id, type: "error", message: error instanceof Error ? error.message : "Audio processing failed." });
  }
};
