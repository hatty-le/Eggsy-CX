/**
 * Slack heads-up for hey@ mail addressed to a named colleague (replaces the email auto-forward
 * when cx_settings.colleague_notify_mode = "slack").
 *
 * - The colleague gets a short Slack DM: customer first name, a one-line summary, the ticket link
 *   and a clear "don't reply to the customer" line. No email address, postal address or body.
 * - The ticket stays in Eggsy CX as normal (stays open, drafts kept) so Eggsy/Ops replies.
 * - Text uses standard markdown (**bold**) for the Slack connector that posts it as Hatty.
 * - If the SLACK_BOT_TOKEN secret is set, the DM is posted straight away with chat.postMessage.
 *   Otherwise the row stays "pending" in cx_colleague_pings and Eggsy posts it with the Slack
 *   connector on its next run, then calls cx_mark_colleague_ping().
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const TICKET_ORIGIN = "https://eggsy-cx.vercel.app";
export const PING_NOTE_PREFIX = "note:colleague-ping:";

export type NotifyMode = "email" | "slack";

export async function colleagueNotifyMode(sb: SupabaseClient): Promise<NotifyMode> {
  try {
    const { data } = await sb.from("cx_settings").select("value").eq("key", "colleague_notify_mode").maybeSingle();
    return data?.value === "slack" ? "slack" : "email";
  } catch {
    return "email"; // fail safe: keep today's behaviour
  }
}

/** First name only, and only when it looks like a person's name. */
export function customerFirstName(name: string | null | undefined): string {
  const first = String(name || "").trim().split(/\s+/)[0] || "";
  if (!/^[A-Za-zÀ-ÖØ-öø-ÿ'’-]{2,30}$/.test(first)) return "the sender";
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

/** One line, with emails, phone numbers, UK postcodes and long digit runs removed. */
export function oneLineSummary(summary: string | null | undefined, subject: string | null | undefined): string {
  const placeholder = /no written summary yet|^draft by /i;
  let s = String(summary || "").trim();
  if (!s || placeholder.test(s)) s = String(subject || "").trim();
  s = s.replace(/^(?:re|fwd?|fw):\s*/gi, "")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]")
    .replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, "[postcode]")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!s) s = "(no subject)";
  return s.length > 140 ? s.slice(0, 137).trimEnd() + "…" : s;
}

export function pingText(opts: { colleagueFirst: string; customerFirst: string; summary: string; cid: string; test?: boolean }) {
  const lines = [
    ...(opts.test ? ["**TEST – format preview only. Nothing has been sent to anyone else.**", ""] : []),
    "Hi " + opts.colleagueFirst + ", an email to hey@ was addressed to you, so Eggsy is letting you know.",
    "",
    "**From:** " + opts.customerFirst,
    "**About:** " + opts.summary,
    "**Ticket:** " + TICKET_ORIGIN + "/inbox/?c=" + opts.cid,
    "",
    "**Please don't reply to the customer.** Eggsy/Ops handles all customer replies. If you have info we need, reply in this thread.",
  ];
  return lines.join("\n");
}

async function postWithBotToken(token: string, channel: string, text: string) {
  const r = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", Authorization: "Bearer " + token },
    body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j?.ok) throw new Error("slack " + String(j?.error || r.status));
  return { channel: String(j.channel || channel), ts: String(j.ts || "") };
}

export async function alreadyPinged(sb: SupabaseClient, cid: string, sourceExt: string) {
  const { data } = await sb.from("cx_colleague_pings").select("id").eq("conversation_id", cid).eq("source_external_id", sourceExt).limit(1);
  return Boolean(data?.length);
}

export async function pingColleague(
  sb: SupabaseClient,
  opts: {
    conv: { id: string; customer_name?: string | null; summary?: string | null; subject?: string | null };
    colleague: { id: string; first_name: string; display_name: string | null; email: string; slack_user_id?: string | null };
    sourceExt: string;
    subject: string;
  },
): Promise<{ action: string; detail?: string }> {
  const { conv, colleague } = opts;
  if (await alreadyPinged(sb, conv.id, opts.sourceExt)) return { action: "skipped", detail: "already_pinged" };
  // Read summary fresh; the ingest path may not carry it.
  const { data: fresh } = await sb.from("conversations").select("summary, subject, customer_name").eq("id", conv.id).maybeSingle();
  const name = colleague.display_name || colleague.first_name;
  const colleagueFirst = name.split(" ")[0].replace(/^./, (c) => c.toUpperCase());
  const text = pingText({
    colleagueFirst,
    customerFirst: customerFirstName(fresh?.customer_name ?? conv.customer_name),
    summary: oneLineSummary(fresh?.summary ?? conv.summary, fresh?.subject ?? conv.subject ?? opts.subject),
    cid: conv.id,
  });
  const slackId = colleague.slack_user_id || null;
  const { data: row, error } = await sb.from("cx_colleague_pings").insert({
    conversation_id: conv.id,
    colleague_id: colleague.id,
    slack_user_id: slackId,
    to_name: name,
    source_external_id: opts.sourceExt,
    text,
    status: slackId ? "pending" : "no_slack_user",
  }).select("id").single();
  if (error) {
    if (String(error.message || "").toLowerCase().includes("duplicate")) return { action: "skipped", detail: "already_pinged" };
    throw error;
  }
  let state = slackId ? "queued for Eggsy to post" : "not sent – no Slack user on file";
  const token = Deno.env.get("SLACK_BOT_TOKEN");
  if (slackId && token) {
    try {
      const posted = await postWithBotToken(token, slackId, text);
      await sb.from("cx_colleague_pings").update({ status: "sent", slack_channel: posted.channel, slack_ts: posted.ts, sent_at: new Date().toISOString(), sent_by: "slack-bot" }).eq("id", row.id);
      state = "sent";
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await sb.from("cx_colleague_pings").update({ error: msg.slice(0, 180) }).eq("id", row.id); // stays pending for Eggsy
      state = "queued for Eggsy to post (bot post failed)";
    }
  }
  const now = new Date().toISOString();
  await sb.from("messages").insert({
    conversation_id: conv.id,
    direction: "note",
    author: "Eggsy CX",
    body: "Addressed to " + name + ". Slack heads-up " + state + ". Not emailed to them. Customer reply stays with Eggsy/Ops.",
    sent_at: now,
    external_id: PING_NOTE_PREFIX + opts.sourceExt,
  });
  // No cx_actions row: its cx_auto_send_on_action trigger would run cx_auto_send_ready on this ticket.
  // cx_colleague_pings is the log for these heads-ups.
  // Deliberately NOT resolving the ticket or superseding drafts: it stays in Eggsy CX as normal.
  return { action: "pinged", detail: colleague.email + ":" + state };
}
