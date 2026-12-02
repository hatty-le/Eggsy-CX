// TikTok Shop signature vector, write-action guards, and secret scrubbing.
// No network. The signature is TikTok's documented Get Authorized Shops example:
// https://partner.tiktokshop.com/docv2/page/sign-your-api-request
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { signRequest } from '../supabase/functions/_shared/tiktok-sign.mjs';
import { decideWrite } from '../supabase/functions/_shared/tiktok-guards.mjs';
import { scrubTikTok } from '../supabase/functions/_shared/tiktok-scrub.mjs';

const DOCUMENTED = 'b596b73e0cc6de07ac26f036364178ab16b0a907af13d43f0a0cd2345f582dc8';
const signed = signRequest({
  path: '/authorization/202309/shops',
  params: {
    timestamp: '1623812664',
    app_key: '29a39d',
    sign: 'ignored',
    access_token: 'TTP_should_not_change_the_signature'
  },
  body: '',
  appSecret: 'e59af819cc'
});
assert.equal(signed, DOCUMENTED);

const withBody = signRequest({
  path: '/authorization/202309/shops',
  params: { app_key: '29a39d', timestamp: '1623812664' },
  body: '{"page_size":20}',
  appSecret: 'e59af819cc'
});
assert.notEqual(withBody, DOCUMENTED);
const multipart = signRequest({
  path: '/authorization/202309/shops',
  params: { app_key: '29a39d', timestamp: '1623812664' },
  body: '{"page_size":20}',
  appSecret: 'e59af819cc',
  multipart: true
});
assert.equal(multipart, DOCUMENTED);

const pending = {
  id: 'act-1',
  status: 'pending',
  details: { customer_confirmed_at: '2026-12-01T12:00:00Z', confirmed_by: 'ada@luckyegg.co' }
};
assert.equal(decideWrite({ action: { id: 'act-1', status: 'pending', details: {} }, origin: 'tiktok_uk' }).error, 'customer_not_confirmed');
assert.equal(decideWrite({ action: { id: 'act-1', status: 'pending', details: { customer_confirmed_at: 't' } }, origin: 'tiktok_us' }).error, 'customer_not_confirmed');
assert.equal(decideWrite({ action: pending, origin: 'amazon_uk' }).error, 'wrong_origin');
assert.equal(decideWrite({ action: pending, origin: 'tiktok_eu' }).error, 'wrong_origin');
assert.equal(decideWrite({ action: pending, origin: 'email_hey' }).error, 'wrong_origin');

const go = decideWrite({ action: pending, origin: 'tiktok_uk' });
assert.equal(go.execute, true);
assert.equal(go.idempotencyKey, 'act-1');

const again = decideWrite({
  action: {
    id: 'act-1',
    status: 'created',
    details: {
      customer_confirmed_at: '2026-12-01T12:00:00Z',
      confirmed_by: 'ada@luckyegg.co',
      idempotency_key: 'act-1',
      return_id: 'ret-9',
      result: { return_id: 'ret-9', message: 'ok' }
    }
  },
  origin: 'tiktok_us'
});
assert.equal(again.idempotent, true);
assert.equal(again.execute, false);
assert.equal(again.result.return_id, 'ret-9');
const second = decideWrite({
  action: again && {
    id: 'act-1',
    status: 'created',
    details: {
      customer_confirmed_at: '2026-12-01T12:00:00Z',
      confirmed_by: 'ada@luckyegg.co',
      idempotency_key: 'act-1',
      return_id: 'ret-9',
      result: again.result
    }
  },
  origin: 'tiktok_us'
});
assert.deepEqual(second.result, again.result);

const shop = fs.readFileSync(new URL('../supabase/functions/tiktok-shop/index.ts', import.meta.url), 'utf8');
const execute = shop.slice(shop.indexOf('async function executeWrite'), shop.indexOf('async function withShop'));
assert.ok(execute.indexOf('decideWrite') >= 0);
assert.ok(execute.indexOf('decideWrite') < execute.indexOf('refundExecute'));
assert.ok(execute.includes('decision.idempotent'));
assert.ok(shop.includes('tiktok_api_not_connected'));
assert.ok(!shop.includes('cx_auto_send'));
const actions = fs.readFileSync(new URL('../supabase/functions/cx-actions/index.ts', import.meta.url), 'utf8');
assert.ok(!actions.includes('tiktok-shop'));
assert.ok(!actions.includes('TIKTOK_'));

const dirty = 'access_token=TTP_pwSm2AAAAABmmt secret e59af819cc refresh_token=shh-refresh-token';
const clean = scrubTikTok(dirty, ['e59af819cc', 'shh-refresh-token']);
assert.ok(!clean.includes('e59af819cc'));
assert.ok(!clean.includes('shh-refresh-token'));
assert.ok(!clean.includes('TTP_pwSm2AAAAABmmt'));
assert.ok(clean.includes('[redacted]'));

console.log('tiktok shop tests ok');
