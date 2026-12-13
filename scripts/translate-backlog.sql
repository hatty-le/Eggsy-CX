-- Translate one batch of stored messages that still have no English translation
-- and are not already marked English. Idempotent: a row drops out once language
-- is 'en' or body_en is filled, so running this again picks the next batch.
-- It only calls public.cx_translate_call, which posts to the translate-message
-- edge function. It does not send customer mail and does not touch reply_queue.
--
-- Run one batch at a time in the Supabase SQL editor (role postgres).
-- Change the limit to translate more or fewer. Do not remove the limit.
-- Newest messages go first.
--
-- If a response comes back deepl_quota_exceeded or deepl_forbidden, stop.
-- Those rows stay in this set until a later successful run. After
-- supabase/migrations/20261207164500_messages_translate_error.sql is applied,
-- use the second statement instead so rows that already recorded an error are skipped.
--
-- See how a batch finished (no message bodies):
--   select id, status_code, content::text
--   from net._http_response
--   where created > now() - interval '10 minutes'
--   order by created desc
--   limit 30;

-- Batch of 25. Safe to re-run.
with batch as (
  select id
  from public.messages
  where direction in ('inbound', 'outbound')
    and body_en is null
    and coalesce(language, '') <> 'en'
    and length(trim(coalesce(body, ''))) > 0
  order by sent_at desc
  limit 25
)
select id, public.cx_translate_call(id) as request_id
from batch;

-- After the translate_error migration is applied, run this instead of the statement above.
-- with batch as (
--   select id
--   from public.messages
--   where direction in ('inbound', 'outbound')
--     and body_en is null
--     and coalesce(language, '') <> 'en'
--     and translate_error is null
--     and length(trim(coalesce(body, ''))) > 0
--   order by sent_at desc
--   limit 25
-- )
-- select id, public.cx_translate_call(id) as request_id
-- from batch;
