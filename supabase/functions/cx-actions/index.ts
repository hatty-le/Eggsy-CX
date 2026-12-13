// cx-actions v24 (13 Dec 2026): refresh_tracking reads every replacement with a Shopify order id and no tracking number (done or created, not cancelled or failed), newest first. It stores tracking_number, tracking_company and tracking_url when Shopify has a fulfilment. A replacement with no fulfilment 48 hours after it was placed is flagged once on the ticket. Nothing is sent to the customer. Shopify is read, not written, by this sync. TFL completion no longer records a null tracking number.
// cx-actions v23 (11 Dec 2026, Eggsy, Hatty 13:01 UK t956u): exception to the 12:26 no-Shopify rule. Marketplace remedies (TikTok, Amazon, Walmart-excluded, Facebook/Instagram marketplace) routed to The Finishing Line (GB/EU ship-to) are placed as £0 Shopify orders fulfilled by TFL: new hook action tfl_order (RRR runner) and the staff replacement button now accepts marketplace tickets for GB/EU. US / Forceget marketplace orders are still refused. No order note, address never stored.
// cx-actions v22 (11 Dec 2026, Eggsy, Hatty 12:26 UK): no Shopify order for a non-Shopify (marketplace) ticket, ever. Marketplace spare parts go to the RRR remedy routine (Amazon MCF, else TFL/Forceget); the staff Shopify replacement refuses marketplace tickets.
// cx-actions v21 (8 Dec 2026, Eggsy): = hatty-le/Eggsy-CX@1e76ee3 + spare_parts action (automatic £0 spare-part replacements, Hatty t852u) + Amazon MCF route (Hatty t858u; cx_mcf_route / cx_mcf_enqueue, see /workspace/mcf/SOP.md). Deployed directly; repo sync pending.
import { createClient } from "npm:@supabase/supabase-js@2";
import { createShopifyTokenStore, scrubSecrets } from "./shopify-token.ts";
import {
  TRACKING_SYNC_STATUSES,
  completionTrackingResult,
  eligibleReplacement,
  planReplacementTracking,
  selectTrackingBatch,
} from "../_shared/replacement-tracking.mjs";

const SHOP = Deno.env.get("SHOPIFY_STORE_DOMAIN") || "lucky-egg-ltd.myshopify.com";
const API = "2025-10";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SUPABASE_URL, SERVICE_KEY);

const cors = {
  "Access-Control-Allow-Origin": "https://eggsy-cx.vercel.app",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-eggsy-hook",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: cors });
}

type Staff = { email: string; jwt: string; hook: boolean };

async function authorize(req: Request): Promise<Staff | Response> {
  const hook = req.headers.get("x-eggsy-hook") || "";
  if (hook) {
    const { data, error } = await admin.rpc("cx_email_hook_ok", { p_secret: hook });
    if (error || !data) return json({ ok: false, error: "unauthorized" }, 401);
    return { email: "hook", jwt: "", hook: true };
  }
  const auth = req.headers.get("Authorization") || "";
  const jwt = auth.replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return json({ ok: false, error: "unauthorized" }, 401);
  const userSb = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
  });
  const { data, error } = await userSb.auth.getUser();
  const email = (data?.user?.email || "").toLowerCase();
  if (error || !email.endsWith("@luckyegg.co")) return json({ ok: false, error: "unauthorized" }, 401);
  return { email, jwt, hook: false };
}

const shopifyTokens = createShopifyTokenStore({
  shop: SHOP,
  readEnv: (name) => Deno.env.get(name),
  readVaultAdminToken: async () => {
    const { data, error } = await admin.rpc("cx_shopify_admin_token");
    if (error || data == null) return null;
    return String(data);
  },
  readVaultClientCredentials: async () => {
    const { data, error } = await admin.rpc("cx_shopify_client_credentials");
    if (error) {
      const missing = /could not find the function|PGRST202|schema cache/i.test(error.message || "");
      return {
        clientId: null,
        clientSecret: null,
        error: missing ? null : "Could not read Shopify client credentials from Vault.",
      };
    }
    let row: { client_id?: unknown; client_secret?: unknown } = {};
    if (typeof data === "string") {
      try { row = JSON.parse(data) as { client_id?: unknown; client_secret?: unknown }; } catch { row = {}; }
    } else if (data && typeof data === "object") {
      row = data as { client_id?: unknown; client_secret?: unknown };
    }
    return {
      clientId: typeof row.client_id === "string" ? row.client_id : null,
      clientSecret: typeof row.client_secret === "string" ? row.client_secret : null,
      error: null,
    };
  },
});

function shopifyGraphqlError(body: { errors?: unknown }, status: number, token: string): string {
  const errors = body?.errors;
  let msg = "";
  if (Array.isArray(errors)) {
    msg = errors.map((e: { message?: string }) => e?.message || "").filter(Boolean).join("; ");
  } else if (typeof errors === "string") {
    msg = errors;
  }
  return scrubSecrets(msg || `Shopify HTTP ${status}`, [token]);
}

async function shopify(query: string, variables: Record<string, unknown> = {}, refresh = false) {
  const auth = await shopifyTokens.get({ forceRefresh: refresh });
  if (!auth.token) {
    return { ok: false as const, error: auth.error || "not_configured", userErrors: [] as { message: string }[] };
  }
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
    return { ok: false as const, error: shopifyGraphqlError(body, res.status, auth.token), userErrors: [] as { message: string }[] };
  }
  return { ok: true as const, data: body.data };
}

function countryCode(v: string) {
  const s = (v || "").trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(s)) return s;
  const map: Record<string, string> = {
    "UNITED KINGDOM": "GB", UK: "GB", "GREAT BRITAIN": "GB", ENGLAND: "GB", SCOTLAND: "GB", WALES: "GB",
    "UNITED STATES": "US", USA: "US", "UNITED STATES OF AMERICA": "US",
    GERMANY: "DE", DEUTSCHLAND: "DE", FRANCE: "FR", CANADA: "CA", IRELAND: "IE",
    AUSTRALIA: "AU", SPAIN: "ES", ITALY: "IT", NETHERLANDS: "NL", BELGIUM: "BE",
    AUSTRIA: "AT", SWEDEN: "SE", POLAND: "PL",
  };
  return map[s] || s.slice(0, 2) || "GB";
}

function addrInput(a: Record<string, string> = {}) {
  return {
    firstName: a.firstName || a.first_name || "",
    lastName: a.lastName || a.last_name || "",
    address1: a.address1 || "",
    address2: a.address2 || "",
    city: a.city || "",
    province: a.province || a.provinceCode || "",
    zip: a.zip || "",
    countryCode: countryCode(a.countryCode || a.countryCodeV2 || a.country || "GB"),
    phone: a.phone || "",
    company: a.company || "",
  };
}

function fmtAddr(a: Record<string, string>) {
  return [a.firstName, a.lastName].filter(Boolean).join(" ") + ", " +
    [a.address1, a.address2, a.city, a.province, a.zip, a.countryCode || a.country].filter(Boolean).join(", ");
}

async function staffClient(staff: Staff) {
  return createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${staff.jwt}` } },
  });
}

async function logNote(staff: Staff, conversationId: string, body: string, ext?: string) {
  const sb = await staffClient(staff);
  await sb.rpc("cx_log_action_note", {
    p_conversation_id: conversationId,
    p_body: body,
    p_external_id: ext || null,
  });
}


// 11 Dec 2026 (Hatty 12:26 UK): Shopify orders are only for Shopify website orders. TikTok, Amazon, Walmart and Facebook/Instagram
// customers whose order is a marketplace order must never get a Shopify order (that includes free £0 spare parts).
async function isShopifyTicket(conv: { origin?: string | null; marketplace?: string | null }): Promise<boolean> {
  const { data, error } = await admin.rpc("cx_is_shopify_ticket", { p_origin: conv.origin ?? null, p_marketplace: conv.marketplace ?? null });
  if (error) return false; // fail closed: no Shopify order when unsure
  return data === true;
}
const NO_SHOPIFY_MSG = "Marketplace order shipping outside the UK/EU: US marketplace replacements (Forceget) never go through Shopify (Hatty 11 Dec). Only GB/EU ship-to marketplace replacements fulfilled by The Finishing Line may be a Shopify order (Hatty 11 Dec 13:01).";

// Hatty 11 Dec 13:01 UK: marketplace remedies routed to TFL (GB / EU27 ship-to) may be a £0 Shopify order fulfilled by TFL.
const TFL_COUNTRIES = new Set(["GB", "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"]);
const isTflCountry = (cc: string) => TFL_COUNTRIES.has((cc || "").toUpperCase());

/** Channel label for tags / sales-report filtering: tiktok_uk, tiktok_eu, amazon_uk, amazon_de, walmart, facebook... */
async function marketplaceChannel(conv: { origin?: string | null; marketplace?: string | null; order_number?: string | null }, order?: string | null): Promise<string> {
  const { data } = await admin.rpc("cx_remedy_channel", { p_origin: conv.origin ?? null, p_marketplace: conv.marketplace ?? null, p_order: order || conv.order_number || null });
  const ch = typeof data === "string" && data ? data : String(conv.origin || "marketplace");
  return ch.toLowerCase().replace(/[^a-z0-9_]/g, "");
}
/** US / Walmart (US only) marketplace channels never go through Shopify; they are Forceget. */
const isUsChannel = (ch: string) => /_us$|^walmart$/.test(ch);

const ORDERS_BY_TAG = `query ByTag($q: String!) {
  orders(first: 10, query: $q, sortKey: CREATED_AT, reverse: true) {
    nodes { id name cancelledAt tags lineItems(first: 20) { nodes { sku quantity } } }
  }
  draftOrders(first: 5, query: $q) { nodes { id name status tags } }
}`;
const VARIANT_BY_SKU = `query VariantBySku($q: String!) {
  productVariants(first: 10, query: $q) {
    nodes { id sku title price product { title status } }
  }
}`;
const FO_MOVE = `mutation FoMove($id: ID!, $loc: ID!) {
  fulfillmentOrderMove(id: $id, newLocationId: $loc) {
    movedFulfillmentOrder { id status assignedLocation { name } }
    userErrors { field message }
  }
}`;

async function loadConversation(id: string) {
  const { data, error } = await admin.from("conversations").select("id,origin,shop,order_number,customer_name,customer_handle,external_id,subject,marketplace").eq("id", id).maybeSingle();
  if (error || !data) return null;
  return data;
}

const SEARCH_Q = `query Search($q: String!) {
  products(first: 25, query: $q) {
    nodes {
      title status
      variants(first: 30) { nodes { id title sku price } }
    }
  }
}`;

const ORDER_LOOKUP = `query Lookup($q: String!) {
  orders(first: 8, query: $q, sortKey: CREATED_AT, reverse: true) {
    nodes {
      id name createdAt cancelledAt email displayFinancialStatus displayFulfillmentStatus
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      shippingAddress { firstName lastName address1 address2 city province provinceCode zip country countryCodeV2 phone company }
      lineItems(first: 50) {
        nodes {
          id title sku quantity refundableQuantity
          variant { id }
          originalUnitPriceSet { shopMoney { amount currencyCode } }
        }
      }
      fulfillments(first: 10) {
        status displayStatus createdAt inTransitAt deliveredAt
        trackingInfo { number url company }
        events(first: 30) { nodes { status happenedAt message city country } }
      }
      fulfillmentOrders(first: 8) { nodes { status requestStatus assignedLocation { name } } }
    }
  }
}`;

const ORDER_GET = `query Get($id: ID!) {
  order(id: $id) {
    id name createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus
    currentTotalPriceSet { shopMoney { amount currencyCode } }
    transactions(first: 20) { id kind status gateway amountSet { shopMoney { amount currencyCode } } }
    lineItems(first: 50) { nodes { id title sku quantity refundableQuantity } }
    fulfillments(first: 10) {
      status createdAt
      trackingInfo { number url company }
    }
    fulfillmentOrders(first: 8) {
      nodes { id status assignedLocation { name } }
    }
  }
}`;

const DRAFT_CREATE = `mutation DraftCreate($input: DraftOrderInput!) {
  draftOrderCreate(input: $input) {
    draftOrder { id name totalPrice presentmentCurrencyCode }
    userErrors { field message }
  }
}`;

const DRAFT_COMPLETE = `mutation DraftComplete($id: ID!) {
  draftOrderComplete(id: $id, paymentPending: false) {
    draftOrder {
      id
      order {
        id name displayFinancialStatus
        fulfillmentOrders(first: 8) { nodes { id status assignedLocation { name } } }
      }
    }
    userErrors { field message }
  }
}`;

const DRAFT_DELETE = `mutation DraftDelete($id: ID!) {
  draftOrderDelete(input: { id: $id }) {
    deletedId
    userErrors { field message }
  }
}`;

const REFUND_CREATE = `mutation Refund($input: RefundInput!) {
  refundCreate(input: $input) {
    refund { id totalRefundedSet { shopMoney { amount currencyCode } } }
    userErrors { field message }
  }
}`;

function orderSearchQuery(raw: string) {
  const n = (raw || "").trim().replace(/^#/, "");
  if (!n) return "";
  if (/^\d+$/.test(n)) return `name:#${n}`;
  return `name:${n}`;
}

async function searchProducts(q: string) {
  const auth = await shopifyTokens.get();
  if (!auth.token) return { ok: false, error: auth.error || "not_configured", products: [] };
  const query = (q || "").trim() ? `${q.trim()} status:active` : "status:active";
  const res = await shopify(SEARCH_Q, { q: query });
  if (!res.ok) return { ok: false, error: res.error, products: [] };
  const products = (res.data.products?.nodes || []).map((p: { title: string; variants: { nodes: { id: string; title: string; sku: string; price: string }[] } }) => ({
    title: p.title,
    variants: (p.variants?.nodes || []).map((v) => ({
      id: v.id,
      title: v.title,
      sku: v.sku,
      price: v.price,
      label: p.title + (v.title && v.title !== "Default Title" ? ` · ${v.title}` : "") + (v.sku ? ` (${v.sku})` : ""),
    })),
  }));
  return { ok: true, products };
}

type TrackEvent = { status?: string; happenedAt?: string; message?: string | null; city?: string | null; country?: string | null };
type Fulfil = {
  status?: string; displayStatus?: string; createdAt?: string; inTransitAt?: string | null; deliveredAt?: string | null;
  trackingInfo?: { number?: string; url?: string; company?: string }[];
  events?: { nodes?: TrackEvent[] };
};

function trackingUrl(company: string, number: string, url?: string) {
  if (url) return url;
  if (!number) return "";
  if (/royal\s*mail/i.test(company)) return `https://www.royalmail.com/track-your-item#/tracking-results/${encodeURIComponent(number)}`;
  return "";
}

/** Latest fulfilment / tracking state for a Shopify order (read-only). */
function deliverySummary(order: any) {
  if (!order) return null;
  const now = Date.now();
  const fuls: Fulfil[] = (order.fulfillments || []).filter((f: Fulfil) => f && f.status !== "CANCELLED");
  fuls.sort((a, b) => Date.parse(b.createdAt || "") - Date.parse(a.createdAt || ""));
  const f = fuls[0];
  const fo = order.fulfillmentOrders?.nodes || [];
  const location = fo[0]?.assignedLocation?.name || null;
  const ageHours = order.createdAt ? (now - Date.parse(order.createdAt)) / 36e5 : null;
  const base = {
    order_name: order.name,
    placed_at: order.createdAt,
    age_hours: ageHours == null ? null : Math.round(ageHours),
    cancelled: !!order.cancelledAt,
    fulfillment_status: order.displayFulfillmentStatus,
    financial_status: order.displayFinancialStatus,
    location,
    ship_country: order.shippingAddress?.countryCodeV2 || null,
    ship_city: order.shippingAddress?.city || null,
    fulfillment_order_status: fo.map((x: { status: string }) => x.status),
  };
  if (!f) return { ...base, shipped: false, carrier: null, tracking_number: null, tracking_url: null, latest: null, days_since_latest: null };
  const info = (f.trackingInfo || []).find((t) => t.number) || (f.trackingInfo || [])[0] || {};
  const evs = (f.events?.nodes || []).slice().sort((a, b) => Date.parse(b.happenedAt || "") - Date.parse(a.happenedAt || ""));
  const ev = evs[0];
  const latest = ev
    ? { status: ev.status || f.displayStatus || f.status, at: ev.happenedAt, message: ev.message || null, place: [ev.city, ev.country].filter(Boolean).join(", ") || null, country: ev.country || null, source: "carrier_event" }
    : { status: f.deliveredAt ? "DELIVERED" : (f.inTransitAt ? "IN_TRANSIT" : (f.displayStatus || f.status || "FULFILLED")), at: f.deliveredAt || f.inTransitAt || f.createdAt, message: null, place: null, country: null, source: "fulfilment" };
  const latestAt = latest.at ? Date.parse(latest.at) : NaN;
  return {
    ...base,
    shipped: true,
    shipped_at: f.createdAt,
    fulfilment_display_status: f.displayStatus || f.status,
    carrier: info.company || null,
    tracking_number: info.number || null,
    tracking_url: trackingUrl(info.company || "", info.number || "", info.url) || null,
    delivered_at: f.deliveredAt || (latest.status === "DELIVERED" ? latest.at : null),
    latest,
    days_since_latest: isNaN(latestAt) ? null : Math.floor((now - latestAt) / 864e5),
  };
}

/** Hatty 25 Nov 2026: a website order number is often only in the email subject ("#11421", "Re: Order #11810
 *  confirmed") or the message, not in conversations.order_number. Pull it out so the lookup uses it. */
function orderNumberFromText(...texts: (string | null | undefined)[]) {
  for (const t of texts) {
    const s = String(t || "");
    const m = s.match(/#\s?(\d{4,6})\b/) || s.match(/\border\s*(?:number|no\.?|num|ref)?\s*(?:is|:)?\s*#?\s?(\d{5})\b/i);
    if (m) return m[1];
  }
  return "";
}

function lookupQueries(conv: any, name?: string, inbound?: string) {
  const qs: { q: string; by: string }[] = [];
  const byName = orderSearchQuery(name || conv?.order_number || "");
  if (byName) qs.push({ q: byName, by: "order_number" });
  if (!name && !conv?.order_number) {
    const fromText = orderNumberFromText(conv?.subject, inbound);
    if (fromText) qs.push({ q: orderSearchQuery(fromText), by: "order_number_in_message" });
  }
  const email = String(conv?.customer_handle || "").trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) qs.push({ q: `email:"${email.replace(/"/g, "")}"`, by: "email" });
  return qs;
}

const norm = (x: unknown) => String(x || "").toLowerCase().normalize("NFKD").replace(/[^a-z]/g, "");

/** Last resort when neither the order number nor the email matches (typo'd checkout email, form sent from
 *  another address): one recent order whose shipping name is the customer's full name. Only counts when it is
 *  the only such order and the email's local part also matches; otherwise a person picks the order. */
async function lookupByCustomerName(conv: any) {
  const full = String(conv?.customer_name || "").trim().split(/\s+/).filter((w) => w.length > 1);
  if (full.length < 2) return null;
  const first = full[0], last = full[full.length - 1];
  const since = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  const clean = (w: string) => w.replace(/[^\p{L}'-]/gu, "");
  const res = await shopify(ORDER_LOOKUP, { q: `${clean(first)} ${clean(last)} created_at:>=${since}` });
  if (!res.ok) return null;
  const nodes = (res.data.orders?.nodes || []).filter((o: any) =>
    norm(o.shippingAddress?.firstName) === norm(first) && norm(o.shippingAddress?.lastName) === norm(last));
  if (nodes.length !== 1) return null;
  const local = (e: unknown) => String(e || "").toLowerCase().split("@")[0];
  const handle = String(conv?.customer_handle || "");
  const emailLocalMatch = handle.includes("@") && local(nodes[0].email) === local(handle);
  return { order: nodes[0], emailLocalMatch };
}

async function latestInboundBody(conversationId: string) {
  const { data } = await admin.from("messages").select("body").eq("conversation_id", conversationId).eq("direction", "inbound").order("sent_at", { ascending: false }).limit(1);
  return String(data?.[0]?.body || "");
}

async function lookupOrder(conversationId: string, name?: string) {
  const conv = await loadConversation(conversationId);
  const auth = await shopifyTokens.get();
  if (!auth.token) return { ok: false, error: auth.error || "not_configured", order: null, conversation: conv };
  const inbound = name || conv?.order_number ? "" : await latestInboundBody(conversationId);
  const qs = lookupQueries(conv, name, inbound);
  for (const { q, by } of qs) {
    const res = await shopify(ORDER_LOOKUP, { q });
    if (!res.ok) return { ok: false, error: res.error, order: null, conversation: conv };
    const nodes = res.data.orders?.nodes || [];
    if (nodes.length) {
      return { ok: true, matched_by: by, order: nodes[0], orders: nodes, delivery: deliverySummary(nodes[0]), conversation: conv };
    }
  }
  if (!name) {
    const hit = await lookupByCustomerName(conv);
    if (hit) {
      return { ok: true, matched_by: hit.emailLocalMatch ? "customer_name_and_email_name" : "customer_name_only", order: hit.order, orders: [hit.order], delivery: deliverySummary(hit.order), conversation: conv };
    }
  }
  return { ok: true, order: null, orders: [], delivery: null, conversation: conv };
}

const WISMO_AUTHOR = "Eggsy (Shopify lookup)";

function dmy(iso?: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "2-digit", year: "numeric" });
}

function humanStatus(s?: string | null) {
  const map: Record<string, string> = {
    LABEL_PRINTED: "Label printed, waiting for the carrier to collect it",
    LABEL_PURCHASED: "Label created, waiting for the carrier to collect it",
    CONFIRMED: "Dispatched, waiting for the carrier's first scan",
    FULFILLED: "Dispatched, waiting for the carrier's first scan",
    SUCCESS: "Dispatched, waiting for the carrier's first scan",
    READY_FOR_PICKUP: "Ready for collection",
    PICKED_UP: "Collected by the carrier",
    CARRIER_PICKED_UP: "Collected by the carrier",
    IN_TRANSIT: "In transit",
    OUT_FOR_DELIVERY: "Out for delivery",
    ATTEMPTED_DELIVERY: "Delivery attempted",
    DELAYED: "Delayed",
    DELIVERED: "Delivered",
    FAILURE: "Delivery problem",
  };
  const k = String(s || "").toUpperCase();
  return map[k] || k.toLowerCase().replace(/_/g, " ");
}

/** Hatty 25 Nov 2026: never write holding lines ("we're checking"); state the looked-up facts.
 *  Build the reply (or a gap note) for a where's-my-order ticket from the Shopify lookup. Follows the KB
 *  "Greenlit auto-send replies" type 1 and "Shipping and delivery" rules: status only; no refund, replacement
 *  or delivery-date promises; failed / stuck / cancelled / wrong-country tracking go to a person.
 *  Hatty 25 Nov 2026 (t589u): delivered is easy: say it shows delivered, ask them to check around and with
 *  neighbours, and to let us know if they can't find it. That reply is complete and auto-queues. */
function wismoDraft(firstName: string, order: any, d: any, opts: { asksRefund?: boolean } = {}) {
  let draft = wismoDraftBase(firstName, order, d);
  // An order that only went out after a week or more gets an apology, not just "good news".
  const lateDays = Math.floor((d.age_hours ?? 0) / 24);
  if (draft.complete && d.shipped && lateDays >= 7 && draft.facts && (draft.facts as Record<string, unknown>).shipping_status !== "delivered"
      && d.shipped_at && Date.now() - Date.parse(d.shipped_at) < 3 * 864e5) {
    const parts = draft.body.split("\n\n");
    parts[1] = `Thank you for getting in touch about your order ${order.name}, and we're really sorry it has taken so long to reach you.`;
    parts[2] = parts[2].replace(/^Good news: it's on its way/, "It has now been dispatched and is on its way");
    draft = { ...draft, body: parts.join("\n\n") };
  }
  if (!opts.asksRefund || !draft.complete) return draft;
  // Hatty 25 Nov 2026: "where's my order, send it now or I want a refund" tickets still get the Shopify lookup.
  // Delivered keeps the simple neighbours reply (t589u). A very late order (placed 14+ days ago) that is now on
  // its way gets the status plus an apology and her choice of a refund (KB 5.13 very late). Anything else where
  // the customer asked for a refund keeps the looked-up facts but waits for a person to decide.
  const facts: Record<string, unknown> = { ...(draft.facts as Record<string, unknown>), customer_asked_refund: true };
  if (facts.shipping_status === "delivered") return { ...draft, facts };
  const ageDays = Math.floor((d.age_hours ?? 0) / 24);
  if (d.shipped && ageDays >= 14) {
    const parts = draft.body.split("\n\n");
    const signIdx = parts.findIndex((p: string) => p.startsWith("If you have any other questions"));
    parts[1] = `Thank you for getting in touch about your order ${order.name}, and we're really sorry it has taken so long to reach you.`;
    parts.splice(signIdx, 0, "If you'd still prefer a refund instead, just reply to this email and we'll arrange it for you.");
    return { ...draft, body: parts.join("\n\n"), facts: { ...facts, days_since_order: ageDays, refund_offered: true } };
  }
  return { ...draft, complete: false, reply_type: null, facts: { ...facts, exception: true }, refundNote: `Customer asked for a refund if it isn't sent; order is ${String(d.fulfillment_status || "").toLowerCase()}${d.shipped ? "" : " (not dispatched)"}, placed ${dmy(d.placed_at)} (${ageDays} days ago). A person decides refund or dispatch, then delete this note` };
}

function wismoDraftBase(firstName: string, order: any, d: any) {
  const hi = `Hi ${firstName || "there"}! 😊`;
  const sign = "If you have any other questions, just let us know 💛\n\nBest regards,\nThe Lucky Egg Team";
  const ref = order.name;
  const facts: Record<string, unknown> = { order_found: true, source: "shopify", order_ref: ref, matched_by: d.matched_by };
  const hold = (note: string, status: string) => ({ body: `[${note.replace(/[\[\]]/g, "")}]\n\n${hi}\n\nThank you for getting in touch about your order ${ref}.\n\n${sign}`, reply_type: null, facts: { ...facts, shipping_status: status, exception: true }, actions: [] as unknown[], complete: false });
  if (d.cancelled) return hold(`Shopify: order ${ref} is cancelled (${String(d.financial_status || "").toLowerCase()}). A person needs to explain this, then delete this note`, "cancelled");
  if (!d.shipped) {
    const age = d.age_hours ?? 0;
    const statusTxt = "unfulfilled";
    if (String(d.fulfillment_status || "").toUpperCase() === "ON_HOLD" || (d.fulfillment_order_status || []).includes("ON_HOLD")) {
      return hold(`Shopify: order ${ref} is on hold at ${d.location || "the warehouse"} and not dispatched. A person needs to check why, then delete this note`, "on hold");
    }
    if (age >= 24 * 7) {
      return hold(`Shopify: order ${ref} was placed ${dmy(d.placed_at)} and is still unfulfilled at ${d.location || "the warehouse"} after ${Math.floor(age / 24)} days. Treat as a very late order per the KB (a person decides the remedy), then delete this note`, "unfulfilled, overdue");
    }
    if (age >= 72) {
      const wh = d.location ? `our ${/forceget/i.test(d.location) ? "US" : "UK"} warehouse` : "our warehouse";
      return {
        body: `${hi}\n\nThank you for getting in touch, and we're sorry you've been left wondering about your order ${ref}.\n\nWe've looked your order up: it hasn't been dispatched yet. It has been with ${wh} since ${dmy(d.placed_at)}, waiting to be picked and packed, so there isn't a tracking number for it yet. We usually pick and ship orders within 72 hours, so yours is running later than it should, and we're sorry about that.\n\nAs soon as it ships, you'll get an email from us with the tracking link. We also sent an order confirmation email when you ordered, so if you haven't seen anything from us it's worth checking your junk or spam folder.\n\n${sign}`,
        reply_type: "tracking_update",
        facts: { ...facts, shipping_status: statusTxt, shipped: false, exception: false, overdue_hours: Math.round(age) },
        actions: [{ description: `Check with ${d.location || "the warehouse"} why website order ${ref} (placed ${dmy(d.placed_at)}) has not been dispatched after ${Math.round(age)} hours, then send the customer the tracking`, owner_team: "warehouse" }],
        complete: true,
      };
    }
    return {
      body: `${hi}\n\nThank you for getting in touch about your order ${ref}.\n\nWe've just checked, and your order hasn't been dispatched yet. We usually pick and ship orders within 72 hours, and as soon as it's on its way you'll get an email from us with the tracking link.\n\nWe also sent an order confirmation email when you ordered, so if you haven't seen anything from us it's worth checking your junk or spam folder.\n\n${sign}`,
      reply_type: "tracking_update",
      facts: { ...facts, shipping_status: statusTxt, shipped: false, exception: false },
      actions: [],
      complete: true,
    };
  }
  const st = String(d.latest?.status || "").toUpperCase();
  const carrier = d.carrier || "our courier";
  const trk = d.tracking_number ? `${carrier} tracking number: ${d.tracking_number}` : "";
  const evCc = String(d.latest?.country || "").toUpperCase().replace("UNITED STATES", "US").replace("UNITED KINGDOM", "GB");
  const shipCc = String(d.ship_country || "").toUpperCase();
  const mismatch = evCc && shipCc && evCc.slice(0, 2) !== shipCc && !(shipCc === "GB" && evCc.slice(0, 2) === "UK")
    ? ` WARNING: the tracking event is in ${d.latest.place} but the order ships to ${d.ship_city || ""} ${shipCc}, so the tracking on this order looks wrong (wrong label or wrong warehouse). Check with the warehouse before replying.`
    : (d.latest?.place ? ` Delivery scan: ${d.latest.place}.` : "");
  if (st === "DELIVERED" || d.delivered_at) {
    if (mismatch.startsWith(" WARNING")) {
      return hold(`Shopify: order ${ref} shows ${carrier}${d.tracking_number ? " " + d.tracking_number : ""} delivered on ${dmy(d.delivered_at || d.latest?.at)}.${mismatch} Then delete this note`, "exception: tracking address mismatch");
    }
    const deliveredOn = dmy(d.delivered_at || d.latest?.at);
    const trkLines = d.tracking_number
      ? `\n\n**${carrier} tracking number:** ${d.tracking_number}${d.tracking_url ? `\n**Track it here:** ${d.tracking_url}` : ""}`
      : "";
    return {
      body: `${hi}\n\nThank you for getting in touch about your order ${ref}.\n\nWe've looked it up, and the ${carrier} tracking shows it as delivered${deliveredOn ? ` on ${deliveredOn}` : ""}.${trkLines}\n\nParcels are sometimes left in a safe place or taken in by a neighbour, so could you please have a look around your property (porch, garden, bin store, behind a gate, mailbox) and check with your neighbours and anyone else at the address?\n\nIf you still can't find it, just reply and let us know.\n\n${sign}`,
      reply_type: "tracking_update",
      facts: { ...facts, shipping_status: "delivered", shipped: true, exception: false, carrier, tracking_number: d.tracking_number, delivered_at: d.delivered_at || d.latest?.at },
      actions: [],
      complete: true,
    };
  }
  if (["FAILURE", "ATTEMPTED_DELIVERY", "DELAYED", "NOT_DELIVERED"].includes(st)) {
    return hold(`Shopify: order ${ref} tracking shows ${humanStatus(st).toLowerCase()} on ${dmy(d.latest?.at)}${d.latest?.message ? " (" + d.latest.message + ")" : ""}, ${carrier}${d.tracking_number ? " " + d.tracking_number : ""}. A person handles this exception, then delete this note`, "exception: " + st.toLowerCase());
  }
  if ((d.days_since_latest ?? 0) >= 7) {
    return hold(`Shopify: order ${ref} was dispatched ${dmy(d.shipped_at)} with ${carrier}${d.tracking_number ? " " + d.tracking_number : ""} and the latest tracking (${humanStatus(st)}, ${dmy(d.latest?.at)}) has not moved for ${d.days_since_latest} days. Treat as possibly lost per the KB, then delete this note`, "stuck, possibly lost");
  }
  if (!d.tracking_number) {
    return hold(`Shopify: order ${ref} is marked dispatched ${dmy(d.shipped_at)} from ${d.location || "the warehouse"} but has no tracking number. Ask the warehouse for tracking, then delete this note`, "fulfilled, no tracking");
  }
  const latestLine = `${humanStatus(st)}${d.latest?.message && d.latest.source === "carrier_event" ? ` (${d.latest.message})` : ""}${d.latest?.place ? `, ${d.latest.place}` : ""}, updated ${dmy(d.latest?.at)}`;
  const partial = String(d.fulfillment_status || "").toUpperCase() === "PARTIALLY_FULFILLED" ? "\n\nPart of your order is on its way now and the rest will follow separately with its own tracking." : "";
  return {
    body: `${hi}\n\nThank you for getting in touch about your order ${ref}.\n\nGood news: it's on its way with ${carrier}. Here's the latest from the tracking:\n\n**Status:** ${latestLine}\n**${carrier} tracking number:** ${d.tracking_number}${d.tracking_url ? `\n**Track it here:** ${d.tracking_url}` : ""}${partial}\n\nThe tracking link will show each update as your parcel moves, right up to delivery.\n\n${sign}`,
    reply_type: "tracking_update",
    facts: { ...facts, shipping_status: st === "IN_TRANSIT" ? "in transit" : "shipped " + st.toLowerCase().replace(/_/g, " "), shipped: true, exception: false, carrier, tracking_number: d.tracking_number, latest_at: d.latest?.at },
    actions: [],
    complete: true,
  };
}

async function wismoDrafts(body: Record<string, unknown>) {
  const dryRun = !!body.dry_run;
  const only = body.conversation_id ? String(body.conversation_id) : null;
  const { data: rows, error } = await admin.rpc("cx_wismo_candidates", { p_limit: Number(body.limit || 20), p_conversation: only });
  if (error) return { ok: false, error: error.message };
  const out: Record<string, unknown>[] = [];
  for (const row of rows || []) {
    const cid = row.conversation_id as string;
    try {
      const got: any = await lookupOrder(cid);
      if (!got.ok) { out.push({ conversation_id: cid, result: "lookup_failed", error: got.error }); continue; }
      if (!got.order) { out.push({ conversation_id: cid, result: "no_order_found" }); continue; }
      const d = { ...got.delivery, matched_by: got.matched_by };
      const first = String(got.order.shippingAddress?.firstName || row.customer_name || "").trim().split(/\s+/)[0] || "";
      const firstName = first ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : "";
      let draft: any = wismoDraft(firstName, got.order, d, { asksRefund: !!row.asks_refund });
      // A name-only match (no order number, email not matching) is a guess: show the facts, let a person confirm.
      if (got.matched_by === "customer_name_only" && draft.complete) {
        draft = { ...draft, complete: false, reply_type: null, refundNote: `Matched ${got.order.name} by the customer's name only (checkout email ${got.order.email || "none"}). Confirm it is her order, then delete this note` };
      }
      // Only a fresh, plain where's-my-order email (one customer message, nothing sent yet, no attachments)
      // gets a fully rewritten reply. Anything else, and every case a person must decide, keeps the
      // existing draft with the Shopify facts added on top, so no context in it is lost.
      const simple = Number(row.inbound_count || 0) <= 1 && Number(row.outbound_count || 0) === 0 && !row.has_attachments;
      if (!draft.complete || !simple) {
        const prev = String(row.draft_body || "").replace(/^\[Shopify lookup[^\]]*\]\s*/, "");
        const factLine = draft.complete || draft.refundNote
          ? `Shopify lookup ${dmy(new Date().toISOString())}: ${got.order.name} ${String(d.fulfillment_status || "").toLowerCase()}${d.location ? " at " + d.location : ""}, placed ${dmy(d.placed_at)}${d.carrier ? ", " + d.carrier : ""}${d.tracking_number ? " " + d.tracking_number : ""}${d.tracking_url ? " " + d.tracking_url : ""}${d.latest ? ", latest " + humanStatus(d.latest.status) + " " + dmy(d.latest.at) : ""}. Suggested status wording: ${draft.body.split("\n\n").slice(1, -2).join(" ")}`
          : (draft.body.match(/^\[([^\]]*)\]/)?.[1] || "");
        const extra = draft.refundNote ? ` ${draft.refundNote}.` : "";
        const inner = (factLine + extra).replace(/^Shopify(:| lookup)\s*/, "").replace(/[\[\]]/g, "");
        const base = prev || draft.body.replace(/^\[[^\]]*\]\s*/, "");
        draft = { ...draft, complete: false, body: `[Shopify lookup: ${inner}]\n\n${base}` };
      }
      const ctx = `Shopify lookup ${new Date().toISOString()}: ${got.order.name} ${d.fulfillment_status}${d.carrier ? ", " + d.carrier : ""}${d.tracking_number ? " " + d.tracking_number : ""}${d.latest ? ", latest " + d.latest.status + " " + (d.latest.at || "") : ""}${d.location ? ", " + d.location : ""}`;
      if (dryRun) { out.push({ conversation_id: cid, result: "dry_run", complete: draft.complete, body: draft.body, facts: draft.facts, actions: draft.actions, delivery: d }); continue; }
      if (["order_number", "order_number_in_message", "email", "customer_name_and_email_name"].includes(got.matched_by)) {
        if (!row.order_number) await admin.from("conversations").update({ order_number: String(got.order.name).replace(/^#/, "") }).eq("id", cid).is("order_number", null);
      }
      const { data: draftId, error: saveErr } = await admin.rpc("cx_save_draft", {
        p_conversation_id: cid,
        p_body: draft.body,
        p_blocking_notes: [],
        p_follow_up_actions: draft.actions,
        p_context: ctx,
        p_language: "en",
        p_body_en: null,
        p_author: WISMO_AUTHOR,
        p_reply_type: draft.reply_type,
        p_reply_facts: draft.facts,
      });
      if (saveErr) { out.push({ conversation_id: cid, result: "save_failed", error: saveErr.message }); continue; }
      let queued: unknown = null;
      if (draft.complete) {
        const { data: q } = await admin.rpc("cx_queue_ready_draft", { p_conversation: cid });
        queued = q;
      }
      out.push({ conversation_id: cid, result: draft.complete ? "redrafted" : "gap_note_with_facts", draft_id: draftId, queue: queued, order: got.order.name, status: d.fulfillment_status, latest: d.latest });
    } catch (e) {
      out.push({ conversation_id: cid, result: "error", error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ok: true, dry_run: dryRun, checked: (rows || []).length, results: out };
}

function routingWarning(country: string, location: string) {
  const cc = countryCode(country);
  const loc = (location || "").toLowerCase();
  if (!loc) return null;
  if (cc === "US" && loc.includes("finishing line")) {
    return "This US address was assigned to The Finishing Line (UK). Web checkout orders to the US usually go to Forceget East or West Coast. Check the fulfilment location before the 3PL ships.";
  }
  if (isTflCountry(cc) && loc.includes("forceget")) {
    return "This UK/EU address was assigned to a Forceget warehouse. UK and EU orders are fulfilled by The Finishing Line.";
  }
  return null;
}

async function previewOrCreateReplacement(body: Record<string, unknown>, staff: Staff) {
  const conversationId = String(body.conversation_id || "");
  const items = (body.items as { variantId?: string; title?: string; sku?: string; quantity?: number; price?: string }[]) || [];
  const address = addrInput((body.address || {}) as Record<string, string>);
  const reason = String(body.reason || "").trim();
  const dryRun = body.dry_run !== false && body.dry_run !== undefined ? !!body.dry_run : !body.create;
  const create = !!body.create && !dryRun;
  const conv = await loadConversation(conversationId);
  if (!conv) return json({ ok: false, error: "conversation not found" }, 400);
  // Hatty 11 Dec 13:01: marketplace tickets may get a TFL-fulfilled £0 Shopify order for a GB/EU ship-to; US/Forceget never.
  const isShopTicket = await isShopifyTicket(conv);
  const mChannel = isShopTicket ? "" : await marketplaceChannel(conv);
  if (!isShopTicket && (!isTflCountry(address.countryCode) || isUsChannel(mChannel))) {
    return json({ ok: false, error: "marketplace_order_no_shopify", message: NO_SHOPIFY_MSG }, 400);
  }
  if (!items.length) return json({ ok: false, error: "Pick at least one product or part." }, 400);
  if (!address.address1 || !address.city || !address.zip || !address.countryCode) {
    return json({ ok: false, error: "A full shipping address is needed (line, city, postcode and country)." }, 400);
  }
  const retail = items.reduce((s, it) => s + (parseFloat(it.price || "0") || 0) * (it.quantity || 1), 0);
  // Marketplace replacements carry extra tags so they can be filtered out of sales reporting, and NO order note
  // (an order with a note goes on hold in Tenevo's Resolution Centre at TFL).
  const tags = isShopTicket ? ["eggsy-replacement", `cx-${conversationId}`] : ["eggsy-replacement", "marketplace-replacement", mChannel, `cx-${conversationId}`];
  const note = isShopTicket ? [
    "Eggsy CX replacement",
    `ticket https://eggsy-cx.vercel.app/inbox/?c=${conversationId}`,
    conv.origin ? `channel ${conv.origin}` : "",
    conv.order_number ? `original order ${conv.order_number}` : "",
    reason ? `reason: ${reason}` : "",
    `created by ${staff.email}`,
  ].filter(Boolean).join(" · ") : "";
  // Normal product line (keeps the SKU the 3PL picks by) with its price overridden to 0, not a 100% discount,
  // so the replacement doesn't inflate gross sales or discounts in Shopify reporting (Harry, agreed by Hatty 7 Dec 2026).
  const lineItems = items.map((it) => ({
    variantId: it.variantId,
    quantity: it.quantity || 1,
    priceOverride: { amount: "0.00", currencyCode: "GBP" },
  }));
  const draftInput = {
    ...(note ? { note } : {}),
    tags,
    taxExempt: true,
    useCustomerDefaultAddress: false,
    shippingAddress: address,
    billingAddress: address,
    lineItems,
    shippingLine: { title: "Replacement — no charge", price: "0.00" },
  };
  // A marketplace ship-to is never stored: keep the country only.
  const payload = { shop: SHOP, tags, note, address: isShopTicket ? address : { countryCode: address.countryCode }, items, reason, retail_value: retail, source_origin: conv.origin, source_order: conv.order_number, ...(isShopTicket ? {} : { marketplace_channel: mChannel, route: "tfl_shopify" }) };

  if (!create) {
    const auth = await shopifyTokens.get();
    return json({
      ok: true,
      dry_run: true,
      would_create: payload,
      shopify_connected: !!auth.token,
      ...(auth.token || !auth.error ? {} : { error: auth.error }),
    });
  }

  const auth = await shopifyTokens.get();
  if (!auth.token) {
    const notConfigured = "Shopify Admin API is not connected to Eggsy CX yet, so a live order was not created. You can create the £0 order in Shopify Admin with these tags and this note, then record the order number here.";
    return json({
      ok: false,
      error: auth.error || "not_configured",
      message: auth.error || notConfigured,
      would_create: payload,
    }, 409);
  }

  if (!isShopTicket && !body.allow_duplicate) {
    const dup = await shopify(ORDERS_BY_TAG, { q: `tag:"cx-${conversationId}" tag:"marketplace-replacement" status:any` });
    if (!dup.ok) return json({ ok: false, error: `duplicate check failed: ${dup.error}. Nothing was ordered.` }, 502);
    const live = (dup.data.orders?.nodes || []).filter((o: { cancelledAt?: string | null }) => !o.cancelledAt);
    const liveDrafts = (dup.data.draftOrders?.nodes || []).filter((d: { status?: string }) => String(d.status || "").toUpperCase() !== "COMPLETED");
    if (live.length || liveDrafts.length) {
      return json({ ok: false, error: "already_placed", message: `This ticket already has a marketplace replacement in Shopify (${live[0]?.name || liveDrafts[0]?.name}). Nothing was ordered.` }, 409);
    }
  }
  const created = await shopify(DRAFT_CREATE, { input: draftInput });
  if (!created.ok) return json({ ok: false, error: created.error }, 502);
  const draftErrs = created.data.draftOrderCreate?.userErrors || [];
  if (draftErrs.length) return json({ ok: false, error: draftErrs.map((e: { message: string }) => e.message).join("; ") }, 400);
  const draft = created.data.draftOrderCreate.draftOrder;
  // Safety: never complete a replacement that isn't free. If the price override didn't take, delete the draft.
  if (parseFloat(draft.totalPrice || "0") !== 0) {
    await shopify(DRAFT_DELETE, { id: draft.id });
    return json({ ok: false, error: `Shopify priced the replacement at ${draft.totalPrice} ${draft.presentmentCurrencyCode || ""}, not 0, so it was not created. Nothing was ordered.` }, 400);
  }
  const completed = await shopify(DRAFT_COMPLETE, { id: draft.id });
  if (!completed.ok) {
    await shopify(DRAFT_DELETE, { id: draft.id });
    return json({ ok: false, error: completed.error }, 502);
  }
  const completeErrs = completed.data.draftOrderComplete?.userErrors || [];
  if (completeErrs.length) {
    await shopify(DRAFT_DELETE, { id: draft.id });
    return json({ ok: false, error: completeErrs.map((e: { message: string }) => e.message).join("; ") }, 400);
  }
  const order = completed.data.draftOrderComplete?.draftOrder?.order;
  if (!order) {
    await shopify(DRAFT_DELETE, { id: draft.id });
    return json({ ok: false, error: "Shopify completed the draft but did not return an order." }, 502);
  }
  const loc = order?.fulfillmentOrders?.nodes?.[0]?.assignedLocation?.name || "";
  const warn = routingWarning(address.countryCode, loc);
  const details = {
    ...payload,
    assigned_location: loc,
    routing_warning: warn,
    financial_status: order?.displayFinancialStatus,
  };
  const sb = await staffClient(staff);
  const { data: row, error } = await sb.from("cx_actions").insert({
    conversation_id: conversationId,
    type: "replacement",
    status: "created",
    details,
    shopify_order_id: order.id,
    shopify_order_name: order.name,
    created_by: staff.email,
  }).select("*").single();
  if (error) return json({ ok: false, error: error.message, order }, 500);
  await logNote(
    staff,
    conversationId,
    `Replacement order ${order.name} created in Shopify (no charge) for ${items.map((i) => `${i.title || i.variantId} × ${i.quantity || 1}`).join(", ")}, shipping to ${isShopTicket ? fmtAddr(address) : `${address.countryCode} (marketplace order, ship-to not stored)`}. Assigned to ${loc || "Shopify’s default location"}.${warn ? " Warning: " + warn : ""}`,
    `note:action:${row.id}`,
  );
  return json({ ok: true, dry_run: false, action: row, order, routing_warning: warn });
}

async function createRefund(body: Record<string, unknown>, staff: Staff) {
  const conversationId = String(body.conversation_id || "");
  const conv = await loadConversation(conversationId);
  if (!conv) return json({ ok: false, error: "conversation not found" }, 400);
  const dryRun = !!body.dry_run || !body.create;
  const create = !!body.create && !dryRun;
  const restock = !!body.restock;
  const notify = body.notify !== false;
  const orderId = String(body.shopify_order_id || "");
  if (!orderId) return json({ ok: false, error: "No Shopify order is linked. Use the manual refund path for marketplace orders." }, 400);
  const auth = await shopifyTokens.get();
  if (!auth.token) {
    const notConfigured = "Shopify Admin API is not connected to Eggsy CX yet, so a live refund was not created.";
    return json({ ok: false, error: auth.error || "not_configured", message: auth.error || notConfigured }, 409);
  }
  const got = await shopify(ORDER_GET, { id: orderId });
  if (!got.ok || !got.data.order) return json({ ok: false, error: got.error || "Shopify order not found" }, 404);
  const order = got.data.order;
  const parent = (order.transactions || []).find((t: { kind: string; status: string }) => t.kind === "SALE" && t.status === "SUCCESS")
    || (order.transactions || []).find((t: { kind: string; status: string }) => t.kind === "CAPTURE" && t.status === "SUCCESS");
  const fullAmount = order.currentTotalPriceSet?.shopMoney?.amount || "0.00";
  const currency = order.currentTotalPriceSet?.shopMoney?.currencyCode || "GBP";
  const amount = String(body.amount || fullAmount);
  const refundLineItems = restock
    ? (order.lineItems?.nodes || [])
      .filter((li: { refundableQuantity: number }) => li.refundableQuantity > 0)
      .map((li: { id: string; refundableQuantity: number }) => ({
        lineItemId: li.id,
        quantity: li.refundableQuantity,
        restockType: "RETURN",
      }))
    : [];
  const input: Record<string, unknown> = {
    orderId,
    note: `Eggsy CX refund · ticket ${conversationId}` + (body.reason ? ` · ${body.reason}` : ""),
    notify,
    refundLineItems,
  };
  if (parent) {
    input.transactions = [{ parentId: parent.id, amount, kind: "REFUND", gateway: parent.gateway }];
  }
  if (dryRun || !create) {
    return json({ ok: true, dry_run: true, would_refund: { order: order.name, amount, currency, restock, notify, input_note: input.note } });
  }
  if (!body.confirm) return json({ ok: false, error: "confirm_required", message: "Confirm the refund before it is created." }, 400);
  const res = await shopify(REFUND_CREATE, { input });
  if (!res.ok) return json({ ok: false, error: res.error }, 502);
  const out = res.data.refundCreate;
  const errs = out?.userErrors || [];
  if (errs.length) return json({ ok: false, error: errs.map((e: { message: string }) => e.message).join("; ") }, 400);
  const refund = out.refund;
  const refunded = refund?.totalRefundedSet?.shopMoney;
  const sb = await staffClient(staff);
  const { data: row, error } = await sb.from("cx_actions").insert({
    conversation_id: conversationId,
    type: "refund",
    status: "done",
    details: {
      amount: refunded?.amount || amount,
      amount_currency: refunded?.currencyCode || currency,
      restock,
      notify,
      reason: body.reason || "",
      shopify_order_name: order.name,
      shopify_order_id: order.id,
      source_origin: conv.origin,
    },
    shopify_order_id: order.id,
    shopify_order_name: order.name,
    shopify_refund_id: refund?.id,
    created_by: staff.email,
    completed_at: new Date().toISOString(),
  }).select("*").single();
  if (error) return json({ ok: false, error: error.message, refund }, 500);
  await logNote(
    staff,
    conversationId,
    `Refund of ${refunded?.amount || amount} ${refunded?.currencyCode || currency} recorded on Shopify order ${order.name}${restock ? " (restocked)" : ""}.`,
    `note:action:${row.id}`,
  );
  return json({ ok: true, dry_run: false, action: row, refund });
}

async function loadRowsAwaitingTracking(conversationId?: string) {
  let q = admin.from("cx_actions").select("*")
    .eq("type", "replacement")
    .in("status", TRACKING_SYNC_STATUSES)
    .not("shopify_order_id", "is", null)
    .order("created_at", { ascending: false })
    .limit(conversationId ? 20 : 200);
  if (conversationId) q = q.eq("conversation_id", conversationId);
  const { data, error } = await q;
  if (error) return { error: error.message, list: [] as Record<string, any>[] };
  const eligible = (data || []).filter((row: Record<string, unknown>) => eligibleReplacement(row));
  if (conversationId) return { list: eligible.slice(0, 20) };
  return { list: selectTrackingBatch(eligible) };
}

async function clearUnfulfilledFlag(conversationId: string, text: string) {
  if (!conversationId || !text) return;
  await admin.from("conversations").update({ flag: null, flagged_at: null }).eq("id", conversationId).eq("flag", text);
}

async function refreshTracking(conversationId?: string) {
  const nowMs = Date.now();
  const loaded = await loadRowsAwaitingTracking(conversationId);
  if (loaded.error) return { ok: false, error: loaded.error, updated: 0, alerted: 0 };
  const auth = await shopifyTokens.get();
  if (!auth.token) return { ok: true, updated: 0, alerted: 0, skipped: auth.error || "not_configured" };
  let updated = 0;
  let alerted = 0;
  for (const row of loaded.list) {
    const got = await shopify(ORDER_GET, { id: row.shopify_order_id });
    if (!got.ok || !got.data.order) continue;
    const plan = planReplacementTracking(row, got.data.order, nowMs);
    const sentAt = new Date(nowMs).toISOString();
    const details = { ...((plan.patch && plan.patch.details) || row.details || {}), tracking_checked_at: sentAt };
    if (plan.action === "clear") {
      await admin.from("cx_actions").update({ details, updated_at: sentAt }).eq("id", row.id);
      await clearUnfulfilledFlag(row.conversation_id, plan.clearFlag);
      continue;
    }
    if (plan.action !== "update") {
      await admin.from("cx_actions").update({ details, updated_at: sentAt }).eq("id", row.id);
      continue;
    }
    if (plan.alert) {
      await noteOnce(row.conversation_id, `note:unfulfilled:${row.id}`, plan.alert.note);
      await admin.from("conversations").update({ flag: plan.alert.text, flagged_at: sentAt }).eq("id", row.conversation_id).is("flag", null);
      alerted++;
    }
    const { error: upErr } = await admin.from("cx_actions").update({ ...plan.patch, details, updated_at: sentAt }).eq("id", row.id);
    if (upErr) continue;
    if (plan.trackingNote) {
      await admin.from("messages").insert({
        conversation_id: row.conversation_id,
        direction: "note",
        author: "Eggsy CX",
        body: plan.trackingNote,
        sent_at: sentAt,
        external_id: `note:action-track:${row.id}:${plan.patch.tracking_number}`,
      });
      updated++;
    }
    if (plan.clearFlag) await clearUnfulfilledFlag(row.conversation_id, plan.clearFlag);
  }
  return { ok: true, updated, alerted, checked: loaded.list.length };
}

// ---------------------------------------------------------------------------------------------------------------
// Spare-part auto replacements (Hatty 8 Dec 2026: "you can now issue free replacements for all components that you
// have in shopify. make this automatic"). Eggsy Drafts decides eligibility per the product CX rules and records it on
// the draft as reply_facts.spare_part = { sku, qty, reason, troubleshooting_done, address_needed, ... }. This action
// re-checks those facts against cx_settings.spare_part_auto_replacements (parts, reasons, stock), finds the address
// (request body, transient; or the Shopify source order), and places a £0 Shopify order at TFL. It logs a cx_actions
// row and an internal note (city and postcode only, never the street), which lets the confirmation draft queue.
// It never places a second order for the same part on the same ticket. Mic orders (and any part) wait for stock.
// Runs from pg_cron (cx-spare-parts) and from SQL: select public.cx_actions_call('{"action":"spare_parts", ...}').
// ---------------------------------------------------------------------------------------------------------------

type SparePartCfg = {
  sku: string; variant_id: string; title: string; game: string;
  reasons: string[]; requires_troubleshooting_for?: string[]; max_qty?: number;
  // stock_mode: "shopify" = check TFL available in Shopify (needs read_inventory); "assume" = TFL holds it, order without a check;
  // "hold" = hold every order with stock_hold_reason until switched. Default "hold".
  stock_mode?: "shopify" | "assume" | "hold"; stock_hold_reason?: string;
};
type SpareCfg = { enabled: boolean; location_id: string; parts: Record<string, SparePartCfg>; ticket_max_age_days?: number; hold_countries?: string[]; hold_countries_reason?: string };
type SpareFacts = {
  sku?: string; qty?: number | string; reason?: string; troubleshooting_done?: boolean | string;
  address_needed?: boolean | string; customer_damage?: boolean | string; broke_after_arrival?: boolean | string;
  replacement_part_broken?: boolean | string; order_ref?: string;
};

const SPARE_AUTHOR = "Eggsy (auto: spare part)";
const truthy = (v: unknown) => v === true || ["true", "1", "yes"].includes(String(v ?? "").toLowerCase());

const VARIANT_STOCK = `query SpareStock($id: ID!, $loc: ID!) {
  productVariant(id: $id) {
    id sku title price inventoryPolicy
    product { title status }
    inventoryItem { tracked inventoryLevel(locationId: $loc) { quantities(names: ["available"]) { name quantity } } }
  }
}`;

async function loadSpareCfg(): Promise<SpareCfg | null> {
  const { data } = await admin.from("cx_settings").select("value").eq("key", "spare_part_auto_replacements").maybeSingle();
  const v = data?.value as SpareCfg | undefined;
  if (!v || typeof v !== "object" || !v.parts) return null;
  return v;
}

type McfCfg = { enabled?: boolean; require_approval?: boolean; mcf_first?: boolean };
async function loadMcfCfg(): Promise<McfCfg | null> {
  const { data } = await admin.from("cx_settings").select("value").eq("key", "mcf_replacements").maybeSingle();
  const v = data?.value as McfCfg | undefined;
  return v && typeof v === "object" ? { enabled: v.enabled === true, require_approval: v.require_approval !== false, mcf_first: v.mcf_first === true } : null;
}

/** Pure eligibility check on the draft facts. Returns { ok } or the reason it can't be auto-ordered. */
function spareEligibility(cfg: SpareCfg, sp: SpareFacts) {
  const sku = String(sp.sku || "").trim().toUpperCase();
  const part = cfg.parts[sku];
  if (!part) return { ok: false as const, code: "unknown_part", why: `${sku || "no SKU"} is not one of the spare parts set up in Shopify` };
  const qty = Math.floor(Number(sp.qty ?? 1));
  const maxQty = part.max_qty ?? 4;
  if (!(qty >= 1) || qty > maxQty) return { ok: false as const, code: "qty", why: `quantity ${sp.qty} is outside 1 to ${maxQty}`, part };
  if (truthy(sp.customer_damage)) return { ok: false as const, code: "customer_damage", why: "customer-caused damage is paid, not a free replacement", part };
  if (truthy(sp.replacement_part_broken)) return { ok: false as const, code: "replacement_broken", why: "the replacement part also arrived broken: ask whether they'd like a refund or another replacement", part };
  if (truthy(sp.broke_after_arrival) && sku === "LE24-MIC1") return { ok: false as const, code: "mic_after_arrival", why: "a mic that broke after arrival is paid; free only if it arrived damaged", part };
  const reason = String(sp.reason || "").trim().toLowerCase();
  if (!part.reasons.includes(reason)) return { ok: false as const, code: "reason", why: `reason "${reason || "none"}" doesn't qualify for a free ${part.title} (allowed: ${part.reasons.join(", ")})`, part };
  if ((part.requires_troubleshooting_for || []).includes(reason) && !truthy(sp.troubleshooting_done)) {
    return { ok: false as const, code: "troubleshoot_first", why: "the reinsert-SD-card step has to be tried first; free headset only if it's still broken after that", part };
  }
  return { ok: true as const, part, sku, qty, reason };
}

async function spareStock(cfg: SpareCfg, part: SparePartCfg) {
  const res = await shopify(VARIANT_STOCK, { id: part.variant_id, loc: cfg.location_id });
  if (!res.ok) return { ok: false as const, error: res.error };
  const v = res.data.productVariant;
  if (!v) return { ok: false as const, error: `variant ${part.variant_id} not found in Shopify` };
  const q = v.inventoryItem?.inventoryLevel?.quantities || [];
  const available = Number(q.find((x: { name: string }) => x.name === "available")?.quantity ?? 0);
  return { ok: true as const, available, tracked: !!v.inventoryItem?.tracked, policy: v.inventoryPolicy, status: v.product?.status, price: v.price };
}

/** Shipping address from the Shopify source order, only when the order number or email matched exactly. */
async function spareAddressFromShopify(conversationId: string, orderRef?: string) {
  const got = await lookupOrder(conversationId, orderRef && /^#?\d{4,6}$/.test(orderRef.trim()) ? orderRef.trim() : undefined);
  if (!got.ok || !got.order) return null;
  if (!["order_number", "order_number_in_message", "email"].includes(String(got.matched_by || ""))) return null;
  const a = got.order.shippingAddress;
  if (!a?.address1 || !a?.city || !a?.zip) return null;
  return { address: addrInput({ ...a, countryCode: a.countryCodeV2 || a.country }), order_name: got.order.name, email: got.order.email || null };
}

async function noteOnce(conversationId: string, ext: string, body: string) {
  const { data } = await admin.from("messages").select("id").eq("external_id", ext).limit(1);
  if (data?.length) return false;
  await admin.from("messages").insert({ conversation_id: conversationId, direction: "note", author: "Eggsy CX", body, sent_at: new Date().toISOString(), external_id: ext });
  return true;
}

async function sparePartOne(cfg: SpareCfg, conversationId: string, opts: { address?: Record<string, string>; dryRun: boolean; by: string; testFacts?: SpareFacts }) {
  const conv = await loadConversation(conversationId);
  if (!conv) return { conversation_id: conversationId, result: "not_found" };
  const { data: drafts } = await admin.from("suggested_drafts").select("id,reply_facts,drafted_at")
    .eq("conversation_id", conversationId).eq("superseded", false).order("drafted_at", { ascending: false }).limit(1);
  // Dry runs may pass test_facts to try a ticket without saving a draft on it.
  const draft = opts.dryRun && opts.testFacts ? { id: "dry-run-test-facts", reply_facts: { spare_part: opts.testFacts } } : drafts?.[0];
  const sp = (draft?.reply_facts as Record<string, unknown> | null)?.spare_part as SpareFacts | undefined;
  if (!draft || !sp || typeof sp !== "object") return { conversation_id: conversationId, result: "no_spare_part_facts" };
  const el = spareEligibility(cfg, sp);
  const short = conversationId.slice(0, 8);
  if (!el.ok) {
    if (!opts.dryRun) await noteOnce(conversationId, `note:spare-ineligible:${draft.id}`, `Spare-part auto order not placed: ${el.why}. The draft stays held until it's redrafted or a person decides.`);
    return { conversation_id: conversationId, draft_id: draft.id, result: "ineligible", code: el.code, why: el.why };
  }
  const { part, sku, qty, reason } = el;
  // One order per part per ticket, ever (a second one means the replacement also failed: ask refund vs another).
  const { data: existing } = await admin.from("cx_actions").select("id,status,shopify_order_name,details")
    .eq("conversation_id", conversationId).eq("type", "replacement").contains("details", { spare_part: true, sku });
  const placed = (existing || []).find((a) => ["created", "done"].includes(String(a.status)));
  if (placed) return { conversation_id: conversationId, draft_id: draft.id, result: "already_placed", order: placed.shopify_order_name || placed.details?.displayable_order_id };
  const openRow = (existing || []).find((a) => a.status === "pending");
  // Amazon MCF (Hatty t858u): an MCF order already queued for this part on this ticket wins; never also order it in Shopify.
  const { data: mcfOpen } = await admin.from("cx_mcf_orders").select("id,status,region,displayable_order_id")
    .eq("conversation_id", conversationId).eq("item_key", sku).in("status", ["pending", "approved", "placed"]).limit(1);
  if (mcfOpen?.length) return { conversation_id: conversationId, draft_id: draft.id, result: "mcf_queued", mcf: mcfOpen[0] };

  // 11 Dec 2026 (Hatty 12:26 UK, amended 13:01): the spare-parts cron never places a marketplace order itself (it has no ship-to). Log the
  // free part as a replacement row for the RRR remedy routine (cx_remedy_claim), which reads the ship-to from the platform order and,
  // for a GB/EU ship-to, calls action tfl_order (£0 Shopify order fulfilled by TFL); spare parts never go via MCF (Mich, 11 Dec); a US ship-to
  // is held for Forceget. The reply stays held (spare_part_order_pending) until that row is done.
  if (!(await isShopifyTicket(conv))) {
    const mDetails = {
      spare_part: true, sku, title: part.title, qty, reason, source: "spare-part-auto", draft_id: draft.id,
      source_origin: conv.origin, source_order: conv.order_number || sp.order_ref || null, troubleshooting_done: truthy(sp.troubleshooting_done),
      no_shopify: true, route: "mcf_or_3pl", hold_reason: "marketplace order: placed by the RRR remedy routine as a TFL-fulfilled £0 Shopify order for a GB/EU ship-to (cx-actions tfl_order, Hatty 11 Dec 13:01); US ship-to waits for Forceget, never Shopify",
    };
    if (opts.dryRun) return { conversation_id: conversationId, draft_id: draft.id, result: "dry_run", route: "mcf_or_3pl", marketplace: true };
    if (openRow) {
      if (openRow.details?.no_shopify !== true) await admin.from("cx_actions").update({ details: { ...(openRow.details || {}), ...mDetails }, updated_at: new Date().toISOString() }).eq("id", openRow.id);
      await admin.rpc("cx_remedy_evaluate", { p_id: openRow.id });
    } else {
      await admin.from("cx_actions").insert({ conversation_id: conversationId, type: "replacement", status: "pending", details: mDetails, created_by: SPARE_AUTHOR });
    }
    await noteOnce(conversationId, `note:spare-marketplace:${conversationId}:${sku}`, `Free spare part (${part.title} × ${qty}) logged for the remedy routine: marketplace order, so the routine reads the ship-to from the platform order and places it. UK/EU: a £0 Shopify order fulfilled by TFL (tagged marketplace-replacement). US: held for Forceget, never Shopify. The reply stays held until it's placed.`);
    return { conversation_id: conversationId, draft_id: draft.id, result: "marketplace_routed", route: "mcf_or_3pl" };
  }

  // Address: transient request body first, then the Shopify source order. Never stored in Eggsy CX beyond city/postcode.
  let address: ReturnType<typeof addrInput> | null = null;
  let addrSource = "";
  let srcOrder = conv.order_number || sp.order_ref || "";
  if (opts.address && Object.keys(opts.address).length) {
    const a = addrInput(opts.address);
    if (a.address1 && a.city && a.zip && a.countryCode && (a.firstName || a.lastName)) { address = a; addrSource = "provided"; }
    else return { conversation_id: conversationId, draft_id: draft.id, result: "address_incomplete", why: "name, address line, city, postcode and country are all needed" };
  }
  if (!address) {
    const hit = await spareAddressFromShopify(conversationId, String(sp.order_ref || conv.order_number || ""));
    if (hit) { address = hit.address; addrSource = "shopify_order"; srcOrder = srcOrder || hit.order_name; }
  }
  const cc = address?.countryCode || "";
  if (address && ["US", "CA", "AU"].includes(cc) && !address.province) {
    address = null; addrSource = "";
  }
  const baseDetails = {
    spare_part: true, sku, title: part.title, qty, reason, source: "spare-part-auto", draft_id: draft.id,
    source_origin: conv.origin, source_order: srcOrder || null, troubleshooting_done: truthy(sp.troubleshooting_done),
  };
  const holdRow = async (hold: string, extra: Record<string, unknown> = {}) => {
    if (opts.dryRun) return;
    const details = { ...baseDetails, hold_reason: hold, ...extra };
    if (openRow) {
      if (openRow.details?.hold_reason !== hold) await admin.from("cx_actions").update({ details: { ...(openRow.details || {}), ...details }, updated_at: new Date().toISOString() }).eq("id", openRow.id);
    } else {
      await admin.from("cx_actions").insert({ conversation_id: conversationId, type: "replacement", status: "pending", details, created_by: SPARE_AUTHOR });
    }
  };
  if (!address) {
    const asked = truthy(sp.address_needed);
    await holdRow("waiting on the customer's postal address");
    return { conversation_id: conversationId, draft_id: draft.id, result: "awaiting_address", draft_asks_for_address: asked };
  }
  const countryHeld = (cfg.hold_countries || []).includes(address.countryCode);
  const mode = part.stock_mode || "hold";
  let available: number | null = null;
  let stockHold: string | null = null;
  if (!countryHeld) {
    if (mode === "hold") stockHold = part.stock_hold_reason || `waiting on ${part.title} stock`;
    else if (mode === "shopify") {
      const stock = await spareStock(cfg, part);
      if (!stock.ok) stockHold = /read_inventory|access denied/i.test(stock.error || "") ? "waiting on stock: Eggsy CX can't read Shopify stock (no read_inventory access)" : `stock check failed: ${stock.error}`;
      else { available = stock.available; if (stock.available < qty) stockHold = part.stock_hold_reason || `waiting on ${part.title} stock`; }
    }
  }
  // Amazon MCF route (Hatty t858u): used when the TFL route would hold (non-UK/EU address or no TFL stock), or first when
  // cx_settings.mcf_replacements.mcf_first=true and require_approval=false. Queues a cx_mcf_orders row (city/postcode only);
  // a browser agent places it per /workspace/mcf/SOP.md and cx_mcf_mark_placed logs the replacement that releases the reply.
  let mcfRoute: Record<string, unknown> | null = null;
  const mcfCfg = await loadMcfCfg();
  if (mcfCfg?.enabled && (countryHeld || stockHold || (mcfCfg.mcf_first && !mcfCfg.require_approval))) {
    const { data: route, error: rErr } = await admin.rpc("cx_mcf_route", { p_item_key: sku, p_country: address.countryCode, p_qty: qty, p_conversation: conversationId });
    mcfRoute = rErr ? { route: null, reason: `route_error: ${rErr.message}` } : (route as Record<string, unknown>);
    if (mcfRoute?.route === "mcf") {
      if (opts.dryRun) return { conversation_id: conversationId, draft_id: draft.id, result: "dry_run", route: "mcf", mcf: mcfRoute, address_source: addrSource, ship: { city: address.city, zip: address.zip, countryCode: address.countryCode } };
      const { data: q, error: qErr } = await admin.rpc("cx_mcf_enqueue", { p: {
        conversation_id: conversationId, item_key: sku, qty, country: address.countryCode, city: address.city, postcode: address.zip,
        source: "spare_part", title: part.title, address_source: addrSource, source_order: srcOrder || null, draft_id: draft.id,
        cx_action_id: openRow?.id || null, created_by: SPARE_AUTHOR,
      } });
      const qr = q as Record<string, unknown> | null;
      if (!qErr && qr?.ok) {
        await holdRow(`queued for Amazon MCF (${qr.region}) as ${qr.displayable_order_id}${qr.status === "pending" ? ", waiting for Hatty's approval" : ""}`,
          { ship_city: address.city, ship_postcode: address.zip, ship_country: address.countryCode, route: "mcf", mcf_row_id: qr.id, address_source: addrSource });
        return { conversation_id: conversationId, draft_id: draft.id, result: "mcf_queued", mcf: qr, address_source: addrSource };
      }
      mcfRoute = { ...mcfRoute, route: null, reason: `enqueue_failed: ${qErr?.message || JSON.stringify(qr)}` };
    }
  }
  const mcfCheck = mcfRoute ? String(mcfRoute.reason || "") : null;
  if (countryHeld) {
    const why = cfg.hold_countries_reason || `shipping a spare part to ${address.countryCode} isn't switched on yet`;
    if (!opts.dryRun) {
      await holdRow(why, { ship_city: address.city, ship_postcode: address.zip, ship_country: address.countryCode, mcf_check: mcfCheck });
      await noteOnce(conversationId, `note:spare-country:${conversationId}:${sku}`, `Spare-part replacement (${part.title} × ${qty}) is held: ${why}. The reply stays held until it's ordered.`);
    }
    return { conversation_id: conversationId, draft_id: draft.id, result: "held_country", hold: why, country: address.countryCode, mcf_check: mcfCheck };
  }
  if (stockHold && !opts.dryRun) {
    await holdRow(stockHold, { ship_city: address.city, ship_postcode: address.zip, ship_country: address.countryCode, stock_available: available, mcf_check: mcfCheck });
    await noteOnce(conversationId, `note:spare-stock:${conversationId}:${sku}`, `Spare-part replacement (${part.title} × ${qty}) is held: ${stockHold}. It will be ordered automatically once that's cleared, and the reply stays held until then.`);
    return { conversation_id: conversationId, draft_id: draft.id, result: "held_stock", hold: stockHold, available, mcf_check: mcfCheck };
  }

  if (!(await isShopifyTicket(conv))) return { conversation_id: conversationId, draft_id: draft.id, result: "refused", error: NO_SHOPIFY_MSG };
  const tags = ["eggsy-replacement", "spare-part-replacement", "eggsy-cx", `cx-${conversationId}`];
  const note = [
    "Eggsy CX spare-part replacement (automatic)",
    `ticket https://eggsy-cx.vercel.app/inbox/?c=${conversationId}`,
    `channel ${conv.origin}${conv.shop ? " " + conv.shop : ""}`,
    srcOrder ? `original order ${srcOrder}` : "original order unknown",
    `part ${sku} × ${qty}`,
    `reason: ${reason.replace(/_/g, " ")}${truthy(sp.troubleshooting_done) ? " (SD card reinserted, still broken)" : ""}`,
  ].join(" · ");
  const draftInput = {
    note, tags, taxExempt: true, useCustomerDefaultAddress: false,
    shippingAddress: address, billingAddress: address,
    lineItems: [{ variantId: part.variant_id, quantity: qty, priceOverride: { amount: "0.00", currencyCode: "GBP" } }],
    shippingLine: { title: "Replacement — no charge", price: "0.00" },
  };
  if (opts.dryRun) {
    const redacted = { ...draftInput, shippingAddress: { city: address.city, zip: address.zip, countryCode: address.countryCode, province: address.province, street: "(redacted)" }, billingAddress: "(same as shipping)" };
    return { conversation_id: conversationId, draft_id: draft.id, result: "dry_run", address_source: addrSource, stock_mode: mode, stock_available: available, would_hold: stockHold, mcf_check: mcfCheck, would_create: redacted };
  }
  const created = await shopify(DRAFT_CREATE, { input: draftInput });
  if (!created.ok) return { conversation_id: conversationId, result: "error", error: created.error };
  const dErr = created.data.draftOrderCreate?.userErrors || [];
  if (dErr.length) return { conversation_id: conversationId, result: "error", error: dErr.map((e: { message: string }) => e.message).join("; ") };
  const dOrder = created.data.draftOrderCreate.draftOrder;
  if (parseFloat(dOrder.totalPrice || "0") !== 0) {
    await shopify(DRAFT_DELETE, { id: dOrder.id });
    return { conversation_id: conversationId, result: "error", error: `Shopify priced it at ${dOrder.totalPrice}, not 0; draft deleted, nothing ordered` };
  }
  const done = await shopify(DRAFT_COMPLETE, { id: dOrder.id });
  const cErr = done.ok ? (done.data.draftOrderComplete?.userErrors || []) : [];
  const order = done.ok ? done.data.draftOrderComplete?.draftOrder?.order : null;
  if (!done.ok || cErr.length || !order) {
    await shopify(DRAFT_DELETE, { id: dOrder.id });
    const err = done.ok ? (cErr.map((e: { message: string }) => e.message).join("; ") || "no order returned") : done.error;
    await holdRow(`Shopify refused the order: ${err}`, { ship_city: address.city, ship_postcode: address.zip, ship_country: address.countryCode });
    await noteOnce(conversationId, `note:spare-fail:${conversationId}:${sku}`, `Spare-part replacement (${part.title} × ${qty}) could not be ordered: Shopify said "${err}". Nothing was ordered; the draft order was deleted and the reply stays held. It retries automatically.`);
    return { conversation_id: conversationId, result: "error", error: err };
  }
  const loc = order.fulfillmentOrders?.nodes?.[0]?.assignedLocation?.name || "";
  const warn = routingWarning(address.countryCode, loc);
  if (openRow) {
    await admin.from("cx_actions").update({ status: "cancelled", updated_at: new Date().toISOString(), details: { ...(openRow.details || {}), cleanup_note: `superseded by spare-part order ${order.name}` } }).eq("id", openRow.id);
  }
  const { data: row, error } = await admin.from("cx_actions").insert({
    conversation_id: conversationId, type: "replacement", status: "created",
    details: { ...baseDetails, shop: SHOP, tags, ship_city: address.city, ship_postcode: address.zip, ship_country: address.countryCode, address_source: addrSource, assigned_location: loc, routing_warning: warn, financial_status: order.displayFinancialStatus, placed_by: opts.by },
    shopify_order_id: order.id, shopify_order_name: order.name, created_by: SPARE_AUTHOR,
  }).select("id").single();
  if (error) return { conversation_id: conversationId, result: "order_created_log_failed", order: order.name, error: error.message };
  await admin.from("messages").insert({
    conversation_id: conversationId, direction: "note", author: "Eggsy CX", sent_at: new Date().toISOString(), external_id: `note:action:${row.id}`,
    body: `Spare-part replacement order ${order.name} created in Shopify automatically (no charge): ${part.title} × ${qty}, reason ${reason.replace(/_/g, " ")}. Shipping to ${address.city} ${address.zip} ${address.countryCode} (address from ${addrSource === "provided" ? "the customer" : "the Shopify order"}). Assigned to ${loc || "Shopify's default location"}.${warn ? " Warning: " + warn : ""}`,
  });
  return { conversation_id: conversationId, draft_id: draft.id, result: "order_created", order: order.name, location: loc, routing_warning: warn };
}

async function sparePartsAction(body: Record<string, unknown>, staff: Staff) {
  const cfg = await loadSpareCfg();
  if (!cfg) return { ok: false, error: "spare_part_auto_replacements is not configured" };
  const dryRun = truthy(body.dry_run);
  if (!cfg.enabled && !dryRun) return { ok: true, disabled: true, results: [] };
  const auth = await shopifyTokens.get();
  if (!auth.token) return { ok: false, error: auth.error || "not_configured" };
  const by = staff.hook ? "pg_cron/sql hook" : staff.email;
  const one = body.conversation_id ? String(body.conversation_id) : "";
  if (one) {
    const res = await sparePartOne(cfg, one, { address: (body.address || undefined) as Record<string, string> | undefined, dryRun, by, testFacts: (body.test_facts || undefined) as SpareFacts | undefined });
    return { ok: true, dry_run: dryRun, results: [res] };
  }
  const since = new Date(Date.now() - (cfg.ticket_max_age_days ?? 30) * 864e5).toISOString();
  const { data: rows, error } = await admin.from("suggested_drafts").select("conversation_id")
    .eq("superseded", false).not("reply_facts->spare_part", "is", null).gte("drafted_at", since).limit(40);
  if (error) return { ok: false, error: error.message };
  const ids = [...new Set((rows || []).map((r) => r.conversation_id as string))];
  const { data: open } = ids.length
    ? await admin.from("cx_conversation_state").select("conversation_id,bucket").in("conversation_id", ids)
    : { data: [] as { conversation_id: string; bucket: string }[] };
  const live = (open || []).filter((s) => s.bucket !== "resolved" && s.bucket !== "junk").map((s) => s.conversation_id);
  const results = [];
  for (const id of live) {
    try { results.push(await sparePartOne(cfg, id, { dryRun, by })); }
    catch (e) { results.push({ conversation_id: id, result: "error", error: e instanceof Error ? e.message : String(e) }); }
  }
  return { ok: true, dry_run: dryRun, checked: live.length, results };
}

// ---------------------------------------------------------------------------------------------------------------
// TFL Shopify order for a marketplace remedy (Hatty 11 Dec 2026 13:01 UK, t956u). Hook action "tfl_order", called by the RRR remedy
// runner (and the grok-queue routine) through public.cx_remedy_tfl_place(...) with the ship-to read from the PLATFORM order.
//   body: { action_id, sku, qty, address:{firstName,lastName,address1,address2,city,province,zip,countryCode,phone}, by, dry_run }
// Rules: GB / EU27 ship-to only; US channels and Walmart (Forceget) are refused; Shopify tickets use the normal process.
// Line = the real variant (matched by exact SKU, so Tenevo matches it) with priceOverride 0 (not a discount); tags eggsy-replacement,
// marketplace-replacement, <channel>, cx-<conversation>, cx-action-<id>; NO order note (a note holds the order in Tenevo's Resolution
// Centre); no customer email. The address is only in the request; it is never written to the DB, notes, logs or the response
// (country code only). One order per action ever: a DB marker (cx_remedy_tfl_lock) plus a Shopify tag search before creating.
// ---------------------------------------------------------------------------------------------------------------
const TFL_AUTHOR = "Eggsy (auto: TFL Shopify)";

async function tflOrderAction(body: Record<string, unknown>, staff: Staff) {
  const actionId = String(body.action_id || "");
  const sku = String(body.sku || "").trim().toUpperCase();
  const qty = Math.floor(Number(body.qty ?? 1));
  const dryRun = truthy(body.dry_run);
  const by = String(body.by || (staff.hook ? "pg_cron/sql hook" : staff.email)).slice(0, 80);
  if (!/^[0-9a-f-]{36}$/i.test(actionId)) return { ok: false, result: "error", error: "action_id required" };
  if (!sku || !(qty >= 1 && qty <= 4)) return { ok: false, result: "error", error: "sku and qty (1 to 4) required" };
  const rawCc = String((body.address as Record<string, unknown> | undefined)?.countryCode ?? "");
  if (!body.address || typeof body.address !== "object" || !rawCc) return { ok: false, result: "error", error: "ship-to address (from the platform order) required" };
  const address = addrInput(body.address as Record<string, string>);
  if (!address.address1 || !address.city || !address.zip || !address.countryCode || !(address.firstName || address.lastName)) {
    return { ok: false, result: "address_incomplete", error: "name, address line, city, postcode and country are all needed" };
  }
  const country = address.countryCode;
  if (!isTflCountry(country)) {
    return { ok: false, result: "refused_country", country, error: `ship-to ${country} is not UK/EU: it goes to Forceget / the 3PL, never Shopify (Hatty 11 Dec)` };
  }

  const { data: act } = await admin.from("cx_actions").select("id,conversation_id,type,status,auto_status,auto_channel,details,shopify_order_name").eq("id", actionId).maybeSingle();
  if (!act) return { ok: false, result: "error", error: "action not found" };
  if (act.type !== "replacement") return { ok: false, result: "error", error: "not a replacement" };
  const conv = await loadConversation(act.conversation_id);
  if (!conv) return { ok: false, result: "error", error: "conversation not found" };
  if (await isShopifyTicket(conv)) return { ok: false, result: "refused", error: "Shopify website ticket: use the normal Shopify process, not tfl_order" };
  const d = (act.details || {}) as Record<string, any>;
  const channel = await marketplaceChannel(conv, d.remedy?.order_number || d.source_order || null);
  if (isUsChannel(channel)) return { ok: false, result: "refused_channel", channel, error: "US marketplace orders (Forceget) never go through Shopify" };
  if (channel === "meta_unmatched" || channel === "shopify" || !channel) return { ok: false, result: "refused_channel", channel, error: "ticket is not matched to a marketplace order" };

  // product rules: a free spare part only comes from the spare-part pipeline (eligibility, SD-card step, mic damaged-on-arrival).
  const cfg = await loadSpareCfg();
  const part = cfg?.parts?.[sku];
  if (part && d.spare_part !== true) return { ok: false, result: "refused", error: `${sku} is a spare part: it must come from the spare-part pipeline (eligibility checks), not a hand-made row` };
  if (d.spare_part === true && String(d.sku || "").toUpperCase() !== sku) return { ok: false, result: "refused", error: `row is for spare part ${d.sku}, not ${sku}` };
  if (d.spare_part === true && Number(d.qty ?? 1) < qty) return { ok: false, result: "refused", error: `row allows qty ${d.qty ?? 1}` };
  if (d.hold_reason && /customer-caused|customer_caused/i.test(String(d.hold_reason))) return { ok: false, result: "refused", error: "customer-caused damage is held" };

  const auth = await shopifyTokens.get();
  if (!auth.token) return { ok: false, result: "error", error: auth.error || "not_configured" };

  // variant: the spare-part config, else the real product variant with exactly this SKU (Tenevo matches by SKU)
  let variantId = part?.variant_id || "";
  let title = part?.title || "";
  if (!variantId) {
    const v = await shopify(VARIANT_BY_SKU, { q: `sku:${JSON.stringify(sku)}` });
    if (!v.ok) return { ok: false, result: "error", error: `SKU lookup failed: ${v.error}` };
    const hits = (v.data.productVariants?.nodes || []).filter((n: { sku?: string }) => String(n.sku || "").toUpperCase() === sku);
    if (hits.length !== 1) {
      const pre = sku.split("-")[0];
      const c = await shopify(VARIANT_BY_SKU, { q: `sku:${pre}*` });
      const cands = (c.ok ? c.data.productVariants?.nodes || [] : []).map((n: { sku?: string; product?: { title?: string } }) => `${n.sku} (${n.product?.title})`).slice(0, 10);
      return { ok: false, result: "sku_not_found", error: hits.length ? `${hits.length} variants match ${sku}` : `no Shopify variant with SKU ${sku}`, candidates: cands };
    }
    if (String(hits[0].product?.status || "").toUpperCase() !== "ACTIVE") return { ok: false, result: "sku_not_found", error: `${sku} is not an active product in Shopify` };
    variantId = hits[0].id; title = `${hits[0].product?.title || sku}`;
  }

  // duplicate checks (Shopify side): this action, and the same SKU already ordered for this ticket
  const dup = await shopify(ORDERS_BY_TAG, { q: `(tag:"cx-action-${actionId}" OR tag:"cx-${conv.id}") status:any` });
  if (!dup.ok) return { ok: false, result: "error", error: `duplicate check failed: ${dup.error}. Nothing was ordered.` };
  const clash = (dup.data.orders?.nodes || []).find((o: { cancelledAt?: string | null; tags?: string[]; lineItems?: { nodes?: { sku?: string }[] } }) =>
    !o.cancelledAt && ((o.tags || []).includes(`cx-action-${actionId}`) ||
      ((o.tags || []).includes("marketplace-replacement") && (o.lineItems?.nodes || []).some((li) => String(li.sku || "").toUpperCase() === sku)))
  );
  const clashDraft = (dup.data.draftOrders?.nodes || []).find((x: { status?: string; tags?: string[] }) => String(x.status || "").toUpperCase() !== "COMPLETED" && (x.tags || []).includes(`cx-action-${actionId}`));
  if (clash || clashDraft) {
    return { ok: true, result: "already_placed", order: clash?.name || clashDraft?.name, note: "found in Shopify by tag; nothing created" };
  }
  const { data: mcfOpen } = await admin.from("cx_mcf_orders").select("id,status,region").eq("conversation_id", conv.id).eq("item_key", sku).in("status", ["pending", "approved", "placed"]).limit(1);
  if (mcfOpen?.length) return { ok: false, result: "mcf_queued", error: "an Amazon MCF order is already queued/placed for this item on this ticket", mcf: mcfOpen[0] };

  const tags = ["eggsy-replacement", "marketplace-replacement", channel, `cx-${conv.id}`, `cx-action-${actionId}`];
  const draftInput = {
    tags, taxExempt: true, useCustomerDefaultAddress: false,
    shippingAddress: address, billingAddress: address,
    lineItems: [{ variantId, quantity: qty, priceOverride: { amount: "0.00", currencyCode: "GBP" } }],
    shippingLine: { title: "Replacement — no charge", price: "0.00" },
  };
  if (dryRun) {
    return { ok: true, result: "dry_run", route: "tfl_shopify", channel, sku, qty, title, variant_id: variantId, tags, country, note: null, price_override: "0.00", would_create: "draft order (no note, no email), then complete" };
  }
  if (!["claimed"].includes(String(act.auto_status)) && d.queue !== "grok") return { ok: false, result: "error", error: `action is not claimed by the runner (auto_status ${act.auto_status})` };

  // once-only marker
  const { data: lock } = await admin.rpc("cx_remedy_tfl_lock", { p_id: actionId, p_by: by });
  if (!lock?.ok) return { ok: lock?.error === "already", result: lock?.error === "already" ? "already_placed" : "error", order: lock?.order || null, state: lock?.state || null, error: lock?.error === "already" ? `marker is '${lock?.state}'${lock?.order ? ` (${lock.order})` : ", order unknown: check Shopify for tag cx-action-" + actionId + " before anyone retries"}` : lock?.error };
  const clean = async (why: string) => { await admin.rpc("cx_remedy_tfl_record", { p_id: actionId, p_data: { state: "failed_clean", error: why.slice(0, 300) } }); };

  const created = await shopify(DRAFT_CREATE, { input: draftInput });
  if (!created.ok) { await clean(created.error || "draft create failed"); return { ok: false, result: "error", error: created.error }; }
  const dErr = created.data.draftOrderCreate?.userErrors || [];
  if (dErr.length) { const m = dErr.map((e: { message: string }) => e.message).join("; "); await clean(m); return { ok: false, result: "error", error: m }; }
  const dOrder = created.data.draftOrderCreate.draftOrder;
  if (parseFloat(dOrder.totalPrice || "0") !== 0) {
    await shopify(DRAFT_DELETE, { id: dOrder.id });
    await clean(`priced at ${dOrder.totalPrice}`);
    return { ok: false, result: "error", error: `Shopify priced it at ${dOrder.totalPrice}, not 0; draft deleted, nothing ordered` };
  }
  const done = await shopify(DRAFT_COMPLETE, { id: dOrder.id });
  const cErr = done.ok ? (done.data.draftOrderComplete?.userErrors || []) : [];
  const order = done.ok ? done.data.draftOrderComplete?.draftOrder?.order : null;
  if (!done.ok || cErr.length || !order) {
    // The completion call may have gone through without us seeing it: do not delete or retry blind; leave the marker as 'placing'.
    const err = done.ok ? (cErr.map((e: { message: string }) => e.message).join("; ") || "no order returned") : done.error;
    await admin.rpc("cx_remedy_tfl_record", { p_id: actionId, p_data: { state: "placing", draft_id: dOrder.id, draft_name: dOrder.name, error: String(err).slice(0, 300) } });
    return { ok: false, result: "uncertain", error: `Shopify draft ${dOrder.name} could not be confirmed as completed (${err}). Check Shopify for tag cx-action-${actionId}; do not retry blind.`, draft: dOrder.name };
  }

  // fulfilment location must be TFL; try to move our own new order if Shopify allocated it elsewhere
  let fo = order.fulfillmentOrders?.nodes?.[0];
  let loc = String(fo?.assignedLocation?.name || "");
  let moved = false;
  if (!/finishing line/i.test(loc) && fo?.id && cfg?.location_id) {
    const mv = await shopify(FO_MOVE, { id: fo.id, loc: cfg.location_id });
    const mvErr = mv.ok ? (mv.data.fulfillmentOrderMove?.userErrors || []) : [{ message: mv.error }];
    const newLoc = mv.ok ? mv.data.fulfillmentOrderMove?.movedFulfillmentOrder?.assignedLocation?.name : "";
    if (!mvErr.length && /finishing line/i.test(String(newLoc || ""))) { loc = String(newLoc); moved = true; }
  }
  const atTfl = /finishing line/i.test(loc);
  await admin.rpc("cx_remedy_tfl_record", { p_id: actionId, p_data: {
    state: atTfl ? "placed" : "placed_wrong_location", order: order.name, order_id: order.id, location: loc || null, moved_to_tfl: moved,
    sku, qty, channel, country, tags, financial_status: order.displayFinancialStatus, at: new Date().toISOString(), by,
  } });
  await admin.from("messages").insert({
    conversation_id: conv.id, direction: "note", author: "Eggsy CX", sent_at: new Date().toISOString(), external_id: `note:tfl-shopify:${actionId}`,
    body: `Marketplace replacement placed as £0 Shopify order ${order.name} (${title || sku} × ${qty}, ${channel}, ship-to ${country}; ship-to not stored). Fulfilment location: ${loc || "unknown"}${moved ? " (moved to TFL)" : ""}. Tagged marketplace-replacement. No order note, so Tenevo should not hold it.${atTfl ? "" : " WARNING: not at The Finishing Line, a person must check this order."}`,
  });
  if (!atTfl) {
    if (act.auto_status === "claimed") await admin.rpc("cx_remedy_fail", { p_id: actionId, p_by: by, p_reason: `Shopify order ${order.name} was created but allocated to "${loc || "unknown location"}", not TFL: a person must move it to The Finishing Line (or cancel it)`, p_hold: true });
    return { ok: false, result: "placed_wrong_location", order: order.name, location: loc };
  }
  // done: mark the remedy complete (claimed rows) or the grok-queue row
  await admin.from("cx_actions").update({ auto_route: "tfl_shopify", updated_at: new Date().toISOString() }).eq("id", actionId);
  if (act.auto_status === "claimed") {
    await admin.rpc("cx_remedy_complete", {
      p_id: actionId,
      p_by: by,
      p_result: completionTrackingResult({
        route: "tfl_shopify",
        platform_ref: order.name,
        amount: 0,
        currency: "GBP",
        note: `£0 Shopify order ${order.name} at TFL (${channel}, ${sku} × ${qty})`,
      }),
    });
  } else {
    // Tracking columns are left as they are. refresh_tracking fills them when Shopify has a fulfilment.
    await admin.from("cx_actions").update({
      status: "done", completed_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      details: { ...d, tfl_shopify: { state: "placed", order: order.name }, placed_by: "grok", placed_via: "Shopify £0 order (TFL)", placed_at: new Date().toISOString(), placed_order: order.name },
    }).eq("id", actionId);
  }
  return { ok: true, result: "order_created", order: order.name, location: loc, channel, route: "tfl_shopify", country };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { body = {}; }
  const staff = await authorize(req);
  if (staff instanceof Response) return staff;
  const action = String(body.action || body.mode || "");
  if (staff.hook && action !== "refresh_tracking" && action !== "wismo_drafts" && action !== "spare_parts" && action !== "tfl_order") return json({ ok: false, error: "unauthorized" }, 401);
  try {
    if (action === "status" || action === "connected") {
      const auth = await shopifyTokens.get();
      const payload: Record<string, unknown> = { ok: true, shopify_connected: !!auth.token, shop: SHOP };
      if (!auth.token && auth.error) payload.error = auth.error;
      return json(payload);
    }
    if (action === "search_products") return json(await searchProducts(String(body.q || "")));
    if (action === "lookup_order") return json(await lookupOrder(String(body.conversation_id || ""), body.name ? String(body.name) : undefined));
    if (action === "replacement") return await previewOrCreateReplacement(body, staff);
    if (action === "refund") return await createRefund(body, staff);
    if (action === "refresh_tracking") {
      const out = await refreshTracking(body.conversation_id ? String(body.conversation_id) : undefined);
      return json(out);
    }
    if (action === "wismo_drafts") return json(await wismoDrafts(body));
    if (action === "spare_parts") return json(await sparePartsAction(body, staff));
    if (action === "tfl_order") return json(await tflOrderAction(body, staff));
    return json({ ok: false, error: "unknown action" }, 400);
  } catch (e) {
    return json({ ok: false, error: e instanceof Error ? e.message : "unexpected error" }, 500);
  }
});
