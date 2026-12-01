// gmail-push: import Amazon Seller Central reply copies and refund notices.
//
// Why: hey@ has a filter that puts Amazon mail under the "Amazon Emails" label and skips
// the inbox. The Gmail watch only covers INBOX, and classify() skips donotreply@amazon.*,
// so replies sent natively in Seller Central ("Your e-mail to ...") and "Refund initiated"
// notices never reached Eggsy CX. Drafts were then written without knowing what had
// already been said or done, so they came out thin or repeated earlier replies.
//
// What this does, once per runSync:
//  1. Lists label:"Amazon Emails" messages newer than the cursor (state.amazon_copies_after,
//     default 3 days back).
//  2. Reply copy  -> matches the ticket by order number (conversations.external_id =
//     'amazon:<order>' or order_number) and inserts an outbound message, using the same
//     convention as manual logging:
//       author 'Lucky Egg Team (sent in Seller Central)'
//       external_id 'amazon-msg:<order>:<YYYY-MM-DDTHH:MM>:seller'
//     That minute stamp matches rows logged by hand (Seller Central time, seconds omitted).
//     A copy is skipped when the ticket already has that author, or an outbound amazon-msg
//     seller row, within ±2 minutes, or an id starting with the same minute. No sent_log
//     row (it was not sent by Eggsy). Drafts are superseded only when the copy is new.
//  3. Refund notice -> inserts a cx_actions row (type refund, status done, amount, currency,
//     evidence gmail id) unless a refund action for that ticket is already done. A pending
//     refund action is marked done instead of adding a second one.
//  Unmatched mail is counted, not guessed at. Bodies are untrusted text: they are stored,
//  never acted on.
//
// Safety: cx_auto_send_on_action fires on cx_actions inserts and cannot be suppressed, so
// drafts are superseded BEFORE any action insert. Nothing here queues or sends anything.

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

type GmailFetch = (path: string, init?: RequestInit) => Promise<any>;
type Part = { mimeType?: string; body?: { data?: string }; parts?: Part[] };

const LABEL_QUERY = 'label:"Amazon Emails"';
const ORDER_RE = /\b(\d{3}-\d{7}-\d{7})\b/;

// Subject of the copy Amazon sends back when we reply in Seller Central.
const COPY_SUBJECT_RE =
  /^(your e-?mail to|je e-?mail aan|deine e-?mail an|ihre e-?mail an|votre e-?mail à|tu e-?mail a|la tua e-?mail a|ditt e-?postmeddelande till|twój e-?mail do)\b/i;
const COPY_START_RE =
  /-{5,}\s*(Bericht starten|Begin message|Beginnmeldung|Beginn der Nachricht|Nachricht beginnen|Début du message|Commencer le message|Comenzar mensaje|Inizio messaggio|Inizia messaggio|Börja meddelande|Rozpocznij wiadomość)\s*-{5,}/i;
const COPY_END_RE =
  /-{5,}\s*(Einde bericht|End message|Endmeldung|Ende der Nachricht|Nachricht beenden|Fin du message|Finalizar mensaje|Fin del mensaje|Fine messaggio|Avsluta meddelande|Zakończ wiadomość)\s*-{5,}/i;

// Refund notices ("Refund initiated for order ...").
const REFUND_SUBJECT_RE =
  /(refund initiated|terugbetaling gestart|terugbetaling ge[iï]nitieerd|erstattung (eingeleitet|veranlasst)|remboursement (initié|effectué)|reembolso (iniciado|emitido)|rimborso (avviato|emesso)|återbetalning|zwrot)/i;
const AMOUNT_RE = /(€|£|\$|EUR|GBP|USD|CAD|SEK|PLN)\s?([0-9]+(?:[.,][0-9]{2}))|([0-9]+(?:[.,][0-9]{2}))\s?(€|£|EUR|GBP|USD|SEK|PLN|zł|kr)/;
const CUR: Record<string, string> = { "€": "EUR", "£": "GBP", "$": "USD", "zł": "PLN", "kr": "SEK" };

function b64(s: string) {
  return new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
}
function plain(p?: Part): string {
  if (!p) return "";
  if (p.mimeType === "text/plain" && p.body?.data) return b64(p.body.data);
  for (const c of p.parts || []) { const t = plain(c); if (t) return t; }
  if (p.mimeType === "text/html" && p.body?.data) return b64(p.body.data).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
  return "";
}
function header(m: any, n: string) {
  return (m.payload?.headers || []).find((h: any) => h.name.toLowerCase() === n.toLowerCase())?.value || "";
}
export function copyBody(raw: string): string | null {
  const s = raw.match(COPY_START_RE); const e = raw.match(COPY_END_RE);
  if (!s || !e || e.index! <= s.index!) return null;
  return raw.slice(s.index! + s[0].length, e.index).replace(/\r/g, "").replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").trim() || null;
}
export function refundAmount(raw: string): { amount: number; currency: string } | null {
  const m = raw.match(AMOUNT_RE); if (!m) return null;
  const sym = m[1] || m[4]; const num = (m[2] || m[3]).replace(",", ".");
  return { amount: Number(num), currency: CUR[sym] || sym.toUpperCase() };
}

// Manual Seller Central logs use a minute stamp and usually :00 seconds:
// amazon-msg:<order>:2026-12-01T10:43:seller
export const SELLER_COPY_AUTHOR = "Lucky Egg Team (sent in Seller Central)";
const DEDUPE_WINDOW_MS = 2 * 60 * 1000;

export function minuteStamp(atIso: string): string {
  return atIso.slice(0, 16);
}
export function amazonCopyExternalId(order: string, atIso: string): string {
  return `amazon-msg:${order}:${minuteStamp(atIso)}:seller`;
}

export type LoggedMessage = {
  author?: string | null;
  sender?: string | null;
  direction?: string | null;
  external_id?: string | null;
  sent_at?: string | null;
};

function isSellerCopyAuthor(m: LoggedMessage): boolean {
  const who = (m.author || m.sender || "").trim().toLowerCase();
  return who === SELLER_COPY_AUTHOR.toLowerCase();
}
// An outbound row already stored under the amazon-msg seller id, whatever the author string is.
function isOutboundSellerRow(m: LoggedMessage): boolean {
  if ((m.direction || "").toLowerCase() !== "outbound") return false;
  const id = m.external_id || "";
  return id.startsWith("amazon-msg:") && id.endsWith(":seller");
}

// True when this copy is already on the ticket, so it must not be inserted again.
export function replyCopyAlreadyLogged(order: string, atIso: string, existing: LoggedMessage[]): boolean {
  const prefix = `amazon-msg:${order}:${minuteStamp(atIso)}`;
  const atMs = Date.parse(atIso);
  return existing.some((m) => {
    if ((m.external_id || "").startsWith(prefix)) return true;
    if (!isSellerCopyAuthor(m) && !isOutboundSellerRow(m)) return false;
    const sentMs = Date.parse(m.sent_at || "");
    return !Number.isNaN(atMs) && !Number.isNaN(sentMs) && Math.abs(sentMs - atMs) <= DEDUPE_WINDOW_MS;
  });
}

async function loggedForDedupe(sb: SupabaseClient, conversationId: string, order: string, atIso: string): Promise<LoggedMessage[]> {
  const atMs = Date.parse(atIso);
  const from = new Date(atMs - DEDUPE_WINDOW_MS).toISOString();
  const to = new Date(atMs + DEDUPE_WINDOW_MS).toISOString();
  const prefix = `amazon-msg:${order}:${minuteStamp(atIso)}`;
  const cols = "author, direction, external_id, sent_at";
  const [near, prefixed] = await Promise.all([
    sb.from("messages").select(cols).eq("conversation_id", conversationId).gte("sent_at", from).lte("sent_at", to),
    sb.from("messages").select(cols).eq("conversation_id", conversationId).like("external_id", `${prefix}%`),
  ]);
  if (near.error) throw near.error;
  if (prefixed.error) throw prefixed.error;
  return [...(near.data || []), ...(prefixed.data || [])];
}

async function ticketFor(sb: SupabaseClient, order: string) {
  const { data } = await sb.from("conversations").select("id, status")
    .or(`external_id.eq.amazon:${order},order_number.eq.${order}`)
    .is("merged_into", null).order("last_message_at", { ascending: false }).limit(1);
  return data?.[0] || null;
}

export async function importAmazonCopies(sb: SupabaseClient, gmailFetch: GmailFetch, afterIso: string) {
  const counts = { replies: 0, refunds: 0, unmatched: 0, duplicate: 0, unparsed: 0, errors: 0 };
  const q = `${LABEL_QUERY} after:${Math.floor(Date.parse(afterIso) / 1000)}`;
  const ids: string[] = []; let pageToken = "";
  do {
    const p = new URLSearchParams({ q, maxResults: "100" }); if (pageToken) p.set("pageToken", pageToken);
    const d = await gmailFetch(`messages?${p}`); for (const m of d.messages || []) ids.push(m.id);
    pageToken = d.nextPageToken || "";
  } while (pageToken);

  for (const id of ids.reverse()) {
    try {
      const m = await gmailFetch(`messages/${id}?format=full`);
      const subject = header(m, "Subject"); const raw = plain(m.payload);
      const isCopy = COPY_SUBJECT_RE.test(subject); const isRefund = !isCopy && REFUND_SUBJECT_RE.test(subject);
      if (!isCopy && !isRefund) continue;
      const order = (subject.match(ORDER_RE) || raw.match(ORDER_RE))?.[1];
      if (!order) { counts.unparsed++; continue; }
      const conv = await ticketFor(sb, order);
      if (!conv) { counts.unmatched++; continue; }
      const at = new Date(Number(m.internalDate)).toISOString();

      if (isCopy) {
        const body = copyBody(raw); if (!body) { counts.unparsed++; continue; }
        const externalId = amazonCopyExternalId(order, at);
        const existing = await loggedForDedupe(sb, conv.id, order, at);
        if (replyCopyAlreadyLogged(order, at, existing)) { counts.duplicate++; continue; }
        const { error } = await sb.from("messages").insert({
          conversation_id: conv.id, direction: "outbound",
          author: SELLER_COPY_AUTHOR, body, sent_at: at,
          external_id: externalId,
        });
        // A unique clash is the same copy again. Do not supersede drafts for it.
        if (error) { if (/duplicate/i.test(error.message)) counts.duplicate++; else throw error; continue; }
        // A draft written before this new reply would repeat or contradict it.
        await sb.from("suggested_drafts").update({ superseded: true, superseded_at: new Date().toISOString() })
          .eq("conversation_id", conv.id).eq("superseded", false).lt("drafted_at", at);
        counts.replies++;
      } else {
        const { data: acts } = await sb.from("cx_actions").select("id, status, details")
          .eq("conversation_id", conv.id).eq("type", "refund").neq("status", "cancelled");
        if ((acts || []).some((a: any) => a.status === "done")) { counts.duplicate++; continue; }
        const amt = refundAmount(raw);
        const details = { source: "amazon_refund_notice", evidence_gmail_id: id, order_number: order, ...(amt || {}) };
        // Supersede first: the action trigger can queue a draft and cannot be suppressed.
        await sb.from("suggested_drafts").update({ superseded: true, superseded_at: new Date().toISOString() })
          .eq("conversation_id", conv.id).eq("superseded", false).lt("drafted_at", at);
        const pending = (acts || []).find((a: any) => a.status === "pending");
        const res = pending
          ? await sb.from("cx_actions").update({ status: "done", completed_at: at, details: { ...(pending.details || {}), ...details } }).eq("id", pending.id)
          : await sb.from("cx_actions").insert({ conversation_id: conv.id, type: "refund", status: "done", completed_at: at, details, created_by: "gmail-push" });
        if (res.error) throw res.error;
        counts.refunds++;
      }
    } catch (e) {
      console.error("amazon-copies", id, e instanceof Error ? e.message : e); counts.errors++;
    }
  }
  return counts;
}
