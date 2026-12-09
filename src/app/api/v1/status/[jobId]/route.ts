import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/server/http";
import { jobs } from "@/lib/server/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ jobId: string }> }) {
  try {
    const { jobId } = await params;
    const job = await jobs().get(jobId);
    return NextResponse.json({
      job_id: job.id,
      status: job.status,
      progress: job.progress,
      stage: job.stage,
      queue_position: jobs().queuePosition(job.id),
      error: job.error ?? null,
    });
  } catch (e) {
    return errorResponse(e);
  }
}
