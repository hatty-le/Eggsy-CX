// TikTok Shop OAuth callback. Disabled until the app keys exist.
// Deploy with JWT verification off. TikTok redirects the browser here:
//   supabase functions deploy tiktok-oauth-callback --no-verify-jwt --project-ref xodkbmtylftfmnxfnxxf
// state is "global" or "us" (tiktok_uk / tiktok_us are accepted too).
// The page never prints the access token, refresh token or app secret.

import { createClient } from "npm:@supabase/supabase-js@2";
import { shopRegion } from "../_shared/tiktok-guards.mjs";
import { exchangeAuthCode, pickShop, shopCipher, tiktokFetch, tokenRow } from "../_shared/tiktok-api.mjs";
import { scrubTikTok } from "../_shared/tiktok-scrub.mjs";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(SUPABASE_URL, SERVICE_KEY);

function keysFor(region: "global" | "us") {
  const appKey = (Deno.env.get(region === "us" ? "TIKTOK_US_APP_KEY" : "TIKTOK_GLOBAL_APP_KEY") || "").trim();
  const appSecret = (Deno.env.get(region === "us" ? "TIKTOK_US_APP_SECRET" : "TIKTOK_GLOBAL_APP_SECRET") || "").trim();
  if (!appKey || !appSecret) return null;
  return { appKey, appSecret };
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] || ch));
}

function page(title: string, text: string, status = 200) {
  const body = `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><p>${escapeHtml(text)}</p>`;
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const region = shopRegion(state) || (state === "global" || state === "uk" ? "global" : state === "us" ? "us" : null);
  if (!region) return page("TikTok Shop", "The state value must be global or us.", 400);
  const keys = keysFor(region);
  if (!keys || !code) return page("TikTok Shop", "TikTok Shop is not connected yet.", 200);
  try {
    const exchanged = await exchangeAuthCode({ appKey: keys.appKey, appSecret: keys.appSecret, code });
    if (!exchanged.ok || !exchanged.data?.access_token) {
      const message = scrubTikTok(exchanged.message || "TikTok did not return a token.", [keys.appSecret, keys.appKey, code]);
      return page("TikTok Shop", message, 502);
    }
    const shops = await tiktokFetch({
      path: "/authorization/202309/shops",
      method: "GET",
      appKey: keys.appKey,
      appSecret: keys.appSecret,
      accessToken: exchanged.data.access_token,
    });
    const list = shops.data && ((shops.data as { shops?: unknown[] }).shops || (Array.isArray(shops.data) ? shops.data : []));
    const shop = pickShop(list as { region?: string; cipher?: string; id?: string; name?: string }[], region);
    const row = tokenRow(region, exchanged.data);
    row.shop_cipher = shopCipher(shop);
    row.shop_id = shop && (shop as { id?: string }).id || null;
    if (shop && (shop as { name?: string }).name) row.seller_name = (shop as { name?: string }).name;
    const { error } = await admin.from("cx_tiktok_auth").upsert(row, { onConflict: "shop" });
    if (error) {
      return page("TikTok Shop", scrubTikTok(error.message, [keys.appSecret, keys.appKey, row.access_token, row.refresh_token]), 500);
    }
    const which = region === "us" ? "US" : "UK";
    return page("TikTok Shop", `TikTok Shop is connected for ${which}. You can close this page.`);
  } catch (err) {
    const message = scrubTikTok(err instanceof Error ? err.message : "TikTok Shop could not connect.", [keys.appSecret, keys.appKey, code]);
    return page("TikTok Shop", message, 500);
  }
});
