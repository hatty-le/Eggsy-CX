-- Non-customer email triage (Hatty, 4 Dec 2026).
-- Each non-customer email gets one of two calls from a person:
--   Dismiss       -> it's junk: moves to Junk (status ignored).
--   I'll handle it -> records who is dealing with it and moves it to the main Resolved page.
-- A new message from the sender clears the claim so the thread needs a person again.

alter table public.conversations
  add column if not exists handled_by text,
  add column if not exists handled_at timestamptz;

comment on column public.conversations.handled_by is
  'Non-customer email: staff email of the person who said they will handle it (Eggsy CX "I''ll handle it"). Cleared when the sender writes again.';

-- Old forwards from before the triage buttons existed: treat as already dealt with (they go to Resolved).
update public.conversations
   set handled_by = 'auto-forwarded (before triage)', handled_at = coalesce(status_changed_at, updated_at, now())
 where mail_kind = 'non_cs' and handled_by is null and created_at < '2026-12-04 13:20:00+00';

-- Buckets (Hatty, 4 Dec 2026): the Non-customer email page only holds mail still waiting for someone.
-- Once someone says they'll handle it, it moves to the main Resolved page with customer service mail.
-- Dismissed goes to Junk. Auto-forwarding alone does not take it off the page.
create or replace view public.cx_conversation_state with (security_invoker = true) as
 WITH m AS (
         SELECT messages.conversation_id,
            max(messages.sent_at) FILTER (WHERE messages.direction = 'inbound'::cx_direction) AS last_customer_at,
            max(messages.sent_at) FILTER (WHERE messages.direction = 'outbound'::cx_direction AND NOT cx_is_internal_outbound(messages.author, messages.body)) AS last_our_message_at
           FROM messages
          GROUP BY messages.conversation_id
        ), paused AS (
         SELECT COALESCE(( SELECT array_agg(x.value) AS array_agg
                   FROM jsonb_array_elements_text(
                        CASE
                            WHEN jsonb_typeof(s.value) = 'array'::text THEN s.value
                            ELSE '[]'::jsonb
                        END) x(value)), '{}'::text[]) AS origins
           FROM ( SELECT ( SELECT cx_settings.value
                           FROM cx_settings
                          WHERE cx_settings.key = 'posting_paused_origins'::text) AS value) s
        ), q AS (
         SELECT reply_queue.conversation_id,
            max(COALESCE(reply_queue.sent_at, reply_queue.sending_at, reply_queue.queued_at)) AS last_queued_at
           FROM reply_queue,
            paused
          WHERE reply_queue.status = 'sent'::cx_send_status OR reply_queue.status = 'sending'::cx_send_status OR reply_queue.status = 'queued'::cx_send_status AND NOT (COALESCE(reply_queue.origin::text, ''::text) = ANY (paused.origins)) AND ((reply_queue.origin::text = ANY (ARRAY['email_hey'::text, 'shopify_form'::text, 'wix_mmc_form'::text])) OR reply_queue.queued_at > (now() - '3 days'::interval))
          GROUP BY reply_queue.conversation_id
        ), s AS (
         SELECT c.id AS conversation_id,
            c.status,
            c.status_changed_at,
            c.closed_at,
            c.mail_kind,
            c.handled_at,
            m.last_customer_at,
            GREATEST(m.last_our_message_at, q.last_queued_at) AS last_reply_at
           FROM conversations c
             LEFT JOIN m ON m.conversation_id = c.id
             LEFT JOIN q ON q.conversation_id = c.id
          WHERE c.merged_into IS NULL
        ), s2 AS (
         SELECT s.conversation_id,
            s.status,
            s.status_changed_at,
            s.closed_at,
            s.mail_kind,
            s.handled_at,
            s.last_customer_at,
            s.last_reply_at,
            s.status = 'resolved'::cx_status AND NOT cx_has_new_customer_since(s.conversation_id, COALESCE(s.closed_at, s.status_changed_at)) AS closed
           FROM s
        )
 SELECT s2.conversation_id,
    s2.status,
    s2.last_customer_at,
    s2.last_reply_at,
        CASE
            WHEN s2.status = 'ignored'::cx_status THEN 'junk'::text
            WHEN s2.mail_kind = 'non_cs'::text AND s2.handled_at IS NOT NULL THEN 'resolved'::text
            WHEN s2.mail_kind = 'non_cs'::text THEN 'non_cs'::text
            WHEN s2.closed THEN 'resolved'::text
            WHEN s2.last_reply_at IS NOT NULL AND (s2.last_customer_at IS NULL OR s2.last_reply_at >= s2.last_customer_at) THEN 'waiting'::text
            ELSE 'inbox'::text
        END AS bucket,
        CASE
            WHEN s2.status <> 'ignored'::cx_status AND s2.mail_kind <> 'non_cs'::text AND NOT s2.closed AND s2.last_customer_at IS NOT NULL AND (s2.last_reply_at IS NULL OR s2.last_customer_at > s2.last_reply_at) THEN ( SELECT min(mm.sent_at) AS min
               FROM messages mm
              WHERE mm.conversation_id = s2.conversation_id AND mm.direction = 'inbound'::cx_direction AND (s2.last_reply_at IS NULL OR mm.sent_at > s2.last_reply_at))
            ELSE NULL::timestamp with time zone
        END AS needs_reply_since
   FROM s2
UNION ALL
 SELECT mc.id AS conversation_id,
    mc.status,
    NULL::timestamp with time zone AS last_customer_at,
    NULL::timestamp with time zone AS last_reply_at,
    'merged'::text AS bucket,
    NULL::timestamp with time zone AS needs_reply_since
   FROM conversations mc
  WHERE mc.merged_into IS NOT NULL;


create or replace function public.cx_bucket_counts()
 returns json
 language sql
 stable
 set search_path to ''
as $function$
  select json_build_object(
    'inbox', count(*) filter (where bucket = 'inbox'),
    'waiting', count(*) filter (where bucket = 'waiting'),
    'resolved', count(*) filter (where bucket = 'resolved'),
    'junk', count(*) filter (where bucket = 'junk'),
    'non_cs', count(*) filter (where bucket = 'non_cs'),
    'actions', (select count(*) from public.cx_followups where status = 'open')
      + (select count(*) from public.cx_actions where type = 'follow_up' and status in ('pending', 'created')),
    'queue', (select count(*) from public.reply_queue where status in ('queued', 'sending')),
    'expired', (select count(*) from public.reply_queue where status = 'expired' and dismissed_at is null)
  )
  from public.cx_conversation_state
$function$;

-- Staff triage on non-customer email.
create or replace function public.cx_triage_non_cs(p_conversation uuid, p_action text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  who text := lower(coalesce((select auth.jwt()) ->> 'email', 'system'));
  now_ts timestamptz := pg_catalog.now();
  note text;
begin
  if jwt_role = 'anon' or (jwt_role = 'authenticated' and not public.is_lucky_egg_staff()) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  if p_action not in ('dismiss', 'handle', 'undo') then
    raise exception 'action must be dismiss, handle or undo';
  end if;
  if not exists (select 1 from public.conversations where id = p_conversation and mail_kind = 'non_cs') then
    raise exception 'not a non-customer email';
  end if;

  if p_action = 'dismiss' then
    update public.conversations
       set status = 'ignored', status_changed_at = now_ts, handled_by = null, handled_at = null, updated_at = now_ts
     where id = p_conversation;
    note := 'Dismissed as junk by ' || who || '.';
  elsif p_action = 'handle' then
    update public.conversations
       set handled_by = who, handled_at = now_ts,
           status = case when status = 'ignored' then status else 'resolved'::public.cx_status end,
           status_changed_at = now_ts, updated_at = now_ts
     where id = p_conversation;
    note := who || ' is handling this.';
  else
    update public.conversations
       set handled_by = null, handled_at = null,
           status = 'open'::public.cx_status, status_changed_at = now_ts, updated_at = now_ts
     where id = p_conversation;
    note := 'Put back as needing someone by ' || who || '.';
  end if;

  insert into public.messages (conversation_id, direction, author, body, sent_at, external_id)
  values (p_conversation, 'note', 'Eggsy CX', note, now_ts,
          'note:non-cs-triage:' || p_action || ':' || extract(epoch from now_ts)::bigint);

  return jsonb_build_object('ok', true, 'action', p_action, 'by', who);
end $function$;

revoke all on function public.cx_triage_non_cs(uuid, text) from public, anon;
grant execute on function public.cx_triage_non_cs(uuid, text) to authenticated, service_role;

-- A new message from the sender means it needs a person again.
create or replace function public.cx_non_cs_clear_claim()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  if new.direction = 'inbound' then
    update public.conversations
       set handled_by = null, handled_at = null
     where id = new.conversation_id and mail_kind = 'non_cs' and handled_at is not null and handled_at < new.sent_at;
  end if;
  return new;
end $function$;

drop trigger if exists aab_non_cs_clear_claim on public.messages;
create trigger aab_non_cs_clear_claim after insert on public.messages
  for each row execute function public.cx_non_cs_clear_claim();
