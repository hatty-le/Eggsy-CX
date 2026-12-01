// TikTok Shop webhook. Disabled until the app keys exist.
// Deploy with JWT verification off. TikTok posts here with no Supabase JWT:
//   supabase functions deploy tiktok-webhook --no-verify-jwt --project-ref xodkbmtylftfmnxfnxxf
// RETURN_STATUS_CHANGED sets the matching cx_actions row to done when the
// return reaches a complete status. The signature is HMAC-SHA256 of the raw
// body with the app secret. Secrets are scrubbed from every error.

import { createClient } from "npm:@supabase/supabase-js@2";
import { createHmac, timingSafeEqual } from "node:crypto";
import { scrubTikTok } from "../_shared/tiktok-scrub.mjs";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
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

function keys() {
  return [
    { region: "global", appKey: (Deno.env.get("TIKTOK_GLOBAL_APP_KEY") || "").trim(), appSecret: (Deno.env.get("TIKTOK_GLOBAL_APP_SECRET") || "").trim() },
    { region: "us", appKey: (Deno.env.get("TIKTOK_US_APP_KEY") || "").trim(), appSecret: (Deno.env.get("TIKTOK_US_APP_SECRET") || "").trim() },
  ].filter((row) => row.appKey && row.appSecret);
}

export function webhookMac(secret: string, raw: string) {
  return createHmac("sha256", secret).update(raw).digest("hex");
}

function matches(expected: string, header: string) {
  const given = header.replace(/^sha256\s+/i, "").trim();
  const a = new TextEncoder().encode(expected);
  const b = new TextEncoder().encode(given);
  if (!a.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function signed(raw: string, header: string, available: { appKey: string; appSecret: string }[]) {
  return available.some((row) => matches(webhookMac(row.appSecret, raw), header) || matches(webhookMac(row.appSecret, row.appKey + raw), header));
}

function isReturnEvent(body: { type?: unknown; event?: unknown }) {
  const type = String(body.type ?? body.event ?? "");
  return type === "RETURN_STATUS_CHANGED" || type === "RETURN_STATUS_CHANGE" || type === "12" || type === "11";
}

function complete(status: string) {
  const s = status.toUpperCase();
  if (/CANCEL|REJECT/.test(s)) return false;
  return /COMPLETE|SUCCESS/.test(s);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const available = keys();
  if (!available.length) return json({ ok: false, error: "tiktok_api_not_connected" });
  const raw = await req.text();
  const header = req.headers.get("Authorization") || req.headers.get("x-tts-signature") || "";
  if (!signed(raw, header, available)) return json({ ok: false, error: "bad_signature" }, 401);
  let body: { type?: unknown; event?: unknown; data?: Record<string, unknown> } = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { return json({ ok: false, error: "bad_json" }, 400); }
  if (!isReturnEvent(body)) return json({ ok: true, ignored: true });
  const data = body.data || {};
  const returnId = String(data.return_id || "");
  const status = String(data.return_status || data.status || "");
  if (!returnId) return json({ ok: true, ignored: true });
  const { data: rows, error } = await admin
    .from("cx_actions")
    .select("id,status,details,conversation_id")
    .eq("details->>return_id", returnId);
  if (error) {
    const secrets = available.flatMap((row) => [row.appSecret, row.appKey]);
    return json({ ok: false, error: "tiktok_api_error", message: scrubTikTok(error.message, secrets) }, 500);
  }
  if (complete(status)) {
    const now = new Date().toISOString();
    for (const row of rows || []) {
      if (row.status === "cancelled") continue;
      const details = { ...(row.details || {}), api_status: status, return_id: returnId };
      await admin.from("cx_actions").update({ status: "done", completed_at: now, updated_at: now, details }).eq("id", row.id);
      const noted = await admin.from("messages").insert({
        conversation_id: row.conversation_id,
        direction: "note",
        author: "Eggsy CX",
        body: `TikTok Shop return ${returnId} is ${status}.`,
        sent_at: now,
        external_id: "note:tiktok-status:" + row.id + ":" + status,
      });
      if (noted.error && !/duplicate|unique/i.test(noted.error.message || "")) {
        const secrets = available.flatMap((item) => [item.appSecret, item.appKey]);
        return json({ ok: false, error: "tiktok_api_error", message: scrubTikTok(noted.error.message, secrets) }, 500);
      }
    }
  } else if (status) {
    for (const row of rows || []) {
      const details = { ...(row.details || {}), api_status: status, return_id: returnId };
      await admin.from("cx_actions").update({ updated_at: new Date().toISOString(), details }).eq("id", row.id);
    }
  }
  return json({ ok: true, updated: (rows || []).length });
});
