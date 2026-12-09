import { NextResponse } from "next/server";
import { errorResponse, fileUrl } from "@/lib/server/http";
import { JobError, MAX_UPLOAD_BYTES, jobs } from "@/lib/server/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > MAX_UPLOAD_BYTES + 64 * 1024) throw new JobError(`File exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit`, 413);
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new JobError("Expected multipart/form-data with a 'file' field", 400);
    }
    const file = form.get("file");
    if (!(file instanceof File)) throw new JobError("Missing 'file' field", 400);
    if (file.size > MAX_UPLOAD_BYTES) throw new JobError(`File exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit`, 413);

    const job = await jobs().create(new Uint8Array(await file.arrayBuffer()), file.name);
    return NextResponse.json(
      {
        job_id: job.id,
        upload_url: fileUrl(job.id, "input"),
        status: job.status,
        filename: job.filename,
        format: job.format,
        input: job.input,
        expires_at: job.expires_at,
      },
      { status: 201 },
    );
  } catch (e) {
    return errorResponse(e);
  }
}
