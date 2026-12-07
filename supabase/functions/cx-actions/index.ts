import { createClient } from "npm:@supabase/supabase-js@2";
import { createShopifyTokenStore, scrubSecrets } from "./shopify-token.ts";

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

async function loadConversation(id: string) {
  const { data, error } = await admin.from("conversations").select("id,origin,shop,order_number,customer_name,customer_handle,external_id,subject").eq("id", id).maybeSingle();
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
    id name displayFinancialStatus displayFulfillmentStatus
    currentTotalPriceSet { shopMoney { amount currencyCode } }
    transactions(first: 20) { id kind status gateway amountSet { shopMoney { amount currencyCode } } }
    lineItems(first: 50) { nodes { id title sku quantity refundableQuantity } }
    fulfillments(first: 10) {
      status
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
  if (cc === "GB" && loc.includes("forceget")) {
    return "This UK address was assigned to a Forceget warehouse. Web checkout orders in the UK usually go to The Finishing Line.";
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
  if (!items.length) return json({ ok: false, error: "Pick at least one product or part." }, 400);
  if (!address.address1 || !address.city || !address.zip || !address.countryCode) {
    return json({ ok: false, error: "A full shipping address is needed (line, city, postcode and country)." }, 400);
  }
  const retail = items.reduce((s, it) => s + (parseFloat(it.price || "0") || 0) * (it.quantity || 1), 0);
  const tags = ["eggsy-replacement", `cx-${conversationId}`];
  const note = [
    "Eggsy CX replacement",
    `ticket https://eggsy-cx.vercel.app/inbox/?c=${conversationId}`,
    conv.origin ? `channel ${conv.origin}` : "",
    conv.order_number ? `original order ${conv.order_number}` : "",
    reason ? `reason: ${reason}` : "",
    `created by ${staff.email}`,
  ].filter(Boolean).join(" · ");
  // Normal product line (keeps the SKU the 3PL picks by) with its price overridden to 0, not a 100% discount,
  // so the replacement doesn't inflate gross sales or discounts in Shopify reporting (Harry, agreed by Hatty 7 Dec 2026).
  const lineItems = items.map((it) => ({
    variantId: it.variantId,
    quantity: it.quantity || 1,
    priceOverride: { amount: "0.00", currencyCode: "GBP" },
  }));
  const draftInput = {
    note,
    tags,
    taxExempt: true,
    useCustomerDefaultAddress: false,
    shippingAddress: address,
    billingAddress: address,
    lineItems,
    shippingLine: { title: "Replacement — no charge", price: "0.00" },
  };
  const payload = { shop: SHOP, tags, note, address, items, reason, retail_value: retail, source_origin: conv.origin, source_order: conv.order_number };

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
    `Replacement order ${order.name} created in Shopify (no charge) for ${items.map((i) => `${i.title || i.variantId} × ${i.quantity || 1}`).join(", ")}, shipping to ${fmtAddr(address)}. Assigned to ${loc || "Shopify’s default location"}.${warn ? " Warning: " + warn : ""}`,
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

async function refreshTracking(conversationId?: string) {
  const q = admin.from("cx_actions").select("*").eq("type", "replacement").eq("status", "created").not("shopify_order_id", "is", null);
  if (conversationId) q.eq("conversation_id", conversationId);
  const { data: rows, error } = await q.limit(50);
  if (error) return { ok: false, error: error.message, updated: 0 };
  const auth = await shopifyTokens.get();
  if (!auth.token) return { ok: true, updated: 0, skipped: auth.error || "not_configured" };
  let updated = 0;
  for (const row of rows || []) {
    const got = await shopify(ORDER_GET, { id: row.shopify_order_id });
    if (!got.ok || !got.data.order) continue;
    const order = got.data.order;
    const infos = (order.fulfillments || []).flatMap((f: { trackingInfo: { number?: string; url?: string; company?: string }[] }) => f.trackingInfo || []);
    const info = infos.find((t: { number?: string }) => t.number) || infos[0];
    const loc = order.fulfillmentOrders?.nodes?.[0]?.assignedLocation?.name || row.details?.assigned_location;
    const next: Record<string, unknown> = {
      details: { ...(row.details || {}), assigned_location: loc, fulfillment_status: order.displayFulfillmentStatus },
      updated_at: new Date().toISOString(),
    };
    if (info?.number) {
      next.tracking_number = info.number;
      next.tracking_url = info.url || null;
      next.tracking_company = info.company || null;
      if (order.displayFulfillmentStatus === "FULFILLED") {
        next.status = "done";
        next.completed_at = new Date().toISOString();
      }
    }
    const { error: upErr } = await admin.from("cx_actions").update(next).eq("id", row.id);
    if (upErr) continue;
    if (info?.number && info.number !== row.tracking_number) {
      await admin.from("messages").insert({
        conversation_id: row.conversation_id,
        direction: "note",
        author: "Eggsy CX",
        body: `Replacement ${row.shopify_order_name || order.name} now has tracking ${info.company ? info.company + " " : ""}${info.number}${info.url ? " · " + info.url : ""}.`,
        sent_at: new Date().toISOString(),
        external_id: `note:action-track:${row.id}:${info.number}`,
      });
    }
    updated++;
  }
  return { ok: true, updated };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { body = {}; }
  const staff = await authorize(req);
  if (staff instanceof Response) return staff;
  const action = String(body.action || body.mode || "");
  if (staff.hook && action !== "refresh_tracking" && action !== "wismo_drafts") return json({ ok: false, error: "unauthorized" }, 401);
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
    return json({ ok: false, error: "unknown action" }, 400);
  } catch (e) {
    return json({ ok: false, error: e instanceof Error ? e.message : "unexpected error" }, 500);
  }
});
