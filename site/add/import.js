/* Eggsy CX: add missing marketplace chats to the inbox.
   Pure helpers (parse, check, status) plus run(), which writes with the signed-in staff session.
   Never sends, queues or drafts a reply: it only writes conversations and messages. */
(function (root) {
  'use strict';

  var ORIGINS = ['email_hey', 'shopify_form', 'wix_mmc_form', 'tiktok_uk', 'tiktok_eu', 'tiktok_us',
    'amazon_uk', 'amazon_us', 'amazon_de', 'amazon_fr', 'amazon_it', 'amazon_es', 'amazon_nl', 'amazon_se',
    'amazon_pl', 'amazon_be', 'amazon_other', 'walmart', 'facebook', 'instagram'];
  var SHOPS = { tiktok_uk: 'TikTok UK', tiktok_us: 'TikTok US', amazon_uk: 'Amazon UK', amazon_us: 'Amazon US',
    amazon_de: 'Amazon DE', amazon_fr: 'Amazon FR', amazon_it: 'Amazon IT', amazon_es: 'Amazon ES', amazon_nl: 'Amazon NL',
    amazon_se: 'Amazon SE', amazon_pl: 'Amazon PL', amazon_be: 'Amazon BE', amazon_other: 'Amazon (other)',
    walmart: 'Walmart', facebook: 'Facebook', instagram: 'Instagram' };
  var TOPICS = ['Return request', 'Refund request', "Shipping / where's my order", 'Damaged or faulty', 'Missing parts',
    'Replacement', 'Product / gameplay question', 'Order change / cancellation', 'Address issue', 'Wholesale / B2B',
    'Complaint', 'Feedback / praise', 'Other'];
  var STATUSES = ['open', 'awaiting_customer', 'resolved'];
  var DIRECTIONS = ['inbound', 'outbound', 'draft', 'note'];
  // Author names that mark a marketplace chatbot / FAQ auto-reply. These are not our reply.
  var BOT_RE = /(chat ?bot|auto[- ]?(reply|response|responder)|automatic (reply|message)|automated|\bfaq\b|\bbot\b|robot|smart assistant)/i;
  // Same rule as the database's cx_is_internal_outbound(): forwards and hey@ notes are not a reply to the customer.
  function isInternalOutbound(author, body) {
    return author === 'Marty Pardoe' || author === 'hey@luckyegg.co' || /-{5,} ?Forwarded message/i.test(body || '');
  }

  function s(v) { return v == null ? '' : String(v).trim(); }
  function nz(v) { v = s(v); return v === '' ? null : v; }
  function pick(o, keys) { for (var i = 0; i < keys.length; i++) { if (o && o[keys[i]] != null && s(o[keys[i]]) !== '') return o[keys[i]]; } return null; }

  // Stable short hash, used to give a pasted message an id when the marketplace export has none,
  // so pasting the same chat twice never stores the same message twice.
  function hash(str) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0; i < str.length; i++) { var ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
  }

  // Minutes London is ahead of UTC at a given instant (0 in winter, 60 in summer).
  function londonOffset(ms) {
    var p = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; });
    var asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
  }
  // Accepts ISO with a zone (used as is), or a UK wall-clock time: 2026-12-14 09:30, 2026-12-14T09:30, 14/12/2026 09:30.
  function parseTime(v) {
    var t = s(v); if (!t) return null;
    if (/^\d+$/.test(t)) { var n = +t; if (n < 1e12) n *= 1000; var dn = new Date(n); return isNaN(dn) ? null : dn.toISOString(); }
    if (/(Z|[+-]\d\d:?\d\d)$/i.test(t)) { var dz = new Date(t.replace(' ', 'T')); return isNaN(dz) ? null : dz.toISOString(); }
    var m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    var y, mo, d, h, mi, se;
    if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; h = +(m[4] || 0); mi = +(m[5] || 0); se = +(m[6] || 0); }
    else {
      m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,? (\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
      if (!m) return null;
      d = +m[1]; mo = +m[2]; y = +m[3]; h = +(m[4] || 0); mi = +(m[5] || 0); se = +(m[6] || 0);
    }
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
    var guess = Date.UTC(y, mo - 1, d, h, mi, se);
    var ms = guess - londonOffset(guess) * 60000;
    ms = guess - londonOffset(ms) * 60000;
    return new Date(ms).toISOString();
  }

  // ---------- reading pasted / uploaded text ----------
  function parseCsv(text) {
    var delim = text.split('\n')[0].indexOf('\t') >= 0 ? '\t' : ',';
    var rows = [], row = [], f = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
        else f += c;
      } else if (c === '"' && f === '') q = true;
      else if (c === delim) { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
      else f += c;
    }
    if (f !== '' || row.length) { row.push(f); rows.push(row); }
    rows = rows.filter(function (r) { return r.some(function (x) { return s(x) !== ''; }); });
    if (!rows.length) return [];
    var head = rows[0].map(function (h) { return s(h).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''); });
    return rows.slice(1).map(function (r) { var o = {}; head.forEach(function (h, j) { o[h] = r[j] == null ? '' : r[j]; }); return o; });
  }

  // CSV is one row per message; rows with the same origin + conversation external id form one chat.
  function csvToChats(rows) {
    var by = {}, order = [];
    rows.forEach(function (r) {
      var origin = s(pick(r, ['origin', 'channel'])).toLowerCase();
      var cid = s(pick(r, ['conversation_external_id', 'conv_external_id', 'chat_id', 'conversation_id', 'external_id']));
      var key = origin + '|' + cid;
      if (!by[key]) { by[key] = { messages: [] }; order.push(key); }
      var c = by[key];
      ['origin', 'shop', 'country', 'customer_name', 'customer_handle', 'subject', 'order_number', 'status', 'summary', 'topic', 'overview'].forEach(function (k) {
        if (c[k] == null && s(r[k]) !== '') c[k] = r[k];
      });
      if (c.origin == null && origin) c.origin = origin;
      if (c.external_id == null && cid) c.external_id = cid;
      var body = pick(r, ['body', 'message', 'text']);
      if (body != null || s(pick(r, ['direction'])) !== '') {
        c.messages.push({ direction: r.direction, author: r.author, body: body, sent_at: pick(r, ['sent_at', 'time', 'date', 'sent']),
          external_id: pick(r, ['message_external_id', 'msg_external_id', 'message_id']), language: r.language,
          body_en: pick(r, ['body_en', 'english', 'translation']), auto: pick(r, ['auto', 'auto_reply', 'bot']) });
      }
    });
    return order.map(function (k) { return by[k]; });
  }

  function parseText(text) {
    var t = s(text);
    if (!t) return { chats: [], error: 'Nothing to read.' };
    if (t[0] === '[' || t[0] === '{') {
      try {
        var j = JSON.parse(t);
        if (!Array.isArray(j)) j = Array.isArray(j.conversations) ? j.conversations : Array.isArray(j.chats) ? j.chats : [j];
        return { chats: j };
      } catch (e) { return { chats: [], error: 'That looks like JSON but it does not read: ' + e.message }; }
    }
    var rows = parseCsv(t);
    if (!rows.length) return { chats: [], error: 'No rows found. The first line must be the column names.' };
    return { chats: csvToChats(rows) };
  }

  // ---------- checking one chat ----------
  function truthy(v) { return v === true || /^(1|true|yes|y|auto)$/i.test(s(v)); }

  function checkMessage(m, origin, i, errors) {
    var where = 'Message ' + (i + 1) + ': ';
    var dir = s(m.direction).toLowerCase();
    var auto = truthy(m.auto) || dir === 'auto' || dir === 'bot' || dir === 'auto_reply';
    var author = nz(m.author);
    if (dir === 'customer' || dir === 'in') dir = 'inbound';
    if (dir === 'us' || dir === 'out' || dir === 'reply') dir = 'outbound';
    if (auto) dir = 'outbound';
    if (DIRECTIONS.indexOf(dir) < 0) { errors.push(where + 'direction must be inbound, outbound, draft or note (or auto for a chatbot reply).'); dir = null; }
    if (dir === 'outbound' && author && BOT_RE.test(author)) auto = true;
    var body = m.body == null ? '' : String(m.body).replace(/\r\n/g, '\n').trim();
    if (!body) errors.push(where + 'the message text is empty.');
    var sentRaw = pick(m, ['sent_at', 'time', 'date', 'sent']);
    var sent = parseTime(sentRaw);
    if (!sent) errors.push(where + (s(sentRaw) ? 'can’t read the time "' + s(sentRaw) + '". Use 2026-12-14 09:30 (UK time) or an ISO time.' : 'the sent time is missing.'));
    var lang = nz(m.language); if (lang) lang = lang.toLowerCase();
    if (lang && !/^[a-z]{2}$/.test(lang)) { errors.push(where + 'language must be a 2-letter code like en, de, fr.'); }
    var bodyEn = nz(pick(m, ['body_en', 'english', 'translation']));
    // A chatbot / FAQ reply is kept as a note so the inbox never counts it as our answer.
    var storeDir = auto ? 'note' : dir;
    var storeAuthor = author;
    if (auto) storeAuthor = author ? (BOT_RE.test(author) ? author : 'Auto-reply (' + author + ')') : 'Auto-reply (' + (SHOPS[origin] || 'marketplace') + ' chatbot)';
    var ext = nz(pick(m, ['external_id', 'message_external_id', 'id']));
    if (!ext && dir && body && sent) ext = 'paste:' + hash(storeDir + '|' + sent + '|' + body);
    return { direction: storeDir, author: storeAuthor, body: body, sent_at: sent, external_id: ext, language: lang, body_en: bodyEn, auto: auto };
  }

  function shopFor(origin, shop, country, errors) {
    shop = s(shop); country = s(country).toUpperCase();
    if (origin === 'tiktok_eu') {
      var m = shop.match(/^tiktok\s*eu\s*[\(\- ]?\s*([A-Za-z]{2})\s*\)?$/i);
      var cc = country || (m ? m[1].toUpperCase() : '');
      if (cc === 'GB' || cc === 'UK' || cc === 'US') { errors.push('TikTok EU country can’t be ' + cc + '. Use the TikTok UK or TikTok US origin instead.'); return shop || null; }
      if (!/^[A-Z]{2}$/.test(cc)) { errors.push('TikTok EU needs the country code, e.g. shop "TikTok EU (FR)" or country "FR".'); return shop || null; }
      return 'TikTok EU (' + cc + ')';
    }
    if (origin === 'tiktok_uk' || origin === 'tiktok_us') return SHOPS[origin];
    return shop || SHOPS[origin] || null;
  }

  // Status rules: open when the customer is waiting on us, awaiting_customer when we replied last,
  // resolved only when asked AND our real reply is the last word. Chatbot / FAQ replies (stored as notes) don't count.
  function statusFor(messages, requested) {
    var last = null;
    messages.forEach(function (m) {
      var real = m.direction === 'inbound' || (m.direction === 'outbound' && !isInternalOutbound(m.author, m.body));
      if (!real || !m.sent_at) return;
      var t = Date.parse(m.sent_at);
      // On a tie the customer wins: we can't tell the reply came after.
      if (!last || t > last.t || (t === last.t && m.direction === 'inbound')) last = { t: t, dir: m.direction };
    });
    if (!last) return requested || 'open';
    if (last.dir === 'inbound') return 'open';
    return requested === 'resolved' ? 'resolved' : 'awaiting_customer';
  }

  function checkChat(raw) {
    var errors = [], warnings = [];
    raw = raw || {};
    var origin = s(raw.origin).toLowerCase();
    if (ORIGINS.indexOf(origin) < 0) errors.push(origin ? 'Unknown origin "' + origin + '".' : 'Origin is missing.');
    var ext = nz(raw.external_id);
    if (!ext) errors.push('Conversation external id is missing (the marketplace chat or order id). It stops the same chat being added twice.');
    var status = nz(raw.status); if (status) status = status.toLowerCase();
    if (status === 'auto' || status === '') status = null;
    if (status && STATUSES.indexOf(status) < 0) errors.push('Status must be open, awaiting_customer or resolved (or blank to work it out).');
    var topic = nz(raw.topic);
    if (topic) { var tm = TOPICS.filter(function (x) { return x.toLowerCase() === topic.toLowerCase(); })[0]; if (tm) topic = tm; else errors.push('Topic "' + topic + '" is not on the list.'); }
    var overview = nz(raw.overview);
    if (overview && overview.length > 160) errors.push('Overview is ' + overview.length + ' characters; the limit is 160.');
    var shop = shopFor(origin, raw.shop, raw.country, errors);
    var conv = { origin: origin, shop: shop, customer_name: nz(raw.customer_name), customer_handle: nz(raw.customer_handle),
      subject: nz(raw.subject), order_number: nz(raw.order_number), summary: nz(raw.summary), external_id: ext, topic: topic, overview: overview };
    var msgs = Array.isArray(raw.messages) ? raw.messages.map(function (m, i) { return checkMessage(m || {}, origin, i, errors); }) : [];
    msgs.forEach(function (m) { if (m.direction === 'inbound' && !m.author) m.author = conv.customer_name || conv.customer_handle; });
    if (raw.messages != null && !Array.isArray(raw.messages)) errors.push('messages must be a list.');
    msgs.sort(function (a, b) { return (Date.parse(a.sent_at) || 0) - (Date.parse(b.sent_at) || 0); });
    var seen = {};
    msgs = msgs.filter(function (m) { if (!m.external_id) return true; if (seen[m.external_id]) { warnings.push('Message id ' + m.external_id + ' appears twice; kept once.'); return false; } seen[m.external_id] = 1; return true; });
    var autoCount = msgs.filter(function (m) { return m.auto; }).length;
    if (autoCount) warnings.push(autoCount + ' chatbot/FAQ auto-repl' + (autoCount === 1 ? 'y' : 'ies') + ' kept as a note, not counted as our reply.');
    var computed = statusFor(msgs, status);
    if (status === 'resolved' && computed === 'open') warnings.push('Asked for resolved, but the customer’s last message has no reply after it, so it stays open.');
    if (status === 'awaiting_customer' && computed === 'open') warnings.push('Asked for awaiting_customer, but the customer wrote last, so it stays open.');
    if (status === 'open' && computed === 'awaiting_customer') warnings.push('Asked for open, but we replied last, so it is set to awaiting_customer.');
    if (!msgs.length) warnings.push('No messages: only the conversation will be added.');
    return { conv: conv, messages: msgs, requested: status, status: computed, errors: errors, warnings: warnings };
  }

  // ---------- writing ----------
  function fail(step, error) { var e = new Error(step + ': ' + (error && (error.message || error.details) || error) + (error && error.code ? ' [' + error.code + ']' : '')); e.code = error && error.code; e.step = step; return e; }

  async function findConv(sb, origin, ext) {
    var r = await sb.from('conversations').select('id,status').eq('origin', origin).eq('external_id', ext).limit(1);
    if (r.error) throw fail('Looking up the conversation', r.error);
    return r.data && r.data[0] || null;
  }

  async function importChat(sb, chk) {
    var c = chk.conv, out = { created: false, id: null, added: 0, skipped: 0, status: null, note: '' };
    var found = await findConv(sb, c.origin, c.external_id), current;
    if (found) { out.id = found.id; current = found.status; }
    else {
      var row = Object.assign({}, c, { status: chk.status });
      var ins = await sb.from('conversations').insert(row).select('id,status,origin,external_id');
      if (ins.error) {
        if (ins.error.code === '23505') found = await findConv(sb, c.origin, c.external_id);
        if (!found) throw fail('Creating the conversation', ins.error);
        out.id = found.id; current = found.status;
      } else if (!ins.data || !ins.data.length) {
        found = await findConv(sb, c.origin, c.external_id);
        if (!found) throw new Error('Creating the conversation: the database accepted the insert but returned no row, so no messages were added.');
        out.id = found.id; current = found.status;
      } else {
        out.id = ins.data[0].id; current = ins.data[0].status; out.created = true;
        if (ins.data[0].external_id !== c.external_id || ins.data[0].origin !== c.origin) out.note = 'The database added this to an existing ticket for the same customer.';
      }
    }
    var st = await sb.from('messages').select('direction,author,body,sent_at,external_id').eq('conversation_id', out.id).limit(5000);
    if (st.error) throw fail('Reading stored messages', st.error);
    var stored = st.data || [], have = {};
    stored.forEach(function (m) { if (m.external_id) have[m.external_id] = 1; });
    var fresh = chk.messages.filter(function (m) { return !have[m.external_id]; });
    out.skipped = chk.messages.length - fresh.length;
    var rows = fresh.map(function (m) { return { conversation_id: out.id, direction: m.direction, author: m.author, body: m.body, sent_at: m.sent_at, external_id: m.external_id, language: m.language, body_en: m.body_en }; });
    if (rows.length) {
      var mi = await sb.from('messages').insert(rows).select('id');
      if (mi.error && mi.error.code === '23505') {
        // Someone stored part of this chat meanwhile: add the rest one by one.
        for (var i = 0; i < rows.length; i++) {
          var one = await sb.from('messages').insert(rows[i]).select('id');
          if (one.error && one.error.code === '23505') { out.skipped++; continue; }
          if (one.error) throw fail('Adding message ' + (i + 1), one.error);
          out.added++;
        }
      } else if (mi.error) throw fail('Adding messages', mi.error);
      else out.added = (mi.data || []).length;
    }
    // Final status from everything now stored.
    var all = stored.concat(fresh);
    var target = statusFor(all, chk.requested);
    var cur = await sb.from('conversations').select('status').eq('id', out.id).limit(1);
    if (!cur.error && cur.data && cur.data[0]) current = cur.data[0].status;
    var change = out.created || out.added > 0 || chk.requested;
    if (current === 'ignored' || (current === 'awaiting_approval' && target === 'open')) change = false;
    if (change && target !== current) {
      var up = await sb.from('conversations').update({ status: target, updated_at: new Date().toISOString() }).eq('id', out.id).select('status');
      if (up.error) throw fail('Setting the status', up.error);
      current = up.data && up.data[0] ? up.data[0].status : target;
    }
    out.status = current;
    return out;
  }

  async function run(sb, checked, onEach) {
    var results = [];
    for (var i = 0; i < checked.length; i++) {
      var chk = checked[i], r;
      if (chk.errors.length) r = { ok: false, error: 'Not added: ' + chk.errors.join(' ') };
      else { try { r = Object.assign({ ok: true }, await importChat(sb, chk)); } catch (e) { r = { ok: false, error: e.message }; } }
      results.push(r);
      if (onEach) onEach(i, r);
    }
    return results;
  }

  var api = { ORIGINS: ORIGINS, SHOPS: SHOPS, TOPICS: TOPICS, parseText: parseText, parseCsv: parseCsv, parseTime: parseTime,
    checkChat: checkChat, statusFor: statusFor, importChat: importChat, run: run, hash: hash };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.EggsyImport = api;
})(typeof window !== 'undefined' ? window : this);
