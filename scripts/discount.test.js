/* Discount-code reply text, cursor insert, and ticket-page wiring. No network, no codes. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const D = require('../site/cx-display.js');

const EN = "As a gesture of goodwill, here's a one-time code for 20% off your next order on our website: EGG-20";
assert.strictEqual(D.discountSentence('en', 'EGG-20', 20), EN);
assert.strictEqual(D.discountSentence(null, 'EGG-20', 20), EN);
assert.strictEqual(D.discountSentence('pt', 'EGG-20', null), EN.replace('EGG-20', 'EGG-20'));
assert.strictEqual(D.discountSentence('de-DE', 'EGG-20', '20').includes('EGG-20'), true);

['de', 'fr', 'es', 'it', 'nl'].forEach(function (lang) {
  const line = D.discountSentence(lang, 'EGG-20', 20);
  assert.notStrictEqual(line, EN);
  assert.ok(line.includes('EGG-20'), lang + ' keeps the code');
  assert.ok(/20\s*%/.test(line), lang + ' keeps the percent');
  assert.ok(!/^As a gesture/.test(line), lang + ' is not the English sentence');
});

assert.strictEqual(D.discountSentence('fr', 'EGG-20', 15).includes('15'), true);
assert.strictEqual(D.discountNote('EGG-20', 'ada@luckyegg.co'), 'Discount code EGG-20 issued by ada@luckyegg.co');

const VEN = "As a gesture of goodwill, we've sent you a one-time 20% off voucher in this chat. You can claim it from the voucher card and use it on your next order in our TikTok Shop.";
assert.strictEqual(D.voucherSentence('en'), VEN);
assert.strictEqual(D.voucherSentence(null), VEN);
assert.strictEqual(D.voucherSentence('pt'), VEN);
assert.strictEqual(D.voucherSentence('en-GB'), VEN);
assert.ok(!D.voucherSentence('en').includes('EGG-'));
const voucherLines = {
  de: 'Als Geste des Entgegenkommens haben wir Ihnen in diesem Chat einen einmaligen Gutschein für 20% Rabatt geschickt. Sie können ihn über die Gutscheinkarte einlösen und bei Ihrer nächsten Bestellung in unserem TikTok Shop verwenden.',
  fr: "En geste de bonne volonté, nous vous avons envoyé dans cette conversation un bon à usage unique pour 20 % de réduction. Vous pouvez le récupérer depuis la carte du bon et l'utiliser pour votre prochaine commande sur notre TikTok Shop.",
  es: 'Como gesto de buena voluntad, le hemos enviado en este chat un cupón de un solo uso para un 20% de descuento. Puede canjearlo desde la tarjeta del cupón y usarlo en su próximo pedido en nuestra TikTok Shop.',
  it: 'Come gesto di buona volontà, le abbiamo inviato in questa chat un buono monouso per uno sconto del 20%. Può riscattarlo dalla scheda del buono e usarlo per il suo prossimo ordine sul nostro TikTok Shop.',
  nl: 'Als gebaar van goede wil hebben we u in deze chat een eenmalige voucher voor 20% korting gestuurd. U kunt deze claimen via de voucherkaart en gebruiken voor uw volgende bestelling in onze TikTok Shop.'
};
Object.keys(voucherLines).forEach(function (lang) {
  assert.strictEqual(D.voucherSentence(lang), voucherLines[lang], lang);
  assert.ok(/20\s*%/.test(voucherLines[lang]), lang + ' keeps 20%');
  assert.notStrictEqual(voucherLines[lang], VEN);
});
assert.strictEqual(D.voucherNote('ada@luckyegg.co'), 'TikTok goodwill voucher requested by ada@luckyegg.co');
assert.ok(/Sign in again/.test(D.voucherErrorMessage({message: 'cx_request_tiktok_voucher: sign in to request a TikTok voucher'})));
assert.ok(/only for TikTok Shop/.test(D.voucherErrorMessage({message: 'cx_request_tiktok_voucher: only TikTok Shop tickets can request this voucher'})));
assert.ok(/Nothing was added to the reply/.test(D.voucherErrorMessage('')));

assert.strictEqual(
  D.discountErrorMessage({message: 'cx_issue_discount_code: no unissued discount codes left'}),
  'No discount codes are left. Nothing was added to the reply.'
);
assert.strictEqual(
  D.discountErrorMessage({message: 'cx_issue_discount_code: Amazon messages may not contain discount codes'}),
  'Amazon replies may not contain discount codes. Nothing was issued.'
);
assert.ok(/Nothing was added to the reply/.test(D.discountErrorMessage({message: 'cx_issue_discount_code: conversation missing'})));
assert.ok(/Sign in again/.test(D.discountErrorMessage({message: 'cx_issue_discount_code: sign in to issue a discount code'})));
assert.ok(/Nothing was added to the reply/.test(D.discountErrorMessage('')));

const mid = D.insertAtCursor('Hello world', 6, 6, 'CODE');
assert.strictEqual(mid.value, 'Hello\n\nCODE\n\nworld');
assert.strictEqual(mid.value.slice(0, mid.cursor), 'Hello\n\nCODE');

const end = D.insertAtCursor('Hello', 5, 5, 'CODE');
assert.strictEqual(end.value, 'Hello\n\nCODE');
assert.strictEqual(end.cursor, end.value.length);

const replaced = D.insertAtCursor('Hello world', 6, 11, 'CODE');
assert.strictEqual(replaced.value, 'Hello\n\nCODE');

const sign = 'Best regards,\nThe Lucky Egg Team';
const appended = D.appendReply('Thanks.\n\n' + sign, 'CODE', D.replySignoffs());
assert.ok(appended.value.startsWith('Thanks.\n\nCODE\n\n' + sign), appended.value);
assert.ok(appended.value.endsWith(sign));

const deSign = D.replySignoffs().find(function (s) { return /Grüßen/.test(s); });
const deAppend = D.appendReply('Danke.\n\n' + deSign, 'CODE', D.replySignoffs());
assert.ok(deAppend.value.includes('Danke.\n\nCODE\n\n' + deSign), deAppend.value);

const empty = D.appendReply('', 'CODE', D.replySignoffs());
assert.strictEqual(empty.value, 'CODE');

const pages = ['inbox', 'waiting', 'resolved', 'junk'].map(function (name) {
  return fs.readFileSync(path.join(__dirname, '../site', name, 'index.html'), 'utf8');
});
pages.slice(1).forEach(function (html, i) {
  assert.strictEqual(html, pages[0], 'ticket page ' + i + ' drifted from inbox');
});
const html = pages[0];
const issueFn = html.slice(html.indexOf('async function issueDiscountCode'), html.indexOf('function conversationRoot'));
assert.ok(!/function issueDiscountCode[\s\S]*?reply_queue/.test(issueFn), 'issuing a code must not queue a send');
assert.ok(html.includes("Discount code (20%)"));
assert.ok(html.includes("Discount voucher (20%)"));
assert.ok(html.includes("Issue a one-use 20% code for this customer?"));
assert.ok(html.includes("sb.rpc('cx_issue_discount_code',{p_conversation_id:c.id})"));
assert.ok(html.includes("sb.rpc('cx_request_tiktok_voucher',{p_conversation_id:c.id})"));
assert.ok(html.includes("cx_discount_codes"));
assert.ok(html.includes('cx_voucher_requests'));
assert.ok(html.includes('id="voucher-status"') || html.includes("vStat.id='voucher-status'"));
assert.ok(html.includes('issued_conversation_id'));
assert.ok(html.includes('Amazon replies may not contain discount codes.'));
assert.ok(html.includes("startsWith('amazon')"));
assert.ok(html.includes('note:discount:'));
assert.ok(html.includes('TikTok goodwill voucher: pending'));
assert.ok(html.includes('TikTok goodwill voucher: sent'));
assert.ok(html.includes('TikTok goodwill voucher: failed'));
const fn = issueFn;
assert.ok(fn.includes('confirm(ask)'));
assert.ok(!fn.includes('reply_queue'));
assert.ok(fn.includes('placeInReply'));
assert.ok(fn.includes('cx_log_action_note'));
assert.ok(fn.includes("/^tiktok/i.test(String(c.origin||''))"));
const vfn = html.slice(html.indexOf('async function requestTiktokVoucher'), html.indexOf('async function recordExistingOrder'));
assert.ok(vfn.includes('confirm(ask)'));
assert.ok(vfn.includes('placeInReply'));
assert.ok(vfn.includes("sb.rpc('cx_request_tiktok_voucher',{p_conversation_id:c.id})"));
assert.ok(!vfn.includes('cx_issue_discount_code'));
assert.ok(!vfn.includes('cx_discount_codes'));
assert.ok(!vfn.includes(".from('reply_queue')"));
assert.ok(!vfn.includes('.insert('));

console.log('discount tests ok');
