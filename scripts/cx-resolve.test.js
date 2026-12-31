/* Resolve-with-reason helpers. No network and no live tickets. */
const assert = require('assert');
const R = require('../site/cx-resolve.js');

assert.strictEqual(R.remedyPhrase(1), 'an open refund, replacement or return');
assert.strictEqual(R.remedyPhrase(2), '2 open refunds, replacements or returns');
assert.ok(R.blockedCloseMessage(1).includes('was not closed'));
assert.ok(R.reasonPrompt(1).includes('short reason'));
assert.ok(R.statusStuckMessage('resolved', 'open', 1).includes('was not closed'));
assert.ok(R.statusStuckMessage('resolved', 'open', 1).includes('still Open'));
assert.ok(R.statusStuckMessage('ignored', 'awaiting_customer', 2).includes('was not moved to Junk'));
assert.ok(R.statusStuckMessage('open', 'awaiting_customer', 0).includes('did not change'));

function mockSb(state) {
  return {
    rpc: async (name, args) => {
      state.calls.push({ rpc: name, args });
      if (name === 'cx_open_remedy_count') {
        assert.strictEqual(args.p_conversation, state.id);
        return { data: state.remedies, error: null };
      }
      if (name === 'cx_resolve_with_open_actions') {
        assert.strictEqual(args.p_conversation, state.id);
        assert.ok(args.p_reason);
        if (state.rpcError) return { data: null, error: { message: state.rpcError } };
        state.status = 'resolved';
        return { data: true, error: null };
      }
      throw new Error('unexpected rpc ' + name);
    },
    from: (table) => {
      assert.strictEqual(table, 'conversations');
      return {
        update: (patch) => ({
          eq: async (_col, id) => {
            assert.strictEqual(id, state.id);
            state.calls.push({ update: patch });
            if (state.updateError) return { error: { message: state.updateError } };
            if ((patch.status === 'resolved' || patch.status === 'ignored') && state.remedies) {
              return { error: null };
            }
            state.status = patch.status;
            return { error: null };
          }
        }),
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { status: state.status }, error: null })
          })
        })
      };
    }
  };
}

async function run() {
  const alerts = [];
  const prompts = [];
  global.alert = (m) => alerts.push(m);
  global.prompt = (m) => { prompts.push(m); return global.__reason; };
  global.STATUS = { open: 'Open', resolved: 'Resolved', ignored: 'Junk', awaiting_customer: 'Awaiting customer' };

  // Open ticket, no remedy: Done writes resolved and reads it back.
  let state = { id: 'c1', status: 'open', remedies: 0, calls: [] };
  global.sb = mockSb(state);
  let out = await R.closeConversation({ id: 'c1', status: 'open' });
  assert.deepStrictEqual(out, { ok: true, status: 'resolved' });
  assert.strictEqual(state.status, 'resolved');
  assert.ok(state.calls.some((c) => c.update && c.update.status === 'resolved'));
  assert.ok(!state.calls.some((c) => c.rpc === 'cx_resolve_with_open_actions'));

  // Pending remedy: ask for a reason, then call the override RPC.
  state = { id: 'c2', status: 'open', remedies: 1, calls: [] };
  global.sb = mockSb(state);
  global.__reason = 'Refund already issued in Shopify';
  out = await R.closeConversation({ id: 'c2', status: 'open' });
  assert.deepStrictEqual(out, { ok: true, status: 'resolved' });
  assert.ok(prompts[prompts.length - 1].includes('open refund, replacement or return'));
  assert.ok(state.calls.some((c) => c.rpc === 'cx_resolve_with_open_actions' && c.args.p_reason === 'Refund already issued in Shopify'));
  assert.ok(!state.calls.some((c) => c.update));

  // Blank reason keeps the chat open and does not call the override.
  state = { id: 'c3', status: 'open', remedies: 2, calls: [] };
  global.sb = mockSb(state);
  global.__reason = '   ';
  out = await R.closeConversation({ id: 'c3', status: 'open' });
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.cancelled, true);
  assert.ok(!state.calls.some((c) => c.rpc === 'cx_resolve_with_open_actions'));
  assert.strictEqual(state.status, 'open');

  // Guard snap-back after a normal write: read-back notices and asks for a reason.
  state = { id: 'c4', status: 'open', remedies: 0, calls: [] };
  global.sb = mockSb(state);
  // First count says 0 so the UI tries a normal close; the mock then snaps back.
  const inner = mockSb(state);
  global.sb = {
    rpc: inner.rpc,
    from: (table) => {
      const api = inner.from(table);
      return {
        update: (patch) => ({
          eq: async (col, id) => {
            const res = await api.update(patch).eq(col, id);
            state.remedies = 1;
            state.status = 'open';
            return res;
          }
        }),
        select: api.select
      };
    }
  };
  global.__reason = 'Already replaced';
  out = await R.closeConversation({ id: 'c4', status: 'open' });
  assert.deepStrictEqual(out, { ok: true, status: 'resolved' });
  assert.ok(state.calls.some((c) => c.rpc === 'cx_resolve_with_open_actions'));

  // Junk with an open remedy: explain, do not offer the resolve override.
  state = { id: 'c5', status: 'open', remedies: 1, calls: [] };
  global.sb = mockSb(state);
  out = await R.changeConversationStatus({ id: 'c5', status: 'open' }, 'ignored');
  assert.strictEqual(out.ok, false);
  assert.ok(out.message.includes('was not moved to Junk'));
  assert.ok(!state.calls.some((c) => c.rpc === 'cx_resolve_with_open_actions'));
  assert.strictEqual(state.status, 'open');

  // Status dropdown to resolved uses the same reason flow.
  state = { id: 'c6', status: 'awaiting_customer', remedies: 1, calls: [] };
  global.sb = mockSb(state);
  global.__reason = 'Customer confirmed they no longer need it';
  out = await R.changeConversationStatus({ id: 'c6', status: 'awaiting_customer' }, 'resolved');
  assert.deepStrictEqual(out, { ok: true, status: 'resolved' });

  console.log('cx-resolve tests passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
