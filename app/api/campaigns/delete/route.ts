import { NextRequest, NextResponse } from "next/server";
import { requireOrg } from "@/lib/tenant";
import { createAdminClient } from "@/lib/supabase/server";
import { parseBody, campaignSend } from "@/lib/schemas";
import { jsonError } from "@/lib/errors";

export const dynamic = "force-dynamic";

/**
 * Deletes a campaign and its recipient rows. Messages that were already sent
 * stay in the inbox (the messages table is not touched).
 * A campaign that is currently running must be paused or cancelled first.
 */
export async function POST(req: NextRequest) {
  const guard = await requireOrg({ manager: true });
  if ("error" in guard) return jsonError(guard.error, guard.status);
  const { ctx } = guard;

  const parsed = parseBody(campaignSend, await req.json().catch(() => null));
  if (!parsed.ok) return jsonError(parsed.error);
  const { campaignId } = parsed.data;

  const db = createAdminClient();
  const { data: campaign } = await db.from("campaigns")
    .select("id, name, status")
    .eq("id", campaignId).eq("org_id", ctx.orgId).maybeSingle();
  if (!campaign) return jsonError("Campaign not found.", 404);
  if (campaign.status === "running") {
    return jsonError("This campaign is running. Pause or cancel it first, then delete.", 409);
  }

  const { error: recErr } = await db.from("campaign_recipients")
    .delete().eq("campaign_id", campaignId).eq("org_id", ctx.orgId);
  if (recErr) return jsonError("Could not delete the campaign's recipients: " + recErr.message, 500);

  const { error: delErr } = await db.from("campaigns")
    .delete().eq("id", campaignId).eq("org_id", ctx.orgId);
  if (delErr) return jsonError("Could not delete the campaign: " + delErr.message, 500);

  await db.from("activity_log").insert({
    org_id: ctx.orgId, actor: ctx.userId, action: "broadcast_deleted",
    entity: "campaign", entity_id: campaignId, detail: { name: campaign.name },
  });

  return NextResponse.json({ ok: true });
}
