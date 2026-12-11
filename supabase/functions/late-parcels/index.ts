// Late parcel check and late delivery tracker (Hatty, 11 Dec 2026).
// Every morning: look at Shopify orders shipped in the last few weeks. Every parcel that is at least
// 1 working day past its expected delivery date and not delivered, or where the carrier reports a problem,
// goes on the late delivery tracker (cx_late_parcels, /late/ page).
//  - 1 working day late: "watching", no action.
//  - 2+ working days late (late_parcel_ticket_after_days) or a carrier problem: a red "Late parcel" ticket
//    with a heads-up draft held for a person ([ ] note at the top, so it never auto-sends).
//  - Customer already wrote in: "in_touch", linked to their ticket, no new ticket.
//  - Delivered later: "delivered". One ticket per order.
//
// Modes (POST JSON):  {"mode":"preview"}  lists what would happen, writes nothing.
//                     {"mode":"run"}      updates the tracker and opens tickets (default).
//                     {"mode":"ticket","id":"<cx_late_parcels id>"}  open a ticket now for a watching row (staff button).
// Auth: x-eggsy-hook (pg_cron) or a signed-in @luckyegg.co staff JWT.
// TikTok: add when the TikTok Shop API is connected (cx_tiktok_auth has a token).

import { createClient } from "npm:@supabase/supabase-js@2";

const SHOP = Deno.env.get("SHOPIFY_STORE_DOMAIN") || "lucky-egg-ltd.myshopify.com";
const API = "2025-10";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SUPABASE_URL, SERVICE_KEY);
const VERSION = 6;

const cors = {
  "Access-Control-Allow-Origin": "https://eggsy-cx.vercel.app",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-eggsy-hook",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: cors });

async function authorize(req: Request): Promise<string | Response> {
  const hook = req.headers.get("x-eggsy-hook") || "";
  if (hook) {
    const { data, error } = await admin.rpc("cx_email_hook_ok", { p_secret: hook });
    if (error || !data) return json({ ok: false, error: "unauthorized" }, 401);
    return "hook";
  }
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return json({ ok: false, error: "unauthorized" }, 401);
  const userSb = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: `Bearer ${jwt}` } } });
  const { data, error } = await userSb.auth.getUser();
  const email = (data?.user?.email || "").toLowerCase();
  if (error || !email.endsWith("@luckyegg.co")) return json({ ok: false, error: "unauthorized" }, 401);
  return email;
}

// Shopify Admin token, same sources as cx-actions: edge secret, then Vault token, then the
// Dev Dashboard client-credentials grant (Vault client id/secret). Tokens are never logged.
let tokenCache: { token: string; exp: number } | null = null;
const scrubSecrets = (text: string, secrets: string[]) =>
  secrets.filter((x) => x && x.length > 7).reduce((t, x) => t.split(x).join("[redacted]"), text).replace(/shp[a-z]{2}_[A-Za-z0-9]+/g, "[redacted]");
const shopifyTokens = {
  invalidate() { tokenCache = null; },
  async get(opts?: { forceRefresh?: boolean }): Promise<{ token: string | null; source: string; error: string | null }> {
    const env = (Deno.env.get("SHOPIFY_ADMIN_ACCESS_TOKEN") || "").trim();
    if (env) return { token: env, source: "static", error: null };
    const { data: vt } = await admin.rpc("cx_shopify_admin_token");
    if (vt) return { token: String(vt).trim(), source: "static", error: null };
    if (!opts?.forceRefresh && tokenCache && Date.now() < tokenCache.exp - 60_000) return { token: tokenCache.token, source: "client_credentials", error: null };
    let id = (Deno.env.get("SHOPIFY_CLIENT_ID") || "").trim(), secret = (Deno.env.get("SHOPIFY_CLIENT_SECRET") || "").trim();
    if (!id || !secret) {
      const { data } = await admin.rpc("cx_shopify_client_credentials");
      let row: any = data;
      if (typeof data === "string") { try { row = JSON.parse(data); } catch { row = {}; } }
      id = id || String(row?.client_id || "").trim();
      secret = secret || String(row?.client_secret || "").trim();
    }
    if (!id || !secret) return { token: null, source: "none", error: "Shopify is not connected (no token or client credentials)." };
    const res = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
    });
    const raw = await res.text();
    let body: any = {};
    try { body = JSON.parse(raw); } catch { body = {}; }
    if (!res.ok || !body.access_token) return { token: null, source: "none", error: `Shopify token request failed (HTTP ${res.status})` };
    tokenCache = { token: String(body.access_token), exp: Date.now() + (Number(body.expires_in) || 86399) * 1000 };
    return { token: tokenCache.token, source: "client_credentials", error: null };
  },
};

async function shopify(query: string, variables: Record<string, unknown> = {}, refresh = false): Promise<{ ok: true; data: any } | { ok: false; error: string }> {
  const auth = await shopifyTokens.get({ forceRefresh: refresh });
  if (!auth.token) return { ok: false, error: auth.error || "not_configured" };
  const res = await fetch(`https://${SHOP}/admin/api/${API}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": auth.token },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401 && auth.source === "client_credentials" && !refresh) {
    shopifyTokens.invalidate();
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return shopify(query, variables, true);
  }
  const raw = await res.text();
  let body: any = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  if (!res.ok || body.errors) {
    const errs = Array.isArray(body?.errors) ? body.errors.map((e: any) => e?.message || "").join("; ") : String(body?.errors || "");
    return { ok: false, error: scrubSecrets(errs || `Shopify HTTP ${res.status}`, [auth.token]) };
  }
  return { ok: true, data: body.data };
}

const ORDERS = `query Shipped($q: String!, $after: String) {
  orders(first: 50, after: $after, query: $q, sortKey: CREATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt cancelledAt email displayFulfillmentStatus
      shippingAddress { firstName countryCodeV2 city }
      fulfillments(first: 5) {
        id status displayStatus createdAt inTransitAt deliveredAt estimatedDeliveryAt
        trackingInfo { number url company }
        events(first: 3, sortKey: HAPPENED_AT, reverse: true) { nodes { status happenedAt message city } }
      }
    }
  }
}`;

// ---------- dates (UK working days) ----------
const BANK_HOLIDAYS = new Set([
  "2026-12-25", "2026-12-28", "2027-01-01", "2027-03-26", "2027-03-29", "2027-05-03", "2027-05-31", "2027-08-30", "2027-12-27", "2027-12-28",
]);
const ymd = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
function isWorkingDay(d: Date) {
  const wd = new Date(ymd(d) + "T12:00:00Z").getUTCDay();
  return wd !== 0 && wd !== 6 && !BANK_HOLIDAYS.has(ymd(d));
}
function addWorkingDays(from: Date, n: number) {
  const d = new Date(ymd(from) + "T12:00:00Z");
  let left = n;
  while (left > 0) { d.setUTCDate(d.getUTCDate() + 1); if (isWorkingDay(d)) left--; }
  return d;
}
// Working days after `due` up to and including today (0 if not past due yet).
function workingDaysLate(due: Date, now: Date) {
  const d = new Date(ymd(due) + "T12:00:00Z"), today = ymd(now);
  let n = 0;
  while (true) { d.setUTCDate(d.getUTCDate() + 1); if (ymd(d) > today) break; if (isWorkingDay(d)) n++; if (n > 60) break; }
  return n;
}
const fmtDay = (d: Date | string) => new Date(d).toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short" });

// Default delivery times when Shopify has no estimate: working days after dispatch.
function defaultDays(country: string) {
  if (country === "GB") return 3;
  if (country === "IE") return 5;
  return 7;
}

const DONE = new Set(["DELIVERED", "PICKED_UP", "CANCELED", "CANCELLED", "LABEL_VOIDED"]);
const PROBLEM: Record<string, string> = {
  ATTEMPTED_DELIVERY: "the carrier tried to deliver and couldn't",
  DELAYED: "the carrier has marked it as delayed",
  FAILURE: "the carrier reports a delivery failure",
  NOT_DELIVERED: "the carrier reports it as not delivered",
};
const STATUS_WORDS: Record<string, string> = {
  FULFILLED: "shipped, no carrier updates yet", MARKED_AS_FULFILLED: "marked as shipped, no carrier updates",
  LABEL_PRINTED: "label printed", LABEL_PURCHASED: "label bought", CONFIRMED: "confirmed by carrier",
  IN_TRANSIT: "in transit", OUT_FOR_DELIVERY: "out for delivery", READY_FOR_PICKUP: "waiting at a pickup point",
  SUBMITTED: "submitted to carrier", ...PROBLEM,
};

type Candidate = {
  order_id: string; order_name: string; order_number: string; fulfillment_id: string; email: string; first_name: string;
  country: string; city: string; carrier: string; tracking_number: string; tracking_url: string; shipped_at: string;
  due_at: string; due_source: "shopify" | "default"; display_status: string; reason: "late" | "problem"; why: string;
  last_event: string; days_late: number;
};

function trackingUrl(company: string, number: string, url?: string) {
  if (url) return url;
  if (number && /royal\s*mail/i.test(company)) return `https://www.royalmail.com/track-your-item#/tracking-results/${encodeURIComponent(number)}`;
  return "";
}

// tracked: fulfilment ids already on the tracker (still open). Those are re-checked whatever their age.
function assess(order: any, graceDays: number, maxAgeDays: number, now: Date, tracked: Set<string>): Candidate | null {
  if (order.cancelledAt) return null;
  const fuls = (order.fulfillments || []).filter((f: any) => f && f.status !== "CANCELLED" && !f.deliveredAt && !DONE.has(String(f.displayStatus || "")));
  if (!fuls.length) return null;
  // The newest undelivered fulfilment decides.
  fuls.sort((a: any, b: any) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const f = fuls[0];
  const shipped = new Date(f.inTransitAt || f.createdAt);
  if (!tracked.has(f.id) && (now.getTime() - shipped.getTime()) / 864e5 > maxAgeDays) return null;
  const country = String(order.shippingAddress?.countryCodeV2 || "GB");
  const status = String(f.displayStatus || f.status || "FULFILLED");
  const due = f.estimatedDeliveryAt ? new Date(f.estimatedDeliveryAt) : addWorkingDays(shipped, defaultDays(country));
  const daysLate = workingDaysLate(due, now);
  const problem = PROBLEM[status];
  if (!problem && daysLate < graceDays) return null;
  const info = (f.trackingInfo || []).find((t: any) => t.number) || (f.trackingInfo || [])[0] || {};
  const ev = (f.events?.nodes || [])[0];
  // Out for delivery with a fresh scan: it's arriving now, so leave it.
  if (!problem && status === "OUT_FOR_DELIVERY" && ev?.happenedAt && now.getTime() - Date.parse(ev.happenedAt) < 36 * 36e5) return null;
  const lastEvent = ev ? [fmtDay(ev.happenedAt), ev.status, ev.message, ev.city].filter(Boolean).join(" · ") : "";
  const digits = String(order.name || "").replace(/^#/, "");
  const source = f.estimatedDeliveryAt ? "estimated delivery date from the carrier" : "usual delivery time for " + country;
  return {
    order_id: order.id, order_name: order.name, order_number: digits, fulfillment_id: f.id,
    email: String(order.email || "").toLowerCase(),
    first_name: String(order.shippingAddress?.firstName || "").trim(),
    country, city: String(order.shippingAddress?.city || ""),
    carrier: String(info.company || ""), tracking_number: String(info.number || ""),
    tracking_url: trackingUrl(String(info.company || ""), String(info.number || ""), info.url),
    shipped_at: shipped.toISOString(), due_at: due.toISOString(), due_source: f.estimatedDeliveryAt ? "shopify" : "default",
    display_status: status, reason: problem ? "problem" : "late", days_late: daysLate,
    why: problem
      ? `Tracking problem: ${problem}.`
      : `Not delivered ${daysLate} working day${daysLate === 1 ? "" : "s"} after the ${source} (${fmtDay(due)}).`,
    last_event: lastEvent,
  };
}

function draftFor(c: Candidate) {
  const hi = /^[A-Za-zÀ-ÿ'’-]{2,24}$/.test(c.first_name) ? `Hi ${c.first_name}! 😊` : "Hi there! 😊";
  const carrier = c.carrier || "the courier";
  const lines = [
    `[Late parcel heads-up from Eggsy, held for a person. Check the tracking first: if it has been delivered since, delete this draft and resolve the ticket. Otherwise chase ${carrier}, then delete this note and press Send.]`,
    "",
    hi,
    "",
    `We've been keeping an eye on your Lucky Egg order ${c.order_name} and noticed it's taking longer than it should to reach you. Sorry about that!`,
    "",
    c.reason === "problem"
      ? `The tracking shows ${carrier} had a problem delivering it, so we're looking into it with them now and will update you as soon as we hear back.`
      : `We're looking into it with ${carrier} now and will update you as soon as we hear back.`,
  ];
  if (c.tracking_url) lines.push("", `You can follow your parcel here: ${c.tracking_url}`);
  else if (c.tracking_number) lines.push("", `Your tracking number is ${c.tracking_number}.`);
  lines.push("", "If it has turned up in the meantime, just let us know and ignore this email. 💛", "", "Best regards,", "The Lucky Egg Team");
  return lines.join("\n");
}

function noteFor(c: Candidate) {
  return [
    "Late parcel found by Eggsy's morning check (the customer hasn't written in).",
    `Order ${c.order_name} · shipped ${fmtDay(c.shipped_at)} to ${[c.city, c.country].filter(Boolean).join(", ")}`,
    `Expected by ${fmtDay(c.due_at)} (${c.due_source === "shopify" ? "carrier estimate in Shopify" : "Eggsy's usual time for " + c.country})`,
    `Status: ${STATUS_WORDS[c.display_status] || c.display_status}${c.last_event ? " · last update " + c.last_event : ""}`,
    `${c.carrier || "Carrier unknown"}${c.tracking_number ? " · " + c.tracking_number : ""}${c.tracking_url ? " · " + c.tracking_url : ""}`,
    c.why,
  ].join("\n");
}

// The customer's own ticket about this order, if they've already written in.
async function customerTicket(c: { order_number: string; email: string; shipped_at: string }) {
  if (c.order_number) {
    const { data: conv } = await admin.from("conversations").select("id")
      .in("order_number", [c.order_number, "#" + c.order_number]).gte("created_at", new Date(Date.now() - 60 * 864e5).toISOString())
      .not("external_id", "like", "late-parcel:%").order("created_at", { ascending: false }).limit(1);
    if (conv?.length) return conv[0].id as string;
  }
  if (c.email) {
    const { data: conv } = await admin.from("conversations").select("id").eq("customer_handle", c.email)
      .gte("last_message_at", c.shipped_at).neq("status", "ignored").not("external_id", "like", "late-parcel:%")
      .order("last_message_at", { ascending: false }).limit(1);
    if (conv?.length) return conv[0].id as string;
  }
  return null;
}

// Opens the red ticket with the note and the held heads-up draft. Returns the conversation id.
async function openTicket(c: Candidate) {
  // Safe to repeat: if a run was cut off after opening this ticket, reuse it.
  const { data: existing } = await admin.from("conversations").select("id").eq("external_id", `late-parcel:${c.fulfillment_id}`).limit(1);
  if (existing?.length) return existing[0].id as string;
  const now = new Date().toISOString();
  const { data: conv, error } = await admin.from("conversations").insert({
    origin: "email_hey",
    shop: "Lucky Egg",
    customer_name: c.first_name || c.email,
    customer_handle: c.email,
    subject: `Your Lucky Egg order ${c.order_name}`,
    order_number: c.order_number,
    status: "awaiting_approval",
    external_id: `late-parcel:${c.fulfillment_id}`,
    last_message_at: now,
    topic: "Shipping / where's my order",
    overview: `Late parcel (we spotted it first): ${c.why}`,
    summary: `Late parcel heads-up drafted by Eggsy ${fmtDay(now)}`,
    flag: "Late parcel: Eggsy spotted this before the customer wrote in. Check tracking, then send the heads-up.",
    flagged_at: now,
    priority: "red",
    priority_set_by: "eggsy-late-parcel",
    created_at: now,
    updated_at: now,
  }).select("id").single();
  if (error) throw error;
  await admin.from("messages").insert({
    conversation_id: conv.id, direction: "note", author: "Eggsy CX", body: noteFor(c), sent_at: now,
    external_id: `note:late-parcel:${c.fulfillment_id}`,
  });
  await admin.from("suggested_drafts").insert({
    conversation_id: conv.id, body: draftFor(c), body_en: null, language: "en", author: "Eggsy late-parcel check",
    drafted_at: now, superseded: false, external_id: `draft:late-parcel:${c.fulfillment_id}`,
  });
  return conv.id as string;
}

function trackerFields(c: Candidate, now: string) {
  return {
    fulfillment_id: c.fulfillment_id, order_id: c.order_id, order_name: c.order_name, channel: "shopify",
    country: c.country, city: c.city || null, carrier: c.carrier || null, tracking_number: c.tracking_number || null,
    tracking_url: c.tracking_url || null, shipped_at: c.shipped_at, due_at: c.due_at, due_source: c.due_source,
    display_status: c.display_status, reason: c.reason, working_days_late: c.days_late, customer_email: c.email || null,
    first_name: c.first_name || null, last_event: c.last_event || null, why: c.why, last_checked_at: now,
  };
}

function candidateFromRow(r: any): Candidate {
  return {
    order_id: r.order_id, order_name: r.order_name, order_number: String(r.order_name || "").replace(/^#/, ""),
    fulfillment_id: r.fulfillment_id, email: r.customer_email || "", first_name: r.first_name || "", country: r.country || "",
    city: r.city || "", carrier: r.carrier || "", tracking_number: r.tracking_number || "", tracking_url: r.tracking_url || "",
    shipped_at: r.shipped_at, due_at: r.due_at, due_source: r.due_source, display_status: r.display_status || "",
    reason: r.reason, why: r.why || "", last_event: r.last_event || "", days_late: r.working_days_late || 0,
  };
}

async function setting(key: string, fallback: number) {
  const { data } = await admin.from("cx_settings").select("value").eq("key", key).maybeSingle();
  const n = Number(data?.value);
  return Number.isFinite(n) ? n : fallback;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method === "GET") return json({ ok: true, service: "late-parcels", version: VERSION });
  const who = await authorize(req);
  if (who instanceof Response) return who;
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }

  // Staff button on the tracker: open the ticket now for a "watching" parcel.
  if (body.mode === "ticket") {
    const { data: row } = await admin.from("cx_late_parcels").select("*").eq("id", String(body.id || "")).maybeSingle();
    if (!row) return json({ ok: false, error: "not_found" }, 404);
    if (row.conversation_id) return json({ ok: true, conversation_id: row.conversation_id, already: true });
    if (!row.customer_email) return json({ ok: false, error: "No customer email on this order." }, 400);
    try {
      const id = await openTicket(candidateFromRow(row));
      await admin.from("cx_late_parcels").update({ conversation_id: id, status: "ticket", ticket_opened_at: new Date().toISOString(), closed_at: null, closed_by: null }).eq("id", row.id);
      return json({ ok: true, conversation_id: id });
    } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500); }
  }

  const mode = body.mode === "preview" ? "preview" : "run";
  const enabled = await setting("late_parcel_enabled", 1);
  if (mode === "run" && !enabled) return json({ ok: true, mode, skipped: "late_parcel_enabled is 0" });
  const graceDays = await setting("late_parcel_grace_days", 1);
  const ticketAfter = await setting("late_parcel_ticket_after_days", 2);
  const maxAge = await setting("late_parcel_max_age_days", 21);
  const maxNew = Math.max(1, Math.min(Number(body.limit || (await setting("late_parcel_max_per_run", 40))), 100));
  const now = new Date();
  const nowIso = now.toISOString();
  // Orders are read in slices of order date (days ago), so each call stays well inside the time limit.
  // The morning job calls four slices: 0-7, 7-11, 11-15 and 15-28.
  const fromDays = Math.max(0, Number(body.from_days ?? 0));
  const toDays = Math.max(fromDays + 1, Number(body.to_days ?? maxAge + 7));
  const iso = (d: number) => new Date(now.getTime() - d * 864e5).toISOString().slice(0, 10);
  const q = `created_at:>=${iso(toDays)}${fromDays > 0 ? ` created_at:<${iso(fromDays)}` : ""} fulfillment_status:shipped -status:cancelled`;

  // Everything already on the tracker for orders in this slice.
  const { data: rows } = await admin.from("cx_late_parcels").select("*").gte("shipped_at", new Date(now.getTime() - (toDays + 30) * 864e5).toISOString());
  const byFul = new Map<string, any>((rows || []).map((r: any) => [r.fulfillment_id, r]));
  const byOrder = new Map<string, any[]>();
  for (const r of rows || []) byOrder.set(r.order_id, [...(byOrder.get(r.order_id) || []), r]);
  const openSet = new Set((rows || []).filter((r: any) => ["watching", "ticket", "in_touch"].includes(r.status)).map((r: any) => r.fulfillment_id));

  const found: Candidate[] = [];
  const deliveredRows: { id: string; at: string | null }[] = [];
  let after: string | null = null, pages = 0, scanned = 0;
  do {
    const r = await shopify(ORDERS, { q, after });
    if (!r.ok) return json({ ok: false, error: r.error, scanned }, 502);
    const conn = r.data.orders;
    for (const o of conn.nodes || []) {
      scanned++;
      // Tracked parcels that have now arrived.
      for (const f of o.fulfillments || []) {
        const tr = byFul.get(f?.id);
        if (tr && openSet.has(f.id) && (f.deliveredAt || DONE.has(String(f.displayStatus || "")))) deliveredRows.push({ id: tr.id, at: f.deliveredAt || null });
      }
      const c = assess(o, graceDays, maxAge, now, openSet);
      if (c) found.push(c);
    }
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    pages++;
  } while (after && pages < 60);

  const results: any[] = [];
  let created = 0, reserved = 0;
  const tally: Record<string, number> = { new_watching: 0, new_ticket: 0, new_in_touch: 0, watching_to_ticket: 0, updated: 0, delivered: deliveredRows.length, closed_left_alone: 0, run_limit: 0 };
  const handle = async (c: Candidate) => {
    const row = byFul.get(c.fulfillment_id);
    if (row && (row.status === "closed" || row.status === "delivered")) { tally.closed_left_alone++; return; }
    const fields = trackerFields(c, nowIso);
    // Already has a ticket (this parcel, or another parcel on the same order): just refresh the tracking.
    const orderTicket = (byOrder.get(c.order_id) || []).find((r: any) => r.conversation_id);
    if (row && (row.status === "ticket" || row.status === "in_touch")) {
      if (mode === "run") await admin.from("cx_late_parcels").update(fields).eq("id", row.id);
      tally.updated++; return;
    }
    const inTouch = orderTicket ? null : await customerTicket(c);
    const linked = orderTicket?.conversation_id || inTouch;
    const needsTicket = c.reason === "problem" || c.days_late >= ticketAfter;
    let status: string, convId: string | null = linked || null, outcome: string;
    if (linked) { status = orderTicket && orderTicket.status !== "in_touch" ? "ticket" : "in_touch"; outcome = inTouch ? "customer_in_touch" : "order_has_ticket"; }
    else if (needsTicket && c.email) {
      if (reserved >= maxNew) { status = "watching"; outcome = "run_limit"; tally.run_limit++; }
      else { reserved++; status = "ticket"; outcome = row ? "watching_to_ticket" : "new_ticket"; }
    } else { status = "watching"; outcome = needsTicket ? "no_email" : "watching"; }

    if (mode === "preview") { results.push({ order: c.order_name, outcome, status, days_late: c.days_late, reason: c.reason, display: c.display_status, carrier: c.carrier, country: c.country }); }
    else {
      try {
        if (status === "ticket" && !convId) { convId = await openTicket(c); created++; }
        const rec: any = { ...fields, status, conversation_id: convId };
        if (status === "ticket" && outcome !== "order_has_ticket") rec.ticket_opened_at = nowIso;
        const w = row ? await admin.from("cx_late_parcels").update(rec).eq("id", row.id)
          : await admin.from("cx_late_parcels").upsert({ ...rec, flagged_at: nowIso }, { onConflict: "fulfillment_id" });
        if (w.error) throw new Error("tracker: " + w.error.message);
        results.push({ order: c.order_name, outcome, status, conversation_id: convId });
      } catch (e: any) {
        const msg = e?.message ? [e.message, e.details, e.hint].filter(Boolean).join(" | ") : JSON.stringify(e);
        results.push({ order: c.order_name, error: msg });
        // Keep it visible on the tracker even if the ticket couldn't be opened.
        if (!row) await admin.from("cx_late_parcels").upsert({ ...fields, status: "watching", flagged_at: nowIso, note: "Eggsy couldn't open a ticket for this one automatically. Check it by hand." }, { onConflict: "fulfillment_id" });
        return;
      }
    }
    if (outcome === "watching_to_ticket") tally.watching_to_ticket++;
    else if (row) tally.updated++;
    else if (status === "ticket") tally.new_ticket++;
    else if (status === "in_touch") tally.new_in_touch++;
    else tally.new_watching++;
    };
  // Six at a time, so a busy morning stays inside the function time limit.
  for (let k = 0; k < found.length; k += 6) await Promise.all(found.slice(k, k + 6).map(handle));
  if (mode === "run") for (const d of deliveredRows) await admin.from("cx_late_parcels").update({ status: "delivered", delivered_at: d.at, last_checked_at: nowIso }).eq("id", d.id);

  const summary = {
    ok: true, mode, version: VERSION, slice: [fromDays, toDays], complete: !after, scanned_orders: scanned, pages,
    grace_days: graceDays, ticket_after_days: ticketAfter, late_or_problem: found.length, tickets_created: created, ...tally,
  };
  if (mode === "run") await admin.from("cx_settings").upsert({ key: `late_parcel_last_run_${fromDays}_${toDays}`, value: { at: nowIso, ...summary }, updated_at: nowIso, updated_by: "late-parcels" });
  return json({ ...summary, results: results.slice(0, 300) });
});
