// Customer invoice PDF. Standard Helvetica (WinAnsi) covers é/ü/ñ/€/£.
// Characters the font cannot encode are replaced so a name never fails the file.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "npm:pdf-lib@1.17.1";
import { labelsFor } from "./labels.ts";
import { moneyRound } from "./totals.ts";

export type PdfLine = {
  description: string;
  qty: number;
  unit_gross: number;
  vat_rate: number | null;
  net: number;
  vat: number;
  gross: number;
};

export type PdfInput = {
  language: string;
  omitVat: boolean;
  currency: string;
  sellerName: string;
  sellerAddress: string;
  vatNumber: string | null;
  companyNumber: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  supplyDate: string;
  orderNumber: string;
  channel: string;
  buyerName: string;
  billingAddress: string;
  deliveryAddress: string;
  buyerVat: string;
  lines: PdfLine[];
  shipping: { net: number; vat: number; gross: number; vat_rate: number | null };
  totals: { net: number; vat: number; gross: number };
};

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const M = 48;

function money(n: number, currency: string): string {
  const sym: Record<string, string> = { GBP: "£", EUR: "€", USD: "$" };
  const s = sym[currency] || (currency ? currency + " " : "");
  return s + moneyRound(n).toFixed(2);
}

function safe(font: PDFFont, text: string): string {
  let out = "";
  for (const ch of String(text || "")) {
    if (ch === "\n" || ch === "\r" || ch === "\t") {
      out += ch === "\t" ? " " : ch;
      continue;
    }
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += "?";
    }
  }
  return out;
}

function wrap(font: PDFFont, text: string, size: number, maxW: number): string[] {
  const lines: string[] = [];
  for (const raw of safe(font, text).split(/\n/)) {
    const words = raw.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }
    let cur = "";
    for (const w of words) {
      const next = cur ? cur + " " + w : w;
      if (cur && font.widthOfTextAtSize(next, size) > maxW) {
        lines.push(cur);
        cur = w;
      } else cur = next;
    }
    if (cur) lines.push(cur);
  }
  return lines.length ? lines : [""];
}

export async function renderInvoicePdf(input: PdfInput): Promise<Uint8Array> {
  const L = labelsFor(input.language);
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.12, 0.12, 0.14);
  const muted = rgb(0.33, 0.33, 0.36);
  let page = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - M;

  const newPage = () => {
    page = doc.addPage([PAGE_W, PAGE_H]);
    y = PAGE_H - M;
  };
  const ensure = (h: number) => {
    if (y - h < M) newPage();
  };

  const text = (p: PDFPage, value: string, x: number, yy: number, size: number, f = font, color = ink) => {
    p.drawText(safe(f, value), { x, y: yy, size, font: f, color });
  };

  const block = (value: string, x: number, size: number, maxW: number, f = font, color = ink) => {
    const lines = wrap(f, value, size, maxW);
    for (const line of lines) {
      ensure(size + 3);
      text(page, line, x, y, size, f, color);
      y -= size + 3;
    }
  };

  text(page, L.title, M, y, 20, bold);
  y -= 28;
  const metaX = 320;
  const metaTop = y + 8;
  block([input.sellerName, input.sellerAddress].filter(Boolean).join("\n"), M, 10, 250, font);
  if (input.vatNumber) block(L.vatNo + ": " + input.vatNumber, M, 9, 250, font, muted);
  if (input.companyNumber) block(L.companyNo + ": " + input.companyNumber, M, 9, 250, font, muted);
  const afterSeller = y;
  y = metaTop;
  const meta = [
    [L.number, input.invoiceNumber],
    [L.date, input.invoiceDate],
    [L.supply, input.supplyDate],
    [L.order, input.orderNumber || "–"],
    [L.channel, input.channel || "–"],
  ];
  for (const [k, v] of meta) {
    text(page, k, metaX, y, 8, font, muted);
    text(page, v, metaX + 110, y, 9, bold);
    y -= 14;
  }
  y = Math.min(afterSeller, y) - 16;

  ensure(40);
  text(page, L.billTo, M, y, 8, bold, muted);
  if (input.deliveryAddress && input.deliveryAddress.trim() !== input.billingAddress.trim()) {
    text(page, L.deliverTo, metaX, y, 8, bold, muted);
  }
  y -= 14;
  const billBottomStart = y;
  block([input.buyerName, input.billingAddress].filter(Boolean).join("\n"), M, 10, 250);
  if (input.buyerVat) block(L.buyerVat + ": " + input.buyerVat, M, 9, 250, font, muted);
  const afterBill = y;
  if (input.deliveryAddress && input.deliveryAddress.trim() !== input.billingAddress.trim()) {
    y = billBottomStart;
    block(input.deliveryAddress, metaX, 10, 220);
  }
  y = Math.min(afterBill, y) - 18;

  const omit = input.omitVat;
  const cols = omit
    ? [
      { key: "description", label: L.description, w: 280, align: "left" as const },
      { key: "qty", label: L.qty, w: 40, align: "right" as const },
      { key: "unit", label: L.unitPlain, w: 90, align: "right" as const },
      { key: "gross", label: L.gross, w: 89, align: "right" as const },
    ]
    : [
      { key: "description", label: L.description, w: 170, align: "left" as const },
      { key: "qty", label: L.qty, w: 36, align: "right" as const },
      { key: "unit", label: L.unit, w: 78, align: "right" as const },
      { key: "rate", label: L.rate, w: 44, align: "right" as const },
      { key: "net", label: L.net, w: 58, align: "right" as const },
      { key: "vat", label: L.vat, w: 52, align: "right" as const },
      { key: "gross", label: L.gross, w: 61, align: "right" as const },
    ];

  const drawHeader = () => {
    ensure(22);
    let x = M;
    for (const c of cols) {
      const label = c.label;
      const w = font.widthOfTextAtSize(safe(font, label), 8);
      const tx = c.align === "right" ? x + c.w - w : x;
      text(page, label, tx, y, 8, bold, muted);
      x += c.w;
    }
    y -= 6;
    page.drawLine({ start: { x: M, y }, end: { x: PAGE_W - M, y }, thickness: 0.6, color: rgb(0.75, 0.75, 0.78) });
    y -= 14;
  };
  drawHeader();

  const cell = (line: PdfLine, key: string): string => {
    if (key === "description") return line.description;
    if (key === "qty") return String(line.qty);
    if (key === "unit") return money(line.unit_gross, input.currency);
    if (key === "rate") return line.vat_rate == null ? "" : String(line.vat_rate);
    if (key === "net") return money(line.net, input.currency);
    if (key === "vat") return money(line.vat, input.currency);
    return money(line.gross, input.currency);
  };

  const drawRow = (line: PdfLine) => {
    const descLines = wrap(font, cell(line, "description"), 9, cols[0].w - 6);
    const h = Math.max(1, descLines.length) * 12;
    if (y - h < M) {
      newPage();
      drawHeader();
    }
    let x = M;
    const top = y;
    descLines.forEach((ln, i) => text(page, ln, x, top - i * 12, 9));
    x += cols[0].w;
    for (const c of cols.slice(1)) {
      const value = cell(line, c.key);
      const w = font.widthOfTextAtSize(safe(font, value), 9);
      text(page, value, x + c.w - w - 2, top, 9);
      x += c.w;
    }
    y = top - h - 4;
  };

  for (const line of input.lines) drawRow(line);
  if (input.shipping.gross) {
    drawRow({
      description: L.shipping,
      qty: 1,
      unit_gross: input.shipping.gross,
      vat_rate: input.shipping.vat_rate,
      net: input.shipping.net,
      vat: input.shipping.vat,
      gross: input.shipping.gross,
    });
  }

  y -= 8;
  ensure(70);
  const totals: [string, string][] = omit
    ? [[L.total, money(input.totals.gross, input.currency)]]
    : [
      [L.totalNet, money(input.totals.net, input.currency)],
      [L.totalVat, money(input.totals.vat, input.currency)],
      [L.total, money(input.totals.gross, input.currency)],
    ];
  for (const [k, v] of totals) {
    const strong = k === L.total;
    text(page, k, 340, y, strong ? 11 : 9, strong ? bold : font);
    const w = (strong ? bold : font).widthOfTextAtSize(safe(strong ? bold : font, v), strong ? 11 : 9);
    text(page, v, PAGE_W - M - w, y, strong ? 11 : 9, strong ? bold : font);
    y -= strong ? 18 : 14;
  }
  y -= 8;
  block(L.paid + " " + (input.channel || ""), M, 10, PAGE_W - M * 2, bold);
  return doc.save();
}
