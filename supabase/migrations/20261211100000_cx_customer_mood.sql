-- Customer mood and root causes (Hatty, 11 Dec 2026).
-- 'na' = not a customer message or nothing to judge (pitch, empty form); left out of the percentages.
-- Every customer message gets a mood (happy / neutral / unhappy) and, when unhappy, one reason
-- from a fixed list. Labels come from Eggsy's hourly labelling task (Claude); staff can correct them.
-- Root-cause actions are logged against a reason so the trend can be read against what we changed.

-- 1. Mood on customer messages ------------------------------------------------
alter table public.messages
  add column if not exists sentiment text,
  add column if not exists unhappy_reason text,
  add column if not exists sentiment_by text,
  add column if not exists sentiment_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'messages_sentiment_check') then
    alter table public.messages add constraint messages_sentiment_check
      check (sentiment is null or sentiment in ('happy', 'neutral', 'unhappy', 'na'));
  end if;
end $$;

comment on column public.messages.sentiment is 'Customer messages only: happy, neutral or unhappy. Set by Eggsy''s labelling task or corrected by staff (sentiment_by).';
comment on column public.messages.unhappy_reason is 'Key from cx_unhappy_reasons, only when sentiment = unhappy.';

create index if not exists messages_sentiment_todo_idx on public.messages (sent_at desc)
  where direction = 'inbound' and sentiment is null;
create index if not exists messages_sentiment_done_idx on public.messages (sent_at)
  where direction = 'inbound' and sentiment is not null;

-- 2. Fixed list of reasons ----------------------------------------------------
create table if not exists public.cx_unhappy_reasons (
  key text primary key,
  label text not null,
  hint text,
  sort int not null default 100
);
alter table public.cx_unhappy_reasons enable row level security;
drop policy if exists cx_unhappy_reasons_staff_read on public.cx_unhappy_reasons;
create policy cx_unhappy_reasons_staff_read on public.cx_unhappy_reasons for select to authenticated
  using ((select public.is_lucky_egg_staff()));
revoke all on public.cx_unhappy_reasons from anon;

insert into public.cx_unhappy_reasons (key, label, hint, sort) values
  ('late',          'Late or not arrived',       'Parcel late, lost, stuck, delivered elsewhere, no tracking movement', 10),
  ('damaged',       'Damaged or broken',         'Arrived damaged, or a part does not work (headphones, snout, mic)', 20),
  ('missing_parts', 'Missing parts',             'Cards, tokens, pieces or items missing from the box or order', 30),
  ('wrong_item',    'Wrong item',                'Wrong game, edition, language or quantity received', 40),
  ('quality',       'Quality or value',          'Disappointed with the game itself, feels cheap, not worth the price', 50),
  ('slow_reply',    'Slow reply from us',        'Annoyed at waiting for us, chasing, no response', 60),
  ('refund_return', 'Refund or return hassle',   'Refund late or refused, return process, charges', 70),
  ('confusion',     'Rules or product confusion','Cannot understand rules or how something works, misleading listing', 80),
  ('other',         'Other',                     'Anything else', 90)
on conflict (key) do update set label = excluded.label, hint = excluded.hint, sort = excluded.sort;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'messages_unhappy_reason_fk') then
    alter table public.messages add constraint messages_unhappy_reason_fk
      foreign key (unhappy_reason) references public.cx_unhappy_reasons (key);
  end if;
end $$;

-- 3. Root-cause actions -------------------------------------------------------
create table if not exists public.cx_root_cause_actions (
  id uuid primary key default gen_random_uuid(),
  reason text not null references public.cx_unhappy_reasons (key),
  title text not null,
  owner text,
  status text not null default 'planned' check (status in ('planned', 'in_progress', 'done', 'dropped')),
  started_on date,
  finished_on date,
  notes text,
  link text,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
comment on table public.cx_root_cause_actions is 'What Lucky Egg is doing to stop a type of customer unhappiness. Shown on the Customer mood page against the reason''s weekly trend.';
alter table public.cx_root_cause_actions enable row level security;
drop policy if exists cx_rca_staff_all on public.cx_root_cause_actions;
create policy cx_rca_staff_all on public.cx_root_cause_actions for all to authenticated
  using ((select public.is_lucky_egg_staff())) with check ((select public.is_lucky_egg_staff()));
revoke all on public.cx_root_cause_actions from anon;
grant select, insert, update, delete on public.cx_root_cause_actions to authenticated;

-- 4. Set or correct a mood ----------------------------------------------------
create or replace function public.cx_set_sentiment(p_message uuid, p_sentiment text, p_reason text default null)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  who text := lower(coalesce((select auth.jwt()) ->> 'email', 'eggsy'));
  r text := nullif(p_reason, '');
begin
  if jwt_role = 'anon' or (jwt_role = 'authenticated' and not public.is_lucky_egg_staff()) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  if p_sentiment is not null and p_sentiment not in ('happy', 'neutral', 'unhappy', 'na') then
    raise exception 'sentiment must be happy, neutral, unhappy or na';
  end if;
  if p_sentiment = 'unhappy' and r is null then r := 'other'; end if;
  if p_sentiment is distinct from 'unhappy' then r := null; end if;
  update public.messages
     set sentiment = p_sentiment, unhappy_reason = r, sentiment_by = who, sentiment_at = now()
   where id = p_message and direction = 'inbound';
  if not found then raise exception 'not a customer message'; end if;
  return jsonb_build_object('ok', true, 'sentiment', p_sentiment, 'reason', r, 'by', who);
end $function$;
revoke all on function public.cx_set_sentiment(uuid, text, text) from public, anon;
grant execute on function public.cx_set_sentiment(uuid, text, text) to authenticated, service_role;

-- 5. Weekly numbers for the Customer mood page ---------------------------------
-- Counts customer messages on customer-service tickets (not junk, not non-customer email, not merged away).
create or replace function public.cx_mood_weekly(p_weeks int default 12)
 returns table (week date, happy int, neutral int, unhappy int, labelled int, unlabelled int, reasons jsonb)
 language sql
 stable
 security invoker
 set search_path to ''
as $function$
  with w as (
    select generate_series(date_trunc('week', now() at time zone 'Europe/London')::date - (greatest(p_weeks, 1) - 1) * 7,
                           date_trunc('week', now() at time zone 'Europe/London')::date, interval '7 days')::date as week
  ), m as (
    select date_trunc('week', m.sent_at at time zone 'Europe/London')::date as week, m.sentiment, m.unhappy_reason
      from public.messages m
      join public.conversations c on c.id = m.conversation_id
     where m.direction = 'inbound'
       and c.mail_kind = 'cs' and c.status <> 'ignored' and c.merged_into is null
       and m.sent_at >= (select min(week) from w)
  )
  select w.week,
         count(*) filter (where m.sentiment = 'happy')::int,
         count(*) filter (where m.sentiment = 'neutral')::int,
         count(*) filter (where m.sentiment = 'unhappy')::int,
         count(*) filter (where m.sentiment in ('happy', 'neutral', 'unhappy'))::int,
         count(*) filter (where m.week is not null and m.sentiment is null)::int,
         coalesce((select jsonb_object_agg(x.unhappy_reason, x.n) from (
             select m2.unhappy_reason, count(*) n from m m2
              where m2.week = w.week and m2.sentiment = 'unhappy' group by 1) x), '{}'::jsonb)
    from w left join m on m.week = w.week
   group by w.week
   order by w.week
$function$;
grant execute on function public.cx_mood_weekly(int) to authenticated;

-- Did tickets that started unhappy end up better? By the week the ticket's first labelled message came in.
create or replace function public.cx_mood_turnaround(p_weeks int default 12)
 returns table (week date, started_unhappy int, ended_better int, still_unhappy int)
 language sql
 stable
 security invoker
 set search_path to ''
as $function$
  with t as (
    select m.conversation_id,
           (array_agg(m.sentiment order by m.sent_at))[1] as first_mood,
           (array_agg(m.sentiment order by m.sent_at desc))[1] as last_mood,
           min(m.sent_at) as first_at,
           count(*) as n
      from public.messages m
      join public.conversations c on c.id = m.conversation_id
     where m.direction = 'inbound' and m.sentiment in ('happy', 'neutral', 'unhappy')
       and c.mail_kind = 'cs' and c.status <> 'ignored' and c.merged_into is null
       and m.sent_at >= now() - make_interval(weeks => greatest(p_weeks, 1) + 1)
     group by m.conversation_id
  )
  select date_trunc('week', first_at at time zone 'Europe/London')::date,
         count(*) filter (where first_mood = 'unhappy')::int,
         count(*) filter (where first_mood = 'unhappy' and n > 1 and last_mood <> 'unhappy')::int,
         count(*) filter (where first_mood = 'unhappy' and (n = 1 or last_mood = 'unhappy'))::int
    from t
   group by 1
   order by 1
$function$;
grant execute on function public.cx_mood_turnaround(int) to authenticated;
