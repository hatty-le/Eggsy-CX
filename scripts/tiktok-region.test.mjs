import assert from 'node:assert/strict';
import { resolveTikTokBuyerShop } from '../supabase/functions/gmail-push/tiktok-region.ts';

const buyer = 'New message from a customer on TikTok Shop';

function shop(extra) {
  return resolveTikTokBuyerShop('tiktok ' + buyer, extra);
}

const de = shop('Please reply. shop_region=DE and the queue is waiting.');
assert.equal(de && de.origin, 'tiktok_eu');
assert.equal(de && de.shop, 'TikTok EU (DE)');

const frHost = shop('Open https://seller-fr.tiktok.com/chat');
assert.equal(frHost && frHost.shop, 'TikTok EU (FR)');

const euHost = shop('https://seller-eu.tiktok.com/chat shop_region is missing');
assert.equal(euHost && euHost.origin, 'tiktok_eu');
assert.equal(euHost && euHost.shop, 'TikTok EU');

const us = shop('shop_region=US');
assert.equal(us && us.origin, 'tiktok_us');
assert.equal(us && us.shop, 'TikTok US');

const uk = shop('Royal Mail tracking and £12.40');
assert.equal(uk && uk.origin, 'tiktok_uk');
assert.equal(uk && uk.shop, 'TikTok UK');

const europeWord = shop('This order is from TikTok Shop Europe.');
assert.equal(europeWord && europeWord.origin, 'tiktok_eu');
assert.equal(europeWord && europeWord.shop, 'TikTok EU');

// "eu" inside another word is not Europe, and unknown must not become TikTok US.
assert.equal(shop('Please check the queue and reply to this neutral request.'), null);
assert.equal(shop('shop_region=MX'), null);
assert.equal(shop('shop_region=eu'), null);

console.log('tiktok-region: ok');
