// cx-invoice: preview, create, upload, mark and sign ticket invoice PDFs.
// Deploy with: supabase functions deploy cx-invoice --no-verify-jwt
// Staff JWT (is_lucky_egg_staff) or the Vault hook secret. Never logs buyer names, addresses or file bytes.
import { createClient } from "npm:@supabase/supabase-js@2";
import { lookupShopifyOrder } from "../_shared/shopify-order.ts";
import { renderInvoicePdf, type PdfInput } from "./pdf.ts";
import { asPercent, invoiceTotals, moneyRound } from "./totals.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const BUCKET = "cx-attachments";
const MAX_BYTES = 10 * 1024 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-eggsy-hook",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

type Staff = { email: string; hook: boolean };

async function authorize(req: Request): Promise<Staff | Response> {
  const hook = req.headers.get("x-eggsy-hook") || "";
  if (hook) {
    const { data, error } = await admin.rpc("cx_email_hook_ok", { p_secret: hook });
    if (error || data !== true) return json({ ok: false, error: "unauthorized" }, 401);
    return { email: "Eggsy", hook: true };
  }
  const auth = req.headers.get("Authorization") || "";
  const jwt = auth.replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return json({ ok: false, error: "unauthorized" }, 401);
  const userSb = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
    auth: { persistSession: false },
  });
  const { data: staff, error } = await userSb.rpc("is_lucky_egg_staff");
  if (error || staff !== true) return json({ ok: false, error: "unauthorized" }, 401);
  const { data: userData } = await userSb.auth.getUser();
  const email = (userData?.user?.email || "").toLowerCase();
  if (!email.endsWith("@luckyegg.co")) return json({ ok: false, error: "unauthorized" }, 401);
  return { email, hook: false };
}

function londonDate(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  if (isNaN(d.getTime())) return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d);
}

function addrLines(a: Record<string, string> | null | undefined): string {
  if (!a) return "";
  const name = [a.firstName, a.lastName].filter(Boolean).join(" ");
  const city = [a.city, a.provinceCode || a.province, a.zip].filter(Boolean).join(" ");
  return [name, a.company, a.address1, a.address2, city, a.country || a.countryCodeV2].filter(Boolean).join("\n");
}

function moneyText(n: number, currency: string): string {
  const sym: Record<string, string> = { GBP: "£", EUR: "€", USD: "$" };
  const s = sym[currency] || (currency ? currency + " " : "");
  return s + moneyRound(n).toFixed(2);
}

async function loadConversation(id: string) {
  const { data, error } = await admin.from("conversations")
    .select("id,origin,shop,order_number,customer_name")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return null;
  return data;
}

async function loadEntity(origin: string) {
  const { data } = await admin.from("cx_invoice_entities").select("*").eq("origin", origin).maybeSingle();
  return data;
}

function fillNumber(text: string | null, invoiceNumber: string): string | null {
  if (!text) return text;
  return text.replace(/<invoice_number>/g, invoiceNumber);
}

async function signedUrl(path: string) {
  const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(path, 600);
  if (error || !data?.signedUrl) return null;
  return data.signedUrl;
}

async function completeInvoiceFollowUps(conversationId: string) {
  const { data } = await admin.from("cx_actions")
    .select("id,details")
    .eq("conversation_id", conversationId)
    .eq("type", "follow_up")
    .in("status", ["pending", "created"]);
  const now = new Date().toISOString();
  for (const row of data || []) {
    const desc = String((row.details || {}).description || "");
    if (!/invoice/i.test(desc)) continue;
    const details = { ...(row.details || {}), done_by: "Eggsy" };
    await admin.from("cx_actions").update({
      status: "done",
      completed_at: now,
      updated_at: now,
      details,
    }).eq("id", row.id);
  }
}

async function writeNote(conversationId: string, body: string, ext: string) {
  await admin.from("messages").insert({
    conversation_id: conversationId,
    direction: "note",
    author: "Eggsy CX",
    body,
    sent_at: new Date().toISOString(),
    external_id: ext,
  });
}

function noteText(invoiceNumber: string | null, filename: string, currency: string, totals: { net: number; vat: number; gross: number }, omitVat: boolean, where: string) {
  const total = moneyText(totals.gross, currency);
  const vat = omitVat ? "" : " incl. " + moneyText(totals.vat, currency) + " VAT";
  const ref = invoiceNumber || filename;
  return `Eggsy log: invoice ${ref} created (total ${total}${vat}). Attach it to the reply in ${where}.`;
}

async function queueIfReady(conversationId: string) {
  try {
    await admin.rpc("cx_queue_ready_draft", { p_conversation: conversationId });
  } catch {
    /* a hold other than the invoice is still a normal result */
  }
}

async function preview(conversationId: string) {
  const conv = await loadConversation(conversationId);
  if (!conv) return json({ ok: false, error: "conversation not found" }, 404);
  const entity = await loadEntity(conv.origin);
  const orderNumber = conv.order_number || "";
  let buyer = { name: conv.customer_name || "", billing_address: "", delivery_address: "", vat_number: "" };
  let lines: { description: string; qty: number; unit_gross: number; vat_rate: number | null }[] = [];
  let shipping = 0;
  let supply = londonDate();
  let source = "ticket";
  const shopifyOrigin = conv.origin === "shopify_form" || conv.origin === "email_hey";
  if (shopifyOrigin && orderNumber) {
    const looked = await lookupShopifyOrder(orderNumber);
    const order = looked.order as Record<string, any> | null;
    if (order) {
      source = "shopify";
      const bill = addrLines(order.billingAddress);
      const ship = addrLines(order.shippingAddress);
      const billName = [order.billingAddress?.firstName, order.billingAddress?.lastName].filter(Boolean).join(" ");
      const shipName = [order.shippingAddress?.firstName, order.shippingAddress?.lastName].filter(Boolean).join(" ");
      buyer = {
        name: billName || shipName || buyer.name,
        billing_address: bill || ship,
        delivery_address: ship && ship !== bill ? ship : "",
        vat_number: "",
      };
      const rate = entity?.vat_rate == null ? null : Number(entity.vat_rate);
      lines = (order.lineItems?.nodes || []).map((li: any) => ({
        description: [li.title, li.sku].filter(Boolean).join(" · "),
        qty: Number(li.quantity) || 1,
        unit_gross: Number(li.originalUnitPriceSet?.shopMoney?.amount) || 0,
        vat_rate: rate,
      }));
      shipping = Number(order.totalShippingPriceSet?.shopMoney?.amount) || 0;
      if (order.createdAt) supply = londonDate(order.createdAt);
    }
  }
  if (!lines.length) {
    const { data: links } = await admin.from("cx_order_links").select("order_id").eq("conversation_id", conversationId);
    let orderId = links?.[0]?.order_id as string | undefined;
    if (!orderId && orderNumber) {
      const { data: matched } = await admin.from("cx_orders").select("id").eq("origin", conv.origin).eq("platform_order_id", orderNumber).maybeSingle();
      orderId = matched?.id;
    }
    if (orderId) {
      const { data: order } = await admin.from("cx_orders").select("platform_order_id,currency,ordered_at").eq("id", orderId).maybeSingle();
      const { data: items } = await admin.from("cx_order_items").select("title,sku,qty,price,line_no").eq("order_id", orderId).order("line_no");
      if (order) {
        source = "orders";
        if (order.ordered_at) supply = londonDate(order.ordered_at);
        const rate = entity?.vat_rate == null ? null : Number(entity.vat_rate);
        lines = (items || []).map((it) => ({
          description: [it.title, it.sku].filter(Boolean).join(" · "),
          qty: Number(it.qty) || 1,
          unit_gross: Number(it.price) || 0,
          vat_rate: rate,
        }));
      }
    }
  }
  return json({
    ok: true,
    origin: conv.origin,
    order_number: orderNumber,
    source,
    entity: entity ? {
      origin: entity.origin,
      seller_name: entity.seller_name,
      seller_address: entity.seller_address,
      vat_number: entity.vat_number,
      company_number: entity.company_number,
      vat_rate: entity.vat_rate,
      currency: entity.currency,
      language: entity.language,
      channel_label: entity.channel_label,
      platform: entity.platform,
      upload_target: entity.upload_target,
      note: entity.note,
    } : null,
    language: entity?.language || "en",
    currency: entity?.currency || "",
    vat_rate: entity?.vat_rate == null ? null : Number(entity.vat_rate),
    omit_vat: !entity || entity.vat_rate == null,
    channel_label: entity?.channel_label || "",
    platform: entity?.platform || "",
    upload_target: entity?.upload_target || "",
    buyer,
    lines,
    shipping_gross: shipping,
    supply_date: supply,
  });
}

function parseInvoice(raw: unknown) {
  const inv = (raw || {}) as Record<string, any>;
  const buyer = (inv.buyer || {}) as Record<string, string>;
  const lines = Array.isArray(inv.lines) ? inv.lines : [];
  return {
    buyer: {
      name: String(buyer.name || "").trim(),
      billing_address: String(buyer.billing_address || "").trim(),
      delivery_address: String(buyer.delivery_address || "").trim(),
      vat_number: String(buyer.vat_number || "").trim(),
    },
    lines: lines.slice(0, 40).map((line: any) => ({
      description: String(line?.description || "").trim().slice(0, 240),
      qty: Number(line?.qty),
      unit_gross: Number(line?.unit_gross),
      vat_rate: line?.vat_rate == null || line?.vat_rate === "" ? null : Number(line.vat_rate),
    })),
    shipping_gross: Number(inv.shipping_gross) || 0,
    supply_date: String(inv.supply_date || "").trim(),
    order_number: String(inv.order_number || "").trim(),
    language: String(inv.language || "").trim().toLowerCase().slice(0, 2),
  };
}

async function createInvoice(conversationId: string, raw: unknown, staff: Staff) {
  const conv = await loadConversation(conversationId);
  if (!conv) return json({ ok: false, error: "conversation not found" }, 404);
  const entity = await loadEntity(conv.origin);
  if (!entity) return json({ ok: false, error: "No seller entity is set for this channel." }, 400);
  const inv = parseInvoice(raw);
  if (!inv.buyer.name || !inv.buyer.billing_address) return json({ ok: false, error: "Buyer name and billing address are required." }, 400);
  if (!inv.lines.length || inv.lines.some((l) => !l.description || !(l.qty > 0) || !(l.unit_gross >= 0))) {
    return json({ ok: false, error: "Each line needs a description, a quantity and a unit price." }, 400);
  }
  if (inv.shipping_gross < 0) return json({ ok: false, error: "Shipping cannot be negative." }, 400);
  const supply = /^\d{4}-\d{2}-\d{2}$/.test(inv.supply_date) ? inv.supply_date : londonDate();
  const language = inv.language || entity.language || "en";
  const omitVat = entity.vat_rate == null;
  const currency = entity.currency || "";
  const { data: number, error: numErr } = await admin.rpc("cx_next_invoice_number");
  if (numErr || !number) return json({ ok: false, error: "Could not allocate an invoice number." }, 500);
  const invoiceNumber = String(number);
  const summed = invoiceTotals(inv.lines, inv.shipping_gross, entity.vat_rate == null ? null : Number(entity.vat_rate), omitVat);
  const filename = invoiceNumber + ".pdf";
  const attachmentId = crypto.randomUUID();
  const storagePath = `${conversationId}/${attachmentId}/${filename}`;
  const channel = entity.channel_label || conv.origin;
  const pdfInput: PdfInput = {
    language,
    omitVat,
    currency,
    sellerName: entity.seller_name,
    sellerAddress: entity.seller_address,
    vatNumber: omitVat ? null : entity.vat_number,
    companyNumber: entity.company_number,
    invoiceNumber,
    invoiceDate: londonDate(),
    supplyDate: supply,
    orderNumber: inv.order_number || conv.order_number || "",
    channel,
    buyerName: inv.buyer.name,
    billingAddress: inv.buyer.billing_address,
    deliveryAddress: inv.buyer.delivery_address,
    buyerVat: inv.buyer.vat_number,
    lines: summed.rows,
    shipping: summed.shipping,
    totals: summed.totals,
  };
  const bytes = await renderInvoicePdf(pdfInput);
  const up = await admin.storage.from(BUCKET).upload(storagePath, bytes, { contentType: "application/pdf", upsert: false });
  if (up.error) return json({ ok: false, error: "Could not store the PDF." }, 500);
  const totals = {
    currency,
    net: summed.totals.net,
    vat: summed.totals.vat,
    gross: summed.totals.gross,
    vat_rate: summed.totals.vat_rate,
  };
  const uploadTarget = fillNumber(entity.upload_target, invoiceNumber);
  const { error: insErr } = await admin.from("cx_ticket_attachments").insert({
    id: attachmentId,
    conversation_id: conversationId,
    kind: "invoice",
    storage_path: storagePath,
    filename,
    mime_type: "application/pdf",
    size_bytes: bytes.byteLength,
    invoice_number: invoiceNumber,
    order_number: pdfInput.orderNumber || null,
    platform: entity.platform,
    upload_target: uploadTarget,
    totals,
    created_by: staff.email,
  });
  if (insErr) {
    await admin.storage.from(BUCKET).remove([storagePath]);
    return json({ ok: false, error: "Could not save the invoice on the ticket." }, 500);
  }
  await admin.from("cx_ticket_attachments").update({ superseded: true })
    .eq("conversation_id", conversationId)
    .eq("kind", "invoice")
    .eq("superseded", false)
    .neq("id", attachmentId);
  await completeInvoiceFollowUps(conversationId);
  const where = uploadTarget || channel;
  await writeNote(conversationId, noteText(invoiceNumber, filename, currency, summed.totals, omitVat, where), "note:invoice:" + invoiceNumber);
  await queueIfReady(conversationId);
  const url = await signedUrl(storagePath);
  return json({
    ok: true,
    attachment_id: attachmentId,
    invoice_number: invoiceNumber,
    filename,
    signed_url: url,
  });
}

function decodeB64(data: string): Uint8Array | null {
  try {
    const clean = data.replace(/^data:[^,]*,/, "").replace(/\s/g, "");
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function uploadFile(conversationId: string, body: Record<string, unknown>, staff: Staff) {
  const conv = await loadConversation(conversationId);
  if (!conv) return json({ ok: false, error: "conversation not found" }, 404);
  const entity = await loadEntity(conv.origin);
  const kind = String(body.kind || "invoice");
  if (!["invoice", "credit_note", "other"].includes(kind)) return json({ ok: false, error: "Unknown kind." }, 400);
  const bytes = decodeB64(String(body.base64 || ""));
  if (!bytes || bytes.byteLength < 5 || bytes.byteLength > MAX_BYTES) return json({ ok: false, error: "The file is empty or over 10 MB." }, 400);
  const header = String.fromCharCode(...bytes.subarray(0, 5));
  const isPdf = header.startsWith("%PDF");
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (kind !== "other" && !isPdf) return json({ ok: false, error: "Invoice files must be PDFs." }, 400);
  if (!isPdf && !isPng && !isJpeg) return json({ ok: false, error: "Only PDF, PNG and JPEG files can be stored." }, 400);
  const mime = isPdf ? "application/pdf" : isPng ? "image/png" : "image/jpeg";
  const rawName = String(body.filename || "invoice.pdf").replace(/[\r\n"/\\]/g, "").slice(0, 120);
  const invoiceNumber = String(body.invoice_number || "").trim() || null;
  const filename = rawName || (invoiceNumber ? invoiceNumber + ".pdf" : "invoice.pdf");
  const attachmentId = crypto.randomUUID();
  const storagePath = `${conversationId}/${attachmentId}/${filename}`;
  const up = await admin.storage.from(BUCKET).upload(storagePath, bytes, { contentType: mime, upsert: false });
  if (up.error) return json({ ok: false, error: "Could not store the file." }, 500);
  const platform = entity?.platform || conv.origin;
  const uploadTarget = fillNumber(entity?.upload_target || null, invoiceNumber || "");
  const { error } = await admin.from("cx_ticket_attachments").insert({
    id: attachmentId,
    conversation_id: conversationId,
    kind,
    storage_path: storagePath,
    filename,
    mime_type: mime,
    size_bytes: bytes.byteLength,
    invoice_number: invoiceNumber,
    order_number: conv.order_number,
    platform,
    upload_target: uploadTarget,
    totals: null,
    created_by: staff.email,
  });
  if (error) {
    await admin.storage.from(BUCKET).remove([storagePath]);
    return json({ ok: false, error: "Could not save the file on the ticket." }, 500);
  }
  if (kind === "invoice") {
    await admin.from("cx_ticket_attachments").update({ superseded: true })
      .eq("conversation_id", conversationId)
      .eq("kind", "invoice")
      .eq("superseded", false)
      .neq("id", attachmentId);
    await completeInvoiceFollowUps(conversationId);
    const where = uploadTarget || entity?.channel_label || platform;
    await writeNote(
      conversationId,
      `Eggsy log: invoice ${invoiceNumber || filename} stored (uploaded PDF). Attach it to the reply in ${where}.`,
      "note:invoice-upload:" + attachmentId,
    );
    await queueIfReady(conversationId);
  }
  const url = await signedUrl(storagePath);
  return json({ ok: true, attachment_id: attachmentId, invoice_number: invoiceNumber, filename, signed_url: url });
}

async function mark(body: Record<string, unknown>, staff: Staff) {
  const id = String(body.attachment_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "Unknown attachment." }, 400);
  const patch: Record<string, unknown> = {};
  const now = new Date().toISOString();
  if (body.attached_to_reply === true) {
    patch.attached_to_reply = true;
    patch.attached_at = now;
    patch.attached_by = staff.email;
    if (body.reply_id && /^[0-9a-f-]{36}$/i.test(String(body.reply_id))) patch.attached_reply_id = String(body.reply_id);
  }
  if (body.platform_uploaded === true) patch.platform_uploaded_at = now;
  if (!Object.keys(patch).length) return json({ ok: false, error: "Nothing to mark." }, 400);
  const { data, error } = await admin.from("cx_ticket_attachments").update(patch).eq("id", id).select("id").maybeSingle();
  if (error || !data) return json({ ok: false, error: "Could not update the invoice." }, 400);
  return json({ ok: true, attachment_id: id });
}

async function urlFor(attachmentId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(attachmentId)) return json({ ok: false, error: "Unknown attachment." }, 400);
  const { data } = await admin.from("cx_ticket_attachments").select("storage_path,filename").eq("id", attachmentId).maybeSingle();
  if (!data) return json({ ok: false, error: "Unknown attachment." }, 404);
  const url = await signedUrl(data.storage_path);
  if (!url) return json({ ok: false, error: "Could not sign a download link." }, 500);
  return json({ ok: true, signed_url: url, filename: data.filename });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
  const staff = await authorize(req);
  if (staff instanceof Response) return staff;
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const action = String(body.action || "");
  const conversationId = String(body.conversation_id || "");
  try {
    if (action === "preview") {
      if (!conversationId) return json({ ok: false, error: "conversation not found" }, 400);
      return await preview(conversationId);
    }
    if (action === "create") {
      if (!conversationId) return json({ ok: false, error: "conversation not found" }, 400);
      return await createInvoice(conversationId, body.invoice, staff);
    }
    if (action === "upload") {
      if (!conversationId) return json({ ok: false, error: "conversation not found" }, 400);
      return await uploadFile(conversationId, body, staff);
    }
    if (action === "mark") return await mark(body, staff);
    if (action === "url") return await urlFor(String(body.attachment_id || ""));
    return json({ ok: false, error: "unknown action" }, 400);
  } catch (e) {
    console.error("cx-invoice: " + action + " " + String((e as Error).message).slice(0, 160));
    return json({ ok: false, error: "unexpected error" }, 500);
  }
});
