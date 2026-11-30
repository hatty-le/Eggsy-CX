// Read-only Shopify order lookup shared by cx-actions and cx-invoice.
// Never logs order payloads (they contain names and addresses).
import { createClient } from "npm:@supabase/supabase-js@2";

export const SHOP = Deno.env.get("SHOPIFY_STORE_DOMAIN") || "lucky-egg-ltd.myshopify.com";
const API = "2025-10";
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

export async function shopifyToken(): Promise<string | null> {
  const env = Deno.env.get("SHOPIFY_ADMIN_ACCESS_TOKEN");
  if (env) return env;
  const { data, error } = await admin.rpc("cx_shopify_admin_token");
  if (error || !data) return null;
  return String(data);
}

export async function shopify(query: string, variables: Record<string, unknown> = {}) {
  const token = await shopifyToken();
  if (!token) return { ok: false as const, error: "not_configured", userErrors: [] as { message: string }[] };
  const res = await fetch(`https://${SHOP}/admin/api/${API}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (!res.ok || body.errors) {
    const msg = (body.errors || []).map((e: { message: string }) => e.message).join("; ") || `Shopify HTTP ${res.status}`;
    return { ok: false as const, error: msg, userErrors: [] as { message: string }[] };
  }
  return { ok: true as const, data: body.data };
}

export function orderSearchQuery(raw: string) {
  const n = (raw || "").trim().replace(/^#/, "");
  if (!n) return "";
  if (/^\d+$/.test(n)) return `name:#${n}`;
  return `name:${n}`;
}

const ADDRESS = "firstName lastName address1 address2 city province provinceCode zip country countryCodeV2 phone company";

export const ORDER_LOOKUP = `query Lookup($q: String!) {
  orders(first: 8, query: $q) {
    nodes {
      id name createdAt email displayFinancialStatus displayFulfillmentStatus
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      totalShippingPriceSet { shopMoney { amount currencyCode } }
      shippingAddress { ${ADDRESS} }
      billingAddress { ${ADDRESS} }
      taxLines { title rate priceSet { shopMoney { amount currencyCode } } }
      lineItems(first: 50) {
        nodes {
          id title sku quantity refundableQuantity
          variant { id }
          originalUnitPriceSet { shopMoney { amount currencyCode } }
        }
      }
    }
  }
}`;

export async function lookupShopifyOrder(orderNumber: string) {
  const q = orderSearchQuery(orderNumber);
  const token = await shopifyToken();
  if (!token) return { ok: false as const, error: "not_configured", order: null, orders: [] as unknown[] };
  if (!q) return { ok: true as const, order: null, orders: [] as unknown[] };
  const res = await shopify(ORDER_LOOKUP, { q });
  if (!res.ok) return { ok: false as const, error: res.error, order: null, orders: [] as unknown[] };
  const nodes = res.data.orders?.nodes || [];
  return { ok: true as const, order: nodes[0] || null, orders: nodes };
}
