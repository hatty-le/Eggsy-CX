-- Inbox list reads were recomputing every ticket from messages and reply_queue.
-- cx_conversation_state did that on every call (about 1s alone, and the Inbox
-- paged it because cx_states_json was missing). Several open Inboxes then hit
-- the 8s statement_timeout. This stores the inputs and refreshes one ticket
-- when its messages, replies, draft or status change. The 3-day queued-reply
-- window stays in the view, so it does not go stale between writes.
--
-- Bucket rules are unchanged: ignored is junk, handled non-CS is resolved,
-- other non-CS stays non-CS, a resolved ticket with a new customer message
-- comes back, queued/sending/sent replies count as our reply (email, Shopify
-- and Wix queue rows always; other queued rows for 3 days), and merged tickets
-- stay merged.
--
-- The checks below abort this migration if the stored rows disagree with the
-- views they replace. statement_timeout is raised only for this session.

-- Local to the migration transaction, so the 8s role timeout is unchanged afterwards.
set local statement_timeout = '3min';

lock table
  public.conversations,
  public.messages,
  public.reply_queue,
  public.suggested_drafts,
  public.cx_actions,
  public.cx_followups
in share row exclusive mode;

create table public.cx_ticket_state (
  conversation_id uuid primary key references public.conversations(id) on delete cascade,
  last_customer_at timestamptz,
  last_our_message_at timestamptz,
  queue_durable_at timestamptz,
  queue_ephemeral_at timestamptz,
  customer_since_close boolean not null default false,
  needs_after_base timestamptz,
  needs_after_ephemeral timestamptz,
  refreshed_at timestamptz not null default pg_catalog.now()
);

create table public.cx_latest_inbound_cache (
  conversation_id uuid primary key references public.conversations(id) on delete cascade,
  message_id uuid,
  language text,
  preview_is_en boolean,
  preview text,
  customer_at timestamptz,
  buyer_name text
);

create table public.cx_draft_readiness_cache (
  conversation_id uuid primary key references public.conversations(id) on delete cascade,
  notes integer not null,
  missing_actions text[] not null,
  partial_history boolean not null,
  attachment_missing boolean not null,
  drafted_at timestamptz
);

alter table public.cx_ticket_state enable row level security;
alter table public.cx_latest_inbound_cache enable row level security;
alter table public.cx_draft_readiness_cache enable row level security;

revoke all on public.cx_ticket_state from public, anon, authenticated, service_role;
revoke all on public.cx_latest_inbound_cache from public, anon, authenticated, service_role;
revoke all on public.cx_draft_readiness_cache from public, anon, authenticated, service_role;

grant select on public.cx_ticket_state to authenticated, service_role;
grant select on public.cx_latest_inbound_cache to authenticated, service_role;
grant select on public.cx_draft_readiness_cache to authenticated, service_role;

create policy cx_ticket_state_staff_read on public.cx_ticket_state
  for select to authenticated
  using ((select public.is_lucky_egg_staff()));

create policy cx_latest_inbound_cache_staff_read on public.cx_latest_inbound_cache
  for select to authenticated
  using ((select public.is_lucky_egg_staff()));

create policy cx_draft_readiness_cache_staff_read on public.cx_draft_readiness_cache
  for select to authenticated
  using ((select public.is_lucky_egg_staff()));

comment on table public.cx_ticket_state is
  'Per-ticket inputs for cx_conversation_state. The view applies the 3-day queued-reply window at read time.';
comment on column public.cx_ticket_state.queue_durable_at is
  'Latest sent, sending, or queued reply on email_hey, shopify_form or wix_mmc_form. Always counts as our reply.';
comment on column public.cx_ticket_state.queue_ephemeral_at is
  'Latest queued reply on any other channel. The view counts it only while queued_at is within 3 days.';
comment on column public.cx_ticket_state.customer_since_close is
  'cx_has_new_customer_since at the last refresh. Used only while status is resolved.';

-- One definition for the backfill and for later single-ticket refreshes.
create function public.cx_ticket_state_rows(p_id uuid default null)
returns table (
  conversation_id uuid,
  last_customer_at timestamptz,
  last_our_message_at timestamptz,
  queue_durable_at timestamptz,
  queue_ephemeral_at timestamptz,
  customer_since_close boolean,
  needs_after_base timestamptz,
  needs_after_ephemeral timestamptz
)
language sql
stable
security invoker
set search_path to ''
as $fn$
  with m as (
    select messages.conversation_id,
      max(messages.sent_at) filter (where messages.direction = 'inbound'::public.cx_direction) as last_customer_at,
      max(messages.sent_at) filter (
        where messages.direction = 'outbound'::public.cx_direction
          and not public.cx_is_internal_outbound(messages.author, messages.body)
      ) as last_our_message_at
    from public.messages
    where p_id is null or messages.conversation_id = p_id
    group by messages.conversation_id
  ), q as (
    select reply_queue.conversation_id,
      max(coalesce(reply_queue.sent_at, reply_queue.sending_at, reply_queue.queued_at)) filter (
        where reply_queue.status = 'sent'::public.cx_send_status
           or reply_queue.status = 'sending'::public.cx_send_status
           or (
             reply_queue.status = 'queued'::public.cx_send_status
             and coalesce(reply_queue.origin::text in ('email_hey', 'shopify_form', 'wix_mmc_form'), false)
           )
      ) as queue_durable_at,
      max(coalesce(reply_queue.sent_at, reply_queue.sending_at, reply_queue.queued_at)) filter (
        where reply_queue.status = 'queued'::public.cx_send_status
          and not coalesce(reply_queue.origin::text in ('email_hey', 'shopify_form', 'wix_mmc_form'), false)
      ) as queue_ephemeral_at
    from public.reply_queue
    where p_id is null or reply_queue.conversation_id = p_id
    group by reply_queue.conversation_id
  ), base as (
    select
      c.id as conversation_id,
      m.last_customer_at,
      m.last_our_message_at,
      q.queue_durable_at,
      q.queue_ephemeral_at,
      greatest(m.last_our_message_at, q.queue_durable_at) as base_at,
      greatest(m.last_our_message_at, q.queue_durable_at, q.queue_ephemeral_at) as both_at,
      case
        when c.status = 'resolved'::public.cx_status
          then public.cx_has_new_customer_since(c.id, coalesce(c.closed_at, c.status_changed_at))
        else false
      end as customer_since_close
    from public.conversations c
    left join m on m.conversation_id = c.id
    left join q on q.conversation_id = c.id
    where c.merged_into is null
      and (p_id is null or c.id = p_id)
  )
  select
    b.conversation_id,
    b.last_customer_at,
    b.last_our_message_at,
    b.queue_durable_at,
    b.queue_ephemeral_at,
    coalesce(b.customer_since_close, false),
    (
      select min(mm.sent_at)
      from public.messages mm
      where mm.conversation_id = b.conversation_id
        and mm.direction = 'inbound'::public.cx_direction
        and (b.base_at is null or mm.sent_at > b.base_at)
    ),
    (
      select min(mm.sent_at)
      from public.messages mm
      where mm.conversation_id = b.conversation_id
        and mm.direction = 'inbound'::public.cx_direction
        and (b.both_at is null or mm.sent_at > b.both_at)
    )
  from base b
$fn$;

revoke all on function public.cx_ticket_state_rows(uuid) from public, anon, authenticated, service_role;

create function public.cx_draft_readiness_row(p_id uuid)
returns table (
  conversation_id uuid,
  notes integer,
  missing_actions text[],
  partial_history boolean,
  attachment_missing boolean,
  drafted_at timestamptz
)
language sql
stable
security invoker
set search_path to ''
as $fn$
  select
    d.conversation_id,
    coalesce((select count(*)::int from regexp_matches(d.body, $re$\[[^\]]*\]$re$, 'g')), 0),
    public.cx_draft_missing_actions(d.conversation_id, d.body),
    exists (
      select 1
      from public.messages s
      where s.conversation_id = d.conversation_id
        and s.direction in ('inbound'::public.cx_direction, 'outbound'::public.cx_direction)
        and s.body like '[Summary by Eggsy%'
        and not exists (
          select 1
          from public.messages v
          where v.conversation_id = s.conversation_id
            and v.direction = s.direction
            and v.body not like '[Summary by Eggsy%'
            and abs(extract(epoch from (v.sent_at - s.sent_at))) < 7200
        )
    ),
    exists (
      select 1
      from public.messages x
      where x.conversation_id = d.conversation_id
        and x.attachment_missing
    ),
    d.drafted_at
  from public.suggested_drafts d
  where d.conversation_id = p_id
    and not d.superseded
$fn$;

revoke all on function public.cx_draft_readiness_row(uuid) from public, anon, authenticated, service_role;

insert into public.cx_ticket_state (
  conversation_id, last_customer_at, last_our_message_at,
  queue_durable_at, queue_ephemeral_at, customer_since_close,
  needs_after_base, needs_after_ephemeral, refreshed_at
)
select
  conversation_id, last_customer_at, last_our_message_at,
  queue_durable_at, queue_ephemeral_at, customer_since_close,
  needs_after_base, needs_after_ephemeral, pg_catalog.now()
from public.cx_ticket_state_rows(null);

insert into public.cx_latest_inbound_cache (
  conversation_id, message_id, language, preview_is_en, preview, customer_at, buyer_name
)
select distinct on (m.conversation_id)
  m.conversation_id,
  m.id,
  m.language,
  (m.language is not null and m.language <> 'en' and nullif(btrim(coalesce(m.body_en, '')), '') is not null),
  left(regexp_replace(split_part(replace(btrim(
    case
      when m.language is not null and m.language <> 'en' and nullif(btrim(coalesce(m.body_en, '')), '') is not null then m.body_en
      else m.body
    end
  ), E'\r', ''), E'\n', 1), '\s+', ' ', 'g'), 160),
  coalesce(m.platform_sent_at, m.sent_at),
  left((regexp_match(coalesce(m.body_raw, ''), $re$You received new messages from\s*:\s*([A-Za-z0-9._]{2,40})$re$, 'i'))[1], 40)
from public.messages m
where m.direction = 'inbound'::public.cx_direction
  and coalesce(m.body, '') !~ $re$^\[Summary by Eggsy$re$
  and length(btrim(coalesce(m.body, ''))) > 0
order by m.conversation_id, coalesce(m.platform_sent_at, m.sent_at) desc, m.id desc;

insert into public.cx_draft_readiness_cache (
  conversation_id, notes, missing_actions, partial_history, attachment_missing, drafted_at
)
select conversation_id, notes, missing_actions, partial_history, attachment_missing, drafted_at
from public.cx_draft_readiness();

do $do$
declare
  n int;
  sample text;
begin
  select count(*) into n
  from public.cx_draft_readiness_cache c
  where not exists (
    select 1
    from public.cx_draft_readiness_row(c.conversation_id) r
    where r.notes = c.notes
      and r.missing_actions is not distinct from c.missing_actions
      and r.partial_history = c.partial_history
      and r.attachment_missing = c.attachment_missing
      and r.drafted_at is not distinct from c.drafted_at
  );
  if n <> 0 then
    raise exception 'draft readiness cache disagrees with cx_draft_readiness() on % tickets', n;
  end if;

  select count(*) into n
  from (
    select conversation_id from public.cx_draft_readiness()
    except
    select conversation_id from public.cx_draft_readiness_cache
  ) d;
  if n <> 0 then
    raise exception 'draft readiness cache is missing % current drafts', n;
  end if;

  select count(*) into n
  from public.cx_latest_inbound v
  full join public.cx_latest_inbound_cache c using (conversation_id)
  where v.conversation_id is null
     or c.conversation_id is null
     or v.customer_at is distinct from c.customer_at;
  if n <> 0 then
    raise exception 'latest inbound cache disagrees with the live view on % tickets', n;
  end if;

  -- The per-ticket refresh must match the set-based backfill.
  select count(*) into n
  from (
    select id
    from public.conversations
    where merged_into is null
    order by md5(id::text)
    limit 40
  ) pick
  join public.cx_ticket_state s on s.conversation_id = pick.id
  join lateral public.cx_ticket_state_rows(pick.id) r on true
  where r.last_customer_at is distinct from s.last_customer_at
     or r.last_our_message_at is distinct from s.last_our_message_at
     or r.queue_durable_at is distinct from s.queue_durable_at
     or r.queue_ephemeral_at is distinct from s.queue_ephemeral_at
     or r.customer_since_close is distinct from s.customer_since_close
     or r.needs_after_base is distinct from s.needs_after_base
     or r.needs_after_ephemeral is distinct from s.needs_after_ephemeral;
  if n <> 0 then
    raise exception 'single-ticket refresh disagrees with the backfill on % of 40 sampled tickets', n;
  end if;
end
$do$;

create schema cx_mig;

create view cx_mig.conversation_state
with (security_invoker = true) as
with open_rows as (
  select
    c.id as conversation_id,
    c.status,
    c.mail_kind,
    c.handled_at,
    s.last_customer_at,
    s.customer_since_close,
    s.needs_after_base,
    s.needs_after_ephemeral,
    s.queue_ephemeral_at,
    greatest(s.last_our_message_at, s.queue_durable_at) as base_at,
    greatest(
      s.last_our_message_at,
      s.queue_durable_at,
      case
        when s.queue_ephemeral_at > (pg_catalog.now() - interval '3 days') then s.queue_ephemeral_at
      end
    ) as last_reply_at
  from public.conversations c
  join public.cx_ticket_state s on s.conversation_id = c.id
  where c.merged_into is null
), shaped as (
  select
    conversation_id,
    status,
    last_customer_at,
    last_reply_at,
    (status = 'resolved'::public.cx_status and not customer_since_close) as closed,
    (
      queue_ephemeral_at is not null
      and queue_ephemeral_at > (pg_catalog.now() - interval '3 days')
      and queue_ephemeral_at >= coalesce(base_at, queue_ephemeral_at)
    ) as eph_counts,
    mail_kind,
    handled_at,
    needs_after_base,
    needs_after_ephemeral
  from open_rows
)
select
  conversation_id,
  status,
  last_customer_at,
  last_reply_at,
  case
    when status = 'ignored'::public.cx_status then 'junk'
    when mail_kind = 'non_cs' and handled_at is not null then 'resolved'
    when mail_kind = 'non_cs' then 'non_cs'
    when closed then 'resolved'
    when last_reply_at is not null and (last_customer_at is null or last_reply_at >= last_customer_at) then 'waiting'
    else 'inbox'
  end as bucket,
  case
    when status <> 'ignored'::public.cx_status
     and mail_kind <> 'non_cs'
     and not closed
     and last_customer_at is not null
     and (last_reply_at is null or last_customer_at > last_reply_at)
    then case when eph_counts then needs_after_ephemeral else needs_after_base end
    else null::timestamptz
  end as needs_reply_since
from shaped
union all
select
  mc.id,
  mc.status,
  null::timestamptz,
  null::timestamptz,
  'merged'::text,
  null::timestamptz
from public.conversations mc
where mc.merged_into is not null;

do $do$
declare
  def text := pg_get_viewdef('cx_mig.conversation_state'::regclass, true);
  n int;
  sample text;
begin
  select count(*) into n
  from (
    select conversation_id, status::text, last_customer_at, last_reply_at, bucket, needs_reply_since
    from public.cx_conversation_state
    except
    select conversation_id, status::text, last_customer_at, last_reply_at, bucket, needs_reply_since
    from cx_mig.conversation_state
    union all
    select conversation_id, status::text, last_customer_at, last_reply_at, bucket, needs_reply_since
    from cx_mig.conversation_state
    except
    select conversation_id, status::text, last_customer_at, last_reply_at, bucket, needs_reply_since
    from public.cx_conversation_state
  ) d;
  if n <> 0 then
    select string_agg(conversation_id::text, ', ') into sample
    from (
      select conversation_id
      from (
        select conversation_id, status::text, last_customer_at, last_reply_at, bucket, needs_reply_since
        from public.cx_conversation_state
        except
        select conversation_id, status::text, last_customer_at, last_reply_at, bucket, needs_reply_since
        from cx_mig.conversation_state
      ) x
      limit 8
    ) s;
    raise exception 'stored inbox state disagrees with cx_conversation_state on % rows (sample %)', n, coalesce(sample, 'none');
  end if;
  execute 'create or replace view public.cx_conversation_state with (security_invoker = true) as ' || def;
end
$do$;

drop schema cx_mig cascade;

comment on view public.cx_conversation_state is
  'Inbox, Waiting, Resolved, junk, non-CS and merged, read from cx_ticket_state. Same rules as before, including a resolved ticket coming back when the customer writes again.';

revoke all on public.cx_conversation_state from public, anon;
grant select on public.cx_conversation_state to authenticated, service_role;

create or replace view public.cx_latest_inbound
with (security_invoker = true) as
select conversation_id, message_id, language, preview_is_en, preview, customer_at, buyer_name
from public.cx_latest_inbound_cache;

comment on view public.cx_latest_inbound is
  'Latest real inbound line and the customer-wrote time, kept on each new or edited message.';

revoke all on public.cx_latest_inbound from public, anon;
grant select on public.cx_latest_inbound to authenticated, service_role;

create or replace function public.cx_draft_readiness()
returns table (
  conversation_id uuid,
  notes integer,
  missing_actions text[],
  partial_history boolean,
  attachment_missing boolean,
  drafted_at timestamp with time zone
)
language sql
stable
security invoker
set search_path to ''
as $fn$
  select conversation_id, notes, missing_actions, partial_history, attachment_missing, drafted_at
  from public.cx_draft_readiness_cache
$fn$;

comment on function public.cx_draft_readiness() is
  'Current draft gaps, read from cx_draft_readiness_cache. Refreshed when the draft, its messages, actions or advice follow-up change.';

revoke all on function public.cx_draft_readiness() from public, anon;
grant execute on function public.cx_draft_readiness() to authenticated, service_role;

create or replace function public.cx_states_json()
returns json
language sql
stable
security invoker
set search_path to ''
as $fn$
  select coalesce(
    json_agg(json_build_array(conversation_id, bucket, last_customer_at, last_reply_at, needs_reply_since)),
    '[]'::json
  )
  from public.cx_conversation_state
$fn$;

comment on function public.cx_states_json() is
  'Every ticket bucket in one call: [conversation_id, bucket, last_customer_at, last_reply_at, needs_reply_since].';

revoke all on function public.cx_states_json() from public, anon;
grant execute on function public.cx_states_json() to authenticated, service_role;

create function public.cx_refresh_conversation_read(p_id uuid)
returns void
language plpgsql
security definer
set search_path to ''
as $fn$
begin
  if p_id is null then
    return;
  end if;

  perform 1 from public.conversations where id = p_id for update;

  delete from public.cx_ticket_state where conversation_id = p_id;
  insert into public.cx_ticket_state (
    conversation_id, last_customer_at, last_our_message_at,
    queue_durable_at, queue_ephemeral_at, customer_since_close,
    needs_after_base, needs_after_ephemeral, refreshed_at
  )
  select
    conversation_id, last_customer_at, last_our_message_at,
    queue_durable_at, queue_ephemeral_at, customer_since_close,
    needs_after_base, needs_after_ephemeral, pg_catalog.now()
  from public.cx_ticket_state_rows(p_id);

  delete from public.cx_latest_inbound_cache where conversation_id = p_id;
  insert into public.cx_latest_inbound_cache (
    conversation_id, message_id, language, preview_is_en, preview, customer_at, buyer_name
  )
  select
    m.conversation_id,
    m.id,
    m.language,
    (m.language is not null and m.language <> 'en' and nullif(btrim(coalesce(m.body_en, '')), '') is not null),
    left(regexp_replace(split_part(replace(btrim(
      case
        when m.language is not null and m.language <> 'en' and nullif(btrim(coalesce(m.body_en, '')), '') is not null then m.body_en
        else m.body
      end
    ), E'\r', ''), E'\n', 1), '\s+', ' ', 'g'), 160),
    coalesce(m.platform_sent_at, m.sent_at),
    left((regexp_match(coalesce(m.body_raw, ''), $re$You received new messages from\s*:\s*([A-Za-z0-9._]{2,40})$re$, 'i'))[1], 40)
  from public.messages m
  where m.conversation_id = p_id
    and m.direction = 'inbound'::public.cx_direction
    and coalesce(m.body, '') !~ $re$^\[Summary by Eggsy$re$
    and length(btrim(coalesce(m.body, ''))) > 0
  order by coalesce(m.platform_sent_at, m.sent_at) desc, m.id desc
  limit 1;

  delete from public.cx_draft_readiness_cache where conversation_id = p_id;
  insert into public.cx_draft_readiness_cache (
    conversation_id, notes, missing_actions, partial_history, attachment_missing, drafted_at
  )
  select conversation_id, notes, missing_actions, partial_history, attachment_missing, drafted_at
  from public.cx_draft_readiness_row(p_id);
end
$fn$;

revoke all on function public.cx_refresh_conversation_read(uuid) from public, anon;
grant execute on function public.cx_refresh_conversation_read(uuid) to authenticated, service_role;

-- Row triggers for drafts and actions run before cx_auto_send_*, which reads readiness.
create function public.trg_cx_refresh_conversation_read()
returns trigger
language plpgsql
security definer
set search_path to ''
as $fn$
begin
  if tg_op = 'DELETE' then
    perform public.cx_refresh_conversation_read(old.conversation_id);
  else
    perform public.cx_refresh_conversation_read(new.conversation_id);
    if tg_op = 'UPDATE' and new.conversation_id is distinct from old.conversation_id then
      perform public.cx_refresh_conversation_read(old.conversation_id);
    end if;
  end if;
  return null;
end
$fn$;

-- Statement triggers for messages, replies and follow-ups refresh each affected
-- ticket once, including when a bulk update touches many rows.
create function public.trg_cx_refresh_new_ids()
returns trigger
language plpgsql
security definer
set search_path to ''
as $fn$
begin
  perform public.cx_refresh_conversation_read(conversation_id)
  from (select distinct conversation_id from new_rows) s;
  return null;
end
$fn$;

create function public.trg_cx_refresh_old_ids()
returns trigger
language plpgsql
security definer
set search_path to ''
as $fn$
begin
  perform public.cx_refresh_conversation_read(conversation_id)
  from (select distinct conversation_id from old_rows) s;
  return null;
end
$fn$;

create function public.trg_cx_refresh_both_ids()
returns trigger
language plpgsql
security definer
set search_path to ''
as $fn$
begin
  perform public.cx_refresh_conversation_read(conversation_id)
  from (
    select conversation_id from new_rows
    union
    select conversation_id from old_rows
  ) s;
  return null;
end
$fn$;

create function public.trg_cx_refresh_conversation_row()
returns trigger
language plpgsql
security definer
set search_path to ''
as $fn$
begin
  if tg_op = 'DELETE' then
    return null;
  end if;
  perform public.cx_refresh_conversation_read(new.id);
  if tg_op = 'UPDATE' and new.id is distinct from old.id then
    perform public.cx_refresh_conversation_read(old.id);
  end if;
  return null;
end
$fn$;

revoke all on function public.trg_cx_refresh_conversation_read() from public, anon;
revoke all on function public.trg_cx_refresh_new_ids() from public, anon;
revoke all on function public.trg_cx_refresh_old_ids() from public, anon;
revoke all on function public.trg_cx_refresh_both_ids() from public, anon;
revoke all on function public.trg_cx_refresh_conversation_row() from public, anon;
grant execute on function public.trg_cx_refresh_conversation_read() to authenticated, service_role;
grant execute on function public.trg_cx_refresh_new_ids() to authenticated, service_role;
grant execute on function public.trg_cx_refresh_old_ids() to authenticated, service_role;
grant execute on function public.trg_cx_refresh_both_ids() to authenticated, service_role;
grant execute on function public.trg_cx_refresh_conversation_row() to authenticated, service_role;

create trigger zzz_cx_refresh_ticket_read_ins
  after insert on public.messages
  referencing new table as new_rows
  for each statement execute function public.trg_cx_refresh_new_ids();

create trigger zzz_cx_refresh_ticket_read_upd
  after update on public.messages
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.trg_cx_refresh_both_ids();

create trigger zzz_cx_refresh_ticket_read_del
  after delete on public.messages
  referencing old table as old_rows
  for each statement execute function public.trg_cx_refresh_old_ids();

create trigger zzzz_cx_refresh_ticket_read_ins
  after insert on public.reply_queue
  referencing new table as new_rows
  for each statement execute function public.trg_cx_refresh_new_ids();

create trigger zzzz_cx_refresh_ticket_read_upd
  after update on public.reply_queue
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.trg_cx_refresh_both_ids();

create trigger zzzz_cx_refresh_ticket_read_del
  after delete on public.reply_queue
  referencing old table as old_rows
  for each statement execute function public.trg_cx_refresh_old_ids();

create trigger zzz_cx_refresh_ticket_read
  after insert or update of status, status_changed_at, closed_at, merged_into
  on public.conversations
  for each row execute function public.trg_cx_refresh_conversation_row();

create trigger cx_aa_refresh_draft_readiness
  after insert or update or delete on public.suggested_drafts
  for each row execute function public.trg_cx_refresh_conversation_read();

create trigger cx_aa_refresh_draft_readiness
  after insert or update or delete on public.cx_actions
  for each row execute function public.trg_cx_refresh_conversation_read();

create trigger zzz_cx_refresh_draft_readiness_ins
  after insert on public.cx_followups
  referencing new table as new_rows
  for each statement execute function public.trg_cx_refresh_new_ids();

create trigger zzz_cx_refresh_draft_readiness_upd
  after update on public.cx_followups
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.trg_cx_refresh_both_ids();

create trigger zzz_cx_refresh_draft_readiness_del
  after delete on public.cx_followups
  referencing old table as old_rows
  for each statement execute function public.trg_cx_refresh_old_ids();

analyze public.cx_ticket_state;
analyze public.cx_latest_inbound_cache;
analyze public.cx_draft_readiness_cache;

notify pgrst, 'reload schema';
