import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/server/http";
import { JobError, type PreviewOptions, jobs } from "@/lib/server/jobs";
import { resolveSettings } from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parsePreview(v: unknown): PreviewOptions | null {
  if (v === undefined || v === null || v === false) return null;
  if (v === true) return {};
  if (typeof v !== "object") throw new JobError("preview must be a boolean or { start_sec, duration_sec }", 400);
  const p = v as Record<string, unknown>;
  const num = (x: unknown, name: string) => {
    if (x === undefined || x === null) return undefined;
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0) throw new JobError(`preview.${name} must be a non-negative number`, 400);
    return x;
  };
  return { start_sec: num(p.start_sec, "start_sec"), duration_sec: num(p.duration_sec, "duration_sec") };
}

export async function POST(req: Request) {
  try {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      throw new JobError("Request body must be JSON", 400);
    }
    if (!body || typeof body !== "object" || typeof body.job_id !== "string") throw new JobError("job_id is required", 400);
    const settings = resolveSettings(body);
    const job = await jobs().submit(body.job_id, settings, parsePreview(body.preview));
    return NextResponse.json({ job_id: job.id, status: job.status, settings }, { status: 202 });
  } catch (e) {
    return errorResponse(e);
  }
}
