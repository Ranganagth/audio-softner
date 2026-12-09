import { NextResponse } from "next/server";
import { JobError } from "./jobs";
import { SettingsError } from "../settings";

export function errorResponse(e: unknown): NextResponse {
  if (e instanceof JobError) return NextResponse.json({ error: e.message }, { status: e.status });
  if (e instanceof SettingsError) return NextResponse.json({ error: e.message }, { status: 400 });
  console.error(e);
  return NextResponse.json({ error: "Internal server error" }, { status: 500 });
}

export const fileUrl = (jobId: string, kind: string) => `/api/v1/files/${jobId}/${kind}`;
