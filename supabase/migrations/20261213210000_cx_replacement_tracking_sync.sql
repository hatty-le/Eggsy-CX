-- Index for the replacement tracking sync.
-- refresh_tracking reads replacements that have a Shopify order id and no
-- tracking number, whatever the status, except cancelled and failed.
-- The alert itself is details.unfulfilled_alerted_at on the action row, so
-- this index is not required for the sync to be correct.
--
-- NOT APPLIED to production. Apply this file (supabase db push or the SQL editor)
-- when convenient. The cx-actions deploy does not wait on it. This change does
-- not send anything and does not write to Shopify.

create index if not exists cx_actions_shopify_replacement_idx
  on public.cx_actions (created_at desc)
  where type = 'replacement'
    and shopify_order_id is not null
    and status = any (array['pending'::text, 'created'::text, 'done'::text, 'expected'::text, 'received'::text]);

comment on index public.cx_actions_shopify_replacement_idx is
  'Newest-first lookup for replacements Eggsy can ask Shopify about. Cancelled and failed rows are left out. Tracking is filled by the cx-actions refresh_tracking action.';
