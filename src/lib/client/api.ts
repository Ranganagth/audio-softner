import type { ProcessingMetadata } from "../dsp/pipeline";
import type { Mode, Preset, TargetedFixes } from "../settings";

export interface UploadResponse {
  job_id: string;
  upload_url: string;
  status: string;
  filename: string;
  format: string;
  input: { sample_rate: number; channels: number; duration_sec: number };
  expires_at: string;
}

export interface StatusResponse {
  job_id: string;
  status: "uploaded" | "queued" | "processing" | "complete" | "failed";
  progress: number;
  stage: string;
  queue_position: number | null;
  error: string | null;
}

export interface ResultsResponse {
  job_id: string;
  original_url: string;
  cleaned_url: string;
  difference_url: string;
  is_preview: boolean;
  preview_start_sec: number | null;
  processing_metadata: ProcessingMetadata;
}

export interface ProcessRequest {
  job_id: string;
  mode: Mode;
  preset: Preset;
  targeted_fixes?: TargetedFixes;
  strength: number;
  section_adaptive: boolean;
  preview?: { start_sec?: number; duration_sec?: number } | null;
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`);
  return body as T;
}

export const api = {
  upload(file: File): Promise<UploadResponse> {
    const fd = new FormData();
    fd.append("file", file);
    return fetch("/api/v1/upload", { method: "POST", body: fd }).then((r) => json<UploadResponse>(r));
  },
  process(req: ProcessRequest) {
    return fetch("/api/v1/process", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    }).then((r) => json<{ job_id: string; status: string }>(r));
  },
  status(jobId: string) {
    return fetch(`/api/v1/status/${jobId}`, { cache: "no-store" }).then((r) => json<StatusResponse>(r));
  },
  results(jobId: string) {
    return fetch(`/api/v1/results/${jobId}`, { cache: "no-store" }).then((r) => json<ResultsResponse>(r));
  },
  remove(jobId: string) {
    return fetch(`/api/v1/jobs/${jobId}`, { method: "DELETE" }).then((r) => json<{ deleted: boolean }>(r));
  },
};

/** Appends query params to an API file URL (which may already carry a cache-busting ?v=). */
export function withParams(url: string, params: Record<string, string | number>): string {
  const u = new URL(url, "http://local");
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  return u.pathname + u.search;
}
