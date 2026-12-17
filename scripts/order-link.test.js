/* "See order" link checks. Made-up order numbers only. */
const assert = require('assert');
const D = require('../site/cx-display.js');
const L = (n, ctx) => D.orderLink(n, ctx);

assert.strictEqual(L('112-1234567-1234567', {origin: 'amazon_us'}).url, 'https://sellercentral.amazon.com/orders-v3/order/112-1234567-1234567');
assert.strictEqual(L('204-1234567-1234567', {origin: 'amazon_uk'}).where, 'Amazon UK');
assert.ok(L('404-1234567-1234567', {origin: 'amazon_fr'}).url.startsWith('https://sellercentral.amazon.fr/'));
assert.ok(L('701-1234567-1234567', {origin: 'amazon_other', shop: 'Amazon CA'}).url.startsWith('https://sellercentral.amazon.ca/'));
// Amazon order quoted on a website ticket opens in Seller Central, not Shopify.
assert.strictEqual(L('203-1234567-1234567', {origin: 'shopify_form', marketplace: 'Website UK'}).where, 'Amazon UK');
assert.strictEqual(L('302-1234567-1234567', {origin: 'email_hey', marketplace: 'Amazon DE (by email)'}).where, 'Amazon DE');
// Label on the wrong side of the Atlantic: the number wins.
assert.strictEqual(L('203-1234567-1234567', {origin: 'amazon_us'}).where, 'Amazon UK');
assert.strictEqual(L('113-1234567-1234567', {origin: 'amazon_de'}).where, 'Amazon US');
// Same side: keep the ticket's marketplace.
assert.strictEqual(L('028-1234567-1234567', {origin: 'amazon_uk'}).where, 'Amazon UK');

assert.strictEqual(L('577000000000000001', {origin: 'tiktok_uk'}).url, 'https://seller-uk.tiktok.com/order/detail?order_no=577000000000000001&shop_region=GB');
assert.ok(L('577000000000000001', {origin: 'tiktok_us'}).url.includes('shop_region=US'));
assert.ok(L('577000000000000001', {origin: 'tiktok_eu', marketplace: 'TikTok EU (FR)'}).url.startsWith('https://seller-fr.tiktok.com/'));
assert.strictEqual(L('577000000000000001', {origin: 'tiktok_eu', marketplace: 'TikTok EU'}).regionGuessed, true);
assert.strictEqual(L('577000000000000001', {origin: 'shopify_form', marketplace: 'Website UK'}).platform, 'tiktok');

assert.strictEqual(L('200010000000001', {origin: 'walmart'}).platform, 'walmart');

assert.strictEqual(L('#12345', {origin: 'email_hey'}).url, 'https://admin.shopify.com/store/lucky-egg-ltd/orders?query=12345');
assert.strictEqual(L('12345', {origin: 'instagram'}).platform, 'shopify');
assert.strictEqual(L('12345', {origin: 'shopify_form', shop: 'Murder Mystery Cases (GB)'}), null);
assert.strictEqual(L('Gluckyegg0000', {origin: 'email_hey'}), null);
assert.strictEqual(L('', {}), null);

const many = D.orderLinks('577000000000000001, 577000000000000002', {origin: 'tiktok_uk'});
assert.strictEqual(many.length, 2);
assert.ok(many[1].link.url.includes('577000000000000002'));
assert.strictEqual(D.shopifyOrderUrl('gid://shopify/Order/19036153905301'), 'https://admin.shopify.com/store/lucky-egg-ltd/orders/19036153905301');
assert.strictEqual(D.shopifyOrderUrl('19006963187861'), 'https://admin.shopify.com/store/lucky-egg-ltd/orders/19006963187861');
console.log('order-link tests passed');
