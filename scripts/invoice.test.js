/* Invoice banner, request detection, VAT maths, and the ticket pages. No network, no customer data. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const D = require('../site/cx-display.js');

assert.deepStrictEqual(D.vatFromGross(29.99, 20), {net: 24.99, vat: 5, gross: 29.99});
assert.deepStrictEqual(D.vatFromGross(24.99, 19, 2), {net: 42, vat: 7.98, gross: 49.98});
assert.strictEqual(D.formatMoney(29.99, 'EUR'), '€29.99');
assert.strictEqual(D.formatMoney(12, 'GBP'), '£12.00');

const requests = [
  ['en', 'Can you provide an invoice for this order?'],
  ['fr', 'Pouvez-vous fournir une facture ?'],
  ['de', 'Können Sie eine Rechnung schicken?'],
  ['es', '¿Puede enviar la factura?'],
  ['it', 'Può inviare la fattura?']
];
requests.forEach(function (row) {
  assert.strictEqual(D.isInvoiceRequest(row[1]), true, row[0]);
});
['Merci', 'Thank you for your order', 'Where is my parcel?', 'manufacturing update'].forEach(function (text) {
  assert.strictEqual(D.isInvoiceRequest(text), false, text);
});

assert.strictEqual(D.invoiceClaim('Vous trouverez ci-joint la facture…'), true);
assert.strictEqual(D.invoiceClaim('Merci'), false);
assert.strictEqual(D.invoiceClaim('The invoice is attached.'), true);
assert.strictEqual(D.invoiceClaim('Please find the invoice enclosed.'), true);
assert.strictEqual(D.invoiceClaim('Can you provide an invoice'), false);
assert.strictEqual(D.invoiceClaim('Die Rechnung finden Sie anbei.'), true);
assert.strictEqual(D.invoiceClaim('La factura está adjunta.'), true);
assert.strictEqual(D.invoiceClaim('La fattura è in allegato.'), true);
assert.strictEqual(D.invoiceClaim('De factuur is bijgevoegd.'), true);

assert.strictEqual(
  D.invoiceUploadTarget('amazon_fr', 'LE-CX-2026-00001'),
  'Amazon FR Seller Central: open the order → Upload invoice (Document type: Invoice, number LE-CX-2026-00001), then attach the same PDF to the Buyer-Seller Messages reply.'
);
assert.strictEqual(
  D.invoiceUploadTarget('amazon_us', 'LE-CX-2026-00001'),
  'Attach the PDF to the Buyer-Seller Messages reply in Seller Central (US).'
);
assert.ok(/attach as an image/.test(D.invoiceUploadTarget('tiktok_uk', 'LE-CX-2026-00001')));
assert.strictEqual(D.invoiceUploadTarget('walmart', 'LE-CX-2026-00001'), 'Walmart Seller Center: attach to the reply.');

const email = D.invoiceBanner({origin: 'email_hey', emailChannel: true, invoice: {invoice_number: 'LE-CX-2026-00001', filename: 'LE-CX-2026-00001.pdf'}});
assert.strictEqual(email.title, 'Invoice ready: it will be attached automatically when you press Send.');
assert.strictEqual(email.showAttachedButton, false);

const amazon = D.invoiceBanner({origin: 'amazon_fr', emailChannel: false, invoice: {invoice_number: 'LE-CX-2026-00001', upload_target: ''}});
assert.strictEqual(amazon.title, 'Invoice ready: attach to your reply in Amazon FR');
assert.ok(amazon.uploadTarget.indexOf('LE-CX-2026-00001') > 0);
assert.strictEqual(amazon.showPlatformUpload, true);
assert.strictEqual(amazon.showAttachedButton, true);

const needed = D.invoiceBanner({origin: 'amazon_de', emailChannel: false, requested: true});
assert.strictEqual(needed.title, 'Invoice requested. Press Invoice to create it. Sending is not held: an action is added for the team.');
assert.ok(!/stays held/i.test(needed.title));
assert.strictEqual(D.invoiceBanner({origin: 'email_hey', requested: false, invoice: null}), null);

const pages = ['inbox', 'waiting', 'resolved', 'junk', 'email-other'].map(function (name) {
  return fs.readFileSync(path.join(__dirname, '../site', name, 'index.html'));
});
const hash = crypto.createHash('md5').update(pages[0]).digest('hex');
pages.forEach(function (buf, i) {
  assert.strictEqual(crypto.createHash('md5').update(buf).digest('hex'), hash, 'page ' + i);
});
const html = pages[0].toString('utf8');
assert.ok(html.includes('act-invoice-btn'));
assert.ok(html.includes("functions/v1/cx-invoice"));
assert.ok(html.includes('Upload a PDF instead'));
assert.ok(html.includes('Download PDF'));
assert.ok(html.includes('go.disabled=blocked||has||gap||!!tr'));
assert.ok(!html.includes('go.disabled=blocked||has||gap||inv'));
assert.ok(html.includes('Take them out before sending'));
assert.ok(html.includes('The reply can’t be sent until'));
assert.ok(!html.includes('invoiceHeld(body)'));
assert.ok(!html.includes('invoiceHeld(sendBody)'));
assert.ok(html.includes('Send is not held: a follow-up action is added'));
const mailer = fs.readFileSync(path.join(__dirname, '../supabase/functions/send-email-reply/index.ts'), 'utf8');
assert.ok(!mailer.includes('refused (invoice)'));
assert.ok(mailer.includes('it still contains [ ] placeholders'));
const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210160000_human_reply_send_unblocked.sql'), 'utf8');
assert.ok(migration.includes('non_shopify_rrr'));
assert.ok(migration.includes('cx_log_released_hold_action'));
assert.ok(migration.includes("kind', 'invoice'"));
assert.ok(migration.includes('Fill in the [ ] items first'));
assert.ok(!migration.includes('cx_human_reply_send'));

console.log('invoice tests ok');
