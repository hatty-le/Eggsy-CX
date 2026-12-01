// Pure checks for TikTok Shop write actions. No network, no secrets.

const SHOP_ORIGINS = { tiktok_uk: "global", tiktok_us: "us" };

export function shopRegion(origin) {
  return SHOP_ORIGINS[String(origin || "")] || null;
}

export function confirmed(details) {
  const d = details || {};
  return !!(d.customer_confirmed_at && d.confirmed_by);
}

// A write is refused unless the row is pending, the conversation is tiktok_uk
// or tiktok_us, and the customer confirmation fields are set. A repeat of a
// row already created with this action id as idempotency_key returns the
// stored result and must not call TikTok again.
export function decideWrite({ action, origin }) {
  if (!action || !action.id) return { ok: false, error: "action_not_found" };
  const details = action.details || {};
  if (!shopRegion(origin)) return { ok: false, error: "wrong_origin" };
  if (!confirmed(details)) return { ok: false, error: "customer_not_confirmed" };
  const key = String(action.id);
  if (action.status === "created" && String(details.idempotency_key || "") === key) {
    return {
      ok: true,
      idempotent: true,
      execute: false,
      idempotencyKey: key,
      result: details.result || null,
      return_id: details.return_id || null,
    };
  }
  if (action.status !== "pending") return { ok: false, error: "action_not_pending" };
  return { ok: true, idempotent: false, execute: true, idempotencyKey: key };
}
