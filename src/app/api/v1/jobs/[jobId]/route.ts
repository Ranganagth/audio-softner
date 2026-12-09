import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/server/http";
import { jobs } from "@/lib/server/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ jobId: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  try {
    const job = await jobs().get((await params).jobId);
    const { pending_preview: _pending, ...publicJob } = job;
    return NextResponse.json(publicJob);
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(_req: Request, { params }: Ctx) {
  try {
    const { jobId } = await params;
    await jobs().delete(jobId);
    return NextResponse.json({ job_id: jobId, deleted: true });
  } catch (e) {
    return errorResponse(e);
  }
}
