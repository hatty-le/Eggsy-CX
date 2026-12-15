// game-catalog: Shopify products -> cx_games
import { createClient } from "npm:@supabase/supabase-js@2";

const SHOP = Deno.env.get("SHOPIFY_STORE_DOMAIN") || "lucky-egg-ltd.myshopify.com";
const API = "2025-10";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SUPABASE_URL, SERVICE_KEY);
const VERSION = 1;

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


// Game catalogue for the Game issues page (Hatty, 15 Dec 2026).
// {"mode":"preview"} lists Shopify products; {"mode":"sync"} adds/updates games in cx_games (name, picture, SKU).
// New products are added hidden=false only when they look like a game (not a spare part, bundle or gift card);
// staff can hide or rename games afterwards, and a sync never un-hides or renames an existing game.
const PRODUCTS = `query P($after: String) {
  products(first: 100, after: $after, sortKey: TITLE) {
    pageInfo { hasNextPage endCursor }
    nodes { id title handle status productType tags totalInventory
      featuredMedia { preview { image { url } } }
      variants(first: 3) { nodes { sku } } }
  }
}`;
const NOT_GAME = /(spare|replacement|headset|headphone|microphone|\bmic\b|snout|clips?\b|gift ?card|bundle|sample|test|shipping|insurance|protection|tip\b|donation)/i;
const slugify = (t: string) => t.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 60);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const who = await authorize(req);
  if (who instanceof Response) return who;
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const mode = body.mode === "sync" ? "sync" : "preview";
  const all: any[] = [];
  let after: string | null = null, pages = 0;
  do {
    const r = await shopify(PRODUCTS, { after });
    if (!r.ok) return json({ ok: false, error: r.error }, 502);
    const c = r.data.products;
    all.push(...c.nodes);
    after = c.pageInfo.hasNextPage ? c.pageInfo.endCursor : null;
  } while (after && ++pages < 20);
  const list = all.map((p) => ({
    id: p.id, title: String(p.title || "").trim(), handle: p.handle, status: p.status, type: p.productType, tags: p.tags,
    image: p.featuredMedia?.preview?.image?.url || null, sku: (p.variants?.nodes || []).map((v: any) => v.sku).find(Boolean) || null,
    looks_like_game: p.status === "ACTIVE" && !NOT_GAME.test(String(p.title || "")),
  }));
  if (mode === "preview") return json({ ok: true, version: VERSION, count: list.length, products: list });
  const games = (body.only && Array.isArray(body.only)) ? list.filter((p) => body.only.includes(p.id)) : list.filter((p) => p.looks_like_game);
  let added = 0, updated = 0;
  for (const p of games) {
    const { data: ex } = await admin.from("cx_games").select("id").eq("shopify_product_id", p.id).maybeSingle();
    if (ex) { await admin.from("cx_games").update({ image_url: p.image, sku: p.sku, updated_at: new Date().toISOString() }).eq("id", ex.id); updated++; }
    else {
      const { error } = await admin.from("cx_games").insert({ slug: slugify(p.handle || p.title), name: p.title, image_url: p.image, sku: p.sku, shopify_product_id: p.id });
      if (!error) added++;
    }
  }
  return json({ ok: true, mode, added, updated, considered: games.length });
});
