import { NextRequest, NextResponse } from "next/server";
import { requireOrg, getOrgCredentials, checkSendCap, getConnectionBlockReason, markConnectionInvalidOnAuthError } from "@/lib/tenant";
import { createAdminClient } from "@/lib/supabase/server";
import { uploadMedia, sendMedia, type WaMediaKind } from "@/lib/meta/whatsapp";
import { limits } from "@/lib/ratelimit";
import { sanitizeProviderError, jsonError } from "@/lib/errors";
import { emitEvent } from "@/lib/events";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

// Vercel er request limit 4.5 MB -- tai 4.4 MB
const MAX_BYTES = Math.floor(4.4 * 1024 * 1024);

const EXT_MIME: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  mp4: "video/mp4", "3gp": "video/3gpp",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", amr: "audio/amr", ogg: "audio/ogg", opus: "audio/ogg",
  pdf: "application/pdf", txt: "text/plain",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function resolveMime(type: string, name: string): string {
  if (type && type !== "application/octet-stream") return type;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return EXT_MIME[ext] ?? "application/octet-stream";
}

/** WhatsApp image shudhu jpeg/png, video mp4/3gp. Baki sob document hishebe jay. */
function kindFor(mime: string): WaMediaKind {
  const m = mime.split(";")[0].trim().toLowerCase();
  if (m === "image/jpeg" || m === "image/png") return "image";
  if (m === "video/mp4" || m === "video/3gpp") return "video";
  if (["audio/aac", "audio/mp4", "audio/mpeg", "audio/amr", "audio/ogg"].includes(m)) return "audio";
  return "document";
}

export async function POST(req: NextRequest) {
  const guard = await requireOrg();
  if ("error" in guard) return jsonError(guard.error, guard.status);
  const { ctx } = guard;

  const rl = await limits.send(ctx.orgId);
  if (!rl.success) return jsonError("Too many messages. Wait a minute.", 429);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonError("Invalid upload.", 400);
  }
  const conversationId = String(form.get("conversationId") ?? "");
  const caption = String(form.get("caption") ?? "").trim().slice(0, 1024);
  const file = form.get("file");
  if (!conversationId || !file || typeof file === "string") return jsonError("File and conversation are required.");
  if (file.size === 0) return jsonError("The file is empty.");
  if (file.size > MAX_BYTES) return jsonError("File is too large. The limit is 4.4 MB.", 413);

  const filename = (file.name || "file").slice(0, 240);
  const mime = resolveMime(file.type, filename);
  const kind = kindFor(mime);

  const db = createAdminClient();
  const { data: conv } = await db
    .from("conversations")
    .select("*, leads(*)")
    .eq("id", conversationId)
    .eq("org_id", ctx.orgId)
    .maybeSingle();
  if (!conv) return jsonError("Conversation not found.", 404);
  const lead = conv.leads as any;

  if (lead?.is_blocked) return jsonError("This contact is blocked. Unblock to reply.", 409);
  if (!lead?.opt_in) return jsonError("This contact opted out of messages.", 409);
  if (conv.channel !== "whatsapp") return jsonError("Attachments are only supported on WhatsApp right now.", 409);

  if (
    conv.claimed_by &&
    conv.claimed_by !== ctx.userId &&
    conv.claimed_at &&
    new Date(conv.claimed_at).getTime() > Date.now() - 90_000
  ) {
    const { data: who } = await db.from("profiles").select("full_name, email").eq("id", conv.claimed_by).maybeSingle();
    return jsonError(`${who?.full_name || who?.email || "Another teammate"} is replying to this conversation.`, 423);
  }

  const windowOpen = conv.window_expires_at && new Date(conv.window_expires_at).getTime() > Date.now();
  if (!windowOpen) return jsonError("The 24-hour window has closed. Send an approved template instead.", 409);

  const creds = await getOrgCredentials(ctx.orgId);
  if (!creds) return jsonError("Workspace is not configured.", 500);
  const blockReason = await getConnectionBlockReason(ctx.orgId);
  if (blockReason) return jsonError(blockReason, 409);
  const cap = await checkSendCap(ctx.orgId, creds.dailySendCap, creds.businessHours.tz);
  if (!cap.allowed) return jsonError(`Daily send limit reached (${cap.cap}). Try again tomorrow.`, 429);

  const to = lead?.channel_uid || lead?.phone || "";
  const body = caption || (kind === "document" ? filename : `[${kind}]`);
  const wa = { phoneNumberId: creds.waPhoneNumberId, accessToken: creds.accessToken };

  let mediaId = "";
  let providerId = "";
  try {
    mediaId = await uploadMedia(wa, file, mime, filename);
    providerId = await sendMedia(wa, to, kind, mediaId, { caption, filename });
  } catch (err) {
    markConnectionInvalidOnAuthError(ctx.orgId, err);
    const errMsg = sanitizeProviderError(err, ctx.orgId);
    await db.from("messages").insert({
      org_id: ctx.orgId, conversation_id: conversationId, direction: "out",
      body, msg_type: kind, media_url: mediaId || null,
      status: "failed", failed_at: new Date().toISOString(),
      error_text: errMsg, is_automated: false, sender_id: ctx.userId, source: "manual_agent",
    });
    return jsonError(errMsg, 400);
  }

  const { data: msg } = await db.from("messages").insert({
    org_id: ctx.orgId, conversation_id: conversationId, direction: "out",
    body, msg_type: kind, media_url: mediaId,
    provider_msg_id: providerId, status: "sent",
    is_automated: false, sender_id: ctx.userId, source: "manual_agent",
  }).select().single();

  if (msg) {
    await emitEvent({
      orgId: ctx.orgId, eventType: "message.sent",
      eventId: `msg-sent:${msg.id}`,
      conversationId, messageId: msg.id, source: "manual_agent",
      data: { body: body.slice(0, 200), msg_type: kind },
    });
  }

  const convPatch: Record<string, unknown> = {
    last_message_at: new Date().toISOString(),
    last_message_text: body.slice(0, 200),
    unread_count: 0,
  };
  if (!conv.first_response_at && conv.first_inbound_at) convPatch.first_response_at = new Date().toISOString();
  if (conv.status === "pending") convPatch.status = "open";
  if (!conv.assigned_to) convPatch.assigned_to = ctx.userId;
  await db.from("conversations").update(convPatch).eq("id", conversationId);

  const leadPatch: Record<string, unknown> = { last_activity_at: new Date().toISOString() };
  const { data: leadForTakeover } = await db.from("leads")
    .select("automation_state").eq("id", conv.lead_id).maybeSingle();
  let isHumanTakeover = false;
  if (leadForTakeover && ["active", "waiting"].includes(leadForTakeover.automation_state)) {
    leadPatch.automation_state = "human_handoff";
    leadPatch.automation_stopped_at = new Date().toISOString();
    leadPatch.stop_reason = "Agent manually replied (human takeover).";
    isHumanTakeover = true;
  }
  await db.from("leads").update(leadPatch).eq("id", conv.lead_id);
  if (isHumanTakeover) {
    await emitEvent({
      orgId: ctx.orgId, eventType: "conversation.human_takeover",
      eventId: `human-takeover:${conv.lead_id}:${new Date().toISOString().slice(0, 16)}`,
      leadId: conv.lead_id, conversationId, source: "manual_agent",
      data: {},
    });
  }

  return NextResponse.json({ ok: true, message: msg });
}