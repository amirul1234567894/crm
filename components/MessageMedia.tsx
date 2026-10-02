"use client";

import { useRef, useState } from "react";

const MEDIA_TYPES = new Set(["image", "video", "audio", "document", "sticker"]);
const PLACEHOLDER = /^\[(image|video|audio|document|sticker|attachment)\]$/i;
const MAX_BYTES = Math.floor(4.4 * 1024 * 1024);

export interface MediaMsg {
  id: string;
  direction: "in" | "out";
  body: string | null;
  msg_type: string;
  media_url?: string | null;
}

/* ------------------------- chat bubble er bhitor ------------------------- */
export function MessageMedia({ m }: { m: MediaMsg }) {
  const [failed, setFailed] = useState(false);

  if (m.msg_type === "unsupported") {
    return (
      <span className="italic opacity-80">
        Unsupported message (view-once photo, poll etc.). WhatsApp does not share these with the CRM. Ask the customer to send it normally.
      </span>
    );
  }
  if (!MEDIA_TYPES.has(m.msg_type) || !m.media_url) return <>{m.body}</>;

  const src = `/api/media/${m.id}`;
  const dl = `${src}?download=1`;
  const text = (m.body ?? "").trim();
  const caption = text && !PLACEHOLDER.test(text) ? text : "";
  const linkCls = m.direction === "out" ? "text-white underline" : "text-brand underline";

  if (failed) {
    return (
      <div className="space-y-1">
        <div className="rounded-lg border border-dashed border-slate-400 px-3 py-2 text-xs italic opacity-80">
          {m.msg_type} not available. WhatsApp keeps media for about 30 days.
        </div>
        {caption && <div className="whitespace-pre-wrap">{caption}</div>}
      </div>
    );
  }

  if (m.msg_type === "image" || m.msg_type === "sticker") {
    return (
      <div className="space-y-1">
        <a href={src} target="_blank" rel="noreferrer">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={m.msg_type}
            loading="lazy"
            onError={() => setFailed(true)}
            className={m.msg_type === "sticker" ? "h-32 w-32 object-contain" : "max-h-72 w-auto max-w-full rounded-lg object-cover"}
          />
        </a>
        {caption && <div className="whitespace-pre-wrap">{caption}</div>}
        <a href={dl} className={`text-[11px] ${linkCls}`}>Download</a>
      </div>
    );
  }

  if (m.msg_type === "video") {
    return (
      <div className="space-y-1">
        <video src={src} controls preload="metadata" onError={() => setFailed(true)} className="max-h-72 max-w-full rounded-lg" />
        {caption && <div className="whitespace-pre-wrap">{caption}</div>}
        <a href={dl} className={`text-[11px] ${linkCls}`}>Download</a>
      </div>
    );
  }

  if (m.msg_type === "audio") {
    return (
      <div className="space-y-1">
        <audio src={src} controls preload="metadata" onError={() => setFailed(true)} className="w-64 max-w-full" />
        <a href={dl} className={`text-[11px] ${linkCls}`}>Download</a>
      </div>
    );
  }

  // document
  return (
    <div className="flex items-center gap-3 rounded-lg bg-black/5 px-3 py-2 dark:bg-white/10">
      <span className="text-2xl">{"\u{1F4C4}"}</span>
      <div className="min-w-0">
        <div className="truncate font-medium">{caption || "Document"}</div>
        <div className="flex gap-3 text-[11px]">
          <a href={src} target="_blank" rel="noreferrer" className={linkCls}>Open</a>
          <a href={dl} className={linkCls}>Download</a>
        </div>
      </div>
    </div>
  );
}

/* ----------------------------- 📎 attach button -------------------------- */
export function AttachButton({
  conversationId,
  disabled,
  onSent,
}: {
  conversationId: string;
  disabled?: boolean;
  onSent: (msg: any) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState("");
  const [caption, setCaption] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  function reset() {
    setFile(null); setPreview(""); setCaption(""); setErr(""); setBusy(false);
    if (inputRef.current) inputRef.current.value = "";
  }

  function pick(f: File | null) {
    if (!f) return;
    setFile(f); setCaption(""); setPreview("");
    setErr(f.size > MAX_BYTES ? `This file is ${(f.size / 1048576).toFixed(1)} MB. The limit is 4.4 MB.` : "");
    if (f.type === "image/jpeg" || f.type === "image/png") {
      const r = new FileReader();
      r.onload = () => setPreview(String(r.result));
      r.readAsDataURL(f);
    }
  }

  async function send() {
    if (!file || busy || file.size > MAX_BYTES) return;
    setBusy(true); setErr("");
    const fd = new FormData();
    fd.append("conversationId", conversationId);
    fd.append("file", file, file.name);
    fd.append("caption", caption.trim());
    try {
      const res = await fetch("/api/messages/send-media", { method: "POST", body: fd });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErr(res.status === 413 ? "File is too large (max 4.4 MB)." : data.error || "Could not send.");
        setBusy(false);
        return;
      }
      if (data.message) onSent(data.message);
      reset();
    } catch {
      setErr("Network error. Try again.");
      setBusy(false);
    }
  }

  const isAudio = !!file && file.type.startsWith("audio/");
  const isVideo = !!file && file.type.startsWith("video/");

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        hidden
        accept="image/jpeg,image/png,video/mp4,video/3gpp,audio/*,application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt"
        onChange={(e) => pick(e.target.files?.[0] ?? null)}
      />
      <button
        type="button"
        className="btn-ghost h-7 w-7 border-0 p-0"
        title={disabled ? "Attachments need an open 24-hour WhatsApp window" : "Attach image / video / document"}
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        {"\u{1F4CE}"}
      </button>

      {file && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4" onClick={() => !busy && reset()}>
          <div className="card w-full max-w-md space-y-3" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-[13.5px] font-bold">Send attachment</h3>
            {preview ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={preview} alt="preview" className="max-h-64 w-full rounded-lg object-contain" />
            ) : (
              <div className="flex items-center gap-3 rounded-lg bg-slate-100 px-3 py-3 dark:bg-slate-800">
                <span className="text-2xl">{isVideo ? "\u{1F3AC}" : isAudio ? "\u{1F3B5}" : "\u{1F4C4}"}</span>
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{file.name}</div>
                  <div className="text-2xs text-muted">{(file.size / 1048576).toFixed(2)} MB</div>
                </div>
              </div>
            )}
            {!isAudio && (
              <input
                className="input"
                placeholder="Add a caption (optional)"
                value={caption}
                maxLength={1024}
                onChange={(e) => setCaption(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); send(); } }}
              />
            )}
            {err && <p className="text-xs text-rose-600">{err}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-ghost" onClick={reset} disabled={busy}>Cancel</button>
              <button className="btn" onClick={send} disabled={busy || file.size > MAX_BYTES}>
                {busy ? "Sending..." : "Send"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}