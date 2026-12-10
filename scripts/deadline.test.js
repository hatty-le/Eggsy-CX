/* Time-left tags on Inbox rows. Whole hours, per channel, needs-a-reply only. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const D = require('../site/cx-display.js');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const realNow = Date.now;
Date.now = function () { return NOW; };

function hoursBefore(h) {
  return new Date(NOW - h * 3600000).toISOString();
}

function left(at, hours, warn) {
  return D.deadlineLeft(at, hours, warn);
}

assert.strictEqual(D.deadlineLeft(null, 48, 8), null);
assert.strictEqual(D.deadlineLeft('', 48, 8), null);
assert.strictEqual(D.deadlineLeft('not-a-date', 48, 8), null);

const twelve = left(hoursBefore(36), 48, 8);
assert.strictEqual(twelve.text, '12h left');
assert.strictEqual(twelve.hot, false);
assert.strictEqual(twelve.overdue, undefined);

const edge = left(hoursBefore(40), 48, 8);
assert.strictEqual(edge.text, '8h left');
assert.strictEqual(edge.hot, true);

const under = left(hoursBefore(47.4), 48, 8);
assert.strictEqual(under.text, 'under 1h left');
assert.strictEqual(under.hot, true);
assert.ok(!/m left|day|Overdue/.test(under.text));

const over = left(hoursBefore(51), 48, 8);
assert.strictEqual(over.text, '3h over');
assert.strictEqual(over.hot, true);
assert.strictEqual(over.overdue, true);

const longOver = left(hoursBefore(24 + 60), 24, 4);
assert.strictEqual(longOver.text, '60h over');
assert.ok(!/Overdue/.test(longOver.text));

const justOver = left(hoursBefore(48.4), 48, 8);
assert.strictEqual(justOver.text, '1h over');

const amazonSoon = left(hoursBefore(19), 24, 4);
assert.strictEqual(amazonSoon.text, '5h left');
assert.strictEqual(amazonSoon.hot, false);

const amazonHot = left(hoursBefore(22), 24, 4);
assert.strictEqual(amazonHot.text, '2h left');
assert.strictEqual(amazonHot.hot, true);

const amazonOver = left(hoursBefore(27), 24, 4);
assert.strictEqual(amazonOver.text, '3h over');

const metaCalm = left(hoursBefore(88), 168, 28);
assert.strictEqual(metaCalm.text, '80h left');
assert.strictEqual(metaCalm.hot, false);

const metaHot = left(hoursBefore(158), 168, 28);
assert.strictEqual(metaHot.text, '10h left');
assert.strictEqual(metaHot.hot, true);

const metaOver = left(hoursBefore(180), 168, 28);
assert.strictEqual(metaOver.text, '12h over');

const amazonOrigins = ['amazon_uk','amazon_us','amazon_de','amazon_fr','amazon_it','amazon_es','amazon_nl','amazon_se','amazon_pl','amazon_be','amazon_other'];
amazonOrigins.forEach(function (o) {
  assert.deepStrictEqual(D.replyWindow(o), {
    hours: 24, warn: 4, title: 'Amazon expects a reply within 24 hours'
  });
});

['facebook', 'instagram'].forEach(function (o) {
  assert.deepStrictEqual(D.replyWindow(o), {
    hours: 168, warn: 28, title: 'Meta allows replies for up to 7 days'
  });
});

['email_hey','shopify_form','wix_mmc_form','tiktok_uk','tiktok_us','tiktok_eu','walmart','', 'something_else'].forEach(function (o) {
  assert.deepStrictEqual(D.replyWindow(o), {
    hours: 48, warn: 8, title: '48-hour answer rule'
  }, o);
});

const pages = ['inbox','waiting','resolved','missed','junk','email-other'];
const htmls = pages.map(function (p) {
  return fs.readFileSync(path.join(__dirname, '../site', p, 'index.html'), 'utf8');
});
htmls.forEach(function (html, i) {
  assert.strictEqual(html, htmls[0], pages[i] + ' still serves the same page file');
});
assert.ok(htmls[0].includes('EggsyDisplay.replyWindow(c.origin)'));
assert.ok(!htmls[0].includes('m left'));
assert.ok(!htmls[0].includes("'Overdue'"));
assert.ok(!htmls[0].includes('Walmart expects a reply within 48 hours'));
const missedIntro = 'Facebook and Instagram messages after 24 hours, and replies that expired in the Send queue';
assert.ok(htmls[0].includes(missedIntro));

global.window = {EggsyDisplay: D};
const src = htmls[0].match(/function rowMarks\(c\)\{[\s\S]*?\n return marks\}/);
assert.ok(src, 'rowMarks is in the page');
function rowMarksFor(mode) {
  const factory = new Function('MODE', 'bucketOf', 'customerAt', 'qmap', 'whoShort', src[0] + '\nreturn rowMarks;');
  return factory(mode, function (c) { return c.bucket; }, function (c) { return c.customer_at || null; }, {}, function (e) { return e; });
}

function timeMark(marks) {
  return marks.filter(function (m) { return /left|over/.test(m.text); });
}

const inbox = rowMarksFor('inbox');
function ticket(origin, ago, bucket) {
  return {id: origin + (ago == null ? '-none' : ''), origin: origin, bucket: bucket || 'inbox', customer_at: ago == null ? null : hoursBefore(ago), mail_kind: 'cs'};
}

const email = timeMark(inbox(ticket('email_hey', 36)));
assert.strictEqual(email.length, 1);
assert.strictEqual(email[0].text, '12h left');
assert.strictEqual(email[0].hot, false);
assert.strictEqual(email[0].title, '48-hour answer rule');

const shop = timeMark(inbox(ticket('shopify_form', 47.4)));
assert.strictEqual(shop[0].text, 'under 1h left');
assert.strictEqual(shop[0].hot, true);

const wix = timeMark(inbox(ticket('wix_mmc_form', 51)));
assert.strictEqual(wix[0].text, '3h over');
assert.strictEqual(wix[0].title, '48-hour answer rule');

const tiktok = timeMark(inbox(ticket('tiktok_uk', 18)));
assert.strictEqual(tiktok[0].text, '30h left');
assert.strictEqual(tiktok[0].hot, false);

const az = timeMark(inbox(ticket('amazon_de', 22)));
assert.strictEqual(az[0].text, '2h left');
assert.strictEqual(az[0].hot, true);
assert.strictEqual(az[0].title, 'Amazon expects a reply within 24 hours');

const azOver = timeMark(inbox(ticket('amazon_us', 27)));
assert.strictEqual(azOver[0].text, '3h over');

const walmart = timeMark(inbox(ticket('walmart', 28)));
assert.strictEqual(walmart[0].text, '20h left');
assert.strictEqual(walmart[0].hot, false);
assert.strictEqual(walmart[0].title, '48-hour answer rule');

const fb = timeMark(inbox(ticket('facebook', 88)));
assert.strictEqual(fb[0].text, '80h left');
assert.strictEqual(fb[0].title, 'Meta allows replies for up to 7 days');

const ig = timeMark(inbox(ticket('instagram', 158)));
assert.strictEqual(ig[0].text, '10h left');
assert.strictEqual(ig[0].hot, true);

assert.strictEqual(timeMark(inbox(ticket('email_hey', null))).length, 0);
assert.strictEqual(timeMark(inbox(ticket('amazon_uk', 2, 'waiting'))).length, 0);
assert.strictEqual(timeMark(inbox(ticket('walmart', 47, 'resolved'))).length, 0);
assert.strictEqual(timeMark(inbox(ticket('facebook', 1, 'missed'))).length, 0);
assert.strictEqual(timeMark(inbox(ticket('instagram', 1, 'junk'))).length, 0);
assert.strictEqual(timeMark(inbox(ticket('email_hey', 1, 'non_cs'))).length, 0);

['waiting','resolved','missed','junk','non_cs'].forEach(function (mode) {
  const marks = timeMark(rowMarksFor(mode)(ticket('amazon_uk', 23)));
  assert.strictEqual(marks.length, 0, mode + ' does not show time left');
});

const flagged = inbox(Object.assign(ticket('email_hey', 36), {flag: 'Please look'}));
assert.ok(flagged.some(function (m) { return m.text === 'Needs attention' && m.hot; }));
assert.ok(flagged.some(function (m) { return m.text === '12h left'; }));

Date.now = realNow;
console.log('deadline tests passed');
