// TikTok Shop refunds, returns and the 20% chat voucher.
// Deploy the same way as cx-actions (staff JWT or x-eggsy-hook):
//   supabase functions deploy tiktok-shop --project-ref xodkbmtylftfmnxfnxxf
// Do not set secrets from this repo. Hatty adds TIKTOK_GLOBAL_APP_KEY,
// TIKTOK_GLOBAL_APP_SECRET, TIKTOK_US_APP_KEY and TIKTOK_US_APP_SECRET.
// Without those keys every action returns tiktok_api_not_connected and
// calls nothing. cx-actions is not used and is not changed.

import { createClient } from "npm:@supabase/supabase-js@2";
import { decideWrite, shopRegion } from "../_shared/tiktok-guards.mjs";
import {
  alreadyClaimed,
  returnIdOf,
  tiktokFetch,
  refreshAccessToken,
  tokenRow,
} from "../_shared/tiktok-api.mjs";
import { scrubTikTok } from "../_shared/tiktok-scrub.mjs";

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
type Region = "global" | "us";
type Keys = { appKey: string; appSecret: string; region: Region };

function authorize(req: Request): Promise<Staff | Response> {
  return authorizeStaff(req);
}

async function authorizeStaff(req: Request): Promise<Staff | Response> {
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

function envTrim(name: string): string {
  return (Deno.env.get(name) || "").trim();
}

function keysFor(region: Region): Keys | null {
  const appKey = envTrim(region === "us" ? "TIKTOK_US_APP_KEY" : "TIKTOK_GLOBAL_APP_KEY");
  const appSecret = envTrim(region === "us" ? "TIKTOK_US_APP_SECRET" : "TIKTOK_GLOBAL_APP_SECRET");
  if (!appKey || !appSecret) return null;
  return { appKey, appSecret, region };
}

function notConnected() {
  return { ok: false as const, error: "tiktok_api_not_connected" };
}

function scrubbed(text: string, keys: Keys | null, token?: string | null) {
  return scrubTikTok(text, [keys?.appSecret, keys?.appKey, token]);
}

type AuthRow = {
  shop: string;
  access_token: string | null;
  refresh_token: string | null;
  access_expires_at: string | null;
  refresh_expires_at: string | null;
  shop_cipher: string | null;
};

async function loadAuth(region: Region): Promise<AuthRow | null> {
  const { data } = await admin.from("cx_tiktok_auth").select("shop,access_token,refresh_token,access_expires_at,refresh_expires_at,shop_cipher").eq("shop", region).maybeSingle();
  return (data as AuthRow) || null;
}

async function ensureToken(region: Region, keys: Keys): Promise<{ ok: true; row: AuthRow } | { ok: false; error: string; message?: string }> {
  const row = await loadAuth(region);
  if (!row?.access_token || !row.refresh_token) return { ok: false, error: "tiktok_api_not_connected" };
  const exp = row.access_expires_at ? new Date(row.access_expires_at).getTime() : 0;
  if (exp - 120_000 > Date.now()) return { ok: true, row };
  const refreshed = await refreshAccessToken({
    appKey: keys.appKey,
    appSecret: keys.appSecret,
    refreshToken: row.refresh_token,
  });
  if (!refreshed.ok || !refreshed.data?.access_token) {
    return { ok: false, error: "tiktok_token_refresh_failed", message: scrubbed(refreshed.message || "", keys, row.access_token) };
  }
  const next = tokenRow(region, refreshed.data);
  next.shop_cipher = row.shop_cipher;
  const { error } = await admin.from("cx_tiktok_auth").upsert(next, { onConflict: "shop" });
  if (error) return { ok: false, error: "tiktok_token_refresh_failed", message: scrubbed(error.message, keys, next.access_token) };
  return { ok: true, row: { ...row, ...next } as AuthRow };
}

async function callTikTok(keys: Keys, auth: AuthRow, opts: { path: string; method?: "GET" | "POST"; query?: Record<string, string>; body?: unknown }) {
  return tiktokFetch({
    path: opts.path,
    method: opts.method || "POST",
    appKey: keys.appKey,
    appSecret: keys.appSecret,
    accessToken: auth.access_token || "",
    shopCipher: auth.shop_cipher,
    query: opts.query,
    body: opts.body,
  });
}

const WRITES = new Set(["refund_execute", "return_approve", "return_reject", "voucher_send"]);

type ActionRow = {
  id: string;
  status: string;
  type: string;
  details: Record<string, unknown>;
  conversation_id: string;
  conversations: { origin: string; order_number: string | null; external_id: string | null };
};

async function loadAction(id: string): Promise<ActionRow | null> {
  const { data } = await admin
    .from("cx_actions")
    .select("id,status,type,details,conversation_id,conversations!inner(origin,order_number,external_id)")
    .eq("id", id)
    .maybeSingle();
  if (!data) return null;
  const conv = Array.isArray((data as { conversations: unknown }).conversations)
    ? (data as { conversations: ActionRow["conversations"][] }).conversations[0]
    : (data as { conversations: ActionRow["conversations"] }).conversations;
  return { ...(data as object), conversations: conv, details: ((data as { details?: Record<string, unknown> }).details) || {} } as ActionRow;
}

function orderIdOf(action: ActionRow) {
  const d = action.details || {};
  return String(d.order_id || d.source_order || action.conversations.order_number || "");
}

function currencyOf(action: ActionRow) {
  const d = action.details || {};
  if (d.currency) return String(d.currency);
  return action.conversations.origin === "tiktok_us" ? "USD" : "GBP";
}

async function note(action: ActionRow, body: string, keys: Keys, token: string | null) {
  const text = scrubTikTok(body, [keys.appSecret, keys.appKey, token]);
  const { error } = await admin.from("messages").insert({
    conversation_id: action.conversation_id,
    direction: "note",
    author: "Eggsy CX",
    body: text,
    sent_at: new Date().toISOString(),
    external_id: "note:tiktok:" + action.id,
  });
  if (error && !/duplicate|unique/i.test(error.message || "")) {
    return scrubbed(error.message, keys, token);
  }
  return null;
}

async function finish(action: ActionRow, keys: Keys, token: string | null, result: { ok: boolean; tiktok_code?: unknown; message?: string; data?: unknown }, label: string) {
  const returnId = returnIdOf(result.data) || (action.details.return_id ? String(action.details.return_id) : null);
  const apiStatus = result.data && typeof result.data === "object"
    ? String((result.data as { return_status?: string; status?: string }).return_status || (result.data as { status?: string }).status || "")
    : "";
  const claimed = alreadyClaimed(result);
  const message = claimed ? "already claimed" : scrubbed(result.message || "", keys, token);
  const stored = {
    tiktok_code: result.tiktok_code ?? null,
    message,
    return_id: returnId,
  };
  const details = {
    ...action.details,
    idempotency_key: action.id,
    return_id: returnId,
    api_status: apiStatus || (result.ok ? "created" : "failed"),
    result: stored,
    error: result.ok ? null : message,
  };
  const patch = {
    status: result.ok ? "created" : "failed",
    updated_at: new Date().toISOString(),
    details,
  };
  const { data: updated, error } = await admin.from("cx_actions").update(patch).eq("id", action.id).eq("status", "pending").select("id");
  if (error) return { ok: false, error: "tiktok_api_error", message: scrubbed(error.message, keys, token) };
  if (!updated || !updated.length) {
    const again = await loadAction(action.id);
    return {
      ok: true,
      idempotent: true,
      return_id: again?.details?.return_id || returnId,
      result: again?.details?.result || stored,
      status: again?.status || patch.status,
    };
  }
  const line = result.ok
    ? `TikTok Shop ${label}. return_id ${returnId || "–"}. API ${details.api_status}.`
    : `TikTok Shop ${label} failed. ${message || "tiktok_api_error"}`;
  await note(action, line, keys, token);
  if (!result.ok) {
    return { ok: false, error: claimed ? "already_claimed" : "tiktok_api_error", message, return_id: returnId, tiktok_code: result.tiktok_code ?? null };
  }
  return { ok: true, return_id: returnId, api_status: details.api_status, result: stored, status: "created" };
}

function reasonNames(data: unknown): string[] {
  const found: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const rec = node as Record<string, unknown>;
    const name = rec.name || rec.reason_name || rec.reject_reason;
    if (typeof name === "string" && name) found.push(name);
    Object.values(rec).forEach(walk);
  };
  walk(data);
  return [...new Set(found)];
}

async function searchReturns(keys: Keys, auth: AuthRow, orderId: string) {
  return callTikTok(keys, auth, {
    path: "/return_refund/202309/returns/search",
    body: { order_ids: orderId ? [orderId] : [], page_size: 20 },
  });
}

async function openReturnId(keys: Keys, auth: AuthRow, action: ActionRow) {
  const given = action.details.return_id ? String(action.details.return_id) : "";
  if (given) return given;
  const found = await searchReturns(keys, auth, orderIdOf(action));
  const list = found.data && (found.data as { return_orders?: { return_id?: string }[]; returns?: { return_id?: string }[] }).return_orders
    || (found.data as { returns?: { return_id?: string }[] } | null)?.returns
    || [];
  const hit = (list as { return_id?: string }[]).find((row) => row.return_id);
  return hit?.return_id || "";
}

async function refundExecute(keys: Keys, auth: AuthRow, action: ActionRow) {
  const mode = String(action.details.mode || action.details.refund_mode || "full");
  if (mode === "approve") {
    const returnId = await openReturnId(keys, auth, action);
    if (!returnId) return { ok: false, tiktok_code: null, message: "No open TikTok return to approve.", data: null };
    const partial = action.details.refund_total || action.details.amount;
    const decision = partial ? "OFFER_PARTIAL_REFUND" : "APPROVE_REFUND";
    const body: Record<string, unknown> = { decision, idempotency_key: action.id };
    if (decision === "OFFER_PARTIAL_REFUND") {
      body.partial_refund = { currency: currencyOf(action), amount: String(partial) };
    }
    const result = await callTikTok(keys, auth, { path: `/return_refund/202309/returns/${encodeURIComponent(returnId)}/approve`, body });
    if (result.ok && result.data && !returnIdOf(result.data)) result.data = { ...(result.data as object), return_id: returnId };
    return result;
  }
  const body: Record<string, unknown> = {
    order_id: orderIdOf(action),
    return_type: "REFUND",
    idempotency_key: action.id,
  };
  if (action.details.skus) body.skus = action.details.skus;
  if (action.details.reason) body.return_reason = action.details.reason;
  if (mode === "partial") {
    body.refund_total = String(action.details.refund_total || action.details.amount || "");
    body.currency = currencyOf(action);
  }
  return callTikTok(keys, auth, { path: "/return_refund/202309/returns", body });
}

async function returnApprove(keys: Keys, auth: AuthRow, action: ActionRow) {
  const returnId = await openReturnId(keys, auth, action);
  if (!returnId) return { ok: false, tiktok_code: null, message: "No open TikTok return to approve.", data: null };
  const decision = action.details.decision === "APPROVE_RECEIVED_PACKAGE" ? "APPROVE_RECEIVED_PACKAGE" : "APPROVE_RETURN";
  const result = await callTikTok(keys, auth, {
    path: `/return_refund/202309/returns/${encodeURIComponent(returnId)}/approve`,
    body: { decision, idempotency_key: action.id },
  });
  if (result.ok && result.data && !returnIdOf(result.data)) result.data = { ...(result.data as object), return_id: returnId };
  return result;
}

async function returnReject(keys: Keys, auth: AuthRow, action: ActionRow) {
  const returnId = await openReturnId(keys, auth, action);
  if (!returnId) return { ok: false, tiktok_code: null, message: "No open TikTok return to reject.", data: null };
  const orderId = orderIdOf(action);
  const eligibility = orderId
    ? await callTikTok(keys, auth, {
      path: `/return_refund/202512/orders/${encodeURIComponent(orderId)}/aftersale_eligibility`,
      method: "GET",
    })
    : { data: null };
  const listed = await callTikTok(keys, auth, {
    path: "/return_refund/202309/reject_reasons",
    method: "GET",
    query: { return_or_cancel_id: returnId },
  });
  const reasons = reasonNames(eligibility.data).concat(reasonNames(listed.data));
  const unique = [...new Set(reasons)];
  const asked = action.details.reject_reason ? String(action.details.reject_reason) : "";
  const reason = asked && unique.indexOf(asked) >= 0 ? asked : (unique[0] || "");
  if (!reason || (asked && unique.indexOf(asked) < 0)) {
    return { ok: false, tiktok_code: null, message: "reject_reason_not_eligible", data: { reasons: unique } };
  }
  const result = await callTikTok(keys, auth, {
    path: `/return_refund/202309/returns/${encodeURIComponent(returnId)}/reject`,
    body: { decision: "REJECT_RETURN", reject_reason: reason, idempotency_key: action.id },
  });
  if (result.ok && result.data && !returnIdOf(result.data)) result.data = { ...(result.data as object), return_id: returnId };
  return result;
}

async function paceCouponSend(region: Region) {
  const gapMs = 2000;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cutoff = new Date(Date.now() - gapMs).toISOString();
    const { data } = await admin
      .from("cx_tiktok_auth")
      .update({ last_coupon_send_at: new Date().toISOString() })
      .eq("shop", region)
        .or(`last_coupon_send_at.is.null,last_coupon_send_at.lt."${cutoff}"`)
      .select("shop");
    if (data && data.length) return;
    const { data: row } = await admin.from("cx_tiktok_auth").select("last_coupon_send_at").eq("shop", region).maybeSingle();
    const last = row?.last_coupon_send_at ? new Date(row.last_coupon_send_at).getTime() : 0;
    const wait = Math.max(gapMs, last + gapMs - Date.now());
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

async function voucherSend(keys: Keys, auth: AuthRow, action: ActionRow) {
  await paceCouponSend(keys.region);
  const couponId = String(action.details.coupon_id || "");
  const conversationId = String(action.details.tiktok_conversation_id || action.conversations.external_id || "");
  if (!couponId || !conversationId) {
    return { ok: false, tiktok_code: null, message: "coupon_id and the TikTok conversation id are required", data: null };
  }
  const content = JSON.stringify({ coupon_id: couponId });
  return callTikTok(keys, auth, {
    path: `/customer_service/202309/conversations/${encodeURIComponent(conversationId)}/messages`,
    body: { type: "COUPON_CARD", content },
  });
}

async function executeWrite(name: string, actionId: string) {
  const action = await loadAction(actionId);
  if (!action) return { ok: false, error: "action_not_found" };
  const decision = decideWrite({ action, origin: action.conversations.origin });
  if (!decision.ok) return decision;
  if (decision.idempotent) {
    return { ok: true, idempotent: true, return_id: decision.return_id, result: decision.result, status: "created" };
  }
  const region = shopRegion(action.conversations.origin);
  const keys = region ? keysFor(region) : null;
  if (!keys) return notConnected();
  const auth = await ensureToken(region!, keys);
  if (!auth.ok) return auth;
  let result;
  let label = name;
  if (name === "refund_execute") { result = await refundExecute(keys, auth.row, action); label = "refund"; }
  else if (name === "return_approve") { result = await returnApprove(keys, auth.row, action); label = "return approval"; }
  else if (name === "return_reject") { result = await returnReject(keys, auth.row, action); label = "return rejection"; }
  else { result = await voucherSend(keys, auth.row, action); label = "voucher"; }
  return finish(action, keys, auth.row.access_token, result, label);
}

async function withShop(origin: string, run: (keys: Keys, auth: AuthRow) => Promise<unknown>) {
  const region = shopRegion(origin);
  if (!region) return { ok: false, error: "wrong_origin" };
  const keys = keysFor(region);
  if (!keys) return notConnected();
  const auth = await ensureToken(region, keys);
  if (!auth.ok) return auth;
  try {
    return await run(keys, auth.row);
  } catch (err) {
    return { ok: false, error: "tiktok_api_error", message: scrubbed(err instanceof Error ? err.message : "tiktok_api_error", keys, auth.row.access_token) };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const staff = await authorize(req);
  if (staff instanceof Response) return staff;
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const name = String(body.action || "");
  try {
    if (WRITES.has(name)) {
      const anyKeys = keysFor("global") || keysFor("us");
      if (!anyKeys) return json(notConnected());
      const id = String(body.cx_action_id || body.action_id || "");
      if (!id) return json({ ok: false, error: "action_not_found" }, 400);
      return json(await executeWrite(name, id));
    }
    const origin = String(body.origin || "");
    if (name === "refund_preview") {
      return json(await withShop(origin, async (keys, auth) => {
        const orderId = String(body.order_id || "");
        const calculate = await callTikTok(keys, auth, {
          path: "/return_refund/202309/refunds/calculate",
          body: body.calculate || { order_id: orderId, request_type: "REFUND" },
        });
        const eligibility = await callTikTok(keys, auth, {
          path: `/return_refund/202512/orders/${encodeURIComponent(orderId)}/aftersale_eligibility`,
          method: "GET",
        });
        return { ok: calculate.ok && eligibility.ok, calculate, eligibility };
      }));
    }
    if (name === "returns_search") {
      return json(await withShop(origin, async (keys, auth) => {
        const result = await searchReturns(keys, auth, String(body.order_id || ""));
        return { ok: result.ok, returns: result.data, message: result.message, tiktok_code: result.tiktok_code };
      }));
    }
    if (name === "voucher_list") {
      return json(await withShop(origin, async (keys, auth) => {
        const result = await callTikTok(keys, auth, {
          path: "/promotion/202406/coupons/search",
          body: { status: "ONGOING", display_type: "CHAT", page_size: 50 },
        });
        const coupons = (result.data && ((result.data as { coupons?: Record<string, unknown>[] }).coupons || (result.data as { coupon_list?: Record<string, unknown>[] }).coupon_list)) || [];
        const shop = origin === "tiktok_us" ? "tiktok_us" : "tiktok_uk";
        const now = new Date().toISOString();
        const rows = (coupons as Record<string, unknown>[])
          .filter((row) => !row.display_type || row.display_type === "CHAT")
          .map((row) => ({
            shop,
            coupon_id: String(row.id || row.coupon_id || ""),
            title: row.title ? String(row.title) : null,
            status: row.status ? String(row.status) : "ONGOING",
            checked_at: now,
          }))
          .filter((row) => row.coupon_id);
        if (rows.length) await admin.from("cx_tiktok_vouchers").upsert(rows, { onConflict: "shop,coupon_id" });
        return { ok: result.ok, vouchers: rows, message: result.message, tiktok_code: result.tiktok_code };
      }));
    }
    return json({ ok: false, error: "unknown_action" }, 400);
  } catch (err) {
    const keys = keysFor("global") || keysFor("us");
    return json({ ok: false, error: "tiktok_api_error", message: scrubbed(err instanceof Error ? err.message : "tiktok_api_error", keys, null) }, 500);
  }
});
