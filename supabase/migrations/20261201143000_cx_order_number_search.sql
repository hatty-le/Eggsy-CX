-- Order-number search. '#' , spaces and dashes are ignored, so
-- 2065954812 and 206-5954812-2205955 match the same Amazon id, and
-- #1234, 1234 and LE-1234 match the same website order.
-- A fragment matches too (the trigram index supports a leading wildcard).
-- Looks in the ticket order number, subject, summary and overview,
-- linked marketplace orders, action order fields, and message text.
-- Name, email and ordinary word search are unchanged: this path runs
-- only when the normalised query contains a digit and is at least 4 characters.

create extension if not exists pg_trgm with schema extensions;

-- No SET clause: a function used in an index expression must be immutable,
-- and a SET search_path clause stops Postgres treating it as immutable.
create or replace function public.cx_order_key(p_text text)
returns text
language sql
immutable
parallel safe
as $$
  select pg_catalog.regexp_replace(
    pg_catalog.lower(coalesce(p_text, ''::text)),
    '[[:space:]#-]+',
    '',
    'g'
  );
$$;

comment on function public.cx_order_key(text) is
  'Lower-case text with #, spaces and dashes removed, so order numbers match however they were typed or stored.';

revoke all on function public.cx_order_key(text) from public, anon, authenticated;
grant execute on function public.cx_order_key(text) to authenticated;

-- '|' is not stripped, so adjacent fields cannot glue into a fake order number.
create index if not exists conversations_order_key_trgm_idx
  on public.conversations using gin (
    public.cx_order_key(
      coalesce(order_number, '') || '|' ||
      coalesce(subject, '') || '|' ||
      coalesce(summary, '') || '|' ||
      coalesce(overview, '')
    ) extensions.gin_trgm_ops
  );

create index if not exists cx_orders_platform_order_key_trgm_idx
  on public.cx_orders using gin (
    public.cx_order_key(platform_order_id) extensions.gin_trgm_ops
  );

create index if not exists messages_order_key_trgm_idx
  on public.messages using gin (
    public.cx_order_key(
      coalesce(body, '') || '|' ||
      coalesce(body_en, '') || '|' ||
      coalesce(body_raw, '')
    ) extensions.gin_trgm_ops
  );

create index if not exists cx_actions_order_key_trgm_idx
  on public.cx_actions using gin (
    public.cx_order_key(
      coalesce(shopify_order_name, '') || '|' ||
      coalesce(details->>'source_order', '') || '|' ||
      coalesce(details->>'platform_order_id', '') || '|' ||
      coalesce(details->>'order_number', '') || '|' ||
      coalesce(details->>'order', '') || '|' ||
      coalesce(details->>'original_order_id', '') || '|' ||
      coalesce(details->>'order_id', '') || '|' ||
      coalesce(details->>'order_ref', '') || '|' ||
      coalesce(details->>'original_order', '') || '|' ||
      coalesce(details->>'displayable_order_id', '') || '|' ||
      coalesce(details->>'original_order_number', '') || '|' ||
      coalesce(details->>'marketplace_id', '')
    ) extensions.gin_trgm_ops
  );

create or replace function public.cx_search_tickets(p_q text)
returns table (
  conversation_id uuid,
  customer_name text,
  customer_handle text,
  origin text,
  bucket text,
  last_message_at timestamptz,
  snippet text,
  order_number text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_raw text := btrim(coalesce(p_q, ''));
  v_prefix tsquery;
  v_exact tsquery;
  v_short boolean := false;
  v_textq tsquery;
  v_like text;
  v_origins public.cx_origin[];
  v_order_key text;
  v_order_like text;
begin
  if not public.is_lucky_egg_staff() or char_length(v_raw) < 3 then
    return;
  end if;

  select to_tsquery('simple', string_agg(tok || ':*', ' & ' order by tok)),
         to_tsquery('simple', string_agg(tok, ' & ' order by tok)),
         coalesce(bool_or(char_length(tok) < 4), false)
    into v_prefix, v_exact, v_short
  from (
    select tok
    from regexp_split_to_table(lower(v_raw), '[^[:alnum:]]+') as tok
    where char_length(tok) >= 2
  ) s;

  if v_prefix is null then
    return;
  end if;

  -- Three-letter queries match whole words in message and summary text.
  -- Names and handles still use a prefix (lea matches Leah).
  v_textq := case when v_short then v_exact else v_prefix end;
  -- Which channels the words match (amazon -> every amazon_* origin, "amazon de" -> amazon_de).
  select array_agg(e)
    into v_origins
  from unnest(enum_range(null::public.cx_origin)) as e
  where public.cx_search_text(replace(e::text, '_', ' ')) @@ v_prefix
     or strpos(lower(replace(e::text, '_', ' ')), lower(v_raw)) > 0;
  -- % and _ are ILIKE wildcards. A backslash is literal in ILIKE unless ESCAPE is set.
  v_like := replace(replace(v_raw, '%', ''), '_', '');
  if char_length(v_like) < 3 then
    v_like := null;
  else
    v_like := '%' || v_like || '%';
  end if;

  -- Order numbers: ignore '#', spaces and dashes. Skip words that contain no digit
  -- so a name search does not become a substring scan.
  v_order_key := regexp_replace(public.cx_order_key(v_raw), '[%_\\]', '', 'g');
  if v_order_key !~ '[[:digit:]]' or char_length(v_order_key) < 4 then
    v_order_key := null;
    v_order_like := null;
  else
    v_order_like := '%' || v_order_key || '%';
  end if;

  return query
  with name_hits as materialized (
    select c.id
    from public.conversations c
    where c.merged_into is null
      and public.cx_search_text(coalesce(c.customer_name, '') || ' ' || coalesce(c.customer_handle, '')) @@ v_prefix
  ),
  text_hits as materialized (
    select c.id
    from public.conversations c
    where c.merged_into is null
      and public.cx_search_text(
        coalesce(c.order_number, '') || ' ' ||
        coalesce(c.summary, '') || ' ' ||
        coalesce(c.overview, '') || ' ' ||
        coalesce(c.subject, '') || ' ' ||
        coalesce(c.topic, '') || ' ' ||
        coalesce(c.shop, '')
      ) @@ v_textq
  ),
  origin_hits as materialized (
    select c.id
    from public.conversations c
    where c.merged_into is null
      and v_origins is not null
      and c.origin = any (v_origins)
  ),
  order_hits as materialized (
    select c.id
    from public.conversations c
    where c.merged_into is null
      and v_like is not null
      and c.order_number ilike v_like
    union
    select c.id
    from public.conversations c
    where c.merged_into is null
      and v_order_like is not null
      and public.cx_order_key(
        coalesce(c.order_number, '') || '|' ||
        coalesce(c.subject, '') || '|' ||
        coalesce(c.summary, '') || '|' ||
        coalesce(c.overview, '')
      ) like v_order_like
    union
    select l.conversation_id
    from public.cx_order_links l
    join public.cx_orders o on o.id = l.order_id
    join public.conversations c on c.id = l.conversation_id
    where c.merged_into is null
      and v_like is not null
      and o.platform_order_id ilike v_like
    union
    select l.conversation_id
    from public.cx_order_links l
    join public.cx_orders o on o.id = l.order_id
    join public.conversations c on c.id = l.conversation_id
    where c.merged_into is null
      and v_order_like is not null
      and public.cx_order_key(o.platform_order_id) like v_order_like
    union
    select ids.conversation_id
    from public.cx_actions a
    cross join lateral (
      select a.conversation_id
      union
      select a.source_conversation_id
    ) ids(conversation_id)
    join public.conversations c on c.id = ids.conversation_id
    where c.merged_into is null
      and v_order_like is not null
      and public.cx_order_key(
        coalesce(a.shopify_order_name, '') || '|' ||
        coalesce(a.details->>'source_order', '') || '|' ||
        coalesce(a.details->>'platform_order_id', '') || '|' ||
        coalesce(a.details->>'order_number', '') || '|' ||
        coalesce(a.details->>'order', '') || '|' ||
        coalesce(a.details->>'original_order_id', '') || '|' ||
        coalesce(a.details->>'order_id', '') || '|' ||
        coalesce(a.details->>'order_ref', '') || '|' ||
        coalesce(a.details->>'original_order', '') || '|' ||
        coalesce(a.details->>'displayable_order_id', '') || '|' ||
        coalesce(a.details->>'original_order_number', '') || '|' ||
        coalesce(a.details->>'marketplace_id', '')
      ) like v_order_like
  ),
  msg_recent as materialized (
    select m.conversation_id as id,
           m.sent_at,
           substr(
             regexp_replace(coalesce(m.body, m.body_en, ''), '[[:space:]]+', ' ', 'g'),
             greatest(1, strpos(
               lower(regexp_replace(coalesce(m.body, m.body_en, ''), '[[:space:]]+', ' ', 'g')),
               lower(v_raw)
             ) - 50),
             160
           ) as msg
    from public.messages m
    join public.conversations c on c.id = m.conversation_id
    where c.merged_into is null
      and m.direction::text in ('inbound', 'outbound')
      and public.cx_search_text(coalesce(m.body, '') || ' ' || coalesce(m.body_en, '')) @@ v_textq
    order by m.sent_at desc
    limit 80
  ),
  order_msg as materialized (
    select m.conversation_id as id,
           m.sent_at,
           coalesce(
             (
               select substr(flat, greatest(1, strpos(flat, tok) - 40), 160)
               from (
                 select regexp_replace(coalesce(m.body, m.body_en, m.body_raw, ''), '[[:space:]]+', ' ', 'g') as flat
               ) f,
               lateral (
                 select tok
                 from regexp_split_to_table(f.flat, '[[:space:]]+') tok
                 where public.cx_order_key(tok) like v_order_like
                 limit 1
               ) hit
             ),
             left(regexp_replace(coalesce(m.body, m.body_en, m.body_raw, ''), '[[:space:]]+', ' ', 'g'), 160)
           ) as msg
    from public.messages m
    join public.conversations c on c.id = m.conversation_id
    where c.merged_into is null
      and v_order_like is not null
      and m.direction::text in ('inbound', 'outbound')
      and public.cx_order_key(
        coalesce(m.body, '') || '|' ||
        coalesce(m.body_en, '') || '|' ||
        coalesce(m.body_raw, '')
      ) like v_order_like
    order by m.sent_at desc
    limit 80
  ),
  msg_hits as (
    select distinct on (r.id) r.id, r.msg
    from (
      select msg_recent.id, msg_recent.sent_at, msg_recent.msg from msg_recent
      union all
      select order_msg.id, order_msg.sent_at, order_msg.msg from order_msg
    ) r
    order by r.id, r.sent_at desc
  ),
  ids as (
    select name_hits.id from name_hits
    union
    select text_hits.id from text_hits
    union
    select origin_hits.id from origin_hits
    union
    select order_hits.id from order_hits
    union
    select msg_hits.id from msg_hits
  ),
  ranked as (
    select c.id,
           c.customer_name,
           c.customer_handle,
           c.origin::text as origin,
           c.status::text as status,
           c.last_message_at,
           c.overview,
           c.summary,
           c.subject,
           c.order_number,
           mh.msg,
           case
             when lower(btrim(coalesce(c.customer_name, ''))) = lower(v_raw) then 0
             when strpos(lower(coalesce(c.customer_name, '')), lower(v_raw)) = 1 then 1
             when public.cx_search_text(coalesce(c.customer_name, '')) @@ v_prefix then 2
             when public.cx_search_text(coalesce(c.customer_handle, '')) @@ v_prefix then 3
             when exists (select 1 from order_hits o where o.id = c.id)
               or (v_like is not null and coalesce(c.order_number, '') ilike v_like) then 4
             when (v_origins is not null and c.origin = any (v_origins))
               or public.cx_search_text(coalesce(c.shop, '')) @@ v_prefix then 5
             when exists (select 1 from text_hits t where t.id = c.id) then 6
             else 7
           end as hit_rank
    from ids
    join public.conversations c on c.id = ids.id
    left join msg_hits mh on mh.id = c.id
  ),
  top as materialized (
    select *
    from ranked
    order by ranked.hit_rank, ranked.last_message_at desc nulls last, ranked.id
    limit 25
  )
  select top.id,
         top.customer_name,
         top.customer_handle,
         top.origin,
         coalesce(
           st.bucket,
           case top.status
             when 'ignored' then 'junk'
             when 'resolved' then 'resolved'
             when 'awaiting_customer' then 'waiting'
             else 'inbox'
           end
         ),
         top.last_message_at,
         left(regexp_replace(coalesce(
           case when top.hit_rank >= 7 then nullif(btrim(top.msg), '') end,
           nullif(btrim(top.overview), ''),
           nullif(btrim(top.summary), ''),
           nullif(btrim(top.subject), ''),
           ''
         ), '[[:space:]]+', ' ', 'g'), 180),
         coalesce(
           nullif(btrim(top.order_number), ''),
           (select o.platform_order_id
            from public.cx_order_links l
            join public.cx_orders o on o.id = l.order_id
            where l.conversation_id = top.id
            order by l.linked_at desc
            limit 1)
         )
  from top
  -- One pass over the folder view for this page of hits. A plain equijoin
  -- re-ran the view once per row (about a second). Matching the id list keeps it to one pass.
  left join public.cx_conversation_state st
    on st.conversation_id = any (array(select picked.id from top picked))
   and st.conversation_id = top.id
  order by top.hit_rank, top.last_message_at desc nulls last, top.id;
end;
$$;

comment on function public.cx_search_tickets(text) is
  'Home search across every conversation, whatever folder it is in. Matches customer name and handle, email, channel, summary and message text. Order numbers match in full or in part, with or without #, spaces and dashes, on the ticket, a linked marketplace order, the subject and the message text. Security definer so the text indexes can be used; returns no rows unless the caller is @luckyegg.co staff.';

revoke all on function public.cx_search_tickets(text) from public, anon, authenticated;
grant execute on function public.cx_search_tickets(text) to authenticated;

-- Inbox, Waiting, Resolved and Junk call this as well as filtering the tickets already loaded.
create or replace function public.cx_search_messages(p_q text)
returns table(conversation_id uuid, snippet text)
language sql stable security invoker set search_path = '' as $$
  with params as (
    select btrim(coalesce(p_q, '')) as raw,
           case
             when char_length(k) >= 4 and k ~ '[[:digit:]]' then k
             else null
           end as okey
    from (
      select regexp_replace(public.cx_order_key(btrim(coalesce(p_q, ''))), '[%_\\]', '', 'g') as k
    ) s
  ),
  hits as (
    select m.conversation_id,
           coalesce(
             case when m.body ilike '%' || p.raw || '%' then m.body end,
             case when m.body_en ilike '%' || p.raw || '%' then m.body_en end,
             m.body,
             m.body_en,
             m.body_raw
           ) as txt,
           m.sent_at
    from public.messages m
    cross join params p
    where length(p.raw) >= 3
      and m.direction::text in ('inbound', 'outbound')
      and (
        m.body ilike '%' || p.raw || '%'
        or m.body_en ilike '%' || p.raw || '%'
        or (
          p.okey is not null
          and public.cx_order_key(
            coalesce(m.body, '') || '|' ||
            coalesce(m.body_en, '') || '|' ||
            coalesce(m.body_raw, '')
          ) like '%' || p.okey || '%'
        )
      )
    union all
    select c.id,
           coalesce(nullif(btrim(c.order_number), ''), nullif(btrim(c.subject), ''), ''),
           coalesce(c.last_message_at, c.created_at)
    from public.conversations c
    cross join params p
    where length(p.raw) >= 3
      and c.merged_into is null
      and p.okey is not null
      and public.cx_order_key(
        coalesce(c.order_number, '') || '|' ||
        coalesce(c.subject, '') || '|' ||
        coalesce(c.summary, '') || '|' ||
        coalesce(c.overview, '')
      ) like '%' || p.okey || '%'
    union all
    select l.conversation_id,
           o.platform_order_id,
           coalesce(c.last_message_at, c.created_at)
    from public.cx_order_links l
    join public.cx_orders o on o.id = l.order_id
    join public.conversations c on c.id = l.conversation_id
    cross join params p
    where length(p.raw) >= 3
      and c.merged_into is null
      and p.okey is not null
      and public.cx_order_key(o.platform_order_id) like '%' || p.okey || '%'
    union all
    select ids.conversation_id,
           coalesce(nullif(btrim(a.shopify_order_name), ''), ''),
           a.updated_at
    from public.cx_actions a
    cross join params p
    cross join lateral (
      select a.conversation_id
      union
      select a.source_conversation_id
    ) ids(conversation_id)
    join public.conversations c on c.id = ids.conversation_id
    where length(p.raw) >= 3
      and c.merged_into is null
      and p.okey is not null
      and public.cx_order_key(
        coalesce(a.shopify_order_name, '') || '|' ||
        coalesce(a.details->>'source_order', '') || '|' ||
        coalesce(a.details->>'platform_order_id', '') || '|' ||
        coalesce(a.details->>'order_number', '') || '|' ||
        coalesce(a.details->>'order', '') || '|' ||
        coalesce(a.details->>'original_order_id', '') || '|' ||
        coalesce(a.details->>'order_id', '') || '|' ||
        coalesce(a.details->>'order_ref', '') || '|' ||
        coalesce(a.details->>'original_order', '') || '|' ||
        coalesce(a.details->>'displayable_order_id', '') || '|' ||
        coalesce(a.details->>'original_order_number', '') || '|' ||
        coalesce(a.details->>'marketplace_id', '')
      ) like '%' || p.okey || '%'
  ),
  ranked as (
    select h.conversation_id, h.txt, h.sent_at,
           row_number() over (partition by h.conversation_id order by h.sent_at desc nulls last) as rn
    from hits h
  )
  select r.conversation_id,
         substr(regexp_replace(coalesce(r.txt, ''), '\s+', ' ', 'g'),
                greatest(1, strpos(lower(regexp_replace(coalesce(r.txt, ''), '\s+', ' ', 'g')), lower((select raw from params))) - 50), 160)
  from ranked r
  where r.rn = 1
  limit 300
$$;

revoke all on function public.cx_search_messages(text) from public, anon;
grant execute on function public.cx_search_messages(text) to authenticated;

analyze public.conversations;
analyze public.messages;
analyze public.cx_orders;
analyze public.cx_actions;
