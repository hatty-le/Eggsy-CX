-- TikTok Shop refunds, returns, replacements and the 20% voucher.
-- Hatty applies this after 20261130193000_cx_tiktok_voucher_requests.sql.
-- It does not deploy an Edge Function, set a secret, or change cx_auto_send_*.
-- The existing actions edge function is not changed.

-- Tokens and shop_cipher. service_role only. RLS is on and forced, with no
-- policy for anon or authenticated, so the Data API cannot read the tokens.
create table public.cx_tiktok_auth (
  shop text primary key,
  access_token text,
  refresh_token text,
  access_expires_at timestamptz,
  refresh_expires_at timestamptz,
  shop_cipher text,
  shop_id text,
  open_id text,
  seller_name text,
  seller_region text,
  last_coupon_send_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint cx_tiktok_auth_shop_check check (shop in ('global', 'us'))
);

comment on table public.cx_tiktok_auth is
  'TikTok Shop access and refresh tokens for the global (UK) app and the US app. service_role only. Never select this from the browser.';

alter table public.cx_tiktok_auth enable row level security;
alter table public.cx_tiktok_auth force row level security;

revoke all on public.cx_tiktok_auth from public, anon, authenticated;
grant select, insert, update, delete on public.cx_tiktok_auth to service_role;

-- Chat voucher ids the shop function can send. Staff may read. service_role writes.
create table public.cx_tiktok_vouchers (
  id bigint generated always as identity primary key,
  shop text not null,
  coupon_id text not null,
  title text,
  status text,
  checked_at timestamptz,
  constraint cx_tiktok_vouchers_shop_check check (shop in ('tiktok_uk', 'tiktok_us')),
  constraint cx_tiktok_vouchers_shop_coupon unique (shop, coupon_id)
);

comment on table public.cx_tiktok_vouchers is
  'TikTok Chat vouchers (display_type CHAT, status ONGOING) recorded for the UK and US shops.';

alter table public.cx_tiktok_vouchers enable row level security;
alter table public.cx_tiktok_vouchers force row level security;

revoke all on public.cx_tiktok_vouchers from public, anon, authenticated;
grant select on public.cx_tiktok_vouchers to authenticated;
grant select, insert, update, delete on public.cx_tiktok_vouchers to service_role;
grant usage, select on sequence public.cx_tiktok_vouchers_id_seq to service_role;

create policy cx_tiktok_vouchers_staff_select
  on public.cx_tiktok_vouchers
  for select
  to authenticated
  using ((select public.is_lucky_egg_staff()));

create index if not exists cx_actions_tiktok_return_id_idx
  on public.cx_actions ((details->>'return_id'))
  where coalesce(details->>'return_id', '') <> '';

create index if not exists cx_actions_goodwill_voucher_idx
  on public.cx_actions ((details->>'voucher_request_id'))
  where type = 'follow_up' and details->>'kind' = 'goodwill_voucher';

-- The first successful voucher request also becomes a pending follow-up,
-- so it shows under Actions and on the RRR page. A repeat press does not
-- add a second row. The poster sets the request to sent; that marks the
-- action done. This does not queue a reply and does not call cx_auto_send_*.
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
    insert into public.cx_actions (conversation_id, type, status, details, created_by)
    select conv_id, 'follow_up', 'pending', jsonb_build_object(
      'kind', 'goodwill_voucher',
      'voucher_request_id', existing.id,
      'voucher_name', existing.voucher_name,
      'customer_confirmed_at', now(),
      'confirmed_by', who,
      'source_origin', o,
      'description', 'Send the TikTok goodwill voucher (20%)',
      'owner_team', 'cx'
    ), who
    where not exists (
      select 1
        from public.cx_actions a
       where a.type = 'follow_up'
         and a.details->>'kind' = 'goodwill_voucher'
         and a.details->>'voucher_request_id' = existing.id::text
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
  'Records one pending TikTok goodwill voucher and a pending follow_up action (details.kind goodwill_voucher). Pressing again returns the pending request and does not add another action. Does not consume cx_discount_codes and does not queue a reply.';

revoke all on function public.cx_request_tiktok_voucher(uuid) from public, anon;
grant execute on function public.cx_request_tiktok_voucher(uuid) to authenticated;

-- The browser poster sets cx_voucher_requests.status to sent. That closes the action.
create or replace function public.cx_tiktok_voucher_action_done()
returns trigger
language plpgsql
security definer
set search_path to ''
as $fn$
begin
  if new.status is distinct from 'sent' or old.status is not distinct from 'sent' then
    return new;
  end if;
  update public.cx_actions a
     set status = 'done',
         completed_at = coalesce(a.completed_at, now()),
         updated_at = now(),
         details = a.details || jsonb_build_object('voucher_request_status', 'sent')
   where a.type = 'follow_up'
     and a.details->>'kind' = 'goodwill_voucher'
     and a.details->>'voucher_request_id' = new.id::text
     and a.status in ('pending', 'created');
  return new;
end
$fn$;

comment on function public.cx_tiktok_voucher_action_done() is
  'When a TikTok voucher request is marked sent, the matching goodwill_voucher follow_up is marked done.';

revoke all on function public.cx_tiktok_voucher_action_done() from public, anon, authenticated;
grant execute on function public.cx_tiktok_voucher_action_done() to service_role;

drop trigger if exists cx_tiktok_voucher_action_done on public.cx_voucher_requests;
create trigger cx_tiktok_voucher_action_done
  after update of status on public.cx_voucher_requests
  for each row
  execute function public.cx_tiktok_voucher_action_done();

notify pgrst, 'reload schema';
