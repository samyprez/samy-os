import { NextResponse } from "next/server";
import { assertSamyOsApiAuth } from "@/lib/server/samy-os-admin";
import { runWordPress, WpError } from "@/lib/server/wordpress";

export const runtime = "nodejs";

/** POST { action: list | preview | create_draft | publish | unpublish | delete_draft, ... } — Bearer ASSISTANT_API_KEY. */
export async function POST(request: Request) {
  try {
    assertSamyOsApiAuth(request);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) throw new WpError("JSON inválido", 400, "invalid_json");
    return NextResponse.json(await runWordPress(body));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
    if (error instanceof WpError) return NextResponse.json({ ok: false, error: error.code, message: error.message, hint: error.hint ?? null }, { status: error.status });
    console.error("[wordpress]", error instanceof Error ? error.message.slice(0, 200) : "unknown");
    return NextResponse.json({ ok: false, error: "internal_error" }, { status: 500 });
  }
}
