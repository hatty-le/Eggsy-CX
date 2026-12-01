-- 1. Security: SECURITY DEFINER functions were callable by anyone holding the public key (anon).
do $$
declare r record;
begin
  for r in
    select p.oid, format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) sig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef and p.prokind = 'f'
      and has_function_privilege('anon', p.oid, 'execute')
  loop
    if has_function_privilege('authenticated', r.oid, 'execute') then execute 'grant execute on function ' || r.sig || ' to authenticated'; end if;
    if has_function_privilege('service_role', r.oid, 'execute') then execute 'grant execute on function ' || r.sig || ' to service_role'; end if;
    execute 'revoke execute on function ' || r.sig || ' from public, anon';
  end loop;
end $$;
alter default privileges in schema public revoke execute on functions from anon;

-- cx_session_drops was readable and writable by anyone with the public key.
alter table public.cx_session_drops enable row level security;
revoke all on public.cx_session_drops from anon;
drop policy if exists cx_session_drops_staff on public.cx_session_drops;
create policy cx_session_drops_staff on public.cx_session_drops for all to authenticated
  using (public.is_lucky_egg_staff()) with check (public.is_lucky_egg_staff());

-- 2. Speed: the inbox loaded cx_conversation_state in 3 pages, recomputing the whole view each time.
create or replace function public.cx_states_json()
returns json language sql stable set search_path to '' as $$
  select coalesce(json_agg(json_build_array(conversation_id, bucket, last_customer_at, last_reply_at, needs_reply_since)), '[]'::json)
  from public.cx_conversation_state
$$;
revoke execute on function public.cx_states_json() from public, anon;
grant execute on function public.cx_states_json() to authenticated, service_role;

-- 3. Speed: menu counts were recomputed on every call (about 30,000 calls, 0.1-0.2 s each). Cache for 20 seconds.
create table if not exists public.cx_cache (key text primary key, value json not null, computed_at timestamptz not null default now());
alter table public.cx_cache enable row level security;
revoke all on public.cx_cache from anon, authenticated;

create or replace function public.cx_bucket_counts()
returns json language plpgsql volatile security definer set search_path to '' as $$
declare v json;
begin
  if not public.is_lucky_egg_staff() then return null; end if;
  select value into v from public.cx_cache where key = 'bucket_counts' and computed_at > now() - interval '20 seconds';
  if v is not null then return v; end if;
  select json_build_object(
    'inbox', count(*) filter (where bucket = 'inbox'),
    'waiting', count(*) filter (where bucket = 'waiting'),
    'resolved', count(*) filter (where bucket = 'resolved'),
    'junk', count(*) filter (where bucket = 'junk'),
    'actions', (select count(*) from public.cx_followups where status = 'open')
      + (select count(*) from public.cx_actions where type = 'follow_up' and status in ('pending', 'created')),
    'queue', (select count(*) from public.reply_queue where status in ('queued', 'sending')),
    'expired', (select count(*) from public.reply_queue where status = 'expired' and dismissed_at is null)
  ) into v from public.cx_conversation_state;
  insert into public.cx_cache(key, value, computed_at) values ('bucket_counts', v, now())
  on conflict (key) do update set value = excluded.value, computed_at = excluded.computed_at;
  return v;
end $$;
revoke execute on function public.cx_bucket_counts() from public, anon;
grant execute on function public.cx_bucket_counts() to authenticated, service_role;
