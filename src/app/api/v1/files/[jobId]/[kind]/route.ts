import { promises as fs } from "node:fs";
import { errorResponse } from "@/lib/server/http";
import { JobError, jobs } from "@/lib/server/jobs";
import { RESULT_KINDS, type ResultKind, audioPath, readAudio } from "@/lib/server/storage";
import { resample } from "@/lib/dsp/resample";
import { type BitDepth, encodeWav } from "@/lib/dsp/wav";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BIT_DEPTHS: BitDepth[] = [16, 24, 32];
const SAMPLE_RATES = [22050, 32000, 44100, 48000, 88200, 96000];

/**
 * Serves an audio artifact. Optional export query params:
 *   bitDepth=16|24|32 (default 32-bit float), sampleRate=22050..96000, download=1
 */
export async function GET(req: Request, { params }: { params: Promise<{ jobId: string; kind: string }> }) {
  try {
    const { jobId, kind } = await params;
    if (!RESULT_KINDS.includes(kind as ResultKind)) throw new JobError(`Unknown file kind "${kind}"`, 404);
    const job = await jobs().get(jobId);
    if (kind !== "input" && !job.result) throw new JobError("Results not available yet", 409);

    const url = new URL(req.url);
    const bitDepth = Number(url.searchParams.get("bitDepth") ?? 32) as BitDepth;
    if (!BIT_DEPTHS.includes(bitDepth)) throw new JobError(`bitDepth must be one of ${BIT_DEPTHS.join(", ")}`, 400);
    const srParam = url.searchParams.get("sampleRate");
    const sampleRate = srParam ? Number(srParam) : null;
    if (sampleRate !== null && !SAMPLE_RATES.includes(sampleRate)) {
      throw new JobError(`sampleRate must be one of ${SAMPLE_RATES.join(", ")}`, 400);
    }

    let body: Buffer;
    if (bitDepth === 32 && (sampleRate === null || sampleRate === 44100)) {
      body = await fs.readFile(audioPath(jobId, kind as ResultKind));
    } else {
      const audio = await readAudio(jobId, kind as ResultKind);
      const sr = sampleRate ?? audio.sampleRate;
      const channels = sr === audio.sampleRate ? audio.channels : audio.channels.map((c) => resample(c, audio.sampleRate, sr));
      body = encodeWav({ sampleRate: sr, channels }, bitDepth);
    }

    const base = job.filename.replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_") || "audio";
    const name = `${base}_${kind}${job.result?.is_preview && kind !== "input" ? "_preview" : ""}.wav`;
    const headers = new Headers({
      "Content-Type": "audio/wav",
      "Content-Length": String(body.byteLength),
      "Cache-Control": "private, no-cache",
    });
    if (url.searchParams.get("download") === "1") headers.set("Content-Disposition", `attachment; filename="${name}"`);
    return new Response(new Uint8Array(body), { headers });
  } catch (e) {
    return errorResponse(e);
  }
}
