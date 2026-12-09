import { NextResponse } from "next/server";
import { errorResponse, fileUrl } from "@/lib/server/http";
import { JobError, jobs } from "@/lib/server/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ jobId: string }> }) {
  try {
    const { jobId } = await params;
    const job = await jobs().get(jobId);
    if (!job.result) throw new JobError(`No results available (status: ${job.status})`, 409);
    const v = encodeURIComponent(job.result.completed_at);
    return NextResponse.json({
      job_id: job.id,
      status: job.status,
      original_url: `${fileUrl(job.id, "original")}?v=${v}`,
      cleaned_url: `${fileUrl(job.id, "cleaned")}?v=${v}`,
      difference_url: `${fileUrl(job.id, "difference")}?v=${v}`,
      is_preview: job.result.is_preview,
      preview_start_sec: job.result.preview_start_sec,
      processing_metadata: job.result.metadata,
    });
  } catch (e) {
    return errorResponse(e);
  }
}
