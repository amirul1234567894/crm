/**
 * WhatsApp Cloud API — send helpers.
 * Sob call e 15s timeout (audit M-13 fix).
 */

const GRAPH = "https://graph.facebook.com/v21.0";

export interface WaCreds {
  phoneNumberId: string;
  businessId?: string;
  accessToken: string;
}

async function graphPost(path: string, token: string, payload: unknown): Promise<any> {
  const res = await fetch(`${GRAPH}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Meta API error ${res.status}`;
    const err = new Error(msg) as Error & { code?: number };
    err.code = data?.error?.code;
    throw err;
  }
  return data;
}

/** Free-form text (24h window er moddhe). Returns provider message id. */
export async function sendText(creds: WaCreds, to: string, text: string): Promise<string> {
  if (!creds.phoneNumberId || !creds.accessToken)
    throw new Error("WhatsApp is not connected. Add credentials on the Settings page.");
  const data = await graphPost(`${creds.phoneNumberId}/messages`, creds.accessToken, {
    messaging_product: "whatsapp",
    to,
    type: "text",
    text: { body: text.slice(0, 4096), preview_url: true },
  });
  return data?.messages?.[0]?.id ?? "";
}

/** Approved template — window er baire ekmatro rasta. */
export async function sendTemplate(
  creds: WaCreds,
  to: string,
  templateName: string,
  language: string,
  bodyParams: string[] = [],
  header?: TemplateHeaderMedia | null
): Promise<string> {
  const components: any[] = [];
  // Media header (image / video / document) must be supplied on every send.
  if (header && (header.id || header.link)) {
    const media = header.id ? { id: header.id } : { link: header.link };
    components.push({ type: "header", parameters: [{ type: header.kind, [header.kind]: media }] });
  }
  if (bodyParams.length > 0) {
    components.push({ type: "body", parameters: bodyParams.map((t) => ({ type: "text", text: t })) });
  }
  const data = await graphPost(creds.phoneNumberId + "/messages", creds.accessToken, {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name: templateName,
      language: { code: language || "en" },
      components: components.length > 0 ? components : undefined,
    },
  });
  return data?.messages?.[0]?.id ?? "";
}

/** Inbound message read mark (blue tick) — read status feature. */
export async function markRead(creds: WaCreds, providerMsgId: string): Promise<void> {
  if (!providerMsgId) return;
  await graphPost(`${creds.phoneNumberId}/messages`, creds.accessToken, {
    messaging_product: "whatsapp",
    status: "read",
    message_id: providerMsgId,
  }).catch(() => {});
}

/**
 * Phone normalise. BD: 01XXXXXXXXX → 8801XXXXXXXXX.
 * Onno country: + / 00 soriye digits rakhe (E.164 already dile untouched).
 */
/**
 * Phase 3, Section 5: read-only credential/asset check -- fetches the
 * phone number's own metadata (never sends a message) so "Test Connection"
 * can verify the access token + phone_number_id are actually valid and
 * belong to this WhatsApp Business Account, without any side effects.
 */
export async function testWhatsAppConnection(creds: WaCreds): Promise<{
  ok: boolean; displayNumber?: string; qualityRating?: string; error?: string; errorCode?: number;
}> {
  if (!creds.phoneNumberId || !creds.accessToken) {
    return { ok: false, error: "WhatsApp phone number ID or access token is not set." };
  }
  try {
    const res = await fetch(
      `${GRAPH}/${creds.phoneNumberId}?fields=display_phone_number,quality_rating`,
      { headers: { Authorization: `Bearer ${creds.accessToken}` }, signal: AbortSignal.timeout(15000) }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data?.error?.message || `Meta API error ${res.status}`, errorCode: data?.error?.code };
    }
    return { ok: true, displayNumber: data?.display_phone_number, qualityRating: data?.quality_rating };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Network error contacting Meta." };
  }
}

export function normalisePhone(input: string): string {
  let d = String(input || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (d.startsWith("00")) d = d.slice(2);
  if (/^01\d{9}$/.test(d)) d = "88" + d; // BD local
  return d;
}


/* ==========================================================================
   Media (image / video / audio / document) -- Supabase e kichu save hoy na
   ========================================================================== */

export type WaMediaKind = "image" | "video" | "audio" | "document";

/** File Meta te upload kore media id ferot dey. */
export async function uploadMedia(creds: WaCreds, file: Blob, mimeType: string, filename: string): Promise<string> {
  if (!creds.phoneNumberId || !creds.accessToken)
    throw new Error("WhatsApp is not connected. Add credentials on the Settings page.");
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mimeType);
  form.append("file", file, filename);
  const res = await fetch(`${GRAPH}/${creds.phoneNumberId}/media`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.accessToken}` },
    body: form,
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.id) {
    const err = new Error(data?.error?.message || `Media upload failed (${res.status})`) as Error & { code?: number };
    err.code = data?.error?.code;
    throw err;
  }
  return String(data.id);
}

/** Upload kora media id diye message pathay. Returns provider message id. */
export async function sendMedia(
  creds: WaCreds,
  to: string,
  kind: WaMediaKind,
  mediaId: string,
  opts: { caption?: string; filename?: string } = {}
): Promise<string> {
  const media: Record<string, string> = { id: mediaId };
  if (opts.caption && kind !== "audio") media.caption = opts.caption.slice(0, 1024);
  if (kind === "document" && opts.filename) media.filename = opts.filename.slice(0, 240);
  const data = await graphPost(`${creds.phoneNumberId}/messages`, creds.accessToken, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: kind,
    [kind]: media,
  });
  return data?.messages?.[0]?.id ?? "";
}

/** Media id theke temporary download URL + mime. Expire hole null. */
export async function getMediaInfo(
  token: string,
  mediaId: string
): Promise<{ url: string; mime_type?: string; file_size?: number } | null> {
  try {
    const res = await fetch(`${GRAPH}/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.url ? data : null;
  } catch {
    return null;
  }
}

/* ==========================================================================
   Template media header (image / video / document)
   ========================================================================== */

export interface TemplateHeaderMedia {
  kind: "image" | "video" | "document";
  /** Media id uploaded to this phone number (preferred). */
  id?: string;
  /** Fallback: Meta's own sample-media link for the template. */
  link?: string;
}

const HEADER_CACHE_MS = 10 * 60_000;
const headerCache = new Map<string, { at: number; value: TemplateHeaderMedia | null }>();

/**
 * A template whose header is an IMAGE / VIDEO / DOCUMENT can only be sent if
 * that media is supplied again on every send. This looks the template up on
 * Meta and returns what to put in the header component, or null when the
 * template has no media header (text-only templates are unaffected).
 * Throws if Meta cannot be reached.
 */
export async function resolveTemplateHeader(
  creds: WaCreds,
  templateName: string,
  language: string
): Promise<TemplateHeaderMedia | null> {
  if (!creds.businessId || !creds.accessToken) return null;

  const key = creds.businessId + ":" + templateName + ":" + language;
  const hit = headerCache.get(key);
  if (hit && Date.now() - hit.at < HEADER_CACHE_MS) return hit.value;

  const res = await fetch(
    GRAPH + "/" + creds.businessId + "/message_templates?name=" + encodeURIComponent(templateName) +
      "&fields=name,language,components&limit=100",
    { headers: { Authorization: "Bearer " + creds.accessToken }, signal: AbortSignal.timeout(15000) }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || "Meta API error " + res.status);

  const list: any[] = data?.data ?? [];
  const remote =
    list.find((t) => t.name === templateName && t.language === language) ??
    list.find((t) => t.name === templateName);
  const headerComp = (remote?.components ?? []).find((c: any) => c.type === "HEADER");
  const format = String(headerComp?.format ?? "").toUpperCase();

  let value: TemplateHeaderMedia | null = null;
  if (format === "IMAGE" || format === "VIDEO" || format === "DOCUMENT") {
    const kind = format.toLowerCase() as TemplateHeaderMedia["kind"];
    const link: string | undefined = headerComp?.example?.header_handle?.[0];
    const media: TemplateHeaderMedia = { kind, link };

    // Preferred: copy Meta's sample media to this phone number and send by id,
    // so Meta does not have to fetch a link for every recipient.
    if (link && creds.phoneNumberId) {
      try {
        const fileRes = await fetch(link, { signal: AbortSignal.timeout(15000) });
        if (fileRes.ok) {
          const fallbackMime = kind === "image" ? "image/jpeg" : kind === "video" ? "video/mp4" : "application/pdf";
          let mime = (fileRes.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
          if (!mime) mime = fallbackMime;
          if (kind === "image" && !mime.startsWith("image/")) mime = fallbackMime;
          if (kind === "video" && !mime.startsWith("video/")) mime = fallbackMime;
          const blob = new Blob([await fileRes.arrayBuffer()], { type: mime });
          const ext = mime.split("/")[1] || "bin";
          media.id = await uploadMedia(creds, blob, mime, "template-header." + ext);
        }
      } catch (err) {
        console.error("Template header upload failed, falling back to link:", err);
      }
    }
    value = media;
  }

  headerCache.set(key, { at: Date.now(), value });
  return value;
}
