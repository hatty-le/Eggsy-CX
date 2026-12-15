-- Game issues (Hatty, 15 Dec 2026).
-- A card per game (with its Shopify picture) on /games/. Each game's page lists the issues customers mention
-- (e.g. Murder in the Vatican: "Phone passcode" 6), counted once per customer ticket, with a status:
-- new (logged, not yet passed on), sent (passed to the game team), fixed (corrected in the product).

create table if not exists public.cx_games (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  family text,                         -- e.g. 'Murder Mystery Case', 'Party games'
  image_url text,
  shopify_product_id text unique,
  sku text,
  aliases text[] not null default '{}', -- other names customers use ("Vatican", "MMC Vatican")
  hidden boolean not null default false,
  sort int not null default 100,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.cx_game_issues (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.cx_games(id) on delete cascade,
  label text not null,                 -- short, reusable: "Phone passcode", "Missing microphone"
  description text,                    -- what customers actually say is wrong
  status text not null default 'new' check (status in ('new', 'sent', 'fixed')),
  status_changed_at timestamptz,
  status_changed_by text,
  notes text,
  created_by text,
  created_at timestamptz not null default now()
);
create unique index if not exists cx_game_issues_label_uq on public.cx_game_issues (game_id, lower(label));

create table if not exists public.cx_game_issue_mentions (
  id uuid primary key default gen_random_uuid(),
  issue_id uuid not null references public.cx_game_issues(id) on delete cascade,
  conversation_id uuid references public.conversations(id) on delete set null,
  followup_id uuid,
  quote text,
  mentioned_at timestamptz not null default now(),
  added_by text,
  created_at timestamptz not null default now()
);
-- One mention per customer ticket per issue.
create unique index if not exists cx_game_issue_mentions_conv_uq on public.cx_game_issue_mentions (issue_id, conversation_id) where conversation_id is not null;
create index if not exists cx_game_issue_mentions_issue_idx on public.cx_game_issue_mentions (issue_id, mentioned_at desc);

alter table public.cx_games enable row level security;
alter table public.cx_game_issues enable row level security;
alter table public.cx_game_issue_mentions enable row level security;
drop policy if exists cx_games_staff_read on public.cx_games;
create policy cx_games_staff_read on public.cx_games for select using ((select public.is_lucky_egg_staff()));
drop policy if exists cx_games_staff_update on public.cx_games;
create policy cx_games_staff_update on public.cx_games for update using ((select public.is_lucky_egg_staff()));
drop policy if exists cx_game_issues_staff_read on public.cx_game_issues;
create policy cx_game_issues_staff_read on public.cx_game_issues for select using ((select public.is_lucky_egg_staff()));
drop policy if exists cx_game_issue_mentions_staff_read on public.cx_game_issue_mentions;
create policy cx_game_issue_mentions_staff_read on public.cx_game_issue_mentions for select using ((select public.is_lucky_egg_staff()));

-- Counts per game (for the cards) and per issue (for the game page).
create or replace view public.cx_game_issue_counts with (security_invoker = true) as
select i.id as issue_id, i.game_id, i.label, i.description, i.status, i.status_changed_at, i.status_changed_by, i.notes, i.created_at,
       count(m.id)::int as mentions,
       count(m.id) filter (where m.mentioned_at > now() - interval '30 days')::int as mentions_30d,
       max(m.mentioned_at) as last_mentioned_at
  from public.cx_game_issues i
  left join public.cx_game_issue_mentions m on m.issue_id = i.id
 group by i.id;

create or replace view public.cx_game_cards with (security_invoker = true) as
select g.*, coalesce(s.issues, 0) as issues, coalesce(s.open_issues, 0) as open_issues,
       coalesce(s.mentions, 0) as mentions, coalesce(s.new_issues, 0) as new_issues, s.last_mentioned_at
  from public.cx_games g
  left join (
    select game_id, count(*)::int issues, count(*) filter (where status <> 'fixed')::int open_issues,
           count(*) filter (where status = 'new')::int new_issues, sum(mentions)::int mentions, max(last_mentioned_at) last_mentioned_at
      from public.cx_game_issue_counts group by game_id
  ) s on s.game_id = g.id;

-- Log one customer's mention of an issue. Reuses an existing issue with the same label (case-insensitive);
-- creates it otherwise. Safe to call twice for the same ticket. Used by staff (page) and by the drafter.
create or replace function public.cx_log_game_issue(p_game text, p_label text, p_conversation_id uuid default null,
  p_quote text default null, p_description text default null, p_mentioned_at timestamptz default null, p_followup_id uuid default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  who text := coalesce(nullif(lower(coalesce(auth.jwt() ->> 'email', '')), ''), 'eggsy');
  g uuid; i uuid; lbl text := btrim(regexp_replace(coalesce(p_label, ''), '\s+', ' ', 'g'));
begin
  if coalesce(auth.jwt() ->> 'role', '') = 'authenticated' and not public.is_lucky_egg_staff() then raise exception 'not allowed'; end if;
  if lbl = '' then raise exception 'Give the issue a short name.'; end if;
  lbl := upper(left(lbl, 1)) || substr(lbl, 2);
  select id into g from public.cx_games
   where slug = lower(btrim(p_game)) or lower(name) = lower(btrim(p_game)) or lower(btrim(p_game)) = any (select lower(a) from unnest(aliases) a)
   order by hidden, sort limit 1;
  if g is null then raise exception 'No game called "%". Use the name shown on the Game issues page.', p_game; end if;
  insert into public.cx_game_issues (game_id, label, description, created_by)
  values (g, lbl, nullif(btrim(coalesce(p_description, '')), ''), who)
  on conflict (game_id, lower(label)) do update set description = coalesce(public.cx_game_issues.description, excluded.description)
  returning id into i;
  insert into public.cx_game_issue_mentions (issue_id, conversation_id, followup_id, quote, mentioned_at, added_by)
  values (i, p_conversation_id, p_followup_id, nullif(left(btrim(coalesce(p_quote, '')), 500), ''), coalesce(p_mentioned_at, now()), who)
  on conflict (issue_id, conversation_id) where conversation_id is not null do nothing;
  return i;
end $function$;
revoke all on function public.cx_log_game_issue(text, text, uuid, text, text, timestamptz, uuid) from public, anon;
grant execute on function public.cx_log_game_issue(text, text, uuid, text, text, timestamptz, uuid) to authenticated;

create or replace function public.cx_set_game_issue(p_issue uuid, p_status text default null, p_label text default null, p_notes text default null)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare who text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if not public.is_lucky_egg_staff() then raise exception 'not allowed'; end if;
  if p_status is not null and p_status not in ('new', 'sent', 'fixed') then raise exception 'bad status'; end if;
  update public.cx_game_issues
     set status = coalesce(p_status, status),
         status_changed_at = case when p_status is not null and p_status <> status then now() else status_changed_at end,
         status_changed_by = case when p_status is not null and p_status <> status then who else status_changed_by end,
         label = coalesce(nullif(btrim(p_label), ''), label),
         notes = case when p_notes is null then notes else nullif(btrim(p_notes), '') end
   where id = p_issue;
end $function$;
revoke all on function public.cx_set_game_issue(uuid, text, text, text) from public, anon;
grant execute on function public.cx_set_game_issue(uuid, text, text, text) to authenticated;

-- Merge two issues that are really the same thing (moves the mentions, deletes the duplicate).
create or replace function public.cx_merge_game_issue(p_from uuid, p_into uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if not public.is_lucky_egg_staff() then raise exception 'not allowed'; end if;
  if p_from = p_into then return; end if;
  if (select game_id from public.cx_game_issues where id = p_from) is distinct from (select game_id from public.cx_game_issues where id = p_into) then
    raise exception 'Both issues must be on the same game.';
  end if;
  insert into public.cx_game_issue_mentions (issue_id, conversation_id, followup_id, quote, mentioned_at, added_by)
  select p_into, conversation_id, followup_id, quote, mentioned_at, added_by from public.cx_game_issue_mentions where issue_id = p_from
  on conflict (issue_id, conversation_id) where conversation_id is not null do nothing;
  delete from public.cx_game_issues where id = p_from;
end $function$;
revoke all on function public.cx_merge_game_issue(uuid, uuid) from public, anon;
grant execute on function public.cx_merge_game_issue(uuid, uuid) to authenticated;

-- Calls the game-catalog edge function (Shopify products -> cx_games) from SQL. Database only.
create or replace function public.cx_game_catalog_call(p_payload jsonb)
 returns bigint language plpgsql security definer set search_path to ''
as $$
declare s text; rid bigint;
begin
  select decrypted_secret into s from vault.decrypted_secrets where name = 'eggsy_email_hook_secret';
  if s is null then return null; end if;
  select net.http_post(url := 'https://xodkbmtylftfmnxfnxxf.supabase.co/functions/v1/game-catalog', body := p_payload,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-eggsy-hook', s), timeout_milliseconds := 60000) into rid;
  return rid;
end $$;
revoke all on function public.cx_game_catalog_call(jsonb) from public, anon, authenticated;
-- 15 Dec 2026: 92 games loaded from Shopify (one per base SKU, deals/bundles/regional copies left out) and
-- 212 past product_fault/feedback follow-ups sorted into 48 issues with cx_log_game_issue.
