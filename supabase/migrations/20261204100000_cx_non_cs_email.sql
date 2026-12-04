-- Non-customer-service email (Hatty, 4 Dec 2026).
-- Business mail from people that reaches hey@ (retailers, suppliers, partners, purchase orders,
-- job applications, IP notices, creative collaborations, mail addressed to a colleague by a company
-- sender) is pulled into Eggsy CX on its own page and auto-forwarded: to the named colleague, or to
-- Mich when it is not addressed to anyone in particular. Eggsy never drafts or sends replies to it.

alter table public.conversations
  add column if not exists mail_kind text not null default 'cs';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'conversations_mail_kind_check') then
    alter table public.conversations
      add constraint conversations_mail_kind_check check (mail_kind in ('cs', 'non_cs'));
  end if;
end $$;

comment on column public.conversations.mail_kind is
  'cs = customer service (default). non_cs = business mail to hey@ that is forwarded to a colleague or Mich; shown on /email-other/, never drafted or replied to by Eggsy.';

create index if not exists conversations_non_cs_idx on public.conversations (last_message_at desc) where mail_kind = 'non_cs';

-- Bucket: non_cs sits on its own page, out of Inbox / Waiting / Resolved and their reply targets.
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

-- Nav badge: non-CS mail that still needs a person (forward failed or not forwarded yet).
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
    'non_cs', count(*) filter (where bucket = 'non_cs' and status <> 'resolved'),
    'actions', (select count(*) from public.cx_followups where status = 'open')
      + (select count(*) from public.cx_actions where type = 'follow_up' and status in ('pending', 'created')),
    'queue', (select count(*) from public.reply_queue where status in ('queued', 'sending')),
    'expired', (select count(*) from public.reply_queue where status = 'expired' and dismissed_at is null)
  )
  from public.cx_conversation_state
$function$;

-- Guards: Eggsy never drafts or sends on non-CS mail.
create or replace function public.cx_non_cs_skip_draft()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  if exists (select 1 from public.conversations c where c.id = new.conversation_id and c.mail_kind = 'non_cs') then
    return null; -- drop silently: drafters may sweep it before the move lands
  end if;
  return new;
end $function$;

drop trigger if exists aab_a_non_cs_skip_draft on public.suggested_drafts;
create trigger aab_a_non_cs_skip_draft before insert on public.suggested_drafts
  for each row execute function public.cx_non_cs_skip_draft();

create or replace function public.cx_non_cs_block_reply()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  if exists (select 1 from public.conversations c where c.id = new.conversation_id and c.mail_kind = 'non_cs') then
    raise exception 'This is non-customer email. Eggsy does not reply to it: it was forwarded to a colleague. Move it to customer service first if a customer reply is needed.';
  end if;
  return new;
end $function$;

drop trigger if exists aab_non_cs_block_reply on public.reply_queue;
create trigger aab_non_cs_block_reply before insert on public.reply_queue
  for each row execute function public.cx_non_cs_block_reply();

-- Staff move between customer service and non-customer email.
create or replace function public.cx_set_mail_kind(p_conversation uuid, p_kind text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  who text := lower(coalesce((select auth.jwt()) ->> 'email', 'system'));
  now_ts timestamptz := pg_catalog.now();
begin
  if jwt_role = 'anon' or (jwt_role = 'authenticated' and not public.is_lucky_egg_staff()) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  if p_kind not in ('cs', 'non_cs') then
    raise exception 'kind must be cs or non_cs';
  end if;
  if not exists (select 1 from public.conversations where id = p_conversation) then
    raise exception 'conversation not found';
  end if;

  if p_kind = 'non_cs' then
    update public.reply_queue
       set status = 'cancelled', cancelled_at = now_ts, cancelled_by = who, updated_at = now_ts
     where conversation_id = p_conversation and status = 'queued';
    update public.suggested_drafts
       set superseded = true, superseded_at = now_ts
     where conversation_id = p_conversation and not superseded;
    update public.conversations
       set mail_kind = 'non_cs', updated_at = now_ts
     where id = p_conversation;
  else
    update public.conversations
       set mail_kind = 'cs',
           status = case when status = 'resolved' then 'open'::public.cx_status else status end,
           status_changed_at = case when status = 'resolved' then now_ts else status_changed_at end,
           updated_at = now_ts
     where id = p_conversation;
  end if;

  insert into public.messages (conversation_id, direction, author, body, sent_at, external_id)
  values (p_conversation, 'note', 'Eggsy CX',
          case when p_kind = 'non_cs'
               then 'Moved to Non-customer email by ' || who || '. Eggsy will not draft or send replies here.'
               else 'Moved to customer service by ' || who || '.' end,
          now_ts, 'note:mail-kind:' || p_kind || ':' || extract(epoch from now_ts)::bigint);

  return jsonb_build_object('ok', true, 'mail_kind', p_kind);
end $function$;

revoke all on function public.cx_set_mail_kind(uuid, text) from public, anon;
grant execute on function public.cx_set_mail_kind(uuid, text) to authenticated, service_role;

-- Backfill: mail Eggsy already auto-forwarded by email to a colleague or Marty is non-CS.
update public.conversations c
   set mail_kind = 'non_cs'
 where c.mail_kind = 'cs'
   and exists (select 1 from public.cx_actions a
                where a.conversation_id = c.id and a.type = 'forward' and a.created_by = 'eggsy-auto-forward');
