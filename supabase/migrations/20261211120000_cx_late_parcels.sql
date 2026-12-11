-- Late parcel check (Hatty, 11 Dec 2026).
-- The late-parcels edge function looks at Shopify orders every morning and opens a red ticket with a
-- held heads-up draft when a parcel is past its expected date (plus grace) or the carrier reports a problem.
create table if not exists public.cx_late_parcels (
  id uuid primary key default gen_random_uuid(),
  fulfillment_id text not null unique,
  order_id text not null,
  order_name text,
  conversation_id uuid references public.conversations (id) on delete set null,
  channel text not null default 'shopify',
  country text,
  carrier text,
  tracking_number text,
  tracking_url text,
  shipped_at timestamptz,
  due_at timestamptz,
  due_source text,
  display_status text,
  reason text check (reason in ('late', 'problem')),
  flagged_at timestamptz not null default now()
);
create index if not exists cx_late_parcels_order_idx on public.cx_late_parcels (order_id);
create index if not exists cx_late_parcels_conv_idx on public.cx_late_parcels (conversation_id);
comment on table public.cx_late_parcels is 'One row per parcel Eggsy flagged as late before the customer wrote in (late-parcels edge function).';
alter table public.cx_late_parcels enable row level security;
drop policy if exists cx_late_parcels_staff_read on public.cx_late_parcels;
create policy cx_late_parcels_staff_read on public.cx_late_parcels for select to authenticated
  using ((select public.is_lucky_egg_staff()));
revoke all on public.cx_late_parcels from anon;

insert into public.cx_settings (key, value, updated_at, updated_by) values
  ('late_parcel_enabled', '1'::jsonb, now(), 'hatty-2026-12-11'),
  ('late_parcel_grace_days', '1'::jsonb, now(), 'hatty-2026-12-11'),
  ('late_parcel_max_age_days', '21'::jsonb, now(), 'hatty-2026-12-11'),
  ('late_parcel_max_per_run', '40'::jsonb, now(), 'hatty-2026-12-11')
on conflict (key) do nothing;

create or replace function public.cx_late_parcels_call(p_payload jsonb default '{}'::jsonb)
 returns bigint
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare s text; rid bigint;
begin
  select decrypted_secret into s from vault.decrypted_secrets where name = 'eggsy_email_hook_secret';
  if s is null then return null; end if;
  select net.http_post(
    url := 'https://xodkbmtylftfmnxfnxxf.supabase.co/functions/v1/late-parcels',
    body := p_payload,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-eggsy-hook', s),
    timeout_milliseconds := 120000) into rid;
  return rid;
end $function$;
revoke all on function public.cx_late_parcels_call(jsonb) from public, anon, authenticated;
