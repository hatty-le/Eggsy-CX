-- Video sample links -> Slack heads-up DM to Jai (TikTok UK) / Sam (TikTok US).
-- Hatty, 1 Dec 2026 (t704u). Rows land in cx_colleague_pings as 'pending'; the
-- 'Post colleague Slack heads-ups' routine posts them from Hatty's Slack and marks them.
-- No cx_actions rows (avoids cx_auto_send_on_action), no reply_queue rows, no drafts touched.
-- Any error inside the trigger is swallowed so message ingest is never blocked.
-- Undo: update cx_settings set value = jsonb_set(value,'{enabled}','false') where key = 'video_sample_forward';

insert into public.cx_settings (key, value, updated_at, updated_by)
values ('video_sample_forward',
        '{"enabled": true, "routes": {"tiktok_uk": "jairuz@luckyegg.co", "tiktok_us": "sam@luckyegg.co"}, "max_age_hours": 48, "from": "Hatty", "date": "2026-12-01"}'::jsonb,
        now(), 'eggsy (Hatty 1 Dec 2026, t704u)')
on conflict (key) do nothing;

create or replace function public.cx_video_sample_text(p_handle text, p_region text, p_link text, p_code text, p_cid uuid)
returns text language sql immutable set search_path to '' as $$
  select 'Video sample from '
      || case when coalesce(p_handle, '') = '' then 'a creator'
              when left(p_handle, 1) = '@' then p_handle else '@' || p_handle end
      || ' (' || p_region || '): '
      || concat_ws(' / ', p_link, p_code)
      || '. Ticket: https://eggsy-cx.vercel.app/inbox/?c=' || p_cid::text
      || '. No need to reply to the creator, Eggsy handles that.'
$$;

create or replace function public.cx_queue_video_sample_ping()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare
  s jsonb; c record; col record; link text; code text; region text; dest text;
begin
  begin
    if new.direction::text <> 'inbound' then return new; end if;
    select value into s from public.cx_settings where key = 'video_sample_forward';
    if s is null or not coalesce((s->>'enabled')::boolean, false) then return new; end if;
    select id, origin::text as origin, customer_handle, customer_name, merged_into
      into c from public.conversations where id = new.conversation_id;
    if c.id is null or c.merged_into is not null then return new; end if;
    dest := s->'routes'->>c.origin;
    if dest is null then return new; end if;
    if coalesce(new.sent_at, now()) < now() - make_interval(hours => coalesce((s->>'max_age_hours')::int, 48)) then
      return new; -- no heads-ups for backfilled history
    end if;

    link := substring(coalesce(new.body, '') from
      '(https?://(?:vm\.|vt\.)tiktok\.com/[A-Za-z0-9]+/?|https?://(?:www\.)?tiktok\.com/(?:t/[A-Za-z0-9]+/?|@[A-Za-z0-9._]+/video/[0-9]+)|https?://(?:www\.)?instagram\.com/(?:reels?|p)/[A-Za-z0-9_-]+/?|https?://(?:youtu\.be/|(?:www\.)?youtube\.com/(?:shorts/|watch\?v=))[A-Za-z0-9_-]+|https?://drive\.google\.com/file/d/[A-Za-z0-9_-]+)');
    if link ilike '%luckyegg%' then link := null; end if;
    code := substring(coalesce(new.body, '') from '(#[A-Za-z0-9+/=]{40,})');
    if link is null and code is null then return new; end if;

    select * into col from public.cx_colleagues where lower(email) = lower(dest) and active limit 1;
    if col.id is null or col.slack_user_id is null then return new; end if;

    region := case c.origin when 'tiktok_uk' then 'TikTok UK' when 'tiktok_us' then 'TikTok US' else c.origin end;

    insert into public.cx_colleague_pings (conversation_id, colleague_id, slack_user_id, to_name, source_external_id, text, status)
    values (c.id, col.id, col.slack_user_id, coalesce(col.display_name, col.first_name),
            'video-sample:' || coalesce(code, link),
            public.cx_video_sample_text(c.customer_handle, region, link, code, c.id),
            'pending')
    on conflict (conversation_id, source_external_id) do nothing;

    if found then
      insert into public.messages (conversation_id, direction, author, body, sent_at, external_id)
      values (c.id, 'note', 'Eggsy CX',
              'Video sample link: Slack heads-up queued for ' || split_part(coalesce(col.display_name, col.first_name), ' ', 1)
                || ' (' || region || '). Replies to the creator stay with Eggsy/Ops.',
              new.sent_at, 'note:video-sample-ping:' || new.id::text);
    end if;
  exception when others then
    raise warning 'cx_queue_video_sample_ping skipped for message %: %', new.id, sqlerrm;
  end;
  return new;
end $$;

drop trigger if exists messages_zv_video_sample_ping on public.messages;
create trigger messages_zv_video_sample_ping
  after insert on public.messages
  for each row execute function public.cx_queue_video_sample_ping();
