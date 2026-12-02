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

// Discount code button: a caret at the end (after the sign-off) must still
// insert above the sign-off. That is the usual state of the reply box.
const afterSign = 'Thanks.\n\n' + sign;
const endCaret = D.placeReplyText(afterSign, EN, D.replySignoffs(), afterSign.length, afterSign.length);
assert.ok(endCaret.value.startsWith('Thanks.\n\n' + EN + '\n\n' + sign), endCaret.value);
assert.ok(endCaret.value.endsWith(sign), endCaret.value);
assert.ok(!/Team\n\nAs a gesture/.test(endCaret.value), 'code must not follow the sign-off');

const startCaret = D.placeReplyText(afterSign, EN, D.replySignoffs(), 0, 0);
assert.strictEqual(startCaret.value, endCaret.value);

const deBody = 'Danke.\n\n' + deSign;
const dePlaced = D.placeReplyText(deBody, D.discountSentence('de', 'EGG-20', 20), D.replySignoffs(), deBody.length, deBody.length);
assert.ok(dePlaced.value.includes('Danke.\n\n' + D.discountSentence('de', 'EGG-20', 20) + '\n\n' + deSign), dePlaced.value);

// An explicit selection in the body can still insert there.
const midSel = D.placeReplyText('Hello world\n\n' + sign, 'CODE', D.replySignoffs(), 6, 11);
assert.strictEqual(midSel.value, 'Hello\n\nCODE\n\n' + sign);

// A selection that starts in the sign-off still goes above it.
const signSel = D.placeReplyText(afterSign, 'CODE', D.replySignoffs(), afterSign.indexOf(sign), afterSign.length);
assert.ok(signSel.value.startsWith('Thanks.\n\nCODE\n\n' + sign), signSel.value);

const pages = ['inbox', 'waiting', 'resolved', 'junk'].map(function (name) {
  return fs.readFileSync(path.join(__dirname, '../site', name, 'index.html'), 'utf8');
});
pages.slice(1).forEach(function (html, i) {
  assert.strictEqual(html, pages[0], 'ticket page ' + i + ' drifted from inbox');
});
const html = pages[0];
assert.ok(!/function issueDiscountCode[\s\S]*?reply_queue/.test(html.slice(html.indexOf('async function issueDiscountCode'), html.indexOf('async function recordExistingOrder'))), 'issuing a code must not queue a send');
assert.ok(html.includes("Discount code (20%)"));
assert.ok(html.includes("Issue a one-use 20% code for this customer?"));
assert.ok(html.includes("sb.rpc('cx_issue_discount_code',{p_conversation_id:c.id})"));
assert.ok(html.includes("cx_discount_codes"));
assert.ok(html.includes('issued_conversation_id'));
assert.ok(html.includes('Amazon replies may not contain discount codes.'));
assert.ok(html.includes("startsWith('amazon')"));
assert.ok(html.includes('note:discount:'));
const fn = html.slice(html.indexOf('async function issueDiscountCode'), html.indexOf('async function recordExistingOrder'));
assert.ok(fn.includes('confirm(ask)'));
assert.ok(!fn.includes('reply_queue'));
assert.ok(fn.includes('placeInReply'));
assert.ok(fn.includes('cx_log_action_note'));
assert.ok(html.includes('EggsyDisplay.placeReplyText'));
assert.ok(!/function placeInReply\([\s\S]*?hasCursor/.test(html));

console.log('discount tests ok');
