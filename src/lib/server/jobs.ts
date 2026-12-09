import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { type AudioData, durationSec, loudestWindowStart, sliceAudio } from "../dsp/audio";
import { decodeAudio, type AudioFormat } from "../dsp/decode";
import { type ProcessingMetadata, preprocess, runPipeline } from "../dsp/pipeline";
import type { ProcessSettings } from "../settings";
import { STORAGE_DIR, isValidJobId, jobDir, readAudio, removeJobDir, writeAudio } from "./storage";

export type JobStatus = "uploaded" | "queued" | "processing" | "complete" | "failed";

export interface PreviewOptions {
  start_sec?: number;
  duration_sec?: number;
}

export interface Job {
  id: string;
  status: JobStatus;
  progress: number;
  stage: string;
  filename: string;
  format: AudioFormat;
  size_bytes: number;
  input: { sample_rate: number; channels: number; duration_sec: number };
  created_at: string;
  updated_at: string;
  expires_at: string;
  error?: string;
  settings?: ProcessSettings;
  preview?: { start_sec: number; duration_sec: number } | null;
  pending_preview?: PreviewOptions | null;
  result?: { metadata: ProcessingMetadata; is_preview: boolean; preview_start_sec: number | null; completed_at: string } | null;
}

export class JobError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB ?? 100) * 1024 * 1024;
export const RETENTION_DAYS = Number(process.env.RETENTION_DAYS ?? 15);
const CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? 1));
const MAX_DURATION_SEC = Number(process.env.MAX_DURATION_SEC ?? 15 * 60);
const DEFAULT_PREVIEW_SEC = 10;

/**
 * In-process job manager: persists job metadata as JSON next to the audio files, runs a FIFO
 * queue with bounded concurrency, and sweeps expired jobs. A single instance lives on
 * globalThis so all route handlers (and dev hot-reloads) share it.
 */
class JobManager {
  private jobs = new Map<string, Job>();
  private queue: string[] = [];
  private running = 0;
  readonly ready: Promise<void>;

  constructor() {
    this.ready = this.load();
    const sweep = setInterval(() => void this.sweepExpired(), 60 * 60 * 1000);
    sweep.unref?.();
  }

  private async load() {
    await fs.mkdir(STORAGE_DIR, { recursive: true });
    for (const id of await fs.readdir(STORAGE_DIR)) {
      if (!isValidJobId(id)) continue;
      try {
        const job = JSON.parse(await fs.readFile(path.join(jobDir(id), "job.json"), "utf8")) as Job;
        if (job.status === "queued" || job.status === "processing") {
          job.status = "failed";
          job.error = "Processing was interrupted by a server restart. Please resubmit.";
        }
        this.jobs.set(id, job);
      } catch {
        // Incomplete upload directory — ignore; it will be removed by the sweeper when stale.
      }
    }
    await this.sweepExpired();
  }

  private async persist(job: Job) {
    job.updated_at = new Date().toISOString();
    const file = path.join(jobDir(job.id), "job.json");
    await fs.writeFile(`${file}.tmp`, JSON.stringify(job, null, 2));
    await fs.rename(`${file}.tmp`, file);
  }

  async get(id: string): Promise<Job> {
    await this.ready;
    const job = isValidJobId(id) ? this.jobs.get(id) : undefined;
    if (!job) throw new JobError("Job not found", 404);
    return job;
  }

  async create(file: Uint8Array, filename: string): Promise<Job> {
    await this.ready;
    if (file.byteLength === 0) throw new JobError("Uploaded file is empty", 400);
    if (file.byteLength > MAX_UPLOAD_BYTES) throw new JobError(`File exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit`, 413);

    let decoded: { audio: AudioData; format: AudioFormat };
    try {
      decoded = await decodeAudio(file);
    } catch (e) {
      throw new JobError(e instanceof Error ? e.message : "Could not decode audio", 415);
    }
    const dur = durationSec(decoded.audio);
    if (dur > MAX_DURATION_SEC) throw new JobError(`Audio longer than ${MAX_DURATION_SEC / 60} minutes is not supported`, 413);

    const id = randomUUID();
    const now = new Date();
    const job: Job = {
      id,
      status: "uploaded",
      progress: 0,
      stage: "uploaded",
      filename: path.basename(filename || "audio").slice(0, 200),
      format: decoded.format,
      size_bytes: file.byteLength,
      input: { sample_rate: decoded.audio.sampleRate, channels: decoded.audio.channels.length, duration_sec: dur },
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      expires_at: new Date(now.getTime() + RETENTION_DAYS * 86400_000).toISOString(),
      result: null,
    };
    await fs.mkdir(jobDir(id), { recursive: true });
    await fs.writeFile(path.join(jobDir(id), `source.${decoded.format}`), file);
    // Store the decoded input in the processing format so all outputs align sample-for-sample.
    await writeAudio(id, "input", preprocess(decoded.audio));
    this.jobs.set(id, job);
    await this.persist(job);
    return job;
  }

  async submit(id: string, settings: ProcessSettings, preview: PreviewOptions | null): Promise<Job> {
    const job = await this.get(id);
    if (job.status === "queued" || job.status === "processing") throw new JobError("Job is already being processed", 409);
    job.status = "queued";
    job.progress = 0;
    job.stage = "queued";
    job.error = undefined;
    job.settings = settings;
    job.pending_preview = preview;
    await this.persist(job);
    this.queue.push(id);
    this.pump();
    return job;
  }

  queuePosition(id: string): number | null {
    const i = this.queue.indexOf(id);
    return i < 0 ? null : i + 1;
  }

  private pump() {
    while (this.running < CONCURRENCY && this.queue.length) {
      const id = this.queue.shift()!;
      this.running++;
      void this.execute(id).finally(() => { this.running--; this.pump(); });
    }
  }

  private async execute(id: string) {
    const job = this.jobs.get(id);
    if (!job || !job.settings) return;
    job.status = "processing";
    job.stage = "loading";
    job.progress = 1;
    await this.persist(job);
    try {
      let audio = await readAudio(id, "input");
      let previewInfo: { start_sec: number; duration_sec: number } | null = null;
      if (job.pending_preview) {
        const dur = Math.min(30, Math.max(1, job.pending_preview.duration_sec ?? DEFAULT_PREVIEW_SEC));
        const start = job.pending_preview.start_sec ?? loudestWindowStart(audio, dur);
        const clampedStart = Math.max(0, Math.min(start, Math.max(0, durationSec(audio) - dur)));
        audio = sliceAudio(audio, clampedStart, dur);
        previewInfo = { start_sec: clampedStart, duration_sec: durationSec(audio) };
      }
      const result = await runPipeline(audio, job.settings, (progress, stage) => {
        job.progress = Math.min(99, progress);
        job.stage = stage;
      });
      if (!this.jobs.has(id)) return; // deleted while processing
      job.stage = "saving";
      await writeAudio(id, "original", result.original);
      await writeAudio(id, "cleaned", result.cleaned);
      await writeAudio(id, "difference", result.difference);
      job.result = {
        metadata: result.metadata,
        is_preview: !!previewInfo,
        preview_start_sec: previewInfo?.start_sec ?? null,
        completed_at: new Date().toISOString(),
      };
      job.preview = previewInfo;
      job.status = "complete";
      job.progress = 100;
      job.stage = "complete";
    } catch (e) {
      console.error(`[job ${id}] processing failed`, e);
      job.status = "failed";
      job.stage = "failed";
      job.error = e instanceof Error ? e.message : "Processing failed";
    }
    job.pending_preview = null;
    if (this.jobs.has(id)) await this.persist(job).catch(() => {});
  }

  async delete(id: string): Promise<void> {
    await this.get(id);
    this.jobs.delete(id);
    this.queue = this.queue.filter((q) => q !== id);
    await removeJobDir(id);
  }

  async sweepExpired(): Promise<number> {
    const now = Date.now();
    let removed = 0;
    for (const job of [...this.jobs.values()]) {
      if (new Date(job.expires_at).getTime() < now && job.status !== "processing") {
        this.jobs.delete(job.id);
        await removeJobDir(job.id).catch(() => {});
        removed++;
      }
    }
    return removed;
  }
}

const g = globalThis as unknown as { __audioJobManager?: JobManager };
export function jobs(): JobManager {
  g.__audioJobManager ??= new JobManager();
  return g.__audioJobManager;
}
