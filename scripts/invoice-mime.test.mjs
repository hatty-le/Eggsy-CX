/* Multipart builder for hey@ invoice attachments. No network. */
import assert from 'node:assert/strict';
import { buildMime, humanQueuedReply, invoiceClaim } from '../supabase/functions/send-email-reply/mime.ts';

const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
const mime = buildMime('buyer@example.com', 'Re: Order', '<m@example.com>', '', 'The invoice is attached.', [
  {filename: 'LE-CX-2026-00001.pdf', mime: 'application/pdf', bytes: pdf}
]);

assert.match(mime, /Content-Type: multipart\/mixed; boundary="eggsy_[0-9a-f]+"/);
const boundary = mime.match(/boundary="([^"]+)"/)[1];
assert.ok(mime.includes('--' + boundary));
assert.ok(mime.includes('--' + boundary + '--'));
assert.match(mime, /Content-Type: text\/plain; charset=UTF-8/);
assert.match(mime, /Content-Type: application\/pdf; name="LE-CX-2026-00001.pdf"/);
assert.match(mime, /Content-Disposition: attachment; filename="LE-CX-2026-00001.pdf"/);
const b64Lines = mime.split('Content-Transfer-Encoding: base64')[2].trim().split(/\r\n/);
b64Lines.forEach(function (line) {
  assert.ok(line.length <= 76, 'base64 line is ' + line.length);
});

const accent = buildMime('buyer@example.com', 'Re: Facture', '', '', 'Bonjour', [
  {filename: 'Facture été.pdf', mime: 'application/pdf', bytes: pdf}
]);
assert.match(accent, /filename\*=UTF-8''Facture%20%C3%A9t%C3%A9\.pdf/);

const plain = buildMime('buyer@example.com', 'Re: Hi', '', '', 'Hello');
assert.equal(plain.includes('multipart/mixed'), false);
assert.match(plain, /Content-Type: text\/plain; charset=UTF-8/);

assert.equal(invoiceClaim('The invoice is attached.'), true);
assert.equal(invoiceClaim('Merci'), false);

assert.equal(humanQueuedReply(false, 'hatty@luckyegg.co'), true);
assert.equal(humanQueuedReply(false, 'Ben.P@LuckyEgg.CO'), true);
assert.equal(humanQueuedReply(true, 'hatty@luckyegg.co'), false);
assert.equal(humanQueuedReply(false, 'eggsy-auto'), false);
assert.equal(humanQueuedReply(false, 'eggsy@luckyegg.co'), false);
assert.equal(humanQueuedReply(false, 'holding-12h'), false);
assert.equal(humanQueuedReply(false, 'eggsy-drafts (approved by Hatty)'), false);
assert.equal(humanQueuedReply(false, ''), false);
assert.equal(humanQueuedReply(false, null), false);
assert.equal(humanQueuedReply(null, 'mich@luckyegg.co'), true);

console.log('invoice mime tests ok');
