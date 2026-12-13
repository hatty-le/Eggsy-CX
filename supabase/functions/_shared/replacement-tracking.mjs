// Decisions for the replacement tracking sync. No network, no Shopify writes, no addresses.

export const TRACKING_SYNC_BATCH = 40;
export const TRACKING_NEWEST = 25;
export const TRACKING_OVERDUE = 15;
export const UNFULFILLED_AFTER_MS = 48 * 60 * 60 * 1000;

// Live check constraint, minus cancelled and failed. Done stays done; the sync still reads it.
export const TRACKING_SYNC_STATUSES = ["pending", "created", "done", "expected", "received"];

const TRACKING_KEYS = ["tracking_number", "tracking_url", "tracking_company"];

export function eligibleReplacement(row) {
  if (!row || row.type !== "replacement") return false;
  if (!row.shopify_order_id) return false;
  const status = String(row.status || "");
  if (status === "cancelled" || status === "failed") return false;
  if (String(row.tracking_number || "").trim()) return false;
  return true;
}

export function mergeTrackingBatch(newest, overdue, limit = TRACKING_SYNC_BATCH) {
  const seen = new Set();
  const out = [];
  for (const row of [...(newest || []), ...(overdue || [])]) {
    if (!row || seen.has(row.id) || !eligibleReplacement(row)) continue;
    seen.add(row.id);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

// Newest first. When there are more rows than one run should read from Shopify,
// keep the newest ones and also the stalest of the rest, with unflagged orders
// older than 48 hours ahead of those, so a later tracking number is still stored.
export function selectTrackingBatch(eligible, nowMs = Date.now()) {
  const rows = (eligible || []).filter(eligibleReplacement);
  if (rows.length <= TRACKING_SYNC_BATCH) return rows.slice(0, TRACKING_SYNC_BATCH);
  const newest = rows.slice(0, TRACKING_NEWEST);
  const seen = new Set(newest.map((row) => row.id));
  const cutoff = nowMs - UNFULFILLED_AFTER_MS;
  const rest = rows.filter((row) => !seen.has(row.id)).sort((a, b) => {
    const aLate = !a.details?.unfulfilled_alerted_at && Date.parse(a.created_at || "") < cutoff ? 0 : 1;
    const bLate = !b.details?.unfulfilled_alerted_at && Date.parse(b.created_at || "") < cutoff ? 0 : 1;
    if (aLate !== bLate) return aLate - bLate;
    const ta = Date.parse(a.details?.tracking_checked_at || a.updated_at || a.created_at || "") || 0;
    const tb = Date.parse(b.details?.tracking_checked_at || b.updated_at || b.created_at || "") || 0;
    return ta - tb;
  });
  return mergeTrackingBatch(newest, rest.slice(0, TRACKING_OVERDUE));
}

function activeFulfillments(order) {
  const fuls = (order?.fulfillments || []).filter((f) => f && f.status !== "CANCELLED");
  const dated = fuls.some((f) => f.createdAt);
  if (!dated) return fuls.slice().reverse();
  return fuls.slice().sort((a, b) => Date.parse(b.createdAt || "") - Date.parse(a.createdAt || ""));
}

export function fulfilmentTracking(order) {
  for (const f of activeFulfillments(order)) {
    const info = (f.trackingInfo || []).find((t) => String(t?.number || "").trim());
    if (!info) continue;
    return {
      number: String(info.number).trim(),
      url: String(info.url || "").trim() || null,
      company: String(info.company || "").trim() || null,
    };
  }
  return null;
}

export function orderHasFulfilment(order) {
  if (activeFulfillments(order).length) return true;
  const st = String(order?.displayFulfillmentStatus || "").toUpperCase();
  return st === "FULFILLED" || st === "PARTIALLY_FULFILLED";
}

function placedMs(order, row) {
  const iso = order?.createdAt || row?.created_at || "";
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

export function unfulfilledAlertText(orderName) {
  const name = String(orderName || "").trim() || "order";
  return `Shopify replacement ${name} has no fulfilment more than 48 hours after it was placed.`;
}

function trackingNote(name, tracking) {
  const carrier = tracking.company ? tracking.company + " " : "";
  const url = tracking.url ? " · " + tracking.url : "";
  return `Replacement ${name} now has tracking ${carrier}${tracking.number}${url}.`;
}

export function planReplacementTracking(row, order, nowMs) {
  if (!eligibleReplacement(row) || !order) return { action: "skip" };
  const now = new Date(nowMs).toISOString();
  const tracking = fulfilmentTracking(order);
  const hasFulfilment = orderHasFulfilment(order);
  const cancelled = !!order.cancelledAt;
  const name = String(order.name || row.shopify_order_name || "").trim() || "order";
  const alertText = unfulfilledAlertText(name);
  const previousAlert = String(row.details?.unfulfilled_alert_text || "").trim();
  const already = !!row.details?.unfulfilled_alerted_at;
  const placed = placedMs(order, row);
  const ageMs = placed == null ? null : nowMs - placed;

  const details = { ...(row.details || {}) };
  const location = order.fulfillmentOrders?.nodes?.[0]?.assignedLocation?.name || details.assigned_location || null;
  details.assigned_location = location;
  details.fulfillment_status = order.displayFulfillmentStatus || null;

  const patch = { details };
  if (tracking) {
    patch.tracking_number = tracking.number;
    const prev = String(row.tracking_number || "").trim();
    const changed = tracking.number !== prev;
    patch.tracking_url = tracking.url || (changed ? null : (row.tracking_url || null));
    patch.tracking_company = tracking.company || (changed ? null : (row.tracking_company || null));
    if (String(order.displayFulfillmentStatus || "").toUpperCase() === "FULFILLED" && row.status === "created") {
      patch.status = "done";
      patch.completed_at = row.completed_at || now;
    }
  }

  let alert = null;
  if (!tracking && !hasFulfilment && !cancelled && !already && ageMs != null && ageMs > UNFULFILLED_AFTER_MS) {
    alert = {
      text: alertText,
      note: `Shopify replacement ${name} was placed more than 48 hours ago and still has no fulfilment. Flagged on the ticket. Nothing was sent to the customer.`,
    };
    details.unfulfilled_alerted_at = now;
    details.unfulfilled_alert_text = alertText;
  }

  const clearFlag = already && (hasFulfilment || tracking || cancelled) ? (previousAlert || alertText) : null;
  const fulfillmentChanged = String(row.details?.fulfillment_status || "") !== String(details.fulfillment_status || "");
  const locationChanged = String(row.details?.assigned_location || "") !== String(details.assigned_location || "");
  const statusChanged = !!patch.status && patch.status !== row.status;

  if (!tracking && !statusChanged && !alert && !fulfillmentChanged && !locationChanged) {
    if (clearFlag) return { action: "clear", clearFlag };
    return { action: "unchanged" };
  }

  return {
    action: "update",
    patch,
    trackingNote: tracking ? trackingNote(name, tracking) : null,
    alert,
    clearFlag,
  };
}

// Completion may learn the carrier later. A null here must not be stored as "no tracking".
export function completionTrackingResult(result) {
  const out = { ...(result || {}) };
  for (const key of TRACKING_KEYS) {
    if (out[key] == null || String(out[key]).trim() === "") delete out[key];
  }
  return out;
}
