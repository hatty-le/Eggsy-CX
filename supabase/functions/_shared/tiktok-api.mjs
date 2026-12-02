// TikTok Shop HTTP helper. Callers pass the app key, secret and token.
// Nothing here reads the environment or logs the request.

import { signRequest } from "./tiktok-sign.mjs";
import { scrubTikTok } from "./tiktok-scrub.mjs";

export const API_HOST = "https://open-api.tiktokglobalshop.com";
export const AUTH_HOST = "https://auth.tiktok-shops.com";

export function expiryFrom(value, nowMs) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const now = nowMs == null ? Date.now() : nowMs;
  if (n > 1_000_000_000_000) return new Date(n).toISOString();
  if (n > 1_000_000_000) return new Date(n * 1000).toISOString();
  return new Date(now + n * 1000).toISOString();
}

export async function tiktokFetch({
  path,
  method,
  appKey,
  appSecret,
  accessToken,
  shopCipher,
  query,
  body,
  multipart,
  fetchImpl,
}) {
  const params = { app_key: appKey, timestamp: String(Math.floor(Date.now() / 1000)) };
  if (shopCipher) params.shop_cipher = shopCipher;
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value != null && value !== "") params[key] = String(value);
    }
  }
  const verb = method || "GET";
  const rawBody = verb === "GET" || body == null ? "" : (typeof body === "string" ? body : JSON.stringify(body));
  const sign = signRequest({ path, params, body: rawBody, appSecret, multipart: !!multipart });
  const url = new URL(API_HOST + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set("sign", sign);
  const fetchFn = fetchImpl || fetch;
  const res = await fetchFn(url.toString(), {
    method: verb,
    headers: {
      "content-type": multipart ? "multipart/form-data" : "application/json",
      "x-tts-access-token": accessToken || "",
    },
    body: verb === "GET" ? undefined : (rawBody || undefined),
  });
  const text = await res.text();
  let parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {}; }
  const secrets = [appSecret, accessToken, appKey];
  const message = scrubTikTok(parsed.message || parsed.msg || "", secrets);
  const code = parsed.code == null ? res.status : parsed.code;
  if (!res.ok || (parsed.code != null && parsed.code !== 0)) {
    return { ok: false, tiktok_code: code, message, data: null };
  }
  return { ok: true, tiktok_code: 0, message, data: parsed.data ?? null };
}

async function authGet(path, params, fetchImpl) {
  const url = new URL(AUTH_HOST + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const fetchFn = fetchImpl || fetch;
  const res = await fetchFn(url.toString(), { method: "GET" });
  const text = await res.text();
  let parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {}; }
  const secrets = [params.app_secret, params.refresh_token, params.auth_code];
  const message = scrubTikTok(parsed.message || parsed.msg || "", secrets);
  if (!res.ok || (parsed.code != null && parsed.code !== 0) || !parsed.data) {
    return { ok: false, message: message || "tiktok_auth_failed", data: null };
  }
  return { ok: true, data: parsed.data, message };
}

export function exchangeAuthCode({ appKey, appSecret, code, fetchImpl }) {
  return authGet("/api/v2/token/get", {
    app_key: appKey,
    app_secret: appSecret,
    auth_code: code,
    grant_type: "authorized_code",
  }, fetchImpl);
}

export function refreshAccessToken({ appKey, appSecret, refreshToken, fetchImpl }) {
  return authGet("/api/v2/token/refresh", {
    app_key: appKey,
    app_secret: appSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  }, fetchImpl);
}

export function tokenRow(shop, data, nowMs) {
  return {
    shop,
    access_token: data.access_token || null,
    refresh_token: data.refresh_token || null,
    access_expires_at: expiryFrom(data.access_token_expire_in, nowMs),
    refresh_expires_at: expiryFrom(data.refresh_token_expire_in, nowMs),
    open_id: data.open_id || null,
    seller_name: data.seller_name || null,
    seller_region: data.seller_base_region || null,
    shop_cipher: null,
    shop_id: null,
    updated_at: new Date(nowMs == null ? Date.now() : nowMs).toISOString(),
  };
}

export function pickShop(shops, region) {
  const list = Array.isArray(shops) ? shops : [];
  const want = region === "us" ? ["US"] : ["GB", "UK"];
  return list.find((shop) => want.indexOf(String(shop.region || "").toUpperCase()) >= 0) || list[0] || null;
}

export function shopCipher(shop) {
  if (!shop) return null;
  return shop.cipher || shop.shop_cipher || null;
}

export function returnIdOf(data) {
  if (!data || typeof data !== "object") return null;
  return data.return_id || data.returnId || (data.return && data.return.return_id) || null;
}

export function alreadyClaimed(result) {
  return result && (result.tiktok_code === 45111007 || result.tiktok_code === "45111007");
}
