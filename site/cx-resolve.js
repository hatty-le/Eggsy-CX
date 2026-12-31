/* Close / resolve helpers for Eggsy CX tickets.
   The database trigger cx_resolve_guard still blocks a silent close while a
   refund, replacement or return is pending. These helpers explain that, ask
   for a short reason, and call cx_resolve_with_open_actions. After every
   status write they read the status back so a snap-back cannot go unnoticed. */
(function (root) {
  function statusLabel(status) {
    var labels = (typeof STATUS === 'object' && STATUS) || {
      open: 'Open',
      awaiting_approval: 'Awaiting approval',
      awaiting_customer: 'Awaiting customer',
      resolved: 'Resolved',
      ignored: 'Junk'
    };
    return labels[status] || status || 'unchanged';
  }

  function remedyPhrase(n) {
    n = Number(n) || 0;
    if (n === 1) return 'an open refund, replacement or return';
    return n + ' open refunds, replacements or returns';
  }

  function blockedCloseMessage(n) {
    return 'This chat still has ' + remedyPhrase(n) + ' on its Actions list, so it was not closed.';
  }

  function statusStuckMessage(want, actual, n) {
    var now = statusLabel(actual);
    if ((want === 'resolved' || want === 'ignored') && n) {
      var action = want === 'resolved' ? 'closed' : 'moved to Junk';
      return 'This chat still has ' + remedyPhrase(n) + ' on its Actions list, so it was not ' + action + '. It is still ' + now + '.';
    }
    return 'The status did not change. It is still ' + now + '. Please refresh and try again.';
  }

  function reasonPrompt(n) {
    return blockedCloseMessage(n) + '\n\nIf that is already sorted or no longer owed, type a short reason to close it anyway. Leave it blank to keep the chat open.';
  }

  async function openRemedyCount(c) {
    var res = await sb.rpc('cx_open_remedy_count', { p_conversation: c.id });
    if (res.error) {
      console.warn('open remedies', res.error.message);
      return null;
    }
    return Number(res.data) || 0;
  }

  async function readConvStatus(id) {
    var res = await sb.from('conversations').select('status').eq('id', id).maybeSingle();
    if (res.error) {
      console.warn('status read-back', res.error.message);
      return null;
    }
    return res.data ? res.data.status : null;
  }

  async function resolveAskingReason(c, n) {
    var reason = prompt(reasonPrompt(n));
    if (reason === null || !String(reason).trim()) return false;
    var rpc = await sb.rpc('cx_resolve_with_open_actions', {
      p_conversation: c.id,
      p_reason: String(reason).trim()
    });
    if (rpc.error) {
      alert('Could not close: ' + rpc.error.message);
      return false;
    }
    var after = await readConvStatus(c.id);
    if (after !== 'resolved') {
      alert('The chat did not close. It is still ' + statusLabel(after) + '. Please try again.');
      return false;
    }
    return true;
  }

  async function closeConversation(c) {
    var n = await openRemedyCount(c);
    if (n) {
      if (!await resolveAskingReason(c, n)) return { ok: false, status: c.status, cancelled: true };
      return { ok: true, status: 'resolved' };
    }
    var upd = await sb.from('conversations').update({
      status: 'resolved',
      status_changed_at: new Date().toISOString()
    }).eq('id', c.id);
    if (upd.error) return { ok: false, status: c.status, error: upd.error.message };
    var after = await readConvStatus(c.id);
    if (after === 'resolved') return { ok: true, status: 'resolved' };
    var n2 = await openRemedyCount(c);
    if (n2) {
      if (!await resolveAskingReason(c, n2)) {
        return { ok: false, status: after || c.status, cancelled: true, message: statusStuckMessage('resolved', after, n2) };
      }
      return { ok: true, status: 'resolved' };
    }
    return { ok: false, status: after || c.status, message: statusStuckMessage('resolved', after, n2) };
  }

  async function changeConversationStatus(c, want, opts) {
    opts = opts || {};
    if (want === c.status) return { ok: true, status: c.status };
    if (want === 'resolved') return closeConversation(c);
    var patch = { status: want };
    if (opts.stamp !== false) patch.status_changed_at = new Date().toISOString();
    var upd = await sb.from('conversations').update(patch).eq('id', c.id);
    if (upd.error) return { ok: false, status: c.status, error: upd.error.message };
    var after = await readConvStatus(c.id);
    if (after === want) return { ok: true, status: after };
    var n = await openRemedyCount(c);
    return { ok: false, status: after || c.status, message: statusStuckMessage(want, after, n) };
  }

  async function confirmResolved(c) {
    var after = await readConvStatus(c.id);
    if (after === 'resolved') return { ok: true, status: 'resolved' };
    var n = await openRemedyCount(c);
    if (n) {
      if (await resolveAskingReason(c, n)) return { ok: true, status: 'resolved' };
      return { ok: false, status: after || c.status, cancelled: true, message: statusStuckMessage('resolved', after, n) };
    }
    return { ok: false, status: after || c.status, message: statusStuckMessage('resolved', after, n) };
  }

  var api = {
    statusLabel: statusLabel,
    remedyPhrase: remedyPhrase,
    blockedCloseMessage: blockedCloseMessage,
    statusStuckMessage: statusStuckMessage,
    reasonPrompt: reasonPrompt,
    openRemedyCount: openRemedyCount,
    readConvStatus: readConvStatus,
    resolveAskingReason: resolveAskingReason,
    closeConversation: closeConversation,
    changeConversationStatus: changeConversationStatus,
    confirmResolved: confirmResolved
  };

  root.EggsyResolve = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
