-- Hatty, 10 Dec 2026 14:31 UK: remove only the invoice hold and the RRR hold.
-- A reply that those holds used to stop can be queued by a person or by eggsy-auto.
-- Queueing it records an action instead. Every other send guard stays.
--
-- Not applied by this commit. Apply on project xodkbmtylftfmnxfnxxf, then
-- redeploy send-email-reply and the site. See the pull request for the order.
--
-- Clearing rules are unchanged. cx_real_reply_since and cx_cancel_holding_on_real_reply
-- still ignore rows queued by holding-12h. A holding-12h row does not count as
-- the reply that clears a holding reply. eggsy-auto and a person still do.

-- Bracket guard stays. The invoice half of this guard is removed.
create or replace function public.reply_queue_placeholder_guard()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if new.status in ('queued', 'sending', 'sent')
     and (tg_op = 'INSERT' or new.status is distinct from old.status or new.body is distinct from old.body)
     and public.cx_has_placeholder(new.body) then
    raise exception 'Fill in the [ ] items first: this reply still contains a placeholder (%)',
      substring(new.body from '\[[^\]]*\]')
      using errcode = 'check_violation';
  end if;
  return new;
end
$function$;

comment on function public.reply_queue_placeholder_guard() is
  'Refuses queued, sending and sent replies that still contain a [ ] placeholder. A missing invoice does not refuse the reply.';

comment on function public.cx_invoice_claim(text) is
  'True when a reply says the invoice is attached (en/fr/de/es/it/nl). Queueing that reply with no PDF logs a follow-up action. It does not hold the reply.';

-- Drop the two RETURN 'non_shopify_rrr' branches in the live function.
-- Ticket flags, held drafts, customer-caused damage, unknown spare parts and
-- spare_part_order_pending are left in place. A spare-part draft that also
-- mentions a refund no longer returns the RRR hold first, so the spare-part
-- hold still applies when the part order has not been placed.
do $patch_hold$
declare
  src text := pg_get_functiondef('public.cx_draft_hold_reason(uuid,text)'::regprocedure);
  patched text := replace(src, 'RETURN ''non_shopify_rrr'';', 'NULL;');
  n int := (length(src) - length(replace(src, 'RETURN ''non_shopify_rrr'';', '')))
           / length('RETURN ''non_shopify_rrr'';');
begin
  if n <> 2 then
    raise exception 'cx_draft_hold_reason: expected 2 RRR returns, found %', n;
  end if;
  execute patched;
end
$patch_hold$;

comment on function public.cx_draft_hold_reason(uuid, text) is
  'Hold code for auto-queue and the reply_queue hold guard, or null. non_shopify_rrr is no longer returned: that reply can go, and cx_log_released_hold_action records the refund, replacement or return. Ticket, draft, damage and spare-part holds remain.';

-- Stop auto-queue and the preview from treating a missing invoice as a hold.
-- The rest of each function, including reply-window expiry and the stale-draft
-- check, is the live body with that one condition turned off.
do $patch_invoice$
declare
  src text;
  patched text;
  n int;
  needle text;
begin
  needle := 'elsif public.cx_invoice_claim(r.body)';
  src := pg_get_functiondef('public.cx_queue_ready_draft(uuid)'::regprocedure);
  n := (length(src) - length(replace(src, needle, ''))) / length(needle);
  if n <> 1 then
    raise exception 'cx_queue_ready_draft: expected 1 invoice hold, found %', n;
  end if;
  patched := replace(src, needle, 'elsif false and public.cx_invoice_claim(r.body)');
  needle := 'sqlerrm like ''%Attach the invoice first%''';
  n := (length(patched) - length(replace(patched, needle, ''))) / length(needle);
  if n <> 1 then
    raise exception 'cx_queue_ready_draft: expected 1 invoice exception arm, found %', n;
  end if;
  patched := replace(patched, needle, 'false and sqlerrm like ''%Attach the invoice first%''');
  execute patched;

  needle := 'if public.cx_invoice_claim(p_body)';
  src := pg_get_functiondef('public.cx_auto_send_preview(uuid,text,integer)'::regprocedure);
  n := (length(src) - length(replace(src, needle, ''))) / length(needle);
  if n <> 1 then
    raise exception 'cx_auto_send_preview: expected 1 invoice hold, found %', n;
  end if;
  execute replace(src, needle, 'if false and public.cx_invoice_claim(p_body)');
end
$patch_invoice$;

-- Action that replaces the hold. Runs for a person and for automation.
-- An open action of the same kind on the ticket, or one already stored for
-- this reply, is not inserted again. The invoice row does not use
-- details.reply_queue_id, because the existing sent-time remedy logger treats
-- any row with that key as "this reply is already logged" and would then skip
-- a refund on the same reply.
create or replace function public.cx_log_released_hold_action()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_type text;
  v_origin text;
  v_market text;
  v_body text;
  missing text[];
  v_details jsonb;
  pause boolean;
begin
  if new.status is null or new.status::text not in ('queued', 'sending', 'sent') then
    return null;
  end if;
  if tg_op = 'UPDATE'
     and old.status is not distinct from new.status
     and old.body is not distinct from new.body then
    return null;
  end if;
  if new.conversation_id is null then
    return null;
  end if;

  if public.cx_invoice_claim(new.body)
     and not exists (
       select 1 from public.cx_ticket_attachments a
        where a.conversation_id = new.conversation_id
          and a.kind = 'invoice'
          and not a.superseded
     )
     and not exists (
       select 1 from public.cx_actions a
        where a.conversation_id = new.conversation_id
          and a.type = 'follow_up'
          and a.status not in ('done', 'failed', 'cancelled')
          and (
            a.details->>'invoice_reply_queue_id' = new.id::text
            or coalesce(a.details->>'kind', '') = 'invoice'
            or coalesce(a.details->>'description', '') ~* 'invoice'
          )
     )
  then
    insert into public.cx_actions (conversation_id, type, status, details, created_by)
    values (
      new.conversation_id,
      'follow_up',
      'pending',
      jsonb_build_object(
        'description', 'Generate the invoice PDF and upload or attach it. The reply was sent without one.',
        'owner_team', 'cx',
        'kind', 'invoice',
        'source', 'auto: invoice sent without pdf',
        'invoice_reply_queue_id', new.id
      ),
      'Eggsy (reply sent without invoice)'
    );
  end if;

  select c.origin::text, c.marketplace::text
    into v_origin, v_market
    from public.conversations c
   where c.id = new.conversation_id;

  pause := coalesce(
        (select (value->>'enabled')::boolean
           from public.cx_settings
          where key = 'rrr_non_shopify_no_reply'),
        false)
    and public.cx_rrr_pause_applies(v_origin, v_market);

  if pause then
    v_body := coalesce(nullif(btrim(coalesce(new.body_en, '')), ''), new.body);
    v_type := coalesce(
      public.cx_rrr_in_reply(new.body),
      public.cx_rrr_in_reply(new.body_en),
      public.cx_committed_remedy_in_reply(v_body)
    );
    if v_type in ('replacement', 'refund', 'return')
       and not exists (
         select 1 from public.cx_actions a
          where a.conversation_id = new.conversation_id
            and (
              (a.type = v_type and a.status not in ('done', 'failed', 'cancelled'))
              or a.details->>'reply_queue_id' = new.id::text
            )
       )
    then
      missing := public.cx_action_missing_required_details(v_type, new.conversation_id, '{}'::jsonb);
      v_details := jsonb_build_object(
        'source', 'auto: rrr hold released',
        'missing_details', to_jsonb(missing),
        'awaiting_details', coalesce(cardinality(missing), 0) > 0,
        'reply_queue_id', new.id
      );
      insert into public.cx_actions (conversation_id, type, status, details, created_by)
      values (
        new.conversation_id,
        v_type,
        'pending',
        v_details,
        'Eggsy (rrr hold released)'
      );
    end if;
  end if;

  return null;
end
$function$;

comment on function public.cx_log_released_hold_action() is
  'After a reply is queued or sent: a pending invoice follow-up when the text says an invoice is attached and none is stored, and a pending replacement, refund or return when the removed non-Shopify RRR pause would have held it. Skips when that action is already open on the ticket or already logged for this reply. source starts with auto: so cx_auto_send_on_action does not queue the draft again.';

revoke all on function public.cx_log_released_hold_action() from public, anon, authenticated;

drop trigger if exists cx_log_released_hold_on_queue on public.reply_queue;
create trigger cx_log_released_hold_on_queue
  after insert or update of status, body on public.reply_queue
  for each row
  execute function public.cx_log_released_hold_action();

comment on trigger cx_log_released_hold_on_queue on public.reply_queue is
  'Logs the action that replaces the invoice hold and the non-Shopify RRR hold. Does not cancel holding-12h rows and does not change what counts as a real reply.';

update public.kb_articles
   set body = replace(
         body,
         'The reply stays held (`invoice_not_ready`) until an invoice PDF is stored on the ticket. A manual send is refused with: Attach the invoice first: generate it on this ticket (Invoice button), then send.',
         'The reply is not held for a missing invoice. Sending or queueing a reply that says the invoice is attached, when the ticket has no PDF yet, adds a pending follow-up action for CX to generate and upload it. An open invoice follow-up already on the ticket is kept, not duplicated. Creating the PDF marks that follow-up done.'
       )
 where slug = 'invoice-requests'
   and body like '%A manual send is refused%';
