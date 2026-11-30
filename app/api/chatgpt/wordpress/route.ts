import { NextResponse } from "next/server";
import { assertSamyOsApiAuth } from "@/lib/server/samy-os-admin";
import { createWpDraft, deleteWpDraft, listWpContent, previewWp, publishWp, unpublishWp, WpError } from "@/lib/server/wordpress";

export const runtime = "nodejs";

/** POST { action: list | preview | create_draft | publish | unpublish | delete_draft, ... } — Bearer ASSISTANT_API_KEY. */
export async function POST(request: Request) {
  try {
    assertSamyOsApiAuth(request);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) throw new WpError("JSON inválido", 400, "invalid_json");
    switch (body.action) {
      case "list": return NextResponse.json(await listWpContent(body));
      case "preview": return NextResponse.json(await previewWp(body));
      case "create_draft": return NextResponse.json(await createWpDraft(body));
      case "publish": return NextResponse.json(await publishWp(body));
      case "unpublish": return NextResponse.json(await unpublishWp(body));
      case "delete_draft": return NextResponse.json(await deleteWpDraft(body));
      default: throw new WpError("action debe ser list, preview, create_draft, publish, unpublish o delete_draft", 400, "invalid_action");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
    if (error instanceof WpError) return NextResponse.json({ ok: false, error: error.code, message: error.message, hint: error.hint ?? null }, { status: error.status });
    console.error("[wordpress]", error instanceof Error ? error.message.slice(0, 200) : "unknown");
    return NextResponse.json({ ok: false, error: "internal_error" }, { status: 500 });
  }
}
