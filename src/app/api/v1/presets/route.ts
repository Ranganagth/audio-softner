import { NextResponse } from "next/server";
import { FIXES, MODES, PRESETS } from "@/lib/settings";

export function GET() {
  return NextResponse.json({ modes: MODES, fixes: FIXES, presets: PRESETS });
}
