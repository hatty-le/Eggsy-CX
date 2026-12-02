/* TikTok Shop ticket strings. No network. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const D = require('../site/cx-display.js');

assert.strictEqual(D.tiktokShopOrigin('tiktok_uk'), true);
assert.strictEqual(D.tiktokShopOrigin('tiktok_us'), true);
assert.strictEqual(D.tiktokShopOrigin('tiktok_eu'), false);
assert.strictEqual(D.tiktokShopOrigin('amazon_uk'), false);
assert.strictEqual(D.tiktokPartialAmount(25), '5.00');
assert.strictEqual(D.tiktokPartialAmount('19.99'), '4.00');
assert.strictEqual(D.tiktokPartialAmount(''), '');
const fulfil = D.tiktokFulfilmentOptions().map(function (o) { return o.label; });
assert.deepStrictEqual(fulfil, ['Amazon MCF', 'The Finishing Line UK', 'Forceget US']);

const steps = {
  en: 'Please request the return in this chat, then send the item back tracked with your order number inside the parcel. Reply here with the tracking number once it is on the way.',
  de: 'Bitte beantragen Sie die Rücksendung in diesem Chat und schicken Sie den Artikel nachverfolgt zurück, mit Ihrer Bestellnummer im Paket. Antworten Sie hier mit der Sendungsnummer, sobald das Paket unterwegs ist.',
  nl: 'Vraag de retour in deze chat aan en stuur het artikel daarna aangetekend terug, met uw bestelnummer in het pakket. Antwoord hier met het trackingnummer zodra het onderweg is.'
};
assert.strictEqual(D.tiktokReturnSteps('en'), steps.en);
assert.strictEqual(D.tiktokReturnSteps('de-DE'), steps.de);
assert.strictEqual(D.tiktokReturnSteps('nl'), steps.nl);
assert.strictEqual(D.tiktokReturnSteps('fr'), steps.en);
const signoffs = D.replySignoffs();
assert.ok(signoffs.indexOf('Best regards,\nThe Lucky Egg Team') >= 0);
assert.ok(signoffs.indexOf('Mit freundlichen Grüßen,\nIhr Lucky Egg Team') >= 0);
assert.ok(signoffs.indexOf('Met vriendelijke groet,\nHet Lucky Egg Team') >= 0);
const placed = D.appendReply('Thanks.\n\nBest regards,\nThe Lucky Egg Team', steps.en, signoffs);
assert.ok(placed.value.indexOf(steps.en + '\n\nBest regards,\nThe Lucky Egg Team') >= 0);

const pages = ['inbox', 'waiting', 'resolved', 'junk'].map(function (name) {
  return fs.readFileSync(path.join(__dirname, '../site', name, 'index.html'), 'utf8');
});
pages.slice(1).forEach(function (html, i) {
  assert.strictEqual(html, pages[0], 'ticket page ' + i + ' drifted from inbox');
});
const html = pages[0];
assert.ok(html.includes('TikTok Shop'));
assert.ok(html.includes("c.origin==='tiktok_uk'||c.origin==='tiktok_us'"));
assert.ok(html.includes('Customer has confirmed they want this'));
assert.ok(html.includes('Logged for Eggsy to action in Seller Center'));
assert.ok(html.includes('20% of the item price'));
assert.ok(html.includes('The Finishing Line UK'));
assert.ok(html.includes('Forceget US'));
assert.ok(html.includes('Approve parcel received'));
assert.ok(html.includes('APPROVE_RECEIVED_PACKAGE'));
assert.ok(html.includes('APPROVE_RETURN'));
assert.ok(html.includes("'refund_execute'"));
assert.ok(html.includes("'return_approve'"));
assert.ok(html.includes("'return_reject'"));
assert.ok(html.includes('Discount voucher (20%)'));
assert.ok(html.includes('data-tiktok-shop') || html.includes('dataset.tiktokShop'));
const shopFns = html.slice(html.indexOf('function tiktokShopGroup'), html.indexOf('// Instant channels'));
assert.ok(!shopFns.includes('cx_auto_send'));
assert.ok(!shopFns.includes(".from('reply_queue')"));
assert.ok(shopFns.includes('Customer has confirmed they want this'));

const rrr = fs.readFileSync(path.join(__dirname, '../site/rrr/index.html'), 'utf8');
assert.ok(rrr.includes('Return id '));
assert.ok(rrr.includes('API '));
assert.ok(rrr.includes('Customer confirmed'));
assert.ok(rrr.includes("origin==='tiktok_uk'||origin==='tiktok_us'"));
assert.ok(rrr.includes('goodwill_voucher'));

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261201194500_cx_tiktok_shop_rrr.sql'), 'utf8');
assert.ok(migration.includes('cx_tiktok_auth'));
assert.ok(migration.includes('force row level security'));
assert.ok(migration.includes("kind', 'goodwill_voucher'"));
assert.ok(!/create or replace function public\.cx_auto_send/i.test(migration));
assert.ok(migration.includes('The existing actions edge function is not changed.'));

console.log('tiktok rrr tests ok');
