/* Cancel reasons and replacement tracking lines. No network.
   Run: node scripts/reply-fixes.test.js */
const assert = require('assert');
const D = require('../site/cx-display.js');

const FOLLOW_EN = "We'll send the tracking number as soon as it's on its way.";
const FOLLOW_DE = 'Die Sendungsnummer schicken wir Ihnen, sobald das Paket unterwegs ist.';

const placeholder = 'Hi there.\n\nYour replacement was sent on [dispatch date] with [carrier], tracking number [tracking number].\n\nBest regards,\nThe Lucky Egg Team';
const scrubbed = D.scrubReplacementTracking(placeholder, 'en', []);
assert.ok(scrubbed.indexOf('[tracking number]') < 0, 'placeholder number is removed');
assert.ok(scrubbed.indexOf('[carrier]') < 0, 'placeholder carrier is removed');
assert.ok(scrubbed.indexOf(FOLLOW_EN) >= 0, 'missing tracking says it will follow');
assert.ok(scrubbed.indexOf('Hi there.') >= 0, 'the rest of the reply stays');

const noted = '[Write the posting date, carrier and tracking number here. Then delete this note]\n\nHi there.\n\nWe will email you the tracking number as soon as it has been dispatched.';
const notedOut = D.scrubReplacementTracking(noted, 'en', []);
assert.ok(notedOut.indexOf('[') < 0, 'a tracking fill-in note does not block the draft');
assert.ok(notedOut.indexOf('as soon as it has been dispatched') >= 0, 'a follow sentence that is already there stays');

const known = D.scrubReplacementTracking('It went with GLS (tracking number ZK656479915GB) yesterday.', 'en', ['ZK656479915GB']);
assert.ok(known.indexOf('ZK656479915GB') >= 0, 'a number stored on the action or the order stays');

const ordinary = D.scrubReplacementTracking('Please check the tracking number tomorrow.', 'en', []);
assert.strictEqual(ordinary, 'Please check the tracking number tomorrow.');

const invented = D.scrubReplacementTracking('It went with GLS (tracking number ZK656479915GB) yesterday.', 'en', []);
assert.ok(invented.indexOf('ZK656479915GB') < 0, 'a number that is not stored is not sent');
assert.strictEqual(invented, FOLLOW_EN);

const german = D.scrubReplacementTracking('Die Sendungsnummer ist [Sendungsnummer].', 'de', []);
assert.strictEqual(german, FOLLOW_DE);

const refundNote = '[Hatty must decide on a refund, then add the tracking number.]\n\nYour replacement was sent, tracking number TBA.';
const refundOut = D.scrubReplacementTracking(refundNote, 'en', []);
assert.ok(refundOut.indexOf('Hatty must decide on a refund') >= 0, 'a refund decision note still blocks');
assert.ok(refundOut.indexOf('TBA') < 0, 'a fake tracking token is still removed');

assert.strictEqual(
  D.cancelReasonText({send_error: 'Cancelled 11 Dec 08:44 UK: chat already has a later reply from us.', email_note: 'Could not send by email: no buyer address.'}),
  'Chat already has a later reply from us.'
);
assert.strictEqual(
  D.cancelReasonText({send_error: '', email_note: 'already answered in platform before posting'}),
  'Already answered in platform before posting'
);
assert.strictEqual(
  D.cancelReasonText({cancelled_by: 'eggsy: already answered in TikTok chat'}),
  'Already answered in TikTok chat'
);
assert.strictEqual(D.cancelReasonText({cancelled_by: 'mich@luckyegg.co'}), '');
assert.strictEqual(D.cancelReasonText({cancelled_by: 'close'}), '');
assert.strictEqual(
  D.cancelReasonText({send_error: 'Cancelled 19:45 UK 11 Dec: closed TikTok EU chat already carries our reply.'}),
  'Closed TikTok EU chat already carries our reply.'
);

console.log('reply-fixes tests passed');
