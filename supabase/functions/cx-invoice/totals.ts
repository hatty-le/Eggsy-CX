// VAT from a VAT-inclusive price. Percent, not a fraction: 20 means 20%.
// A value strictly between 0 and 1 is treated as a fraction (0.2 → 20) because
// Shopify tax lines are stored that way. 20 stays 20.

export function moneyRound(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function asPercent(rate: number | null | undefined): number {
  const n = Number(rate);
  if (!isFinite(n) || n <= 0) return 0;
  if (n < 1) return moneyRound(n * 100);
  return n;
}

export function vatFromGross(unitGross: number, ratePercent: number, qty?: number): { net: number; vat: number; gross: number } {
  const q = qty == null ? 1 : Number(qty);
  const gross = moneyRound(Number(unitGross) * (isFinite(q) ? q : 1));
  const rate = Number(ratePercent) || 0;
  if (!(rate > 0)) return { net: gross, vat: 0, gross };
  const net = moneyRound(gross / (1 + rate / 100));
  const vat = moneyRound(gross - net);
  return { net, vat, gross };
}

export type InvoiceLineIn = { description?: string; qty?: number; unit_gross?: number; vat_rate?: number | null };

export function invoiceTotals(lines: InvoiceLineIn[], shippingGross: number, defaultRate: number | null, omitVat: boolean) {
  const rateDefault = omitVat ? 0 : asPercent(defaultRate);
  const rows = (lines || []).map((line) => {
    const rate = omitVat ? 0 : (line.vat_rate == null ? rateDefault : asPercent(line.vat_rate));
    const qty = Number(line.qty) || 0;
    const unit = Number(line.unit_gross) || 0;
    const split = vatFromGross(unit, rate, qty);
    return {
      description: String(line.description || "").trim(),
      qty,
      unit_gross: moneyRound(unit),
      vat_rate: omitVat ? null : rate,
      ...split,
    };
  });
  const shipRate = omitVat ? 0 : rateDefault;
  const shipping = vatFromGross(Number(shippingGross) || 0, shipRate, 1);
  const net = moneyRound(rows.reduce((s, r) => s + r.net, 0) + shipping.net);
  const vat = moneyRound(rows.reduce((s, r) => s + r.vat, 0) + shipping.vat);
  const gross = moneyRound(rows.reduce((s, r) => s + r.gross, 0) + shipping.gross);
  const rates = new Set(rows.map((r) => r.vat_rate).concat(shipping.gross ? [shipRate] : []));
  return {
    rows,
    shipping: { ...shipping, vat_rate: omitVat ? null : shipRate },
    totals: {
      net,
      vat,
      gross,
      vat_rate: rates.size === 1 ? [...rates][0] : null,
    },
  };
}
