// RFC 822 builder for hey@ replies. No network. Attachments are optional.

export type MimeAttachment = { filename: string; mime: string; bytes: Uint8Array };

const enc = new TextEncoder();

export function bytesToB64(u8: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

export function wrap76(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n");
}

export function encWord(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const out: string[] = [];
  let cur = "";
  for (const ch of s) {
    if (enc.encode(cur + ch).length > 42) {
      out.push(cur);
      cur = "";
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out.map((p) => "=?UTF-8?B?" + bytesToB64(enc.encode(p)) + "?=").join("\r\n ");
}

const clean = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

function asciiName(name: string): boolean {
  return /^[\x20-\x7e]*$/.test(name) && !/["\\]/.test(name);
}

// ASCII names stay quoted. Other names use RFC 2047 (encWord) plus RFC 2231 filename*.
export function contentDisposition(filename: string): string {
  const name = filename.replace(/[\r\n"]/g, "").trim() || "invoice.pdf";
  if (asciiName(name)) return 'attachment; filename="' + name + '"';
  const star = "filename*=UTF-8''" + encodeURIComponent(name);
  return "attachment; filename=\"" + encWord(name) + "\";\r\n " + star;
}

export function contentTypeName(mime: string, filename: string): string {
  const name = filename.replace(/[\r\n"]/g, "").trim() || "invoice.pdf";
  const type = mime || "application/pdf";
  if (asciiName(name)) return type + '; name="' + name + '"';
  return type + "; name=\"" + encWord(name) + "\"";
}

function boundary(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return "eggsy_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function buildMime(
  to: string,
  subject: string,
  inReplyTo: string,
  refs: string,
  body: string,
  attachments?: MimeAttachment[],
): string {
  const text = body.replace(/\r?\n/g, "\r\n");
  const bodyB64 = wrap76(bytesToB64(enc.encode(text)));
  const references = clean([refs, inReplyTo].filter(Boolean).join(" ")).split(/\s+/).slice(-20).join(" ");
  const head = [
    "From: Lucky Egg <hey@luckyegg.co>",
    "To: " + clean(to),
    "Subject: " + encWord(clean(subject)),
    ...(inReplyTo ? ["In-Reply-To: " + clean(inReplyTo), "References: " + references] : []),
    "MIME-Version: 1.0",
  ];
  const files = (attachments || []).filter((a) => a && a.bytes);
  if (!files.length) {
    return [...head, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", bodyB64].join("\r\n");
  }
  const bound = boundary();
  const parts = [
    ...head,
    'Content-Type: multipart/mixed; boundary="' + bound + '"',
    "",
    "--" + bound,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    bodyB64.replace(/\r\n$/, ""),
  ];
  for (const file of files) {
    const fileB64 = wrap76(bytesToB64(file.bytes)).replace(/\r\n$/, "");
    parts.push(
      "--" + bound,
      "Content-Type: " + contentTypeName(file.mime || "application/pdf", file.filename),
      "Content-Disposition: " + contentDisposition(file.filename),
      "Content-Transfer-Encoding: base64",
      "",
      fileB64,
    );
  }
  parts.push("--" + bound + "--", "");
  return parts.join("\r\n");
}

export function gmailRaw(mime: string): string {
  return bytesToB64(enc.encode(mime)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildRaw(
  to: string,
  subject: string,
  inReplyTo: string,
  refs: string,
  body: string,
  attachments?: MimeAttachment[],
): string {
  return gmailRaw(buildMime(to, subject, inReplyTo, refs, body, attachments));
}

// A row a signed-in person queued. Automatic authors stay under the policy checks.
// Mirrors public.cx_human_reply_send for the mailer, which has the row and not the JWT.
export function humanQueuedReply(autoSent: boolean | null | undefined, queuedBy: string | null | undefined): boolean {
  if (autoSent) return false;
  const who = String(queuedBy || "").trim().toLowerCase();
  if (!who || /^(eggsy-auto|eggsy|eggsy-drafts|holding-12h|system|service_role|postgres)(@|$| )/.test(who)) return false;
  return who.endsWith("@luckyegg.co");
}

// Same phrases as public.cx_invoice_claim. Either order, within 120 characters.
export function invoiceClaim(body: string): boolean {
  const b = String(body || "").replace(/\s+/g, " ").trim();
  if (!b) return false;
  const pairs: [RegExp, RegExp][] = [
    [/\binvoices?\b/gi, /\b(attached|enclosed|attachment)\b/gi],
    [/\bfactures?\b/gi, /ci-joint|en pièce jointe|en piece jointe|\bjointe\b/gi],
    [/\brechnung\b/gi, /anbei|im anhang|\bangehängt\b|\bangehangt\b/gi],
    [/\bfacturas?\b/gi, /\b(adjunta|adjunto)\b/gi],
    [/\bfatturas?\b/gi, /\ballegata\b|in allegato/gi],
    [/\bfacturen\b|\bfactuur\b/gi, /\bbijgevoegd\b|in de bijlage/gi],
  ];
  return pairs.some(([word, mark]) => near(b, word, mark));
}

function near(text: string, word: RegExp, mark: RegExp): boolean {
  const words: number[] = [];
  const marks: number[] = [];
  let m: RegExpExecArray | null;
  const rw = new RegExp(word.source, "gi");
  const rm = new RegExp(mark.source, "gi");
  while ((m = rw.exec(text))) words.push(m.index);
  while ((m = rm.exec(text))) marks.push(m.index);
  for (const a of words) for (const c of marks) if (Math.abs(a - c) <= 120) return true;
  return false;
}
