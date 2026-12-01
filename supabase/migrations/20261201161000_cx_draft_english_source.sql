-- English is the editable reply. For a foreign-language draft, body is the customer-language
-- translation of body_en, and translated_from is the English that body was translated from.
-- Auto-queue and a person queue both refuse a translation that belongs to an older English text.
-- NOT APPLIED. Hatty reviews this before it is run. Do not deploy cx-actions with it.
--
-- cx_queue_ready_draft and cx_auto_send_preview below are the bodies from
-- 20261201120000_cx_ticket_attachments.sql, plus the translation_pending check.
-- They do not include the thin-draft change in the open amazon-reply-copies pull request.

alter table public.suggested_drafts
  add column if not exists translated_from text;

-- The app already stores these on a queued reply. Add them if a database was built from the
-- repo migrations, which grant the columns without creating them.
alter table public.reply_queue add column if not exists body_en text;
alter table public.reply_queue add column if not exists language text;

comment on column public.suggested_drafts.translated_from is
  'The English text (body_en) that body was translated from. Null when the draft is English, or when body_en has changed and the customer-language text is not ready yet.';

comment on column public.suggested_drafts.body_en is
  'English source of a foreign-language reply. body is the customer-language translation of this text. Null when body is already English.';

-- Existing pairs were written together. A later edit of body_en alone does not get this backfill.
update public.suggested_drafts
   set translated_from = btrim(body_en)
 where language is not null
   and language <> 'en'
   and nullif(btrim(coalesce(body_en, '')), '') is not null
   and translated_from is null;

create or replace function public.cx_draft_translation_lag(p_language text, p_body_en text, p_translated_from text)
returns boolean
language sql
immutable
set search_path to ''
as $$
  select coalesce(p_language, '') ~ '^[a-z]{2}$'
     and p_language <> 'en'
     and (
          (nullif(btrim(coalesce(p_body_en, '')), '') is null
           and nullif(btrim(coalesce(p_translated_from, '')), '') is not null)
       or (nullif(btrim(coalesce(p_body_en, '')), '') is not null
           and btrim(p_body_en) is distinct from btrim(coalesce(p_translated_from, '')))
     );
$$;

comment on function public.cx_draft_translation_lag(text, text, text) is
  'True when a foreign draft''s English is not the English its customer-language body was translated from. A draft with no English yet is not lagging.';

create or replace function public.cx_draft_customer_text(p_body text)
returns text
language sql
immutable
set search_path to ''
as $$
  select btrim(regexp_replace(coalesce(p_body, ''), '^\s*(?:\[[^\]]*\][[:space:]]*)+', ''));
$$;

comment on function public.cx_draft_customer_text(text) is
  'Draft body with the leading bracket notes removed. Those notes are not part of the reply that is sent.';

-- A new draft that arrives with both texts is one pair. The first time English is filled in
-- on an existing row, that English is the pair for the body already stored. A later change
-- to the English leaves translated_from alone, so the draft lags until the translation is stored.
create or replace function public.cx_suggested_drafts_translation_pair()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if coalesce(current_setting('eggsy.draft_translation', true), '') = 'manual' then
    return new;
  end if;
  if new.language is null or new.language = 'en' then
    return new;
  end if;
  if nullif(btrim(coalesce(new.body_en, '')), '') is null then
    return new;
  end if;
  if tg_op = 'INSERT' and new.translated_from is null then
    new.translated_from := btrim(new.body_en);
  elsif tg_op = 'UPDATE'
    and old.body_en is null
    and old.translated_from is null
    and new.translated_from is null then
    new.translated_from := btrim(new.body_en);
  end if;
  return new;
end;
$$;

drop trigger if exists suggested_drafts_translation_pair on public.suggested_drafts;
create trigger suggested_drafts_translation_pair
  before insert or update of body, body_en, language, translated_from
  on public.suggested_drafts
  for each row
  execute function public.cx_suggested_drafts_translation_pair();

create or replace function public.cx_mark_draft_english(p_conversation uuid, p_english text, p_language text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  rec record;
  en text := nullif(btrim(coalesce(p_english, '')), '');
  lang text := nullif(lower(btrim(coalesce(p_language, ''))), '');
  kept text;
begin
  if jwt_role = 'anon' or (jwt_role = 'authenticated' and not public.is_lucky_egg_staff()) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  if lang is not null and lang !~ '^[a-z]{2}$' then
    raise exception 'language must be an ISO 639-1 code';
  end if;
  select d.id, d.body_en, d.translated_from
    into rec
    from public.suggested_drafts d
   where d.conversation_id = p_conversation
     and not d.superseded
   order by d.drafted_at desc
   limit 1
   for update;
  if not found then
    return jsonb_build_object('ok', true, 'stored', false);
  end if;
  if en is not null and btrim(coalesce(rec.translated_from, '')) = en then
    kept := rec.translated_from;
  elsif en is null then
    kept := coalesce(rec.translated_from, nullif(btrim(coalesce(rec.body_en, '')), ''));
  else
    kept := null;
  end if;
  perform set_config('eggsy.suppress_auto_send', 'on', true);
  perform set_config('eggsy.draft_translation', 'manual', true);
  update public.suggested_drafts
     set body_en = en,
         language = case when lang is not null and lang <> 'en' then lang else language end,
         translated_from = kept
   where id = rec.id;
  return jsonb_build_object('ok', true, 'stored', true);
end;
$$;

create or replace function public.cx_store_draft_translation(
  p_conversation uuid,
  p_english text,
  p_body text,
  p_language text
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  rec record;
  en text := nullif(btrim(coalesce(p_english, '')), '');
  customer text := btrim(coalesce(p_body, ''));
  lang text := nullif(lower(btrim(coalesce(p_language, ''))), '');
  prefix text;
  new_body text;
begin
  if jwt_role = 'anon' or (jwt_role = 'authenticated' and not public.is_lucky_egg_staff()) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  if en is null or customer = '' then
    raise exception 'english and translation are required';
  end if;
  if lang is null or lang !~ '^[a-z]{2}$' or lang = 'en' then
    raise exception 'language must be a foreign ISO 639-1 code';
  end if;
  select d.id, d.body, d.body_en
    into rec
    from public.suggested_drafts d
   where d.conversation_id = p_conversation
     and not d.superseded
   order by d.drafted_at desc
   limit 1
   for update;
  if not found then
    return jsonb_build_object('ok', true, 'stored', false);
  end if;
  if nullif(btrim(coalesce(rec.body_en, '')), '') is not null
     and btrim(rec.body_en) is distinct from en then
    return jsonb_build_object('ok', false, 'reason', 'english_moved');
  end if;
  prefix := (regexp_match(coalesce(rec.body, ''), '^\s*(?:\[[^\]]*\][[:space:]]*)+'))[1];
  if prefix is not null then
    new_body := regexp_replace(prefix, '[[:space:]]+$', '') || E'\n\n' || customer;
  else
    new_body := customer;
  end if;
  perform set_config('eggsy.suppress_auto_send', 'on', true);
  perform set_config('eggsy.draft_translation', 'manual', true);
  update public.suggested_drafts
     set body = new_body,
         body_en = en,
         language = lang,
         translated_from = en
   where id = rec.id;
  return jsonb_build_object('ok', true, 'stored', true);
end;
$$;

revoke all on function public.cx_mark_draft_english(uuid, text, text) from public, anon;
revoke all on function public.cx_store_draft_translation(uuid, text, text, text) from public, anon;
grant execute on function public.cx_mark_draft_english(uuid, text, text) to authenticated, service_role;
grant execute on function public.cx_store_draft_translation(uuid, text, text, text) to authenticated, service_role;

revoke all on function public.cx_suggested_drafts_translation_pair() from public, anon, authenticated;
revoke all on function public.cx_draft_translation_lag(text, text, text) from public, anon;
grant execute on function public.cx_draft_translation_lag(text, text, text) to authenticated, service_role;
revoke all on function public.cx_draft_customer_text(text) from public, anon;
grant execute on function public.cx_draft_customer_text(text) to authenticated, service_role;

-- A queued foreign reply must be the translation of the English named on that row.
-- Auto-queue inserts the stored draft, so a lagging draft cannot be inserted.
-- A person queue names the English (body_en) and is accepted only when the stored draft
-- was just translated from that same English. The posted text is still reply_queue.body.
create or replace function public.cx_reply_queue_translation_guard()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  draft_body text;
  draft_en text;
  draft_from text;
  draft_lang text;
begin
  if coalesce(new.language, '') in ('', 'en') then
    return new;
  end if;
  select d.body, d.body_en, d.translated_from, d.language
    into draft_body, draft_en, draft_from, draft_lang
    from public.suggested_drafts d
   where d.conversation_id = new.conversation_id
     and not d.superseded
   order by d.drafted_at desc
   limit 1;
  if coalesce(new.auto_sent, false) then
    if found and public.cx_draft_translation_lag(draft_lang, draft_en, draft_from)
       and btrim(new.body) is not distinct from btrim(draft_body) then
      raise exception 'translation_pending' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if not found then
    return new;
  end if;
  if nullif(btrim(coalesce(new.body_en, '')), '') is null
     or public.cx_draft_translation_lag(draft_lang, draft_en, draft_from)
     or btrim(new.body_en) is distinct from btrim(coalesce(draft_en, ''))
     or (
       btrim(new.body) is distinct from btrim(draft_body)
       and btrim(new.body) is distinct from public.cx_draft_customer_text(draft_body)
     ) then
    raise exception 'translation_pending' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke all on function public.cx_reply_queue_translation_guard() from public, anon, authenticated;

drop trigger if exists reply_queue_translation_guard on public.reply_queue;
create trigger reply_queue_translation_guard
  before insert on public.reply_queue
  for each row
  execute function public.cx_reply_queue_translation_guard();

do $$
begin
  if public.cx_draft_translation_lag('de', 'Hello', 'Hello') then
    raise exception 'matching english is not a lag';
  end if;
  if not public.cx_draft_translation_lag('de', 'Hello edited', 'Hello') then
    raise exception 'edited english must lag';
  end if;
  if public.cx_draft_translation_lag('en', 'Hello', null) then
    raise exception 'english drafts do not lag';
  end if;
  if public.cx_draft_translation_lag('de', null, null) then
    raise exception 'a foreign draft with no english yet does not lag';
  end if;
  if not public.cx_draft_translation_lag('de', null, 'Hello') then
    raise exception 'clearing the english must lag while an older source remains';
  end if;
  if public.cx_draft_customer_text(E'[waiting on the warehouse]\n\nHallo') <> 'Hallo' then
    raise exception 'leading bracket notes are not part of the customer text';
  end if;
  if public.cx_draft_customer_text(E'[one]\n[two]\n\nHallo') <> 'Hallo' then
    raise exception 'every leading bracket note is removed';
  end if;
end $$;

-- Live auto-queue. Same body as 20261201120000, plus translation_pending before anything is inserted.
create or replace function public.cx_queue_ready_draft(p_conversation uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $function$
declare
  c record;
  r record;
  last_in text;
  last_in_at timestamptz;
  already text;
  amazon_problem text;
  q_latest record;
  hold text;
  result text;
  depth int := coalesce(nullif(current_setting('eggsy.queue_ready_depth', true), ''), '0')::int;
begin
  if depth > 0 then
    return 'in_progress';
  end if;
  perform set_config('eggsy.queue_ready_depth', '1', true);

  begin
    if coalesce((select value from public.cx_settings where key = 'auto_send_ready'), 'false'::jsonb) <> 'true'::jsonb then
      result := 'disabled';
    else
      select conv.id, conv.origin, conv.shop, conv.status, conv.flag, conv.topic, conv.subject,
             conv.order_number, conv.kind, conv.customer_handle, conv.external_id, st.bucket,
             st.last_customer_at, st.last_reply_at
        into c
        from public.conversations conv
        join public.cx_conversation_state st on st.conversation_id = conv.id
       where conv.id = p_conversation;
      if not found then
        result := 'not_found';
      elsif c.bucket is distinct from 'inbox' then
        result := 'not_inbox';
      elsif c.status = 'ignored' then
        result := 'junk_ignored';
      elsif public.cx_meta_comment_should_ignore(c.origin, c.external_id, c.id) then
        result := 'meta_comment_no_reply';
      elsif c.flag is not null
         and c.flag !~* '^Not sending: a teammate or chatbot already replied' then
        result := 'flagged';
      elsif coalesce(c.order_number, '') like 'EGGSYTEST-%' then
        result := 'test_ticket';
      elsif coalesce(c.topic, '') ~* '(affiliate|spam|newsletter|sourcing)' then
        result := 'junk_topic';
      elsif exists (
        select 1 from public.reply_queue q
         where q.conversation_id = p_conversation
           and q.status in ('queued', 'sending')
      ) then
        result := 'already_queued';
      elsif public.cx_draft_hold_reason(p_conversation) is not null then
        result := 'held:' || public.cx_draft_hold_reason(p_conversation);
      else
        select x.conversation_id, x.notes, x.missing_actions, x.partial_history,
               x.attachment_missing, x.drafted_at, d0.body, d0.body_en, d0.language, d0.translated_from, d0.id as draft_id
          into r
          from public.cx_draft_readiness() x
          join public.suggested_drafts d0
            on d0.conversation_id = x.conversation_id and not d0.superseded
         where x.conversation_id = p_conversation
         order by d0.drafted_at desc
         limit 1;
        if not found or r.notes > 0 or cardinality(r.missing_actions) > 0
           or r.partial_history or r.attachment_missing or coalesce(btrim(r.body), '') = '' then
          result := 'not_ready';
        else
          if public.cx_draft_translation_lag(r.language, r.body_en, r.translated_from) then
            result := 'translation_pending';
          else
          select m.body, m.sent_at into last_in, last_in_at
            from public.messages m
           where m.conversation_id = p_conversation
             and m.direction = 'inbound'
           order by m.sent_at desc
           limit 1;

          if last_in_at is not null then
            select left(m.author || ': ' || m.body, 160) into already
              from public.messages m
             where m.conversation_id = p_conversation
               and m.sent_at >= last_in_at
               and (
                 (m.direction = 'outbound' and not public.cx_is_internal_outbound(m.author, m.body))
                 or (
                   m.direction = 'note'
                   and (
                     m.author ~* 'chatbot auto-reply'
                     or m.author ~* 'customer service[0-9]'
                     or (
                       m.author ~* 'lucky egg'
                       and m.author !~* 'automatic notice'
                       and m.body !~* '(eggsy log:|imported from|started the chat|chat ended|has been assigned|chat was assigned|timed out|order delivered|signed for|we''ve shipped)'
                     )
                   )
                 )
               )
             order by m.sent_at
             limit 1;
          end if;

          select q.status, q.cancelled_by, q.body, q.send_error
            into q_latest
            from public.reply_queue q
           where q.conversation_id = p_conversation
           order by q.queued_at desc nulls last
           limit 1;

          if already is not null then
            hold := 'already_replied';
            perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
            result := hold;
          elsif found
             and q_latest.status = 'cancelled'
             and (
               coalesce(q_latest.cancelled_by, '') ~* '(already replied|team already|teammate|chatbot already)'
               or q_latest.body is not distinct from r.body
             ) then
            hold := case
              when coalesce(q_latest.cancelled_by, '') ~* '(already replied|team already|teammate|chatbot already)'
                then 'cancelled_already_replied'
              else 'cancelled_same_draft'
            end;
            perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
            result := hold;
          elsif found and q_latest.status = 'failed' and q_latest.body is not distinct from r.body then
            result := 'previous_send_failed';
          elsif not public.cx_auto_queue_complete_on()
             and public.cx_is_us_eu_ticket(c.origin, c.shop)
             and (
               public.cx_is_refund_ticket(c.topic, c.subject, r.body, last_in)
               or exists (
                 select 1 from public.cx_actions a
                  where a.conversation_id = p_conversation and a.type = 'refund'
               )
             ) then
            hold := 'us_eu_refund_escalate';
            perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
            result := hold;
          else
            if c.origin::text like 'amazon%' then
              amazon_problem := public.cx_amazon_reply_problem(r.body);
            end if;
            if amazon_problem is not null then
              hold := 'amazon_not_plain:' || amazon_problem;
              perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
              result := hold;
            elsif c.origin = 'wix_mmc_form'
               and not exists (
                 select 1 from public.email_send_channels e
                  where e.origin = c.origin and e.enabled
               ) then
              hold := 'no_send_path';
              perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
              result := hold;
            elsif public.cx_invoice_claim(r.body)
              and not exists (
                select 1 from public.cx_ticket_attachments a
                 where a.conversation_id = p_conversation
                   and a.kind = 'invoice'
                   and not a.superseded
              ) then
              result := 'invoice_not_ready';
            else
              begin
                if public.cx_reply_window_block(p_conversation) is not null then
                  result := 'reply_window_expired';
                else
                  insert into public.reply_queue (conversation_id, body, body_en, language, queued_by, requires_action, auto_sent)
                  values (p_conversation, r.body, r.body_en, r.language, 'eggsy-auto', false, true);
                  result := 'queued';
                end if;
              exception when others then
                if sqlerrm like '%Attach the invoice first%' then
                  result := 'invoice_not_ready';
                elsif sqlerrm like '%translation_pending%' then
                  result := 'translation_pending';
                else
                  hold := 'guard_blocked:' || sqlerrm;
                  perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
                  result := hold;
                end if;
              end;
            end if;
          end if;
          end if;
        end if;
      end if;
    end if;
  exception when others then
    perform set_config('eggsy.queue_ready_depth', '0', true);
    raise;
  end;

  perform set_config('eggsy.queue_ready_depth', '0', true);
  return result;
end
$function$;

create or replace function public.cx_auto_send_preview(p_conversation uuid, p_body text, p_notes integer default null::integer)
returns text
language plpgsql
stable
set search_path = ''
as $function$
declare
  c record;
  last_in text;
  last_in_at timestamptz;
  already text;
  q_latest record;
  has_q boolean;
  notes int;
  missing text[];
  partial boolean;
  attachment boolean;
  amazon_problem text;
  review_problem text;
begin
  if coalesce((select value from public.cx_settings where key = 'auto_send_ready'), 'false'::jsonb) <> 'true'::jsonb then
    return 'disabled';
  end if;
  if exists (
    select 1 from public.suggested_drafts d
     where d.conversation_id = p_conversation
       and not d.superseded
       and public.cx_draft_translation_lag(d.language, d.body_en, d.translated_from)
  ) then
    return 'translation_pending';
  end if;
  select conv.id, conv.origin, conv.shop, conv.status, conv.flag, conv.topic, conv.subject,
         conv.order_number, conv.kind, conv.customer_handle, conv.external_id, st.bucket
    into c
    from public.conversations conv
    join public.cx_conversation_state st on st.conversation_id = conv.id
   where conv.id = p_conversation;
  if not found then return 'not_found';
  elsif c.bucket is distinct from 'inbox' then return 'not_inbox';
  elsif c.status::text = 'ignored' then return 'junk_ignored';
  elsif public.cx_meta_comment_should_ignore(c.origin, c.external_id, c.id) then return 'meta_comment_no_reply';
  elsif c.flag is not null and c.flag !~* '^Not sending: a teammate or chatbot already replied' then return 'flagged';
  elsif coalesce(c.order_number, '') like 'EGGSYTEST-%' then return 'test_ticket';
  elsif coalesce(c.topic, '') ~* '(affiliate|spam|newsletter|sourcing)' then return 'junk_topic';
  elsif exists (select 1 from public.reply_queue q where q.conversation_id = p_conversation and q.status in ('queued', 'sending')) then return 'already_queued';
  elsif public.cx_draft_hold_reason(p_conversation, p_body) is not null then return 'held:' || public.cx_draft_hold_reason(p_conversation, p_body);
  end if;
  notes := p_notes;
  if notes is null then
    notes := coalesce((select count(*)::int from regexp_matches(coalesce(p_body, ''), '\[[^\]]*\]', 'g')), 0);
  end if;
  missing := public.cx_draft_missing_actions(p_conversation, p_body);
  partial := exists (
    select 1 from public.messages s
    where s.conversation_id = p_conversation
      and s.direction::text in ('inbound', 'outbound')
      and s.body like '[Summary by Eggsy%'
      and not exists (
        select 1 from public.messages v
        where v.conversation_id = s.conversation_id and v.direction = s.direction
          and v.body not like '[Summary by Eggsy%'
          and abs(extract(epoch from v.sent_at - s.sent_at)) < 7200));
  attachment := exists (select 1 from public.messages x where x.conversation_id = p_conversation and x.attachment_missing);
  if notes > 0 or coalesce(cardinality(missing), 0) > 0 or partial or attachment or coalesce(btrim(p_body), '') = '' then
    return 'not_ready';
  end if;
  select m.body, m.sent_at into last_in, last_in_at
    from public.messages m where m.conversation_id = p_conversation and m.direction = 'inbound'
   order by m.sent_at desc limit 1;
  if last_in_at is not null then
    select left(m.author || ': ' || m.body, 160) into already
      from public.messages m
     where m.conversation_id = p_conversation and m.sent_at >= last_in_at
       and ((m.direction = 'outbound' and not public.cx_is_internal_outbound(m.author, m.body))
         or (m.direction = 'note' and (m.author ~* 'chatbot auto-reply' or m.author ~* 'customer service[0-9]'
           or (m.author ~* 'lucky egg' and m.author !~* 'automatic notice'
             and m.body !~* '(eggsy log:|imported from|started the chat|chat ended|has been assigned|chat was assigned|timed out|order delivered|signed for|we''ve shipped)'))))
     order by m.sent_at limit 1;
  end if;
  select q.status, q.cancelled_by, q.body, q.send_error into q_latest
    from public.reply_queue q where q.conversation_id = p_conversation
   order by q.queued_at desc nulls last limit 1;
  has_q := found;
  if already is not null then return 'already_replied';
  elsif has_q and q_latest.status::text = 'cancelled' and (coalesce(q_latest.cancelled_by, '') ~* '(already replied|team already|teammate|chatbot already)' or q_latest.body is not distinct from p_body) then
    return case when coalesce(q_latest.cancelled_by, '') ~* '(already replied|team already|teammate|chatbot already)' then 'cancelled_already_replied' else 'cancelled_same_draft' end;
  elsif has_q and q_latest.status::text = 'failed' and q_latest.body is not distinct from p_body then return 'previous_send_failed';
  elsif not public.cx_auto_queue_complete_on() and public.cx_is_us_eu_ticket(c.origin, c.shop) and (public.cx_is_refund_ticket(c.topic, c.subject, p_body, last_in) or exists (select 1 from public.cx_actions a where a.conversation_id = p_conversation and a.type = 'refund')) then
    return 'us_eu_refund_escalate';
  end if;
  if c.origin::text like 'amazon%' then amazon_problem := public.cx_amazon_reply_problem(p_body); end if;
  if amazon_problem is not null then return 'amazon_not_plain:' || amazon_problem;
  elsif c.origin::text = 'wix_mmc_form' and not exists (select 1 from public.email_send_channels e where e.origin = c.origin and e.enabled) then return 'no_send_path';
  end if;
  if coalesce(c.kind, 'message') = 'review' or c.origin::text = 'judgeme' then
    review_problem := public.cx_review_reply_problem(p_body);
    if review_problem is not null then return 'guard_blocked:' || review_problem; end if;
    if c.origin::text like 'amazon%' then
      if p_body ~* 'https?://|www\.' then return 'guard_blocked:Amazon review replies must be plain text with no links.';
      elsif p_body ~* '(discount|promo|voucher|coupon)\s*code|\mnewsletter\M|\mfollow\s+us\M|\m\d{1,2}\s?%\s*off\M' then return 'guard_blocked:Amazon review replies cannot include marketing';
      end if;
    end if;
  end if;
  if public.cx_has_placeholder(p_body) then return 'not_ready'; end if;
  if public.cx_greenlit_prequeue_block(p_conversation, p_body, false) is not null then
    return public.cx_greenlit_prequeue_block(p_conversation, p_body, false);
  end if;
  if public.cx_invoice_claim(p_body)
     and not exists (
       select 1 from public.cx_ticket_attachments a
        where a.conversation_id = p_conversation
          and a.kind = 'invoice'
          and not a.superseded
     ) then
    return 'invoice_not_ready';
  end if;
  if public.cx_reply_window_block(p_conversation) is not null then return 'reply_window_expired'; end if;
  return 'queued';
end
$function$;

comment on function public.cx_auto_send_preview(uuid, text, integer) is
  'Read-only twin of cx_queue_ready_draft. translation_pending means the foreign draft''s English has changed and the customer-language text is not that translation yet.';
