/* Marketplace label: stored value wins. Fallback matches cx_marketplace_label for origin and shop. */
const assert = require('assert');
const D = require('../site/cx-display.js');

function label(c) { return D.marketplaceLabel(c); }

assert.strictEqual(label({ marketplace: 'TikTok EU (FR)', origin: 'tiktok_eu', shop: 'TikTok EU' }), 'TikTok EU (FR)');
assert.strictEqual(label({ marketplace: 'Instagram', origin: 'instagram', shop: 'Lucky Egg Instagram' }), 'Instagram');
assert.strictEqual(label({ marketplace: 'Facebook', origin: 'facebook', shop: 'Sorry What Game' }), 'Facebook');
assert.strictEqual(label({ marketplace: 'Amazon MX', origin: 'amazon_other', shop: 'Amazon MX' }), 'Amazon MX');
assert.strictEqual(label({ marketplace: 'Email (hey@)', origin: 'email_hey' }), 'Email (hey@)');
assert.strictEqual(label({ marketplace: 'Email (MMC)', origin: 'email_hey' }), 'Email (MMC)');
assert.strictEqual(label({ marketplace: 'Walmart US', origin: 'walmart' }), 'Walmart US');
assert.strictEqual(label({ marketplace: 'Website UK (Judge.me)', origin: 'shopify_form' }), 'Website UK (Judge.me)');

assert.strictEqual(label({ origin: 'tiktok_eu', shop: 'TikTok EU (DE)' }), 'TikTok EU (DE)');
assert.strictEqual(label({ origin: 'tiktok_eu', shop: 'TikTok EU' }), 'TikTok EU');
assert.strictEqual(label({ origin: 'tiktok_eu', shop: null }), 'TikTok EU');
assert.strictEqual(label({ origin: 'tiktok_uk', shop: 'Lucky Egg' }), 'TikTok UK');
assert.strictEqual(label({ origin: 'tiktok_us' }), 'TikTok US');
assert.strictEqual(label({ origin: 'amazon_de' }), 'Amazon DE');
assert.strictEqual(label({ origin: 'amazon_uk' }), 'Amazon UK');
assert.strictEqual(label({ origin: 'amazon_other', shop: 'Amazon CA' }), 'Amazon CA');
assert.strictEqual(label({ origin: 'amazon_other', shop: '' }), 'Amazon (other)');
assert.strictEqual(label({ origin: 'walmart', shop: 'Walmart US' }), 'Walmart US');
assert.strictEqual(label({ origin: 'shopify_form', shop: 'Lucky Egg (US)' }), 'Website US');
assert.strictEqual(label({ origin: 'shopify_form', shop: 'Lucky Egg (IE)' }), 'Website IE');
assert.strictEqual(label({ origin: 'shopify_form', shop: 'Murder Mystery Cases (GB)' }), 'MMC website');
assert.strictEqual(label({ origin: 'shopify_form', shop: 'Lucky Egg (GB)' }), 'Website UK');
assert.strictEqual(label({ origin: 'wix_mmc_form' }), 'MMC website');
assert.strictEqual(label({ origin: 'judgeme' }), 'Website UK (Judge.me)');
assert.strictEqual(label({ origin: 'facebook', shop: 'Snort Funny UK' }), 'Facebook UK');
assert.strictEqual(label({ origin: 'instagram', shop: 'Grab The Mic US Instagram' }), 'Instagram US');
assert.strictEqual(label({ origin: 'instagram', shop: 'Lucky Egg USA Instagram' }), 'Instagram US');
assert.strictEqual(label({ origin: 'facebook', shop: 'Lucky Egg' }), 'Facebook');
assert.strictEqual(label({ origin: 'instagram', shop: 'Lucky Egg Instagram' }), 'Instagram');
assert.strictEqual(label({ origin: 'facebook', shop: 'Sorry What Game' }), 'Facebook');
assert.strictEqual(label({ origin: 'email_hey', shop: 'Murder Mystery Cases' }), 'Email (MMC)');
assert.strictEqual(label({ origin: 'email_hey', shop: 'Lucky Egg' }), 'Email (hey@)');
assert.strictEqual(label({}), 'Unknown');

assert.ok(D.marketplaceOptions.indexOf('TikTok EU (FR)') >= 0);
assert.ok(D.marketplaceOptions.indexOf('Amazon MX') >= 0);
assert.ok(D.marketplaceOptions.indexOf('Email (hey@)') >= 0);
assert.ok(D.marketplaceOptions.indexOf('Facebook') >= 0);
assert.ok(D.marketplaceOptions.indexOf('Instagram') >= 0);

console.log('marketplace-label: ok');
