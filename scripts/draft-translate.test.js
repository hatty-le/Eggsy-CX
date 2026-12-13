/* English is the only editable draft. The customer-language text is a translation of it.
   No network. Run: node scripts/draft-translate.test.js */
const assert = require('assert');
const D = require('../site/cx-display.js');

const EN_SIGN = 'Best regards,\nThe Lucky Egg Team';
const DE_SIGN = 'Mit freundlichen Grüßen,\nIhr Lucky Egg Team';
const NL_SIGN = 'Met vriendelijke groet,\nHet Lucky Egg Team';

function boot(opts) {
  return D.bootForeignDraft(opts || {});
}

const pair = boot({
  body: 'Hallo Kim,\n\nvielen Dank.\n\n' + DE_SIGN,
  bodyEn: 'Hi Kim,\n\nthank you.\n\n' + EN_SIGN
});
assert.strictEqual(D.normalizeDraft(pair.english), 'Hi Kim,\n\nthank you.\n\n' + EN_SIGN);
assert.strictEqual(pair.foreignFor, D.normalizeDraft(pair.english));
assert.ok(pair.foreign.indexOf('vielen Dank') >= 0);
assert.strictEqual(D.draftStatus(pair.english, pair.foreign, pair.foreignFor), 'current');

// A saved edit of the German box is not loaded as English.
const dropped = boot({
  savedText: 'Hallo Kim,\n\nich habe den deutschen Text geändert.\n\n' + DE_SIGN,
  body: 'Hallo Kim,\n\nvielen Dank.\n\n' + DE_SIGN,
  bodyEn: 'Hi Kim,\n\nthank you.\n\n' + EN_SIGN
});
assert.strictEqual(D.normalizeDraft(dropped.english), 'Hi Kim,\n\nthank you.\n\n' + EN_SIGN);
assert.strictEqual(D.draftStatus(dropped.english, dropped.foreign, dropped.foreignFor), 'current');

// A saved English edit is kept, and its translation is current only when it was translated from that English.
const edited = boot({
  savedText: 'Hi Kim,\n\nwe have shipped it.\n\n' + EN_SIGN,
  savedForeign: 'Hallo Kim,\n\nwir haben es versendet.\n\n' + DE_SIGN,
  savedForeignFor: 'Hi Kim,\n\nwe have shipped it.\n\n' + EN_SIGN,
  body: 'Hallo Kim,\n\nvielen Dank.\n\n' + DE_SIGN,
  bodyEn: 'Hi Kim,\n\nthank you.\n\n' + EN_SIGN
});
assert.ok(edited.english.indexOf('shipped') >= 0);
assert.ok(edited.foreign.indexOf('versendet') >= 0);
assert.strictEqual(D.draftStatus(edited.english, edited.foreign, edited.foreignFor), 'current');

const staleSave = boot({
  savedText: 'Hi Kim,\n\nwe have shipped it.\n\n' + EN_SIGN,
  savedForeign: 'Hallo Kim,\n\nvielen Dank.\n\n' + DE_SIGN,
  savedForeignFor: 'Hi Kim,\n\nthank you.\n\n' + EN_SIGN,
  bodyEn: 'Hi Kim,\n\nthank you.\n\n' + EN_SIGN,
  body: 'Hallo Kim,\n\nvielen Dank.\n\n' + DE_SIGN
});
assert.strictEqual(D.draftStatus(staleSave.english, staleSave.foreign, staleSave.foreignFor), 'stale');

// A stored German reply is not current once the English has moved on, even if both columns are filled.
const lagged = boot({
  body: 'Hallo Kim,\n\nvielen Dank.\n\n' + DE_SIGN,
  bodyEn: 'Hi Kim,\n\nwe posted the replacement today.\n\n' + EN_SIGN,
  translatedFrom: 'Hi Kim,\n\nthank you.\n\n' + EN_SIGN
});
assert.strictEqual(D.normalizeDraft(lagged.english), 'Hi Kim,\n\nwe posted the replacement today.\n\n' + EN_SIGN);
assert.strictEqual(lagged.foreignFor, '');
assert.strictEqual(D.draftStatus(lagged.english, lagged.foreign, lagged.foreignFor), 'stale');
assert.notStrictEqual(lagged.foreign, D.finishTranslation(lagged.english, 'wir haben den Ersatz verschickt', 'de'));

const tx = D.createReplyTranslation({lang: 'de', name: 'Kim', order: '123-4567890-1234567'});
tx.reset(pair);
assert.strictEqual(tx.snapshot().canQueue, true);
assert.strictEqual(tx.snapshot().foreign, pair.foreign);

const step = tx.setEnglish('Hi Kim,\n\nwe posted the replacement today.\n\n' + EN_SIGN);
assert.strictEqual(step.action, 'translate');
assert.strictEqual(step.target, 'de');
assert.strictEqual(step.text.indexOf('Best regards') >= 0, false, 'the sign-off is not sent to the translator');
assert.ok(step.text.indexOf('replacement') >= 0);
assert.strictEqual(tx.snapshot().canQueue, false);
assert.strictEqual(tx.snapshot().status, 'stale');

// A late translation of the previous English must not become the text that can be queued.
assert.strictEqual(tx.accept('Hi Kim,\n\nthank you.\n\n' + EN_SIGN, 'Hallo Kim, danke.'), false);
assert.strictEqual(tx.snapshot().canQueue, false);

assert.strictEqual(tx.markTranslating(step.english), true);
assert.strictEqual(tx.snapshot().status, 'translating');
assert.strictEqual(tx.snapshot().canQueue, false);

const oldForeign = tx.snapshot().foreign;
assert.strictEqual(tx.accept(step.english, 'Hallo Kim,\n\nwir haben heute den Ersatz verschickt.\n\nMit freundlichen Grüßen,\nDas Lucky Egg Team'), true);
const queued = tx.snapshot();
assert.strictEqual(queued.canQueue, true);
assert.ok(queued.foreign.indexOf('Ersatz') >= 0);
assert.ok(queued.foreign.endsWith(DE_SIGN), 'the German sign-off is the canonical one');
assert.ok(!queued.foreign.endsWith('Das Lucky Egg Team'));
assert.notStrictEqual(queued.foreign, oldForeign);
assert.strictEqual(queued.english, step.english);

// Typing back to the previous English does not keep the newer translation.
tx.setEnglish(pair.english);
assert.strictEqual(tx.snapshot().canQueue, false);

// An exact English Amazon template uses the written German reply, not a fresh machine translation.
const templates = D.amazonTemplates('en', 'Kim', '123-4567890-1234567');
const canned = tx.setEnglish(templates[0].body);
assert.strictEqual(canned.action, 'ready');
assert.strictEqual(tx.snapshot().canQueue, true);
assert.strictEqual(tx.snapshot().foreign, D.amazonTemplates('de', 'Kim', '123-4567890-1234567')[0].body);
assert.ok(tx.snapshot().foreign.endsWith(DE_SIGN));
assert.ok(tx.snapshot().foreign.indexOf('http') < 0);

// Dutch sign-off stays the one the reply templates already use.
const nl = D.finishTranslation('Thanks for your order.\n\n' + EN_SIGN, 'Bedankt voor uw bestelling.', 'nl');
assert.ok(nl.endsWith(NL_SIGN));
assert.ok(nl.indexOf('Bedankt voor uw bestelling') === 0);

// The holding reply keeps its written wording when the English is unchanged.
const hold = D.holdingForeign('nl', "Hi there, thanks for your message. We'll get back to you on this shortly.");
assert.strictEqual(hold, 'Hallo, bedankt voor uw bericht. We nemen hier binnenkort contact met u over op.');

// Sign-off only cannot be queued, and a cleared English box cannot reuse the previous translation.
const cleared = D.createReplyTranslation({lang: 'de', name: '', order: ''});
cleared.reset({
  english: 'Hi Kim,\n\nthanks.\n\n' + EN_SIGN,
  foreign: 'Hallo Kim,\n\ndanke.\n\n' + DE_SIGN,
  foreignFor: 'Hi Kim,\n\nthanks.\n\n' + EN_SIGN
});
assert.strictEqual(cleared.snapshot().canQueue, true);
cleared.setEnglish('\n\n' + EN_SIGN);
assert.strictEqual(cleared.snapshot().status, 'empty');
assert.strictEqual(cleared.snapshot().canQueue, false);

// English tickets are not given a foreign payload by this controller.
const en = D.createReplyTranslation({lang: 'en', name: 'Kim', order: ''});
en.reset({english: 'Hi Kim,\n\nthanks.\n\n' + EN_SIGN, foreign: '', foreignFor: ''});
assert.strictEqual(en.setEnglish('Hi Kim,\n\nthanks.\n\n' + EN_SIGN).action, 'idle');

// A saved translation that the database rejected must be asked for again, not left as sendable.
const again = D.createReplyTranslation({lang: 'de', name: 'Kim', order: ''});
again.reset(pair);
const redo = again.forceRetranslate();
assert.strictEqual(redo.action, 'translate');
assert.strictEqual(again.snapshot().canQueue, false);
assert.ok(redo.text.indexOf('thank you') >= 0);
assert.strictEqual(again.forceRetranslate().action, 'translate');

const fs = require('fs');
const path = require('path');
['inbox', 'waiting', 'junk', 'resolved', 'missed', 'email-other'].forEach(function (page) {
  const html = fs.readFileSync(path.join(__dirname, '../site', page, 'index.html'), 'utf8');
  assert.ok(html.indexOf('reply-foreign') >= 0, page + ' shows the foreign reply');
  assert.ok(html.indexOf('aria-readonly') >= 0, page + ' foreign box is read-only');
  assert.ok(html.indexOf('write-en') < 0, page + ' no longer has a switch that edits the foreign text');
  assert.ok(html.indexOf('englishSource') >= 0, page + ' marks the editor as the English source');
  assert.ok(html.indexOf('cx_store_draft_translation') >= 0, page + ' stores the translation with the English');
  assert.ok(html.indexOf('sendBody=s.foreign') >= 0, page + ' queues the translation');
  assert.ok(html.indexOf('persistPair') >= 0, page + ' saves the translation only after the English is stored');
  assert.ok(html.indexOf('scheduleTranslation') >= 0, page + ' asks DeepL again when the English changes');
  assert.ok(html.indexOf('forceRetranslate') >= 0, page + ' does not leave a rejected translation as sendable');
  assert.ok(html.indexOf('cancelReasonText') >= 0, page + ' shows why a reply was cancelled');
});

console.log('draft-translate tests passed');
