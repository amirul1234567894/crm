import { NextRequest, NextResponse } from "next/server";
import { requireOrg, getOrgCredentials } from "@/lib/tenant";
import { createAdminClient } from "@/lib/supabase/server";
import { getMediaInfo } from "@/lib/meta/whatsapp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACEHOLDER = /^\[(image|video|audio|document|sticker|attachment)\]$/i;
const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
  "video/mp4": "mp4", "video/3gpp": "3gp",
  "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr",
  "application/pdf": "pdf",
};

/**
 * WhatsApp media proxy: Meta theke live file ene dey, kothao store kore na.
 *   /api/media/<message-id>             -> browser e dekhay
 *   /api/media/<message-id>?download=1  -> device e download hoy
 */
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const guard = await requireOrg();
  if ("error" in guard) return NextResponse.json({ error: guard.error }, { status: guard.status });
  const { ctx } = guard;
  if (!UUID.test(params.id)) return NextResponse.json({ error: "Bad id." }, { status: 400 });

  const db = createAdminClient();
  const { data: msg } = await db
    .from("messages")
    .select("id, msg_type, body, media_url")
    .eq("id", params.id)
    .eq("org_id", ctx.orgId)
    .maybeSingle();
  if (!msg?.media_url) return NextResponse.json({ error: "No media on this message." }, { status: 404 });

  // Messenger / Instagram attachment: public CDN URL already save ache
  if (/^https:\/\//i.test(msg.media_url)) return NextResponse.redirect(msg.media_url);
  if (!/^\d{5,30}$/.test(msg.media_url)) return NextResponse.json({ error: "Bad media id." }, { status: 400 });

  const creds = await getOrgCredentials(ctx.orgId);
  const token = creds?.accessToken || creds?.pageToken;
  if (!token) return NextResponse.json({ error: "WhatsApp is not connected." }, { status: 500 });

  const info = await getMediaInfo(token, msg.media_url);
  if (!info) {
    return NextResponse.json(
      { error: "Media expired or not found. WhatsApp keeps media for about 30 days." },
      { status: 410 }
    );
  }

  let file: Response;
  try {
    file = await fetch(info.url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(50000),
    });
  } catch {
    return NextResponse.json({ error: "Could not reach WhatsApp." }, { status: 502 });
  }
  if (!file.ok || !file.body) return NextResponse.json({ error: "Could not fetch media." }, { status: 502 });

  const mime = (info.mime_type || file.headers.get("content-type") || "application/octet-stream").trim();
  const base = mime.split(";")[0].trim().toLowerCase();
  const ext = MIME_EXT[base] ?? "bin";

  let name = `${msg.msg_type}-${String(msg.id).slice(0, 8)}.${ext}`;
  const body = String(msg.body ?? "").trim();
  if (msg.msg_type === "document" && body && !PLACEHOLDER.test(body)) {
    name = body.includes(".") ? body.slice(0, 200) : `${body.slice(0, 190)}.${ext}`;
  }
  const asciiName = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "");

  const download = req.nextUrl.searchParams.get("download") === "1";
  const inlineOk =
    (base.startsWith("image/") && base !== "image/svg+xml") ||
    base.startsWith("video/") ||
    base.startsWith("audio/") ||
    base === "application/pdf";
  const disposition = download || !inlineOk ? "attachment" : "inline";

  const headers = new Headers({
    "Content-Type": mime,
    "Content-Disposition": `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff",
  });
  if (base !== "application/pdf") headers.set("Content-Security-Policy", "sandbox");
  const len = file.headers.get("content-length");
  if (len) headers.set("Content-Length", len);

  return new Response(file.body, { status: 200, headers });
}