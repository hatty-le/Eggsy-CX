-- Hatty, 10 Dec 2026: a signed-in person pressing Send is not stopped, held,
-- disabled or refused by a policy gate. Automatic sends (eggsy-auto and any row
-- with auto_sent) keep the existing holds.
--
-- Apply on project xodkbmtylftfmnxfnxxf. Do not deploy from this file alone:
-- send-email-reply must be redeployed as well, or the mailer can still fail a
-- person's email for an invoice claim or a placeholder. The website must be
-- deployed or the Send button stays disabled in the browser.
--
-- This replaces the live guard bodies as of 10 Dec 2026. It does not change
-- cx_draft_hold_reason, cx_queue_ready_draft, the greenlit guard, or the
-- holding-phrase guard. Those already apply only to automatic queueing.

create or replace function public.cx_human_reply_send(p_auto_sent boolean, p_queued_by text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case
    when coalesce(p_auto_sent, false) then false
    when lower(btrim(coalesce(p_queued_by, ''))) ~ '^(eggsy-auto|eggsy|eggsy-drafts|holding-12h|system|service_role|postgres)(@|$| )' then false
    when public.is_lucky_egg_staff()
      and (
        btrim(coalesce(p_queued_by, '')) = ''
        or lower(btrim(p_queued_by)) like '%@luckyegg.co'
      ) then true
    when not coalesce(public.is_lucky_egg_staff(), false)
      and lower(btrim(coalesce(p_queued_by, ''))) like '%@luckyegg.co' then true
    else false
  end;
$$;

comment on function public.cx_human_reply_send(boolean, text) is
  'True when this reply_queue row is a person pressing Send. False for auto_sent and for automation authors (eggsy-auto, eggsy, eggsy-drafts, holding-12h), including when a staff session is still on the connection. The mailer (no staff JWT) is true only when queued_by is a @luckyegg.co address.';

revoke all on function public.cx_human_reply_send(boolean, text) from public, anon, authenticated;

-- Held drafts, RRR pause, spare-part pause, customer-caused damage, ticket flag.
-- Previously only Hatty, Mich, Kim and Lorna could queue past this. Any signed-in
-- person can. Automatic queue is still refused.
create or replace function public.cx_reply_queue_hold_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare r text;
begin
  if new.status::text <> 'queued' then return new; end if;
  if tg_op = 'UPDATE' and old.status::text = 'queued' then return new; end if;
  if public.cx_human_reply_send(new.auto_sent, new.queued_by) then return new; end if;
  r := public.cx_draft_hold_reason(new.conversation_id, new.body);
  if r is not null then
    raise exception 'Eggsy hold guard: % (auto-queue refused; a person can still press Send)', r
      using errcode = 'check_violation';
  end if;
  return new;
end
$function$;

comment on function public.cx_reply_queue_hold_guard() is
  'Refuses automatic queue of a held draft (cx_draft_hold_reason). A person pressing Send is not refused.';

-- Placeholders and "the invoice is attached" with no PDF.
create or replace function public.reply_queue_placeholder_guard()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if public.cx_human_reply_send(new.auto_sent, new.queued_by) then
    return new;
  end if;
  if new.status in ('queued', 'sending', 'sent')
     and (tg_op = 'INSERT' or new.status is distinct from old.status or new.body is distinct from old.body)
     and public.cx_has_placeholder(new.body) then
    raise exception 'Fill in the [ ] items first: this reply still contains a placeholder (%)',
      substring(new.body from '\[[^\]]*\]')
      using errcode = 'check_violation';
  end if;
  if new.status in ('queued', 'sending', 'sent')
     and (tg_op = 'INSERT' or new.status is distinct from old.status or new.body is distinct from old.body)
     and public.cx_invoice_claim(new.body)
     and not exists (
       select 1 from public.cx_ticket_attachments a
        where a.conversation_id = new.conversation_id
          and a.kind = 'invoice'
          and not a.superseded
     ) then
    raise exception 'Attach the invoice first: generate it on this ticket (Invoice button), then send.'
      using errcode = 'check_violation';
  end if;
  return new;
end
$function$;

comment on function public.reply_queue_placeholder_guard() is
  'Automatic sends still cannot queue, send or be marked sent with a [ ] placeholder or an invoice claim and no PDF. A person pressing Send is not refused.';

-- Review replies: do not ask for a change, and no Amazon links or marketing.
create or replace function public.reply_queue_review_guard()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare
  c record;
  problem text;
begin
  if public.cx_human_reply_send(new.auto_sent, new.queued_by) then
    return new;
  end if;
  if new.status is null or new.status not in ('queued', 'sending', 'sent') then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and new.status is not distinct from old.status
     and new.body is not distinct from old.body then
    return new;
  end if;
  select kind, origin into c from public.conversations where id = new.conversation_id;
  if not found then
    return new;
  end if;
  if coalesce(c.kind, 'message') <> 'review' and c.origin::text <> 'judgeme' then
    return new;
  end if;
  problem := public.cx_review_reply_problem(new.body);
  if problem is not null then
    raise exception 'This review reply cannot be sent: %. Never ask a customer to change, remove or update a review, and never offer anything in exchange for one.', problem
      using errcode = 'check_violation';
  end if;
  if c.origin::text like 'amazon%' then
    if new.body ~* 'https?://|www\.' then
      raise exception 'Amazon review replies must be plain text with no links.'
        using errcode = 'check_violation';
    end if;
    if new.body ~* '(discount|promo|voucher|coupon)\s*code|\bnewsletter\b|\bfollow\s+us\b|\b\d{1,2}\s?%\s*off\b' then
      raise exception 'Amazon review replies cannot include marketing (discount codes, newsletters or “follow us”).'
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end
$function$;

comment on function public.reply_queue_review_guard() is
  'Automatic review replies are still refused when they ask for a review change or add Amazon marketing. A person pressing Send is not refused.';

-- Foreign draft must still be the stored translation before an automatic queue.
create or replace function public.cx_reply_queue_translation_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  draft_body text;
  draft_en text;
  draft_from text;
  draft_lang text;
begin
  if public.cx_human_reply_send(new.auto_sent, new.queued_by) then
    return new;
  end if;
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
$function$;

comment on function public.cx_reply_queue_translation_guard() is
  'Automatic foreign replies are still refused when the customer-language text is not the current translation. A person pressing Send is not refused.';

-- Instagram and Facebook comments.
create or replace function public.cx_reply_queue_meta_comment_guard()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare
  conv record;
begin
  if public.cx_human_reply_send(new.auto_sent, new.queued_by) then
    return new;
  end if;
  if new.status is null or new.status not in ('queued'::public.cx_send_status, 'sending'::public.cx_send_status, 'sent'::public.cx_send_status) then
    return new;
  end if;
  select c.origin, c.external_id into conv
    from public.conversations c
   where c.id = new.conversation_id;
  if found and public.cx_meta_comment_should_ignore(conv.origin, conv.external_id, new.conversation_id) then
    raise exception 'Instagram and Facebook comments are only answered when they @-mention one of our accounts and ask a question (Hatty rule 10 Nov 2026).'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$function$;

comment on function public.cx_reply_queue_meta_comment_guard() is
  'Automatic replies on Instagram and Facebook comments are still refused unless the comment @-mentions us and asks a question. A person pressing Send is not refused.';

-- Non-customer mail.
create or replace function public.cx_non_cs_block_reply()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if public.cx_human_reply_send(new.auto_sent, new.queued_by) then
    return new;
  end if;
  if exists (select 1 from public.conversations c where c.id = new.conversation_id and c.mail_kind = 'non_cs') then
    raise exception 'This is non-customer email. Eggsy does not reply to it: it was forwarded to a colleague. Move it to customer service first if a customer reply is needed.';
  end if;
  return new;
end
$function$;

comment on function public.cx_non_cs_block_reply() is
  'Automatic replies are still refused on non-customer email. A person pressing Send is not refused.';

-- A closed marketplace window rewrites an automatic row to expired. A person's
-- row stays queued so the sender can try it.
create or replace function public.reply_queue_expire_window()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  e record;
begin
  if public.cx_human_reply_send(new.auto_sent, new.queued_by) then
    return new;
  end if;
  if new.status in ('sent', 'cancelled', 'expired', 'sending') then
    return new;
  end if;
  if new.bounced_at is not null then
    return new;
  end if;
  if new.status not in ('queued', 'failed') then
    return new;
  end if;

  select * into e
    from public.cx_reply_window_expiry(
      new.origin, new.conversation_id, new.send_error, new.message_tag, new.status
    )
   limit 1;
  if not found then
    return new;
  end if;

  new.status := 'expired';
  new.expiry_reason := e.reason_code;
  new.expiry_detail := e.reason_label;
  new.window_closed_at := e.window_closed_at;
  new.last_customer_at := e.last_customer_at;
  return new;
end
$function$;

comment on function public.reply_queue_expire_window() is
  'Automatic rows past the reply window are still marked expired. A person pressing Send is left queued.';

comment on function public.cx_invoice_claim(text) is
  'True when a reply says the invoice is attached (en/fr/de/es/it/nl). Automatic queue waits until a PDF exists. A person pressing Send is not refused.';

-- Eggsy reads this article. Keep the automatic hold, and stop telling it that a manual send is refused.
update public.kb_articles
   set body = replace(
         body,
         'The reply stays held (`invoice_not_ready`) until an invoice PDF is stored on the ticket. A manual send is refused with: Attach the invoice first: generate it on this ticket (Invoice button), then send.',
         'Automatic queue still waits (`invoice_not_ready`) until an invoice PDF is stored on the ticket when the reply says the invoice is attached. A person pressing Send is not held and is not refused for a missing invoice.'
       ),
       updated_at = now()
 where slug = 'invoice-requests'
   and body like '%A manual send is refused%';

do $test$
declare
  claim text := current_setting('request.jwt.claim', true);
  claims text := current_setting('request.jwt.claims', true);
begin
  perform set_config('request.jwt.claim', '', true);
  perform set_config('request.jwt.claims', '{"role":"authenticated","email":"ben.p@luckyegg.co"}', true);
  if public.cx_human_reply_send(false, null) is not true then
    raise exception 'staff send with no queued_by should be a human send';
  end if;
  if public.cx_human_reply_send(false, 'ben.p@luckyegg.co') is not true then
    raise exception 'staff email should be a human send';
  end if;
  if public.cx_human_reply_send(true, 'ben.p@luckyegg.co') is not false then
    raise exception 'auto_sent must stay blocked in a staff session';
  end if;
  if public.cx_human_reply_send(false, 'eggsy-auto') is not false then
    raise exception 'eggsy-auto must stay blocked in a staff session';
  end if;
  if public.cx_human_reply_send(false, 'eggsy@luckyegg.co') is not false then
    raise exception 'an eggsy mailbox must stay blocked';
  end if;
  if public.cx_human_reply_send(false, 'holding-12h') is not false then
    raise exception 'holding-12h must stay blocked in a staff session';
  end if;

  perform set_config('request.jwt.claims', '{}', true);
  if public.cx_human_reply_send(false, 'hatty@luckyegg.co') is not true then
    raise exception 'a row queued by a person must stay unblocked when the mailer updates it';
  end if;
  if public.cx_human_reply_send(false, 'eggsy-auto') is not false then
    raise exception 'eggsy-auto without a staff session must stay blocked';
  end if;
  if public.cx_human_reply_send(false, null) is not false then
    raise exception 'an insert with no person and no staff session is not a human send';
  end if;
  if public.cx_human_reply_send(true, 'hatty@luckyegg.co') is not false then
    raise exception 'auto_sent must stay blocked for the mailer';
  end if;

  perform set_config('request.jwt.claim', coalesce(claim, ''), true);
  perform set_config('request.jwt.claims', coalesce(claims, ''), true);
end
$test$;
