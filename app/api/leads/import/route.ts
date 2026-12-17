import { NextRequest, NextResponse } from "next/server";
import { requireOrg } from "@/lib/tenant";
import { createAdminClient } from "@/lib/supabase/server";
import { parseCsv } from "@/lib/csv";
import { csvImportRow } from "@/lib/schemas";
import { normalisePhone } from "@/lib/meta/whatsapp";
import { limits } from "@/lib/ratelimit";
import { jsonError } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_ROWS = 2000;
const MAX_BYTES = 2 * 1024 * 1024;

/** Header names accepted for each field (after lower-casing and removing dots / underscores). */
const FIELD_ALIASES: Record<string, string[]> = {
  name: ["name", "full name", "fullname", "dr name", "doctor name", "doctor", "dr", "contact name", "customer name", "lead name", "person"],
  phone: ["phone", "phone number", "phone no", "number", "mobile", "mobile number", "mobile no", "mob", "mob no", "contact", "contact number", "contact no", "whatsapp", "whatsapp number", "whatsapp no", "cell", "tel", "telephone"],
  email: ["email", "e mail", "email id", "mail"],
  company: ["company", "hospital", "clinic", "organisation", "organization"],
  status: ["status"],
  tags: ["tags", "tag"],
  query: ["query", "note", "notes", "remark", "remarks", "message"],
};

const digitCount = (s: string) => (String(s ?? "").match(/\d/g) ?? []).length;

const cleanHeader = (h: string) =>
  String(h ?? "").replace(/^\uFEFF/, "").toLowerCase().replace(/[._\-:#]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Turns whatever is in the cell into a WhatsApp-ready number. Uses the first
 * number found in the cell, then:
 *   9876543210      -> 919876543210   (10-digit Indian mobile: add 91)
 *   09876543210     -> 919876543210   (leading 0 dropped)
 *   +91 98765 43210 -> 919876543210
 * Anything else goes through normalisePhone() unchanged.
 */
function toWaNumber(raw: string): string {
  const m = String(raw || "").match(/\+?\d[\d\s\-().]{6,20}\d/);
  if (!m) return "";
  let d = normalisePhone(m[0]);
  if (/^0[6-9]\d{9}$/.test(d)) d = d.slice(1);
  if (/^[6-9]\d{9}$/.test(d)) d = "91" + d;
  return d;
}

/**
 * Works out which column is which. Known header names are matched first;
 * a phone or name column that is still unknown is detected from the data
 * itself, so "Dr Name / Number" files and files with no header row both work.
 */
function mapColumns(rows: string[][]): { cols: Record<string, number>; hasHeader: boolean } {
  const hasHeader = !rows[0].some((c) => digitCount(c) >= 10);
  const cols: Record<string, number> = {};

  if (hasHeader) {
    const header = rows[0].map(cleanHeader);
    for (const field of Object.keys(FIELD_ALIASES)) {
      const i = header.findIndex((h) => FIELD_ALIASES[field].includes(h));
      if (i !== -1) cols[field] = i;
    }
  }

  const sample = (hasHeader ? rows.slice(1) : rows).slice(0, 300);
  const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
  const best = (test: (s: string) => boolean, skip: number[]): number => {
    let bestCol = -1;
    let bestScore = 0;
    for (let c = 0; c < width; c++) {
      if (skip.includes(c)) continue;
      const score = sample.filter((r) => test(String(r[c] ?? ""))).length;
      if (score > bestScore) { bestScore = score; bestCol = c; }
    }
    return bestCol;
  };

  if (cols.phone === undefined) {
    const c = best((s) => digitCount(s) >= 10 && !s.includes("@"), Object.values(cols));
    if (c !== -1) cols.phone = c;
  }
  if (cols.name === undefined) {
    const c = best(
      (s) => /[A-Za-z\u0900-\u097F\u0980-\u09FF]{2,}/.test(s) && digitCount(s) < 6 && !s.includes("@"),
      Object.values(cols)
    );
    if (c !== -1) cols.name = c;
  }
  return { cols, hasHeader };
}

/**
 * CSV import -- works with a plain contact sheet, no special format needed.
 * Columns are recognised automatically (see mapColumns), Indian numbers get
 * their country code, and every imported lead gets an "import-YYYY-MM-DD" tag
 * so the batch can be picked as a campaign audience.
 * Duplicate (same phone/email org e) skip hoy -- report e dekhay.
 */
export async function POST(req: NextRequest) {
  const guard = await requireOrg({ manager: true });
  if ("error" in guard) return jsonError(guard.error, guard.status);
  const { ctx } = guard;

  const rl = await limits.importCsv(ctx.orgId);
  if (!rl.success) return jsonError("Too many imports. Wait a minute.", 429);

  const text = await req.text();
  if (text.length > MAX_BYTES) return jsonError("File too large (max 2 MB).", 413);

  const rows = parseCsv(text);
  if (rows.length < 1) return jsonError("The file is empty.");
  if (rows.length - 1 > MAX_ROWS) return jsonError("Max " + MAX_ROWS + " rows per import.");

  const { cols, hasHeader } = mapColumns(rows);
  const dataRows = hasHeader ? rows.slice(1) : rows;
  if (dataRows.length < 1) return jsonError("The file needs at least one lead.");
  if (dataRows.length > MAX_ROWS) return jsonError("Max " + MAX_ROWS + " rows per import.");
  if (cols.phone === undefined && cols.email === undefined) {
    return jsonError(
      "Could not find a phone number column in this file. One column must contain the phone numbers. If this is an Excel file, save it as CSV first."
    );
  }

  const cell = (r: string[], field: string): string => {
    const i = cols[field];
    return i === undefined ? "" : String(r[i] ?? "");
  };

  // Date in IST, so a late-evening import is not tagged with yesterday's date.
  const importTag = "import-" + new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

  const db = createAdminClient();
  const { data: existing } = await db.from("leads")
    .select("phone, email").eq("org_id", ctx.orgId).limit(20000);
  const phones = new Set((existing ?? []).map((l) => l.phone).filter(Boolean));
  const emails = new Set((existing ?? []).map((l) => (l.email ?? "").toLowerCase()).filter(Boolean));

  let inserted = 0, skipped = 0, invalid = 0;
  const batch: any[] = [];

  for (const r of dataRows) {
    const rawPhone = cell(r, "phone").trim();
    const phone = rawPhone ? toWaNumber(rawPhone) : "";
    // A phone cell that does not contain a usable number -> not importable.
    if (rawPhone && !/^\d{10,15}$/.test(phone)) { invalid++; continue; }

    const parsed = csvImportRow.safeParse({
      name: cell(r, "name"), phone,
      email: cell(r, "email"), company: cell(r, "company"),
      status: (cell(r, "status") || "new").toLowerCase(),
      tags: cell(r, "tags"), query: cell(r, "query"),
    });
    if (!parsed.success) { invalid++; continue; }
    const d = parsed.data;
    const email = d.email.toLowerCase();
    if ((phone && phones.has(phone)) || (email && emails.has(email))) { skipped++; continue; }
    if (!d.name && !phone && !email) { invalid++; continue; }
    if (phone) phones.add(phone);
    if (email) emails.add(email);

    const tags = d.tags ? d.tags.split(/[;|,]/).map((t) => t.trim()).filter(Boolean).slice(0, 19) : [];
    if (!tags.includes(importTag)) tags.push(importTag);

    batch.push({
      org_id: ctx.orgId, source: "import",
      channel_uid: phone || null,
      name: d.name || null, phone: phone || null, email: email || null,
      company: d.company || null, status: d.status, query: d.query || null,
      tags,
    });
    inserted++;
  }

  for (let i = 0; i < batch.length; i += 500) {
    const slice = batch.slice(i, i + 500);
    const { error } = await db.from("leads").insert(slice);
    if (error) {
      if (error.code !== "23505") {
        return jsonError("Import failed part-way. Check the file and retry.", 500);
      }
      // A row in this batch collided with a lead created concurrently
      // (e.g. a webhook lead, or another import) between our duplicate
      // pre-check above and this insert. Retry the batch one row at a
      // time so a single collision doesn't discard otherwise-valid leads.
      for (const row of slice) {
        const { error: rowErr } = await db.from("leads").insert(row);
        if (!rowErr) continue;
        if (rowErr.code === "23505") { skipped++; inserted--; continue; }
        return jsonError("Import failed part-way. Check the file and retry.", 500);
      }
    }
  }

  await db.from("activity_log").insert({
    org_id: ctx.orgId, actor: ctx.userId, action: "leads_imported",
    entity: "lead", detail: { inserted, skipped, invalid, tag: importTag },
  });

  return NextResponse.json({ ok: true, inserted, skipped_duplicates: skipped, invalid, tag: importTag });
}
