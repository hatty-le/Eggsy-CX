-- TikTok Shop goodwill vouchers.
-- Shopify codes in cx_discount_codes do not work on TikTok. Each shop already has a
-- seller-funded Chat Voucher named "Goodwill 20% - CS only". Staff request it here.
-- The browser poster sends the voucher card with the linked reply. This migration
-- does not change who can queue a reply, and it does not call cx_auto_send_*.

create table public.cx_voucher_requests (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  origin text not null,
  voucher_name text not null default 'Goodwill 20% - CS only',
  requested_by text,
  requested_at timestamptz not null default now(),
  reply_queue_id uuid references public.reply_queue(id) on delete set null,
  status text not null default 'pending',
  sent_at timestamptz,
  error text,
  constraint cx_voucher_requests_status_check
    check (status in ('pending', 'sent', 'failed', 'cancelled')),
  constraint cx_voucher_requests_origin_tiktok
    check (origin like 'tiktok%'),
  constraint cx_voucher_requests_voucher_name_not_blank
    check (length(btrim(voucher_name)) > 0)
);

comment on table public.cx_voucher_requests is
  'One staff request for the TikTok Chat Voucher "Goodwill 20% - CS only". One pending row per conversation. The browser poster sends the card with the linked reply_queue row, then sets status to sent or failed. Does not use cx_discount_codes.';

create index cx_voucher_requests_conversation_idx
  on public.cx_voucher_requests (conversation_id, requested_at desc);

create unique index cx_voucher_requests_one_pending_idx
  on public.cx_voucher_requests (conversation_id)
  where status = 'pending';

create index cx_voucher_requests_reply_queue_idx
  on public.cx_voucher_requests (reply_queue_id)
  where reply_queue_id is not null;

alter table public.cx_voucher_requests enable row level security;
alter table public.cx_voucher_requests force row level security;

revoke all on public.cx_voucher_requests from public, anon, authenticated;
grant select on public.cx_voucher_requests to authenticated;
grant select, insert, update, delete on public.cx_voucher_requests to service_role;

create policy cx_voucher_requests_staff_select
  on public.cx_voucher_requests
  for select
  to authenticated
  using ((select public.is_lucky_egg_staff()));

-- Staff request. A second press while one is still pending returns that row
-- and does not add another internal note.
create or replace function public.cx_request_tiktok_voucher(p_conversation_id uuid)
returns table (
  id uuid,
  conversation_id uuid,
  origin text,
  voucher_name text,
  requested_by text,
  requested_at timestamptz,
  reply_queue_id uuid,
  status text,
  sent_at timestamptz,
  error text,
  already_pending boolean
)
language plpgsql
security definer
set search_path to ''
as $fn$
#variable_conflict use_column
declare
  who text;
  conv_id uuid;
  o text;
  existing public.cx_voucher_requests%rowtype;
  inserted boolean := false;
  rid uuid;
begin
  who := lower(nullif((select auth.jwt()) ->> 'email', ''));
  if who is null or coalesce((select auth.jwt()) ->> 'role', '') <> 'authenticated' then
    raise exception 'cx_request_tiktok_voucher: sign in to request a TikTok voucher'
      using errcode = 'insufficient_privilege';
  end if;
  if not public.is_lucky_egg_staff() then
    raise exception 'cx_request_tiktok_voucher: Lucky Egg staff only'
      using errcode = 'insufficient_privilege';
  end if;

  conv_id := public.cx_conversation_root(p_conversation_id);
  select c.origin::text into o
    from public.conversations c
   where c.id = conv_id;
  if not found then
    raise exception 'cx_request_tiktok_voucher: conversation % not found', p_conversation_id
      using errcode = 'no_data_found';
  end if;
  if o not like 'tiktok%' then
    raise exception 'cx_request_tiktok_voucher: only TikTok Shop tickets can request this voucher'
      using errcode = 'check_violation';
  end if;

  -- EXECUTE so the return-column name conversation_id is not substituted into ON CONFLICT.
  begin
    execute $q$
      insert into public.cx_voucher_requests (conversation_id, origin, voucher_name, requested_by)
      values ($1, $2, 'Goodwill 20% - CS only', $3)
      on conflict (conversation_id) where status = 'pending' do nothing
      returning *
    $q$
    into strict existing
    using conv_id, o, who;
    inserted := true;
  exception
    when no_data_found then
      inserted := false;
  end;

  if not inserted then
    select v.* into existing
      from public.cx_voucher_requests v
     where v.conversation_id = conv_id
       and v.status = 'pending';
    if not found then
      raise exception 'cx_request_tiktok_voucher: could not record the voucher request'
        using errcode = 'internal_error';
    end if;
  else
    perform public.cx_log_action_note(
      conv_id,
      'TikTok goodwill voucher requested by ' || who,
      'note:tiktok-voucher:' || existing.id::text
    );
  end if;

  rid := existing.id;
  id := rid;
  conversation_id := existing.conversation_id;
  origin := existing.origin;
  voucher_name := existing.voucher_name;
  requested_by := existing.requested_by;
  requested_at := existing.requested_at;
  reply_queue_id := existing.reply_queue_id;
  status := existing.status;
  sent_at := existing.sent_at;
  error := existing.error;
  already_pending := not inserted;
  return next;
end
$fn$;

comment on function public.cx_request_tiktok_voucher(uuid) is
  'Records one pending TikTok goodwill voucher for the conversation (the merged root). Pressing again returns that pending row. Adds the internal note only on the first request. Does not consume cx_discount_codes and does not queue a reply.';

revoke all on function public.cx_request_tiktok_voucher(uuid) from public, anon;
grant execute on function public.cx_request_tiktok_voucher(uuid) to authenticated;

-- When a reply is queued, attach the pending voucher to that reply_queue row.
-- Cancelled or failed replies do not keep the link, so the next queued reply gets it.
-- This does not decide whether the reply may be queued.
create or replace function public.cx_voucher_link_reply_queue()
returns trigger
language plpgsql
security definer
set search_path to ''
as $fn$
begin
  if new.status::text is distinct from 'queued' then
    return null;
  end if;
  update public.cx_voucher_requests v
     set reply_queue_id = new.id
   where v.status = 'pending'
     and v.origin like 'tiktok%'
     and public.cx_conversation_root(v.conversation_id) = new.conversation_id
     and (
       v.reply_queue_id is null
       or exists (
         select 1
           from public.reply_queue q
          where q.id = v.reply_queue_id
            and q.status::text in ('cancelled', 'failed')
       )
     );
  return null;
end
$fn$;

comment on function public.cx_voucher_link_reply_queue() is
  'After a reply_queue insert, sets reply_queue_id on the conversation''s pending TikTok voucher request. Does not change queue rules.';

revoke all on function public.cx_voucher_link_reply_queue() from public, anon, authenticated, service_role;

drop trigger if exists cx_voucher_link_on_reply on public.reply_queue;
create trigger cx_voucher_link_on_reply
  after insert on public.reply_queue
  for each row
  execute function public.cx_voucher_link_reply_queue();

notify pgrst, 'reload schema';
