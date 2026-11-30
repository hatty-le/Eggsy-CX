// Field labels for the customer PDF. The prototype make_invoice.py was not on this
// machine, so these follow the usual commercial invoice wording for the same fields
// (title, seller, dates, buyer, line amounts, totals, paid in full).

export type InvoiceLabels = {
  title: string;
  number: string;
  date: string;
  supply: string;
  order: string;
  channel: string;
  seller: string;
  vatNo: string;
  companyNo: string;
  billTo: string;
  deliverTo: string;
  buyerVat: string;
  description: string;
  qty: string;
  unit: string;
  unitPlain: string;
  rate: string;
  net: string;
  vat: string;
  gross: string;
  shipping: string;
  totalNet: string;
  totalVat: string;
  total: string;
  paid: string;
};

export const INVOICE_LABELS: Record<string, InvoiceLabels> = {
  en: {
    title: "INVOICE",
    number: "Invoice number",
    date: "Invoice date",
    supply: "Date of supply",
    order: "Order number",
    channel: "Channel",
    seller: "Seller",
    vatNo: "VAT number",
    companyNo: "Company number",
    billTo: "Bill to",
    deliverTo: "Deliver to",
    buyerVat: "Buyer VAT number",
    description: "Description",
    qty: "Qty",
    unit: "Unit price incl. VAT",
    unitPlain: "Unit price",
    rate: "VAT %",
    net: "Net",
    vat: "VAT",
    gross: "Gross",
    shipping: "Shipping",
    totalNet: "Total net",
    totalVat: "Total VAT",
    total: "Total",
    paid: "Paid in full via",
  },
  fr: {
    title: "FACTURE",
    number: "Numéro de facture",
    date: "Date de facture",
    supply: "Date de livraison",
    order: "Numéro de commande",
    channel: "Canal",
    seller: "Vendeur",
    vatNo: "N° TVA",
    companyNo: "Numéro d'immatriculation",
    billTo: "Facturer à",
    deliverTo: "Adresse de livraison",
    buyerVat: "N° TVA du client",
    description: "Description",
    qty: "Qté",
    unit: "Prix unitaire TTC",
    unitPlain: "Prix unitaire",
    rate: "TVA %",
    net: "HT",
    vat: "TVA",
    gross: "TTC",
    shipping: "Livraison",
    totalNet: "Total HT",
    totalVat: "Total TVA",
    total: "Total TTC",
    paid: "Payé intégralement via",
  },
  de: {
    title: "RECHNUNG",
    number: "Rechnungsnummer",
    date: "Rechnungsdatum",
    supply: "Lieferdatum",
    order: "Bestellnummer",
    channel: "Kanal",
    seller: "Verkäufer",
    vatNo: "USt-IdNr.",
    companyNo: "Handelsregisternummer",
    billTo: "Rechnungsempfänger",
    deliverTo: "Lieferadresse",
    buyerVat: "USt-IdNr. des Käufers",
    description: "Beschreibung",
    qty: "Menge",
    unit: "Einzelpreis inkl. MwSt.",
    unitPlain: "Einzelpreis",
    rate: "MwSt. %",
    net: "Netto",
    vat: "MwSt.",
    gross: "Brutto",
    shipping: "Versand",
    totalNet: "Gesamt netto",
    totalVat: "Gesamt MwSt.",
    total: "Gesamt brutto",
    paid: "Vollständig bezahlt über",
  },
  es: {
    title: "FACTURA",
    number: "Número de factura",
    date: "Fecha de factura",
    supply: "Fecha de la operación",
    order: "Número de pedido",
    channel: "Canal",
    seller: "Vendedor",
    vatNo: "NIF-IVA",
    companyNo: "Número de empresa",
    billTo: "Facturar a",
    deliverTo: "Dirección de entrega",
    buyerVat: "NIF-IVA del cliente",
    description: "Descripción",
    qty: "Cant.",
    unit: "Precio unitario IVA incl.",
    unitPlain: "Precio unitario",
    rate: "IVA %",
    net: "Base",
    vat: "IVA",
    gross: "Total",
    shipping: "Envío",
    totalNet: "Base total",
    totalVat: "IVA total",
    total: "Total",
    paid: "Pagado íntegramente a través de",
  },
  it: {
    title: "FATTURA",
    number: "Numero fattura",
    date: "Data fattura",
    supply: "Data di fornitura",
    order: "Numero ordine",
    channel: "Canale",
    seller: "Venditore",
    vatNo: "Partita IVA",
    companyNo: "Numero di registrazione",
    billTo: "Cliente",
    deliverTo: "Indirizzo di consegna",
    buyerVat: "Partita IVA del cliente",
    description: "Descrizione",
    qty: "Qtà",
    unit: "Prezzo unitario IVA incl.",
    unitPlain: "Prezzo unitario",
    rate: "Aliquota IVA",
    net: "Imponibile",
    vat: "IVA",
    gross: "Lordo",
    shipping: "Spedizione",
    totalNet: "Totale imponibile",
    totalVat: "Totale IVA",
    total: "Totale",
    paid: "Pagato per intero tramite",
  },
  nl: {
    title: "FACTUUR",
    number: "Factuurnummer",
    date: "Factuurdatum",
    supply: "Leverdatum",
    order: "Bestelnummer",
    channel: "Kanaal",
    seller: "Verkoper",
    vatNo: "btw-nummer",
    companyNo: "KvK-nummer",
    billTo: "Factuuradres",
    deliverTo: "Afleveradres",
    buyerVat: "btw-nummer van de koper",
    description: "Omschrijving",
    qty: "Aantal",
    unit: "Stukprijs incl. btw",
    unitPlain: "Stukprijs",
    rate: "btw %",
    net: "Netto",
    vat: "btw",
    gross: "Bruto",
    shipping: "Verzending",
    totalNet: "Totaal netto",
    totalVat: "Totaal btw",
    total: "Totaal",
    paid: "Volledig betaald via",
  },
};

export function labelsFor(language: string | null | undefined): InvoiceLabels {
  const code = String(language || "en").toLowerCase().slice(0, 2);
  return INVOICE_LABELS[code] || INVOICE_LABELS.en;
}
