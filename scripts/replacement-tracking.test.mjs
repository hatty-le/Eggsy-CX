// Replacement tracking sync decisions. No network, no addresses.
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  TRACKING_SYNC_STATUSES,
  completionTrackingResult,
  eligibleReplacement,
  mergeTrackingBatch,
  planReplacementTracking,
  selectTrackingBatch,
  unfulfilledAlertText,
} from "../supabase/functions/_shared/replacement-tracking.mjs";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-12-13T12:00:00Z");

function row(overrides = {}) {
  return {
    id: "act-1",
    type: "replacement",
    status: "done",
    shopify_order_id: "gid://shopify/Order/1",
    shopify_order_name: "#1001",
    tracking_number: null,
    tracking_url: null,
    tracking_company: null,
    created_at: "2026-12-01T12:00:00Z",
    completed_at: "2026-12-01T12:05:00Z",
    details: {},
    ...overrides,
  };
}

function order(overrides = {}) {
  return {
    name: "#1001",
    createdAt: "2026-12-01T12:00:00Z",
    cancelledAt: null,
    displayFulfillmentStatus: "UNFULFILLED",
    fulfillments: [],
    fulfillmentOrders: { nodes: [{ assignedLocation: { name: "The Finishing Line" } }] },
    ...overrides,
  };
}

assert.equal(eligibleReplacement(row()), true);
assert.equal(eligibleReplacement(row({ status: "created" })), true);
assert.equal(eligibleReplacement(row({ status: "pending" })), true);
assert.equal(eligibleReplacement(row({ status: "cancelled" })), false);
assert.equal(eligibleReplacement(row({ status: "failed" })), false);
assert.equal(eligibleReplacement(row({ shopify_order_id: null })), false);
assert.equal(eligibleReplacement(row({ tracking_number: "  NEW123  " })), false);
assert.equal(eligibleReplacement(row({ type: "refund" })), false);
assert.ok(TRACKING_SYNC_STATUSES.includes("done"));
assert.ok(TRACKING_SYNC_STATUSES.includes("created"));
assert.equal(TRACKING_SYNC_STATUSES.includes("cancelled"), false);
assert.equal(TRACKING_SYNC_STATUSES.includes("failed"), false);

const shipped = planReplacementTracking(row(), order({
  displayFulfillmentStatus: "FULFILLED",
  fulfillments: [{
    status: "SUCCESS",
    createdAt: "2026-12-10T00:00:00Z",
    trackingInfo: [{ number: " NEW123 ", company: "Evri", url: "https://track.example/NEW123" }],
  }],
}), NOW);
assert.equal(shipped.action, "update");
assert.equal(shipped.patch.tracking_number, "NEW123");
assert.equal(shipped.patch.tracking_company, "Evri");
assert.equal(shipped.patch.tracking_url, "https://track.example/NEW123");
assert.equal(shipped.patch.status, undefined, "a done replacement stays done");
assert.equal(shipped.patch.completed_at, undefined);
assert.equal(shipped.alert, null);
assert.ok(shipped.trackingNote.includes("NEW123"));
assert.ok(shipped.trackingNote.includes("Evri"));

const created = planReplacementTracking(row({ status: "created", completed_at: null }), order({
  displayFulfillmentStatus: "FULFILLED",
  fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "NEW123", company: "Evri", url: "https://track.example/NEW123" }] }],
}), NOW);
assert.equal(created.patch.status, "done");
assert.equal(created.patch.completed_at, new Date(NOW).toISOString());

const newest = planReplacementTracking(row({ status: "created" }), order({
  displayFulfillmentStatus: "FULFILLED",
  fulfillments: [
    { status: "SUCCESS", createdAt: "2026-12-01T00:00:00Z", trackingInfo: [{ number: "OLD", company: "A", url: "https://track.example/OLD" }] },
    { status: "CANCELLED", createdAt: "2026-12-12T00:00:00Z", trackingInfo: [{ number: "VOID", company: "Z", url: "https://track.example/VOID" }] },
    { status: "SUCCESS", createdAt: "2026-12-10T00:00:00Z", trackingInfo: [{ number: "NEW", company: "B", url: "https://track.example/NEW" }] },
  ],
}), NOW);
assert.equal(newest.patch.tracking_number, "NEW");
assert.equal(newest.patch.tracking_company, "B");

const partial = planReplacementTracking(row({ status: "created" }), order({
  displayFulfillmentStatus: "PARTIALLY_FULFILLED",
  fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "PART1", company: "DPD", url: "https://track.example/PART1" }] }],
}), NOW);
assert.equal(partial.patch.tracking_number, "PART1");
assert.equal(partial.patch.status, undefined);

const late = planReplacementTracking(row(), order(), NOW);
assert.equal(late.alert.text, unfulfilledAlertText("#1001"));
assert.ok(late.alert.note.includes("Nothing was sent to the customer."));
assert.equal(late.patch.details.unfulfilled_alerted_at, new Date(NOW).toISOString());
assert.equal(late.patch.tracking_number, undefined);
assert.equal(JSON.stringify(late).includes("address1"), false);

const exact = planReplacementTracking(row({ created_at: new Date(NOW - 48 * HOUR).toISOString() }), order({
  createdAt: new Date(NOW - 48 * HOUR).toISOString(),
}), NOW);
assert.equal(exact.alert, null);

const young = planReplacementTracking(row(), order({ createdAt: new Date(NOW - 47 * HOUR).toISOString() }), NOW);
assert.equal(young.alert, null);

const fromRow = planReplacementTracking(row({ created_at: new Date(NOW - 50 * HOUR).toISOString() }), order({ createdAt: null }), NOW);
assert.ok(fromRow.alert);

const once = planReplacementTracking(row({
  details: {
    unfulfilled_alerted_at: "2026-12-10T00:00:00Z",
    unfulfilled_alert_text: unfulfilledAlertText("#1001"),
    fulfillment_status: "UNFULFILLED",
    assigned_location: "The Finishing Line",
  },
}), order(), NOW);
assert.equal(once.alert ?? null, null);
assert.equal(once.action, "unchanged");

const shippedAfterAlert = planReplacementTracking(row({
  details: { unfulfilled_alerted_at: "2026-12-10T00:00:00Z", unfulfilled_alert_text: unfulfilledAlertText("#1001"), fulfillment_status: "UNFULFILLED" },
}), order({
  displayFulfillmentStatus: "FULFILLED",
  fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "NEW123", company: "Evri", url: "https://track.example/NEW123" }] }],
}), NOW);
assert.equal(shippedAfterAlert.alert, null);
assert.equal(shippedAfterAlert.patch.details.unfulfilled_alerted_at, "2026-12-10T00:00:00Z");
assert.equal(shippedAfterAlert.clearFlag, unfulfilledAlertText("#1001"));

const held = planReplacementTracking(row(), order({
  createdAt: "2026-11-25T12:00:00Z",
  displayFulfillmentStatus: "UNFULFILLED",
  fulfillments: [],
  shippingAddress: { address1: "LINE", city: "Town", zip: "ZZ99 9ZZ" },
}), NOW);
assert.equal(JSON.stringify(held).includes("LINE"), false);
assert.equal(JSON.stringify(held).includes("ZZ99"), false);
assert.ok(held.alert);

const fulfilledWithoutNumber = planReplacementTracking(row(), order({
  createdAt: "2026-11-25T12:00:00Z",
  displayFulfillmentStatus: "FULFILLED",
  fulfillments: [{ status: "SUCCESS", trackingInfo: [{ number: "" }] }],
}), NOW);
assert.equal(fulfilledWithoutNumber.alert, null);
assert.equal(fulfilledWithoutNumber.patch.tracking_number, undefined);

const cancelledOrder = planReplacementTracking(row(), order({ cancelledAt: "2026-12-02T00:00:00Z" }), NOW);
assert.equal(cancelledOrder.alert, null);

const merged = mergeTrackingBatch(
  [row({ id: "new", created_at: "2026-12-13T00:00:00Z" }), row({ id: "mid", status: "cancelled" })],
  [row({ id: "new" }), row({ id: "old", created_at: "2026-11-25T00:00:00Z" })],
);
assert.deepEqual(merged.map((r) => r.id), ["new", "old"]);

const few = [];
for (let i = 0; i < 18; i++) few.push(row({ id: "n" + i, created_at: new Date(NOW - i * HOUR).toISOString() }));
assert.equal(selectTrackingBatch(few, NOW).length, 18);
assert.equal(selectTrackingBatch(few, NOW)[0].id, "n0");

const many = [];
for (let i = 0; i < 50; i++) {
  const hours = i < 25 ? i : (i < 40 ? 60 + i : 400 + i);
  many.push(row({
    id: "m" + i,
    created_at: new Date(NOW - hours * HOUR).toISOString(),
    updated_at: new Date(NOW - (i < 40 ? 100 : 1) * HOUR).toISOString(),
    details: i >= 40 ? { unfulfilled_alerted_at: "2026-12-01T00:00:00Z", tracking_checked_at: new Date(NOW - HOUR).toISOString() } : {},
  }));
}
const picked = selectTrackingBatch(many, NOW);
assert.equal(picked.length, 40);
assert.equal(picked[0].id, "m0");
assert.ok(picked.some((r) => r.id === "m39"), "an old unflagged order is still read");
assert.equal(picked.some((r) => r.id === "m49"), false);

const kept = completionTrackingResult({
  route: "tfl_shopify",
  platform_ref: "#1001",
  amount: 0,
  currency: "GBP",
  tracking_number: null,
  tracking_company: null,
  tracking_url: "  ",
  note: "£0 Shopify order #1001 at TFL",
});
assert.equal("tracking_number" in kept, false);
assert.equal("tracking_company" in kept, false);
assert.equal("tracking_url" in kept, false);
assert.equal(kept.note.includes("#1001"), true);
assert.equal(completionTrackingResult({ tracking_number: "NEW123", tracking_company: "Evri" }).tracking_number, "NEW123");

const src = fs.readFileSync(new URL("../supabase/functions/cx-actions/index.ts", import.meta.url), "utf8");
const refresh = src.slice(src.indexOf("async function refreshTracking"), src.indexOf("async function loadSpareCfg"));
const load = src.slice(src.indexOf("async function loadRowsAwaitingTracking"), src.indexOf("async function clearUnfulfilledFlag"));
assert.equal(refresh.includes('.eq("status", "created")'), false);
assert.equal(refresh.includes("planReplacementTracking"), true);
assert.equal(refresh.includes("DRAFT_"), false);
assert.equal(load.includes('.eq("status", "created")'), false);
assert.equal(load.includes("TRACKING_SYNC_STATUSES"), true);
assert.equal(load.includes("ascending: false"), true);
const orderGet = src.slice(src.indexOf("const ORDER_GET"), src.indexOf("const DRAFT_CREATE"));
assert.equal(orderGet.includes("createdAt"), true);
assert.equal(orderGet.includes("cancelledAt"), true);
assert.equal(orderGet.includes("address1"), false);
const tfl = src.slice(src.indexOf("async function tflOrderAction"), src.indexOf("Deno.serve"));
assert.equal(tfl.includes("tracking_number: null"), false);
assert.equal(tfl.includes("completionTrackingResult"), true);

console.log("replacement-tracking.test.mjs ok");
