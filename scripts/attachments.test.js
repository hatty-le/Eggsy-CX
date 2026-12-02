/* Stored ticket attachments: grouping, image detection, and the four ticket pages stay in step. No network. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const D = require('../site/cx-display.js');

const atts = [
  {id: 'img', message_id: 'm1', kind: 'other', filename: 'damage.png', mime_type: 'image/png'},
  {id: 'loose', message_id: null, kind: 'other', filename: 'pod.jpg', mime_type: 'image/jpeg'},
  {id: 'inv', message_id: 'm1', kind: 'invoice', attached_reply_id: 'q1', filename: 'inv.pdf', mime_type: 'application/pdf'},
  {id: 'pdf', message_id: 'm2', kind: 'other', filename: 'note.pdf', mime_type: 'application/pdf'},
  {id: 'invoiceTicket', message_id: null, kind: 'invoice', filename: 'inv2.pdf', mime_type: 'application/pdf'}
];

assert.deepStrictEqual(D.attachmentsForMessage(atts, 'm1').map((a) => a.id), ['img']);
assert.deepStrictEqual(D.attachmentsForMessage(atts, 'm2').map((a) => a.id), ['pdf']);
assert.deepStrictEqual(D.attachmentsForMessage(atts, null), []);
assert.deepStrictEqual(D.ticketLevelAttachments(atts).map((a) => a.id), ['loose']);
assert.strictEqual(D.isImageAttachment(atts[0]), true);
assert.strictEqual(D.isImageAttachment(atts[3]), false);
assert.strictEqual(D.isImageAttachment({filename: 'x.WEBP', mime_type: 'application/octet-stream'}), true);
assert.ok((D.attachmentColumns || '').includes('message_id'));

const pages = ['inbox', 'waiting', 'resolved', 'junk'].map(function (name) {
  return fs.readFileSync(path.join(__dirname, '../site', name, 'index.html'));
});
const hash = crypto.createHash('md5').update(pages[0]).digest('hex');
pages.forEach(function (buf, i) {
  assert.strictEqual(crypto.createHash('md5').update(buf).digest('hex'), hash, 'page ' + i);
});
const html = pages[0].toString('utf8');
assert.ok(html.includes('mountMessageAttachments'));
assert.ok(html.includes('mountTicketAttachments'));
assert.ok(html.includes('message_id'));
assert.ok(html.includes("functions/v1/gmail-attachment"));
assert.ok(/if\(m\.direction==='inbound'&&\/\^gmail:\/.test\(m\.external_id\|\|''\)\)showAttachments/.test(html));

const mig = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261202140000_cx_ticket_attachments_message_id.sql'), 'utf8');
assert.ok(mig.includes('add column if not exists message_id uuid references public.messages(id) on delete set null'));
assert.ok(mig.includes('cx_ticket_attachments_message_id_idx'));
assert.ok(mig.includes('new.message_id is distinct from old.message_id'));

console.log('attachments tests ok');
