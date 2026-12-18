/* Pure helpers for the inbox. No network, no secrets. */
(function (root) {
  var MONTHS = {jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12};
  var CLOCK = /(\d{1,2}):(\d{2})\s*([AP]M),\s*(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})/gi;

  function splitDraft(body) {
    var src = String(body || '');
    var notes = [];
    var text = '';
    var depth = 0;
    var buf = '';
    var started = false;
    var inline = false;
    for (var i = 0; i < src.length; i++) {
      var ch = src.charAt(i);
      if (ch === '[') {
        if (depth > 0) buf += ch;
        depth++;
        continue;
      }
      if (ch === ']' && depth) {
        depth--;
        if (depth === 0) {
          var note = buf.trim();
          if (note) notes.push(note);
          if (started) inline = true;
          buf = '';
        } else buf += ch;
        continue;
      }
      if (depth) buf += ch;
      else {
        if (ch.trim()) started = true;
        text += ch;
      }
    }
    if (depth && buf.trim()) {
      notes.push(buf.trim());
      if (started) inline = true;
    }
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
    return {text: text, notes: notes, gaps: inline};
  }

  function zoneOffset(timeZone, utcMs) {
    var fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    var parts = fmt.formatToParts(new Date(utcMs));
    var map = {};
    parts.forEach(function (p) { map[p.type] = p.value; });
    var hour = map.hour === '24' ? 0 : +map.hour;
    var asUtc = Date.UTC(+map.year, +map.month - 1, +map.day, hour, +map.minute, +map.second);
    return asUtc - utcMs;
  }

  function zonedTime(y, mo, d, h, mi, timeZone) {
    var guess = Date.UTC(y, mo - 1, d, h, mi, 0);
    var off = zoneOffset(timeZone, guess);
    var instant = guess - off;
    var off2 = zoneOffset(timeZone, instant);
    if (off2 !== off) instant = guess - off2;
    return new Date(instant);
  }

  function clockToDate(m, sentAt, timeZone) {
    var hh = +m[1];
    var ampm = String(m[3] || '').toUpperCase();
    if (ampm === 'AM') { if (hh === 12) hh = 0; }
    else if (hh < 12) hh += 12;
    var year = sentAt.getUTCFullYear();
    var dt = zonedTime(year, MONTHS[String(m[4]).toLowerCase().slice(0, 3)], +m[5], hh, +m[2], timeZone);
    if (dt.getTime() > sentAt.getTime() + 2 * 86400000) {
      dt = zonedTime(year - 1, MONTHS[String(m[4]).toLowerCase().slice(0, 3)], +m[5], hh, +m[2], timeZone);
    }
    return dt;
  }

  function tiktokZone(origin) {
    if (origin === 'tiktok_us') return 'America/Los_Angeles';
    if (origin === 'tiktok_eu') return 'Europe/Berlin';
    return 'Europe/London';
  }

  // Latest "h:mmAM, Mon D" clock in a TikTok notification, as an ISO string.
  // Returns null when the raw text has no customer clock. Never returns the import time.
  function tiktokCustomerAt(raw, sentAtIso, origin) {
    if (!raw || !sentAtIso) return null;
    var sent = new Date(sentAtIso);
    if (isNaN(sent.getTime())) return null;
    var zone = tiktokZone(origin);
    var best = null;
    var re = new RegExp(CLOCK.source, 'gi');
    var m;
    while ((m = re.exec(String(raw)))) {
      var dt = clockToDate(m, sent, zone);
      if (isNaN(dt.getTime())) continue;
      if (dt.getTime() > sent.getTime() + 90 * 60000) continue;
      if (!best || dt > best) best = dt;
    }
    return best ? best.toISOString() : null;
  }

  function previewLine(body) {
    var t = String(body || '').replace(/\r/g, '').trim();
    if (!t || /^\[Summary by Eggsy/.test(t)) return '';
    var lines = t.split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean);
    var line = lines.length ? lines[lines.length - 1] : '';
    return line.replace(/\s+/g, ' ').slice(0, 160);
  }

  function tidy(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

  function tiktokOrder(raw) {
    var out = {orderId: '', game: '', status: ''};
    if (!raw) return out;
    var text = String(raw).replace(/\u00a0/g, ' ');
    var id = text.match(/Order ID\s+(\d{8,})/i);
    if (id) out.orderId = id[1];
    var st = text.match(/Status\s+([A-Za-z][A-Za-z ]{1,40})/);
    if (st) out.status = tidy(st[1]).replace(/\s+(Order|Reply|You).*$/i, '');
    var before = text.split(/Order ID/i)[0] || '';
    var lines = before.split(/\n/).map(function (s) { return tidy(s); }).filter(function (s) {
      return s.length > 24 && !/^https?:/i.test(s) && !/snapshot data|you received|reply in chat|notification/i.test(s);
    });
    if (lines.length) out.game = lines[lines.length - 1].slice(0, 180);
    return out;
  }

  function amazonOrder(raw, extras) {
    extras = extras || {};
    var out = {
      orderId: tidy(extras.orderNumber),
      marketplace: tidy(extras.marketplace),
      game: '',
      shipped: '',
      fulfilment: ''
    };
    var text = String(raw || '');
    if (!out.orderId) {
      var id = text.match(/#\s*(\d{3}-\d{7}-\d{7})/);
      if (id) out.orderId = id[1];
    }
    var game = text.match(/\d+\s*\/\s*(.+?)\s*\[ASIN:\s*([A-Z0-9]{8,})\]/i);
    if (game) out.game = tidy(game[1]).slice(0, 180);
    if (/\bfulfilled by amazon\b/i.test(text) || /\bFBA\b/.test(text)) out.fulfilment = 'FBA';
    else if (/\bmerchant fulfilled\b/i.test(text) || /\bFBM\b/.test(text)) out.fulfilment = 'FBM';
    var shipped = text.match(/\b(?:shipped|dispatched|versandt|versendet)\s+(?:on\s+|am\s+)?(\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}|\d{1,2}\s+[A-Za-zä]{3,12}\s+\d{4})/i);
    if (shipped) out.shipped = tidy(shipped[1]);
    return out;
  }

  function looksNonEnglish(text, lang) {
    var code = String(lang || '').toLowerCase().slice(0, 2);
    if (code && code !== 'en') return true;
    if (code === 'en') return false;
    var t = String(text || '');
    if (!t.trim()) return false;
    if (/[äöüÄÖÜßàâçéèêëïîôùûœìíóúñ¿¡]/.test(t)) return true;
    var hits = t.toLowerCase().match(/\b(und|ich|nicht|bitte|danke|vielen|hallo|sie|ihre|bonjour|merci|vous|hola|gracias|buongiorno|grazie|bedankt|dank|bestellung|commande|pedido)\b/g);
    return !!(hits && hits.length >= 2);
  }

  // Whole hours only, counted from the customer's last message.
  // '12h left', 'under 1h left' in the last hour, '3h over' once the window has passed.
  // Hot when that little time is left (warnHours; Amazon uses 4) or it is overdue.
  // now is optional so a test can freeze the clock; the inbox omits it.
  function deadlineLeft(at, windowHours, warnHours, now) {
    if (!at) return null;
    var start = new Date(at).getTime();
    var clock = now == null ? Date.now() : new Date(now).getTime();
    if (isNaN(start) || isNaN(clock)) return null;
    var ms = start + windowHours * 3600000 - clock;
    var hot = ms <= (warnHours == null ? 4 : warnHours) * 3600000;
    if (ms < 0) {
      var late = Math.max(1, Math.round(-ms / 3600000));
      return {text: late + 'h over', hot: true, overdue: true};
    }
    if (ms < 3600000) return {text: 'under 1h left', hot: true};
    return {text: Math.floor(ms / 3600000) + 'h left', hot: hot};
  }

  // Which limit a needs-reply ticket counts down, and when the tag turns hot.
  // Amazon stays at 24 hours (hot in the last 4). Facebook and Instagram are 7 days,
  // hot in the last 28 hours, the same fraction of the window. Every other channel
  // is the 48-hour answer rule, hot in the last 8 hours, as Walmart already was.
  function replyWindow(origin) {
    var o = String(origin || '');
    if (o.indexOf('amazon') === 0) {
      return {hours: 24, warn: 4, title: 'Amazon expects a reply within 24 hours'};
    }
    if (o === 'facebook' || o === 'instagram') {
      return {hours: 168, warn: 28, title: 'Meta allows replies for up to 7 days'};
    }
    return {hours: 48, warn: 8, title: '48-hour answer rule'};
  }

  var SIGNOFF = {
    en: 'Best regards,\nThe Lucky Egg Team',
    de: 'Mit freundlichen Grüßen,\nIhr Lucky Egg Team',
    fr: 'Cordialement,\nL\'équipe Lucky Egg',
    es: 'Saludos cordiales,\nEl equipo de Lucky Egg',
    it: 'Cordiali saluti,\nIl team di Lucky Egg',
    nl: 'Met vriendelijke groet,\nHet Lucky Egg Team'
  };

  function hi(lang, name) {
    var n = tidy(name);
    if (lang === 'de') return n ? 'Hallo ' + n + ',' : 'Hallo,';
    if (lang === 'fr') return n ? 'Bonjour ' + n + ',' : 'Bonjour,';
    if (lang === 'es') return n ? 'Hola ' + n + ',' : 'Hola,';
    if (lang === 'it') return n ? 'Ciao ' + n + ',' : 'Ciao,';
    if (lang === 'nl') return n ? 'Hallo ' + n + ',' : 'Hallo,';
    return n ? 'Hi ' + n + ',' : 'Hi,';
  }

  function orderBit(lang, order) {
    var o = tidy(order);
    if (!o) {
      return {en: 'your order', de: 'Ihre Bestellung', fr: 'votre commande', es: 'su pedido', it: 'il suo ordine', nl: 'uw bestelling'}[lang] || 'your order';
    }
    return o;
  }

  // Plain-text Amazon replies. No emoji, links, marketing or review requests.
  // Wording follows the shipping, faulty/damaged and returns articles, including Amazon template A1.
  function amazonTemplates(lang, name, order) {
    var L = SIGNOFF[lang] ? lang : 'en';
    var greet = hi(L, name);
    var ref = orderBit(L, order);
    var sign = SIGNOFF[L];
    var bodies = {
      en: {
        wismo: greet + '\n\nThank you for getting in touch about ' + (order ? 'order ' + ref : ref) + '.\n\nWe usually pick and ship orders within 72 hours. Delivery times are estimates only, and they can take longer in busy periods.\n\nYou can follow the parcel from Your Orders in your Amazon account, then Track package. If the tracking has not moved for a long time, reply here and we will look into a replacement or a refund, whichever you prefer.\n\n' + sign,
        damaged: greet + '\n\nThank you for telling us about the problem with ' + (order ? 'order ' + ref : ref) + '. We are sorry it was damaged, faulty or not what you ordered.\n\nIf you have not already sent one, please reply with a photo of the item and the packaging. We can send a replacement, or a refund if you would rather have that. Tell us which you would like.\n\nIf Amazon asks for a reason, please choose damaged, faulty or not as described, so you are not charged return postage.\n\n' + sign,
        ret: greet + '\n\nThank you for getting in touch about ' + (order ? 'order ' + ref : ref) + '.\n\nAs the order was placed through Amazon, the return is organised on Amazon. Sign in to your Amazon account, open Your Orders, and follow the steps to request a return or a replacement.\n\nReply here if you would like us to walk you through those steps.\n\n' + sign
      },
      de: {
        wismo: greet + '\n\nvielen Dank für Ihre Nachricht zu ' + (order ? 'Bestellung ' + ref : ref) + '.\n\nWir packen und versenden Bestellungen in der Regel innerhalb von 72 Stunden. Lieferzeiten sind nur Schätzungen und können in geschäftigen Zeiten länger sein.\n\nDen Versand sehen Sie in Ihrem Amazon-Konto unter Meine Bestellungen und dann Lieferung verfolgen. Wenn sich am Tracking lange nichts ändert, antworten Sie hier. Wir schauen es uns an und bieten Ihnen einen Ersatz oder eine Erstattung an, je nachdem, was Sie möchten.\n\n' + sign,
        damaged: greet + '\n\nvielen Dank, dass Sie uns das Problem mit ' + (order ? 'Bestellung ' + ref : ref) + ' mitgeteilt haben. Es tut uns leid, dass der Artikel beschädigt, fehlerhaft oder nicht wie bestellt angekommen ist.\n\nWenn Sie noch kein Foto geschickt haben, antworten Sie bitte mit einem Foto vom Artikel und der Verpackung. Wir können einen Ersatz schicken oder erstatten, wenn Ihnen das lieber ist. Schreiben Sie uns, was Sie möchten.\n\nWenn Amazon nach einem Grund fragt, wählen Sie bitte beschädigt, fehlerhaft oder nicht wie beschrieben, damit Ihnen keine Rücksendekosten berechnet werden.\n\n' + sign,
        ret: greet + '\n\nvielen Dank für Ihre Nachricht zu ' + (order ? 'Bestellung ' + ref : ref) + '.\n\nDa die Bestellung über Amazon aufgegeben wurde, läuft die Rücksendung über Amazon. Melden Sie sich in Ihrem Amazon-Konto an, öffnen Sie Meine Bestellungen und folgen Sie den Schritten für eine Rücksendung oder einen Ersatz.\n\nAntworten Sie hier, wenn wir Sie durch diese Schritte führen sollen.\n\n' + sign
      },
      fr: {
        wismo: greet + '\n\nmerci pour votre message au sujet de ' + (order ? 'la commande ' + ref : ref) + '.\n\nNous préparons et expédions en général les commandes sous 72 heures. Les délais de livraison sont des estimations et peuvent être plus longs en période chargée.\n\nVous pouvez suivre le colis depuis Vos commandes sur votre compte Amazon, puis Suivre le colis. Si le suivi ne bouge plus depuis longtemps, répondez ici et nous verrons un remplacement ou un remboursement, selon ce que vous préférez.\n\n' + sign,
        damaged: greet + '\n\nmerci de nous avoir signalé le problème avec ' + (order ? 'la commande ' + ref : ref) + '. Nous sommes désolés que l\'article soit arrivé abîmé, défectueux ou différent de votre commande.\n\nSi vous ne l\'avez pas déjà fait, répondez avec une photo de l\'article et de l\'emballage. Nous pouvons envoyer un remplacement, ou un remboursement si vous le préférez. Dites-nous ce que vous souhaitez.\n\nSi Amazon demande un motif, choisissez abîmé, défectueux ou non conforme, afin de ne pas payer les frais de retour.\n\n' + sign,
        ret: greet + '\n\nmerci pour votre message au sujet de ' + (order ? 'la commande ' + ref : ref) + '.\n\nComme la commande a été passée sur Amazon, le retour se fait sur Amazon. Connectez-vous à votre compte Amazon, ouvrez Vos commandes, puis suivez les étapes pour demander un retour ou un remplacement.\n\nRépondez ici si vous voulez que nous vous guidions.\n\n' + sign
      },
      es: {
        wismo: greet + '\n\ngracias por escribirnos sobre ' + (order ? 'el pedido ' + ref : ref) + '.\n\nNormalmente preparamos y enviamos los pedidos en 72 horas. Los plazos de entrega son estimaciones y pueden alargarse en épocas de mucho trabajo.\n\nPuede seguir el paquete desde Sus pedidos en su cuenta de Amazon y luego Seguimiento. Si el seguimiento no se mueve durante mucho tiempo, responda aquí y miraremos un reemplazo o un reembolso, lo que prefiera.\n\n' + sign,
        damaged: greet + '\n\ngracias por contarnos el problema con ' + (order ? 'el pedido ' + ref : ref) + '. Sentimos que el artículo llegara dañado, defectuoso o distinto de lo que pidió.\n\nSi aún no lo ha enviado, responda con una foto del artículo y del embalaje. Podemos enviar un reemplazo, o un reembolso si lo prefiere. Díganos qué quiere.\n\nSi Amazon pide un motivo, elija dañado, defectuoso o no es como se describía, para que no le cobren el envío de la devolución.\n\n' + sign,
        ret: greet + '\n\ngracias por escribirnos sobre ' + (order ? 'el pedido ' + ref : ref) + '.\n\nComo el pedido se hizo en Amazon, la devolución se gestiona en Amazon. Entre en su cuenta de Amazon, abra Sus pedidos y siga los pasos para pedir una devolución o un reemplazo.\n\nResponda aquí si quiere que le guiemos.\n\n' + sign
      },
      it: {
        wismo: greet + '\n\ngrazie per averci scritto riguardo ' + (order ? 'all\'ordine ' + ref : ref) + '.\n\nDi solito prepariamo e spediamo gli ordini entro 72 ore. I tempi di consegna sono stime e possono allungarsi nei periodi di lavoro intenso.\n\nPuò seguire il pacco da I miei ordini nel suo account Amazon e poi Traccia pacco. Se il tracking non si aggiorna da molto, risponda qui e valuteremo una sostituzione o un rimborso, come preferisce.\n\n' + sign,
        damaged: greet + '\n\ngrazie per averci segnalato il problema con ' + (order ? 'l\'ordine ' + ref : ref) + '. Ci dispiace che l\'articolo sia arrivato danneggiato, difettoso o diverso da quello ordinato.\n\nSe non l\'ha già fatto, risponda con una foto dell\'articolo e dell\'imballo. Possiamo inviare una sostituzione, oppure un rimborso se lo preferisce. Ci dica cosa desidera.\n\nSe Amazon chiede un motivo, scelga danneggiato, difettoso o non conforme, così non le vengono addebitate le spese di reso.\n\n' + sign,
        ret: greet + '\n\ngrazie per averci scritto riguardo ' + (order ? 'all\'ordine ' + ref : ref) + '.\n\nPoiché l\'ordine è stato fatto su Amazon, il reso si gestisce su Amazon. Acceda al suo account Amazon, apra I miei ordini e segua i passaggi per richiedere un reso o una sostituzione.\n\nRisponda qui se vuole che la guidiamo.\n\n' + sign
      },
      nl: {
        wismo: greet + '\n\nbedankt voor uw bericht over ' + (order ? 'bestelling ' + ref : ref) + '.\n\nWe pakken en versturen bestellingen meestal binnen 72 uur. Levertijden zijn schattingen en kunnen langer zijn in drukke periodes.\n\nU volgt het pakket via Uw bestellingen in uw Amazon-account en dan Volg pakket. Als de tracking lang niet beweegt, antwoord dan hier. We kijken naar een vervanging of een terugbetaling, wat u het liefst wilt.\n\n' + sign,
        damaged: greet + '\n\nbedankt dat u ons het probleem met ' + (order ? 'bestelling ' + ref : ref) + ' hebt laten weten. Het spijt ons dat het artikel beschadigd, defect of anders dan besteld is aangekomen.\n\nAls u nog geen foto hebt gestuurd, antwoord dan met een foto van het artikel en de verpakking. We kunnen een vervanging sturen, of terugbetalen als u dat liever wilt. Laat ons weten wat u wilt.\n\nAls Amazon om een reden vraagt, kies dan beschadigd, defect of niet zoals beschreven, zodat u geen retourkosten betaalt.\n\n' + sign,
        ret: greet + '\n\nbedankt voor uw bericht over ' + (order ? 'bestelling ' + ref : ref) + '.\n\nOmdat de bestelling via Amazon is geplaatst, loopt de retour via Amazon. Log in op uw Amazon-account, open Uw bestellingen en volg de stappen voor een retour of een vervanging.\n\nAntwoord hier als u wilt dat we u erdoorheen leiden.\n\n' + sign
      }
    };
    var pack = bodies[L];
    return [
      {id: 'wismo', label: "Where's my order", body: pack.wismo},
      {id: 'damaged', label: 'Damaged item', body: pack.damaged},
      {id: 'return', label: 'Return', body: pack.ret}
    ];
  }

  function replyLang(origin, language, body) {
    var code = String(language || '').toLowerCase().slice(0, 2);
    if (code === 'en') return 'en';
    if (code && SIGNOFF[code]) return code;
    if (body && !looksNonEnglish(body, language)) return 'en';
    var byOrigin = {
      amazon_de: 'de', amazon_fr: 'fr', amazon_it: 'it', amazon_es: 'es', amazon_nl: 'nl',
      tiktok_eu: 'de'
    };
    return byOrigin[origin] || 'en';
  }

  function langCode(lang) {
    var code = String(lang || '').toLowerCase().slice(0, 2);
    return SIGNOFF[code] ? code : 'en';
  }

  // One-use goodwill code, inserted into the reply. English is the default.
  // DE/FR/ES/IT/NL follow the same language set as the Amazon reply templates.
  function discountSentence(lang, code, percent) {
    var L = langCode(lang);
    var p = parseInt(percent, 10);
    if (!p || p < 0) p = 20;
    var c = tidy(code);
    var lines = {
      en: "As a gesture of goodwill, here's a one-time code for " + p + "% off your next order on our website: " + c,
      de: 'Als Geste des Entgegenkommens ist hier ein einmaliger Code für ' + p + '% Rabatt auf Ihre nächste Bestellung auf unserer Website: ' + c,
      fr: 'En geste de bonne volonté, voici un code à usage unique pour ' + p + ' % de réduction sur votre prochaine commande sur notre site : ' + c,
      es: 'Como gesto de buena voluntad, aquí tiene un código de un solo uso para un ' + p + '% de descuento en su próximo pedido en nuestra web: ' + c,
      it: 'Come gesto di buona volontà, ecco un codice monouso per uno sconto del ' + p + '% sul suo prossimo ordine sul nostro sito: ' + c,
      nl: 'Als gebaar van goede wil is hier een eenmalige code voor ' + p + '% korting op uw volgende bestelling op onze website: ' + c
    };
    return lines[L] || lines.en;
  }

  function discountNote(code, email) {
    return 'Discount code ' + tidy(code) + ' issued by ' + tidy(email);
  }

  // TikTok Chat Voucher. No code: the card is sent in the chat by the poster.
  // Same language set as discountSentence (en, and de/fr/es/it/nl).
  function voucherSentence(lang) {
    var L = langCode(lang);
    var lines = {
      en: "As a gesture of goodwill, we've sent you a one-time 20% off voucher in this chat. You can claim it from the voucher card and use it on your next order in our TikTok Shop.",
      de: 'Als Geste des Entgegenkommens haben wir Ihnen in diesem Chat einen einmaligen Gutschein für 20% Rabatt geschickt. Sie können ihn über die Gutscheinkarte einlösen und bei Ihrer nächsten Bestellung in unserem TikTok Shop verwenden.',
      fr: "En geste de bonne volonté, nous vous avons envoyé dans cette conversation un bon à usage unique pour 20 % de réduction. Vous pouvez le récupérer depuis la carte du bon et l'utiliser pour votre prochaine commande sur notre TikTok Shop.",
      es: 'Como gesto de buena voluntad, le hemos enviado en este chat un cupón de un solo uso para un 20% de descuento. Puede canjearlo desde la tarjeta del cupón y usarlo en su próximo pedido en nuestra TikTok Shop.',
      it: 'Come gesto di buona volontà, le abbiamo inviato in questa chat un buono monouso per uno sconto del 20%. Può riscattarlo dalla scheda del buono e usarlo per il suo prossimo ordine sul nostro TikTok Shop.',
      nl: 'Als gebaar van goede wil hebben we u in deze chat een eenmalige voucher voor 20% korting gestuurd. U kunt deze claimen via de voucherkaart en gebruiken voor uw volgende bestelling in onze TikTok Shop.'
    };
    return lines[L] || lines.en;
  }

  function voucherNote(email) {
    return 'TikTok goodwill voucher requested by ' + tidy(email);
  }

  function tiktokShopOrigin(origin) {
    return origin === 'tiktok_uk' || origin === 'tiktok_us';
  }

  // 20% of one cx_orders line price. The ticket can still edit the amount.
  function tiktokPartialAmount(price) {
    if (price == null || String(price).trim() === '') return '';
    var n = Number(price);
    if (!isFinite(n) || n < 0) return '';
    return (Math.round(n * 20) / 100).toFixed(2);
  }

  function tiktokFulfilmentOptions() {
    return [
      {value: 'amazon_mcf', label: 'Amazon MCF'},
      {value: 'finishing_line_uk', label: 'The Finishing Line UK'},
      {value: 'forceget_us', label: 'Forceget US'}
    ];
  }

  // Return steps, kept above the EN/DE/NL sign-off by appendReply.
  function tiktokReturnSteps(lang) {
    var L = langCode(lang);
    var lines = {
      en: 'Please request the return in this chat, then send the item back tracked with your order number inside the parcel. Reply here with the tracking number once it is on the way.',
      de: 'Bitte beantragen Sie die Rücksendung in diesem Chat und schicken Sie den Artikel nachverfolgt zurück, mit Ihrer Bestellnummer im Paket. Antworten Sie hier mit der Sendungsnummer, sobald das Paket unterwegs ist.',
      nl: 'Vraag de retour in deze chat aan en stuur het artikel daarna aangetekend terug, met uw bestelnummer in het pakket. Antwoord hier met het trackingnummer zodra het onderweg is.'
    };
    return lines[L] || lines.en;
  }

  function voucherErrorMessage(error) {
    var raw = '';
    if (error && typeof error === 'object') raw = String(error.message || error.details || error.error || '');
    else raw = String(error || '');
    var msg = raw.replace(/^cx_request_tiktok_voucher:\s*/i, '').trim();
    if (/sign in/i.test(msg)) return 'Sign in again, then try Discount voucher. Nothing was requested.';
    if (/only tiktok/i.test(msg)) return 'This voucher is only for TikTok Shop tickets. Nothing was requested.';
    if (!msg) return 'Could not request a TikTok voucher. Nothing was added to the reply.';
    return 'Could not request a TikTok voucher: ' + msg + ' Nothing was added to the reply.';
  }

  function discountErrorMessage(error) {
    var raw = '';
    if (error && typeof error === 'object') raw = String(error.message || error.details || error.error || '');
    else raw = String(error || '');
    var msg = raw.replace(/^cx_issue_discount_code:\s*/i, '').trim();
    if (/no unissued discount codes left|no discount codes are left|no codes are left/i.test(raw)) {
      return 'No discount codes are left. Nothing was added to the reply.';
    }
    if (/amazon/i.test(msg) && /discount/i.test(msg)) {
      return 'Amazon replies may not contain discount codes. Nothing was issued.';
    }
    if (/sign in/i.test(msg)) return 'Sign in again, then try Discount code. Nothing was issued.';
    if (!msg) return 'Could not issue a discount code. Nothing was added to the reply.';
    return 'Could not issue a discount code: ' + msg + ' Nothing was added to the reply.';
  }

  // Insert a sentence at a textarea selection, as its own paragraph.
  // start/end null means append. Whitespace at the cut is absorbed into the gap.
  function insertAtCursor(value, start, end, text) {
    var src = String(value || '');
    var chunk = String(text || '');
    var s = start == null || start < 0 ? src.length : start;
    var e = end == null || end < s ? s : end;
    if (s > src.length) s = src.length;
    if (e > src.length) e = src.length;
    var before = src.slice(0, s).replace(/\s+$/, '');
    var after = src.slice(e).replace(/^\s+/, '');
    var lead = before ? '\n\n' : '';
    var trail = after ? '\n\n' : '';
    var body = lead + chunk;
    return {value: before + body + trail + after, cursor: before.length + body.length};
  }

  // Append to the reply, keeping it above a known sign-off when one is present.
  function appendReply(value, text, signoffs) {
    var src = String(value || '');
    var list = Array.isArray(signoffs) ? signoffs : [signoffs];
    var best = -1;
    list.forEach(function (so) {
      var s = String(so || '').trim();
      if (!s) return;
      var i = src.lastIndexOf(s);
      if (i > best) best = i;
    });
    if (best >= 0) {
      var head = src.slice(0, best).replace(/\s+$/, '');
      var tail = src.slice(best);
      var next = (head ? head + '\n\n' : '') + text + '\n\n' + tail;
      return {value: next, cursor: (head ? head.length + 2 : 0) + String(text).length};
    }
    var base = src.replace(/\s+$/, '');
    var appended = (base ? base + '\n\n' : '') + text;
    return {value: appended, cursor: appended.length};
  }

  function replySignoffs() {
    return Object.keys(SIGNOFF).map(function (k) { return SIGNOFF[k]; });
  }

  // English is the reply a person edits. The customer-language text is a translation of that
  // English, and it is the only text that may be queued. These helpers are pure so the inbox
  // pages and the tests share one rule.

  var HOLDING_EN = "Hi there, thanks for your message. We'll get back to you on this shortly.";
  var HOLDING = {
    en: HOLDING_EN,
    de: 'Hallo, vielen Dank für Ihre Nachricht. Wir melden uns in Kürze bei Ihnen.',
    fr: 'Bonjour, merci pour votre message. Nous vous répondrons très prochainement.',
    es: 'Hola, gracias por su mensaje. Le responderemos en breve.',
    it: 'Ciao, grazie per il suo messaggio. Le risponderemo a breve.',
    nl: 'Hallo, bedankt voor uw bericht. We nemen hier binnenkort contact met u over op.'
  };

  function normalizeDraft(text) {
    return String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
  }

  function stripKnownSignoff(text) {
    var src = normalizeDraft(text);
    var best = null;
    var bestLen = -1;
    Object.keys(SIGNOFF).forEach(function (k) {
      var sign = SIGNOFF[k];
      var head = null;
      if (src === sign) head = '';
      else if (src.endsWith('\n\n' + sign)) head = src.slice(0, src.length - (sign.length + 2)).replace(/\s+$/, '');
      else if (src.endsWith('\n' + sign)) head = src.slice(0, src.length - (sign.length + 1)).replace(/\s+$/, '');
      if (head !== null && sign.length > bestLen) {
        best = head;
        bestLen = sign.length;
      }
    });
    return best === null ? src : best;
  }

  // The translator never sees the sign-off. If the English ended with one, the customer-language
  // text gets that language's own sign-off back, unchanged.
  function finishTranslation(english, translated, lang) {
    var en = normalizeDraft(english);
    var core = stripKnownSignoff(en);
    var had = core !== en;
    var out = stripKnownSignoff(normalizeDraft(translated));
    var L = langCode(lang);
    if (had && SIGNOFF[L]) out = out ? (out + '\n\n' + SIGNOFF[L]) : SIGNOFF[L];
    return out;
  }

  function translationRequestText(english) {
    return stripKnownSignoff(normalizeDraft(english));
  }

  function draftStatus(english, foreign, foreignFor) {
    if (!translationRequestText(english)) return 'empty';
    if (foreign && normalizeDraft(foreignFor) === normalizeDraft(english)) return 'current';
    return 'stale';
  }

  function cannedForeignReply(lang, name, order, english) {
    var L = langCode(lang);
    if (!L || L === 'en' || !SIGNOFF[L]) return null;
    var want = normalizeDraft(english);
    if (!want) return null;
    var en = amazonTemplates('en', name, order);
    var fr = amazonTemplates(L, name, order);
    for (var i = 0; i < en.length; i++) {
      if (normalizeDraft(en[i].body) === want) return fr[i].body;
    }
    return null;
  }

  function holdingForeign(lang, english) {
    var L = langCode(lang);
    if (!L || L === 'en' || !HOLDING[L]) return null;
    var n = normalizeDraft(english);
    var core = stripKnownSignoff(n);
    if (core !== HOLDING_EN && n !== HOLDING_EN) return null;
    if (core !== n) return HOLDING[L] + '\n\n' + SIGNOFF[L];
    return HOLDING[L];
  }

  // A saved composer value from before this rule may be the customer-language text.
  // That is not English, so it must not be loaded into the editor.
  function savedIsForeignEdit(saved, body, bodyEn) {
    var n = normalizeDraft(saved);
    if (!n) return false;
    if (n === normalizeDraft(bodyEn)) return false;
    if (n.endsWith(SIGNOFF.en)) return false;
    if (n === normalizeDraft(body)) return true;
    return looksNonEnglish(n, null);
  }

  // translatedFrom undefined: the column was not loaded. null: it was loaded and the translation is not tied to body_en.
  function storedPairTrusted(o, enNorm, foreignSaved) {
    if (!o.body || !normalizeDraft(o.bodyEn) || normalizeDraft(o.bodyEn) !== enNorm) return false;
    if (o.translatedFrom === undefined) return !normalizeDraft(o.savedText) || !!foreignSaved;
    return normalizeDraft(o.translatedFrom) === enNorm;
  }

  function bootForeignDraft(o) {
    o = o || {};
    var saved = o.savedText == null ? '' : String(o.savedText);
    var body = o.body == null ? '' : String(o.body);
    var bodyEn = o.bodyEn == null ? '' : String(o.bodyEn);
    var foreignSaved = savedIsForeignEdit(saved, body, bodyEn);
    var english = (!foreignSaved && normalizeDraft(saved)) ? saved : bodyEn;
    if (!normalizeDraft(english)) english = '\n\n' + SIGNOFF.en;
    var enNorm = normalizeDraft(english);
    var foreign = '';
    var foreignFor = '';
    if (!foreignSaved && o.savedForeign && normalizeDraft(o.savedForeignFor) === enNorm) {
      foreign = String(o.savedForeign);
      foreignFor = enNorm;
    } else if (storedPairTrusted(o, enNorm, foreignSaved)) {
      foreign = body;
      foreignFor = enNorm;
    } else if (body) {
      foreign = body;
      foreignFor = '';
    }
    return {english: english, foreign: foreign, foreignFor: foreignFor};
  }

  function createReplyTranslation(opts) {
    opts = opts || {};
    var lang = String(opts.lang || '');
    var name = opts.name || '';
    var order = opts.order || '';
    var english = '';
    var foreign = '';
    var foreignFor = '';
    var status = 'empty';
    var error = '';
    var listeners = [];
    function emit() {
      var snap = api.snapshot();
      listeners.forEach(function (fn) { fn(snap); });
    }
    function known(text) {
      return cannedForeignReply(lang, name, order, text) || holdingForeign(lang, text);
    }
    var api = {
      snapshot: function () {
        return {
          english: normalizeDraft(english),
          rawEnglish: english,
          foreign: foreign,
          foreignFor: foreignFor,
          status: status,
          error: error,
          language: lang,
          canQueue: status === 'current' && !!normalizeDraft(foreign)
        };
      },
      onChange: function (fn) { listeners.push(fn); },
      reset: function (boot) {
        boot = boot || {};
        english = boot.english || '';
        foreign = boot.foreign || '';
        foreignFor = boot.foreignFor || '';
        error = '';
        status = draftStatus(english, foreign, foreignFor);
        emit();
        return api.snapshot();
      },
      setEnglish: function (text) {
        english = String(text == null ? '' : text);
        error = '';
        if (!lang || lang === 'en') {
          status = 'empty';
          foreign = '';
          foreignFor = '';
          emit();
          return {action: 'idle'};
        }
        var canned = known(english);
        if (canned) {
          var changed = normalizeDraft(foreignFor) !== normalizeDraft(english) || foreign !== canned;
          foreign = canned;
          foreignFor = normalizeDraft(english);
          status = draftStatus(english, foreign, foreignFor);
          emit();
          if (changed && status === 'current') {
            return {action: 'ready', english: normalizeDraft(english), foreign: foreign};
          }
          return {action: 'idle'};
        }
        status = draftStatus(english, foreign, foreignFor);
        if (status === 'empty') {
          foreign = '';
          foreignFor = '';
        }
        emit();
        if (status === 'current' || status === 'empty') return {action: 'idle'};
        var req = translationRequestText(english);
        if (!req) return {action: 'idle'};
        return {action: 'translate', english: normalizeDraft(english), text: req, target: lang};
      },
      markTranslating: function (requestedEnglish) {
        if (normalizeDraft(english) !== normalizeDraft(requestedEnglish)) return false;
        if (status === 'current' || status === 'empty') return false;
        status = 'translating';
        error = '';
        emit();
        return true;
      },
      accept: function (requestedEnglish, translated) {
        if (normalizeDraft(english) !== normalizeDraft(requestedEnglish)) return false;
        var out = finishTranslation(english, translated, lang);
        if (!normalizeDraft(out)) {
          status = 'error';
          error = 'The translation came back empty.';
          emit();
          return false;
        }
        foreign = out;
        foreignFor = normalizeDraft(english);
        error = '';
        status = draftStatus(english, foreign, foreignFor);
        emit();
        return status === 'current';
      },
      // Staff-written text (automatic translation unavailable): kept exactly as typed, no sign-off rewriting.
      acceptManual: function (requestedEnglish, typed) {
        if (normalizeDraft(english) !== normalizeDraft(requestedEnglish)) return false;
        var out = String(typed == null ? '' : typed);
        if (!normalizeDraft(out)) return false;
        foreign = out;
        foreignFor = normalizeDraft(english);
        error = '';
        status = draftStatus(english, foreign, foreignFor);
        emit();
        return status === 'current';
      },
      fail: function (requestedEnglish, message) {
        if (normalizeDraft(english) !== normalizeDraft(requestedEnglish)) return false;
        status = 'error';
        error = message || 'Could not translate.';
        emit();
        return true;
      },
      // The English in the box is unchanged, but its saved translation was rejected.
      // Drop the pair so the next step asks DeepL again instead of treating it as current.
      forceRetranslate: function () {
        if (!lang || lang === 'en') return {action: 'idle'};
        foreignFor = '';
        error = '';
        status = draftStatus(english, foreign, foreignFor);
        emit();
        var canned = known(english);
        if (canned) {
          foreign = canned;
          foreignFor = normalizeDraft(english);
          status = draftStatus(english, foreign, foreignFor);
          emit();
          return {action: 'ready', english: normalizeDraft(english), foreign: foreign};
        }
        if (status !== 'stale') return {action: 'idle'};
        var req = translationRequestText(english);
        if (!req) return {action: 'idle'};
        return {action: 'translate', english: normalizeDraft(english), text: req, target: lang};
      }
    };
    return api;
  }

  function moneyRound(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  }

  // VAT from a price that already includes VAT. ratePercent is 20 for 20%.
  function vatFromGross(unitGross, ratePercent, qty) {
    var q = qty == null ? 1 : Number(qty);
    var gross = moneyRound(Number(unitGross) * (isFinite(q) ? q : 1));
    var rate = Number(ratePercent) || 0;
    if (!(rate > 0)) return {net: gross, vat: 0, gross: gross};
    var net = moneyRound(gross / (1 + rate / 100));
    var vat = moneyRound(gross - net);
    return {net: net, vat: vat, gross: gross};
  }

  function formatMoney(amount, currency) {
    var n = Number(amount);
    if (!isFinite(n)) return '';
    var cur = String(currency || '').toUpperCase();
    var sym = {GBP: '£', EUR: '€', USD: '$'}[cur] || (cur ? cur + ' ' : '');
    return sym + n.toFixed(2);
  }

  var AMAZON_MARKET = {
    amazon_uk: 'UK', amazon_us: 'US', amazon_de: 'DE', amazon_fr: 'FR', amazon_it: 'IT',
    amazon_es: 'ES', amazon_nl: 'NL', amazon_se: 'SE', amazon_pl: 'PL', amazon_be: 'BE', amazon_other: 'other'
  };

  function invoicePlatformLabel(origin) {
    var o = String(origin || '');
    if (o.indexOf('amazon_') === 0) return 'Amazon ' + (AMAZON_MARKET[o] || o.slice(7).toUpperCase());
    if (o.indexOf('tiktok') === 0) return 'TikTok';
    if (o === 'walmart') return 'Walmart';
    if (o === 'email_hey' || o === 'shopify_form' || o === 'wix_mmc_form') return 'email';
    return o || 'the platform';
  }

  function invoiceUploadTarget(origin, invoiceNumber) {
    var o = String(origin || '');
    var num = invoiceNumber || '<invoice_number>';
    if (o === 'amazon_us') return 'Attach the PDF to the Buyer-Seller Messages reply in Seller Central (US).';
    if (o.indexOf('amazon_') === 0) {
      var market = AMAZON_MARKET[o] || o.slice(7).toUpperCase();
      return 'Amazon ' + market + ' Seller Central: open the order → Upload invoice (Document type: Invoice, number ' + num + '), then attach the same PDF to the Buyer-Seller Messages reply.';
    }
    if (o.indexOf('tiktok') === 0) return 'TikTok Shop chat: attach as an image (PDF not accepted in chat), or email it if the buyer gave an email address.';
    if (o === 'walmart') return 'Walmart Seller Center: attach to the reply.';
    return '';
  }

  function fillInvoiceNumber(text, invoiceNumber) {
    return String(text || '').replace(/<invoice_number>/g, invoiceNumber || '');
  }

  // Customer asked for an invoice. Not the same as a reply that claims one is attached.
  function isInvoiceRequest(text) {
    return /invoice|facture|Rechnung|factura|fattura|factuur/i.test(String(text || ''));
  }

  function claimNear(text, word, mark) {
    var words = [];
    var marks = [];
    var m;
    var rw = new RegExp(word.source, 'gi');
    var rm = new RegExp(mark.source, 'gi');
    while ((m = rw.exec(text))) words.push(m.index);
    while ((m = rm.exec(text))) marks.push(m.index);
    for (var i = 0; i < words.length; i++) {
      for (var j = 0; j < marks.length; j++) {
        if (Math.abs(words[i] - marks[j]) <= 120) return true;
      }
    }
    return false;
  }

  // Same phrases as public.cx_invoice_claim.
  function invoiceClaim(body) {
    var b = String(body || '').replace(/\s+/g, ' ').trim();
    if (!b) return false;
    return claimNear(b, /\binvoices?\b/gi, /\b(attached|enclosed|attachment)\b/gi)
      || claimNear(b, /\bfactures?\b/gi, /ci-joint|en pièce jointe|en piece jointe|\bjointe\b/gi)
      || claimNear(b, /\brechnung\b/gi, /anbei|im anhang|\bangehängt\b|\bangehangt\b/gi)
      || claimNear(b, /\bfacturas?\b/gi, /\b(adjunta|adjunto)\b/gi)
      || claimNear(b, /\bfatturas?\b/gi, /\ballegata\b|in allegato/gi)
      || claimNear(b, /\bfactuur\b/gi, /\bbijgevoegd\b|in de bijlage/gi);
  }

  function invoiceBanner(opts) {
    opts = opts || {};
    var origin = String(opts.origin || '');
    var email = !!opts.emailChannel;
    var marketplace = /^(amazon|tiktok|walmart)/.test(origin);
    var inv = opts.invoice || null;
    if (inv) {
      var num = inv.invoice_number || '';
      var stored = fillInvoiceNumber(opts.uploadTarget || inv.upload_target || '', num);
      var title = email
        ? 'Invoice ready: it will be attached automatically when you press Send.'
        : 'Invoice ready: attach to your reply in ' + (opts.platformLabel || invoicePlatformLabel(origin));
      return {
        state: email ? 'ready_email' : 'ready_platform',
        title: title,
        uploadTarget: marketplace ? (stored || invoiceUploadTarget(origin, num)) : '',
        showPlatformUpload: marketplace,
        showAttachedButton: !email
      };
    }
    if (opts.requested) {
      return {
        state: 'needed',
        title: 'Invoice requested. Press Invoice to create it. Sending is not held: an action is added for the team.',
        uploadTarget: '',
        showPlatformUpload: false,
        showAttachedButton: false
      };
    }
    return null;
  }

  function trackingWillFollow(lang) {
    var L = langCode(lang);
    var sentences = {
      en: "We'll send the tracking number as soon as it's on its way.",
      de: 'Die Sendungsnummer schicken wir Ihnen, sobald das Paket unterwegs ist.',
      fr: 'Nous vous enverrons le numéro de suivi dès que le colis sera en route.',
      es: 'Le enviaremos el número de seguimiento en cuanto el paquete esté en camino.',
      it: 'Le invieremo il numero di tracciamento non appena il pacco sarà in viaggio.',
      nl: 'We sturen u het trackingnummer zodra het pakket onderweg is.'
    };
    return sentences[L] || sentences.en;
  }

  var TRACK_FOLLOW = /as soon as|sobald|dès que|des que|en cuanto|non appena|zodra|will follow/i;
  var TRACK_BRACKET = /\[[^\]]*(tracking number|sendungsnummer|num[eé]ro de suivi|n[uú]mero de seguimiento|numero di tracciamento|trackingnummer|carrier and tracking)[^\]]*\]/i;
  var TRACK_LABEL = 'tracking number|sendungsnummer|num[eé]ro de suivi|n[uú]mero de seguimiento|numero di tracciamento|trackingnummer';
  var TRACK_FILL = new RegExp(TRACK_LABEL + '|carrier and tracking', 'i');
  var TRACK_KEEP_NOTE = /refund|approve|\bhatty\b|must decide|do not promise|don't promise/i;
  var TRACK_CODE = new RegExp('(' + TRACK_LABEL + ')\\s*(is\\s*|:\\s*)?(NUMBER|TBA|TBC|N/?A|X{4,}|0{4,}|[A-Za-z0-9][A-Za-z0-9-]{7,})?', 'gi');

  function knownTrackingSet(numbers) {
    var set = {};
    (numbers || []).forEach(function (n) {
      var t = String(n || '').replace(/\s+/g, '').toUpperCase();
      if (t) set[t] = true;
    });
    return set;
  }

  function isTrackingFillNote(note) {
    return TRACK_FILL.test(String(note || '')) && !TRACK_KEEP_NOTE.test(String(note || ''));
  }

  function splitLeadingNotes(text) {
    var rest = String(text || '');
    var notes = [];
    var m;
    while ((m = rest.match(/^\s*\[([^\[\]]*)\]\s*/))) {
      notes.push(m[1]);
      rest = rest.slice(m[0].length);
    }
    return {notes: notes, rest: rest.replace(/^\s+/, '')};
  }

  function sentenceClaimsUnknownTracking(sentence, known) {
    if (TRACK_FOLLOW.test(sentence)) return false;
    if (TRACK_BRACKET.test(sentence)) return true;
    TRACK_CODE.lastIndex = 0;
    var m;
    var unknown = false;
    while ((m = TRACK_CODE.exec(sentence))) {
      var token = m[3] || '';
      if (!token) {
        if (m[2]) unknown = true;
        continue;
      }
      if (/^(NUMBER|TBA|TBC|NA|N\/A|X{4,}|0{4,})$/i.test(token)) {
        unknown = true;
        continue;
      }
      // A tracking code has a digit. Ordinary words ("tomorrow") do not.
      if (!/\d/.test(token)) continue;
      if (!known[token.replace(/\s+/g, '').toUpperCase()]) unknown = true;
    }
    return unknown;
  }

  // A replacement with no tracking number must not be described with a blank,
  // placeholder, or made-up number. Real numbers passed in are left as written.
  function scrubReplacementTracking(text, lang, knownNumbers) {
    var known = knownTrackingSet(knownNumbers);
    var follow = trackingWillFollow(lang);
    var parts = splitLeadingNotes(text);
    var kept = parts.notes.filter(function (n) { return !isTrackingFillNote(n); });
    var src = parts.rest;
    var prefix = kept.map(function (n) { return '[' + n + ']'; }).join('\n\n');
    if (!String(src || '').trim()) return prefix ? (prefix + '\n\n' + follow) : follow;
    var lines = src.split(/(\n+)/);
    var out = lines.map(function (part) {
      if (/^\n+$/.test(part)) return part;
      var bits = part.split(/(\.\s+)/);
      return bits.map(function (bit) {
        if (/^\.\s+$/.test(bit)) return bit;
        if (!sentenceClaimsUnknownTracking(bit, known)) return bit;
        return follow;
      }).join('');
    }).join('');
    out = out.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (!out) out = follow;
    return prefix ? (prefix + '\n\n' + out) : out;
  }

  function plainCancelReason(raw) {
    var s = String(raw || '').replace(/\s+/g, ' ').trim();
    s = s.replace(/^eggsy[^:]{0,40}:\s*/i, '');
    // "Cancelled 11 Dec 08:44 UK: …" and "Cancelled 19:45 UK 11 Dec: …" both keep the words after the last colon.
    s = s.replace(/^cancelled\b.*:\s*/i, '');
    s = s.replace(/\s+/g, ' ').trim();
    if (!s) return '';
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function cancelledByIsReason(by) {
    if (!by || /@/.test(by)) return false;
    if (/^(close|eggsy|eggsy-drafts|eggsy-poster|eggsy-post-routine|eggsy-auto|eggsy-stale-redraft)$/i.test(by)) return false;
    return /already|answered|replied|customer|wrote|superseded|closed|native|seller|tiktok|replaced|duplicate|not sent|not posted/i.test(by) || by.length > 24;
  }

  // The poster records why a queued reply was cancelled on send_error, email_note, or cancelled_by.
  function cancelReasonText(q) {
    q = q || {};
    var err = String(q.send_error || '').replace(/\s+/g, ' ').trim();
    var note = String(q.email_note || '').replace(/\s+/g, ' ').trim();
    var by = String(q.cancelled_by || '').replace(/\s+/g, ' ').trim();
    var raw = err || note;
    if (!raw && cancelledByIsReason(by)) raw = by;
    return plainCancelReason(raw);
  }

  /* "See order" links. Works out where an order was placed from the shape of the order number first,
     then from the ticket's channel, so an Amazon order quoted in a website email still opens in Seller Central. */
  var SHOPIFY_STORE = 'lucky-egg-ltd';
  var AMAZON_TLD = {UK:'co.uk',US:'com',CA:'ca',MX:'com.mx',DE:'de',FR:'fr',IT:'it',ES:'es',NL:'nl',SE:'se',PL:'pl',BE:'com.be',IE:'ie'};
  var AMAZON_NA = {US:1,CA:1,MX:1};
  var TIKTOK_HOST = {GB:'seller-uk.tiktok.com',US:'seller.us.tiktok.com',DE:'seller-de.tiktok.com',FR:'seller-fr.tiktok.com',IT:'seller-it.tiktok.com',ES:'seller-es.tiktok.com'};
  function splitOrderNumbers(raw) {
    var out = [];
    String(raw || '').split(/[,;\n]+/).forEach(function (part) {
      var n = part.replace(/^\s*(?:order\s*(?:no\.?|number|id)?\s*[:#]?\s*)/i, '').replace(/^#/, '').trim();
      if (n && out.indexOf(n) < 0) out.push(n);
    });
    return out;
  }
  function amazonCountryFromLabel(ctx) {
    var o = String(ctx.origin || '');
    var m = /^amazon_([a-z]{2})$/.exec(o);
    if (m && AMAZON_TLD[m[1].toUpperCase()]) return m[1].toUpperCase();
    var lab = /Amazon\s+([A-Z]{2})\b/.exec(String(ctx.marketplace || '') + ' ' + String(ctx.shop || ''));
    if (lab && AMAZON_TLD[lab[1]]) return lab[1];
    return '';
  }
  function amazonCountryFromNumber(n) {
    var p = n.slice(0, 3);
    if (/^11\d$/.test(p)) return 'US';
    if (/^70\d$/.test(p)) return 'CA';
    if (/^20\d$/.test(p) || p === '026') return 'UK';
    if (/^30\d$/.test(p) || p === '028') return 'DE';
    return '';
  }
  function tiktokRegion(ctx) {
    var o = String(ctx.origin || ''), lab = String(ctx.marketplace || '') + ' ' + String(ctx.shop || '');
    if (o === 'tiktok_us') return 'US';
    if (o === 'tiktok_uk') return 'GB';
    var m = /\((DE|FR|IT|ES)\)/.exec(lab);
    if (m) return m[1];
    if (o === 'tiktok_eu') return 'DE';
    return /\bUS\b/.test(lab) ? 'US' : 'GB';
  }
  function orderLink(orderNumber, ctx) {
    ctx = ctx || {};
    var n = splitOrderNumbers(orderNumber)[0] || '';
    if (!n) return null;
    var origin = String(ctx.origin || '');
    if (/^\d{3}-\d{7}-\d{7}$/.test(n)) {
      var fromLabel = amazonCountryFromLabel(ctx), fromNumber = amazonCountryFromNumber(n);
      var cc = fromLabel || fromNumber || 'UK';
      // North America and Europe are separate Seller Central accounts: the number wins if the ticket's label is on the wrong side.
      if (fromLabel && fromNumber && !!AMAZON_NA[fromLabel] !== !!AMAZON_NA[fromNumber]) cc = fromNumber;
      return {platform: 'amazon', order: n, where: 'Amazon ' + cc, site: 'Amazon Seller Central', exact: true,
        url: 'https://sellercentral.amazon.' + AMAZON_TLD[cc] + '/orders-v3/order/' + encodeURIComponent(n)};
    }
    if (/^5[67]\d{15,17}$/.test(n)) {
      var r = tiktokRegion(ctx);
      var guessed = origin === 'tiktok_eu' ? !/\((DE|FR|IT|ES)\)/.test(String(ctx.marketplace || '') + ' ' + String(ctx.shop || '')) : origin.indexOf('tiktok') !== 0;
      return {platform: 'tiktok', order: n, where: 'TikTok Shop ' + (r === 'GB' ? 'UK' : r), site: 'TikTok Seller Center', exact: true, regionGuessed: guessed,
        url: 'https://' + TIKTOK_HOST[r] + '/order/detail?order_no=' + encodeURIComponent(n) + '&shop_region=' + r};
    }
    if (origin === 'walmart' && /^\d{13,15}$/.test(n) || /^2000\d{11}$/.test(n)) {
      return {platform: 'walmart', order: n, where: 'Walmart US', site: 'Walmart Seller Center', exact: true,
        url: 'https://seller.walmart.com/orders/' + encodeURIComponent(n)};
    }
    if (/^\d{4,6}$/.test(n)) {
      // Murder Mystery Cases sells through Wix, not the Lucky Egg Shopify store.
      if (/murder mystery|\bMMC\b/i.test(String(ctx.shop || '') + ' ' + String(ctx.marketplace || ''))) return null;
      return {platform: 'shopify', order: n, where: 'Shopify', site: 'Shopify', exact: false,
        url: 'https://admin.shopify.com/store/' + SHOPIFY_STORE + '/orders?query=' + encodeURIComponent(n)};
    }
    return null;
  }
  // Every order number on the ticket, each with its link (or link: null when Eggsy can't tell where it was placed).
  function orderLinks(orderNumber, ctx) {
    return splitOrderNumbers(orderNumber).map(function (n) { return {order: n, link: orderLink(n, ctx)}; });
  }
  function shopifyOrderUrl(id) {
    var m = /(\d{6,})\s*$/.exec(String(id || ''));
    return m ? 'https://admin.shopify.com/store/' + SHOPIFY_STORE + '/orders/' + m[1] : '';
  }

  root.EggsyDisplay = {
    splitDraft: splitDraft,
    tiktokCustomerAt: tiktokCustomerAt,
    previewLine: previewLine,
    tiktokOrder: tiktokOrder,
    amazonOrder: amazonOrder,
    looksNonEnglish: looksNonEnglish,
    deadlineLeft: deadlineLeft,
    replyWindow: replyWindow,
    amazonTemplates: amazonTemplates,
    replyLang: replyLang,
    discountSentence: discountSentence,
    discountNote: discountNote,
    discountErrorMessage: discountErrorMessage,
    voucherSentence: voucherSentence,
    voucherNote: voucherNote,
    voucherErrorMessage: voucherErrorMessage,
    tiktokShopOrigin: tiktokShopOrigin,
    tiktokPartialAmount: tiktokPartialAmount,
    tiktokFulfilmentOptions: tiktokFulfilmentOptions,
    tiktokReturnSteps: tiktokReturnSteps,
    insertAtCursor: insertAtCursor,
    appendReply: appendReply,
    replySignoffs: replySignoffs,
    normalizeDraft: normalizeDraft,
    stripKnownSignoff: stripKnownSignoff,
    finishTranslation: finishTranslation,
    translationRequestText: translationRequestText,
    draftStatus: draftStatus,
    cannedForeignReply: cannedForeignReply,
    holdingForeign: holdingForeign,
    bootForeignDraft: bootForeignDraft,
    createReplyTranslation: createReplyTranslation,
    trackingWillFollow: trackingWillFollow,
    scrubReplacementTracking: scrubReplacementTracking,
    cancelReasonText: cancelReasonText,
    vatFromGross: vatFromGross,
    formatMoney: formatMoney,
    invoicePlatformLabel: invoicePlatformLabel,
    invoiceUploadTarget: invoiceUploadTarget,
    fillInvoiceNumber: fillInvoiceNumber,
    isInvoiceRequest: isInvoiceRequest,
    invoiceClaim: invoiceClaim,
    invoiceBanner: invoiceBanner,
    orderLink: orderLink,
    orderLinks: orderLinks,
    shopifyOrderUrl: shopifyOrderUrl
  };
})(typeof window !== 'undefined' ? window : globalThis);
if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.EggsyDisplay;
