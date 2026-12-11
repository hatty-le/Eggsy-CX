-- Late delivery tracker (Hatty, 11 Dec 2026).
-- Every late or problem parcel goes on the tracker. Only parcels 2+ working days past their expected date,
-- or with a carrier problem, get a red ticket and a held heads-up draft. Parcels only 1 working day behind
-- sit on the tracker as "watching" with no action; the morning check opens a ticket if they slip further.
alter table public.cx_late_parcels
  add column if not exists status text not null default 'ticket',
  add column if not exists working_days_late int,
  add column if not exists customer_email text,
  add column if not exists first_name text,
  add column if not exists city text,
  add column if not exists last_event text,
  add column if not exists why text,
  add column if not exists delivered_at timestamptz,
  add column if not exists last_checked_at timestamptz,
  add column if not exists ticket_opened_at timestamptz,
  add column if not exists closed_by text,
  add column if not exists closed_at timestamptz,
  add column if not exists note text;

alter table public.cx_late_parcels drop constraint if exists cx_late_parcels_status_check;
alter table public.cx_late_parcels add constraint cx_late_parcels_status_check
  check (status in ('watching', 'ticket', 'in_touch', 'delivered', 'closed'));

comment on table public.cx_late_parcels is 'Late delivery tracker: every Shopify parcel past its expected date or with a carrier problem (late-parcels edge function). status: watching = 1 working day late, no action; ticket = red ticket opened; in_touch = customer already wrote in; delivered; closed = dismissed by a person.';

create index if not exists cx_late_parcels_status_idx on public.cx_late_parcels (status);

insert into public.cx_settings (key, value, updated_at, updated_by) values
  ('late_parcel_ticket_after_days', '2'::jsonb, now(), 'hatty-2026-12-11')
on conflict (key) do nothing;

-- Staff can close a row, mark it delivered (e.g. customer confirmed it arrived) or reopen it, with an optional note.
create or replace function public.cx_late_parcel_set(p_id uuid, p_status text, p_note text default null)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare who text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if not public.is_lucky_egg_staff() then raise exception 'not allowed'; end if;
  -- 'open' puts a closed row back: ticket if one was opened, otherwise watching.
  if p_status not in ('closed', 'delivered', 'open') then raise exception 'bad status'; end if;
  update public.cx_late_parcels
     set status = case when p_status <> 'open' then p_status when conversation_id is not null then 'ticket' else 'watching' end,
         note = coalesce(nullif(trim(p_note), ''), note),
         closed_by = case when p_status in ('closed', 'delivered') then who else null end,
         closed_at = case when p_status in ('closed', 'delivered') then now() else null end
   where id = p_id;
end $function$;
revoke all on function public.cx_late_parcel_set(uuid, text, text) from public, anon;
grant execute on function public.cx_late_parcel_set(uuid, text, text) to authenticated;
