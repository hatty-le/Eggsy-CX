-- Thin draft flag (1 Dec 2026).
-- A draft that is only a greeting, an apology and a [placeholder], or a short reply on an
-- order ticket with no order facts in it, is not a draft. Flag it so the UI shows
-- "Thin draft" and the ready-drafts cron never queues one.
-- NOT APPLIED. Review, then apply with the Supabase migration flow.
--
-- cx_draft_readiness() below matches 20261116182222_cx_draft_note_split.sql, plus thin_draft.
-- That migration's comment and its grant to service_role are kept.
-- cx_queue_ready_drafts() is not created by any earlier migration in this repo (it lives in
-- the database). The body below is the live copy, with `and not x.thin_draft` added.

-- Cursor for the gmail-push Amazon label poll (see gmail-push/amazon-copies.ts).
alter table public.gmail_sync_state add column if not exists amazon_copies_after timestamptz;

-- Customer-facing text with bracket notes, the greeting line and the sign-off removed.
-- Postgres has no \b word boundary (\b is a backspace). \y is the boundary, so a greeting
-- such as "Hi Fiene," is stripped:
--   select public.cx_draft_core_text(E'Hi Fiene,\nThanks for your order.');
--   -- Thanks for your order.
create or replace function public.cx_draft_core_text(p_body text)
returns text language sql immutable set search_path to '' as $$
  select btrim(regexp_replace(regexp_replace(regexp_replace(
           coalesce(p_body, ''),
           '\[[^\]]*\]', ' ', 'g'),                                         -- notes and placeholders
           '^\s*(hi|hello|hey|dear|beste|hallo|bonjour|hola|ciao|hej|cze[sś][cć]|добр\S*|здравствуйте)\y[^\n]*\n', '', 'i'),  -- greeting
           '\n\s*(best regards|kind regards|met vriendelijke groet|mit freundlichen gr|viele gr|cordialement|bien à vous|saludos|un saluto|cordiali saluti|med vänliga hälsningar|pozdrawiam|с наилучшими пожеланиями)[\s\S]*$', '', 'i'))  -- sign-off
$$;

create or replace function public.cx_draft_is_thin(p_conversation_id uuid, p_body text)
returns boolean language sql stable set search_path to '' as $$
  with t as (
    select public.cx_draft_core_text(p_body) as core,
           -- a placeholder inside the customer text, not just a note block at the top
           (regexp_replace(coalesce(p_body, ''), '^\s*(\[[^\]]*\]\s*)+', '') ~ '\[[^\]]*\]') as inline_placeholder
  ), w as (
    select core, inline_placeholder,
           coalesce(array_length(regexp_split_to_array(btrim(core), '\s+'), 1), 0) as words,
           -- order facts: an order number, a date, a tracking or money figure
           core ~ '(\d{3}-\d{7}-\d{7}|#\d{4,}|\d{1,2}(st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|januari|februari|maart|mei|juni|juli|augustus|okt|november|december|janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre|märz|dezember)|[£€$]\s?\d|\d+[.,]\d{2}|[A-Z0-9]{10,})' as has_facts
    from t
  )
  select case
    when btrim(coalesce(p_body, '')) = '' then false
    -- greeting + thanks/apology + [status] shell
    when inline_placeholder and words < 60 then true
    -- order ticket, short reply, nothing specific about the order
    when exists (select 1 from public.conversations c
                  where c.id = p_conversation_id
                    and (coalesce(c.order_number, '') <> '' or c.external_id like 'amazon:%'))
         and words < 45 and not has_facts then true
    else false
  end
  from w
$$;

comment on function public.cx_draft_is_thin(uuid, text) is
  'True for a thank-you + apology + [placeholder] shell, or a short order-ticket reply with no order facts. See the "Give the full account" section of the How we write replies article.';

-- Return type changes, so drop and recreate. Existing callers select columns by name.
drop function if exists public.cx_draft_readiness();
create function public.cx_draft_readiness()
 returns table(conversation_id uuid, notes integer, missing_actions text[], partial_history boolean, attachment_missing boolean, drafted_at timestamptz, thin_draft boolean)
 language sql stable set search_path to ''
as $function$
  SELECT d.conversation_id,
         coalesce((SELECT count(*)::int FROM regexp_matches(d.body, '\[[^\]]*\]', 'g')), 0),
         public.cx_draft_missing_actions(d.conversation_id, d.body),
         EXISTS (
           SELECT 1 FROM public.messages s
           WHERE s.conversation_id = d.conversation_id
             AND s.direction::text IN ('inbound', 'outbound')
             AND s.body LIKE '[Summary by Eggsy%'
             AND NOT EXISTS (
               SELECT 1 FROM public.messages v
               WHERE v.conversation_id = s.conversation_id
                 AND v.direction = s.direction
                 AND v.body NOT LIKE '[Summary by Eggsy%'
                 AND abs(extract(epoch FROM v.sent_at - s.sent_at)) < 7200
             )
         ),
         EXISTS (
           SELECT 1 FROM public.messages x
           WHERE x.conversation_id = d.conversation_id
             AND x.attachment_missing
         ),
         d.drafted_at,
         public.cx_draft_is_thin(d.conversation_id, d.body)
  FROM public.suggested_drafts d
  WHERE NOT d.superseded
$function$;
grant execute on function public.cx_draft_readiness() to authenticated, service_role;

comment on function public.cx_draft_readiness() is
  'notes counts [brackets] in the customer draft only. suggested_drafts.context is not counted. missing_actions is an open Marty advice follow-up, or a remedy the reply says is already done. Pending follow_up actions do not appear here. thin_draft is a thank-you plus apology plus placeholder shell, or a short order-ticket reply with no order facts.';

-- The ready-drafts cron must never queue a thin draft (only change: "and not x.thin_draft").
CREATE OR REPLACE FUNCTION public.cx_queue_ready_drafts()
 RETURNS TABLE(conversation_id uuid, origin text, customer_handle text, action text, reason text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare rec record;
declare result text;
begin
  for rec in
    select c.id, c.origin::text as origin, c.customer_handle
      from public.cx_draft_readiness() x
      join public.suggested_drafts d on d.conversation_id = x.conversation_id and not d.superseded
      join public.conversations c on c.id = x.conversation_id
      join public.cx_conversation_state s on s.conversation_id = c.id
     where s.bucket = 'inbox'
       and x.notes = 0
       and cardinality(x.missing_actions) = 0
       and not x.partial_history
       and not x.attachment_missing
       and not x.thin_draft
       and coalesce(btrim(d.body), '') <> ''
       and not exists (
         select 1 from public.reply_queue q
          where q.conversation_id = c.id and q.status in ('queued', 'sending')
       )
  loop
    result := public.cx_queue_ready_draft(rec.id);
    conversation_id := rec.id;
    origin := rec.origin;
    customer_handle := rec.customer_handle;
    if result = 'queued' then
      action := 'queued';
      reason := null;
    else
      action := 'held';
      reason := result;
    end if;
    return next;
  end loop;
end
$function$;
