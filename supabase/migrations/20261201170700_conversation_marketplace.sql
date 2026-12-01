-- conversation_marketplace: explicit marketplace label on every ticket.
-- Does not touch status, drafts, reply_queue. Existing BEFORE UPDATE triggers get a guard so an
-- update that changes only marketplace/marketplace_source is a no-op for them.

alter table public.conversations
  add column if not exists marketplace text,
  add column if not exists marketplace_source text;
comment on column public.conversations.marketplace is
  'Display label for selling channel + country (e.g. Amazon DE, TikTok EU (FR), Website UK). Set by trigger cx_set_marketplace. Sources other than auto (manual, shopify_lookup, amazon_prefix, tiktok_shop_region, linked_order) are kept unless origin changes.';
comment on column public.conversations.marketplace_source is
  'auto | manual | shopify_lookup | amazon_prefix | tiktok_shop_region | linked_order';

-- Guards on the two existing any-column BEFORE UPDATE triggers -----------------
create or replace function public.cx_conversations_fill_blank_summary()
 returns trigger language plpgsql security definer set search_path to 'public'
as $function$
begin
  -- marketplace-only update: leave the row alone
  if tg_op = 'UPDATE'
     and (to_jsonb(new) - array['marketplace','marketplace_source']) = (to_jsonb(old) - array['marketplace','marketplace_source']) then
    return new;
  end if;
  if coalesce(btrim(new.overview), '') = '' then
    new.overview := public.cx_default_overview(new.topic, new.origin, new.status);
  end if;
  if coalesce(btrim(new.summary), '') = '' then
    new.summary := public.cx_default_summary(
      new.topic, new.origin, new.status, new.shop, new.order_number, new.overview
    );
  end if;
  return new;
end;
$function$;

create or replace function public.cx_conversations_meta_comment_guard()
 returns trigger language plpgsql set search_path to ''
as $function$
BEGIN
  -- marketplace-only update: leave the row alone
  IF TG_OP = 'UPDATE'
     AND (to_jsonb(NEW) - ARRAY['marketplace','marketplace_source']) = (to_jsonb(OLD) - ARRAY['marketplace','marketplace_source']) THEN
    RETURN NEW;
  END IF;
  IF public.cx_meta_comment_should_ignore(NEW.origin, NEW.external_id, NEW.id)
     AND NEW.status IN ('open'::public.cx_status, 'awaiting_approval'::public.cx_status, 'awaiting_customer'::public.cx_status) THEN
    NEW.status := 'ignored'::public.cx_status;
    IF NEW.summary IS NULL
       OR btrim(NEW.summary) = ''
       OR NEW.summary NOT LIKE 'No reply needed: %comment without @mention question (Hatty rule 10 Nov)%' THEN
      NEW.summary := public.cx_meta_comment_ignore_note(NEW.origin);
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- Meta page -> market ------------------------------------------------------
create table if not exists public.cx_meta_page_market (
  page_shop text primary key,
  market    text not null check (market in ('UK','US'))
);
comment on table public.cx_meta_page_market is
  'Facebook/Instagram page (conversations.shop) -> market. Unlisted pages without UK/US in the name get no country. Pending Hatty: Lucky Egg, Lucky Egg Instagram, Sorry What Game.';
insert into public.cx_meta_page_market(page_shop, market) values
  ('Snort Funny UK','UK'),('Snort Funny UK Instagram','UK'),
  ('Misheard Music UK','UK'),('Misheard Music UK Instagram','UK'),
  ('Grab The Mic UK','UK'),('Grab The Mic UK Instagram','UK'),
  ('Lucky Egg Games UK','UK'),('Lucky Egg Games UK Instagram','UK'),
  ('Lucky Egg Games UK B','UK'),('Lucky Egg Games UK B Instagram','UK'),
  ('Lucky Egg USA','US'),('Lucky Egg USA Instagram','US'),
  ('Snort Funny US','US'),('Grab The Mic US Instagram','US')
on conflict (page_shop) do nothing;
alter table public.cx_meta_page_market enable row level security;
drop policy if exists cx_meta_page_market_staff on public.cx_meta_page_market;
create policy cx_meta_page_market_staff on public.cx_meta_page_market
  for select using (public.is_lucky_egg_staff());

-- Rule function -------------------------------------------------------------
create or replace function public.cx_marketplace_label(
  p_origin text, p_shop text, p_order text, p_subject text, p_handle text)
returns text language plpgsql stable set search_path = public as $$
declare
  txt   text := coalesce(p_order,'')||' '||coalesce(p_subject,'');
  pre   text := substring(txt from '\m(\d{3})-\d{7}-\d{7}\M');
  dom   text := lower(split_part(coalesce(p_handle,''),'@',2));
  amzcc text := case
                  when pre ~ '^(20[2-6]|026)$' then 'UK'
                  when pre ~ '^(30[2-6]|028)$' then 'DE'
                  when pre ~ '^11[1-4]$'       then 'US'
                  when pre ~ '^70[1-2]$'       then 'CA'
                end;
  cc    text;
  mkt   text;
begin
  if p_origin like 'amazon\_%' and p_origin <> 'amazon_other' then
    return 'Amazon '||upper(substring(p_origin from 8));
  elsif p_origin = 'amazon_other' then
    return coalesce(nullif(p_shop,''), 'Amazon '||coalesce(amzcc,'(other)'));
  elsif p_origin = 'tiktok_uk' then return 'TikTok UK';
  elsif p_origin = 'tiktok_us' then return 'TikTok US';
  elsif p_origin = 'tiktok_eu' then
    cc := substring(p_shop from 'TikTok EU \(([A-Z]{2})\)');
    return case when cc is null then 'TikTok EU' else 'TikTok EU ('||cc||')' end;
  elsif p_origin = 'walmart' then return 'Walmart US';
  elsif p_origin = 'judgeme' then return 'Website UK (Judge.me)';
  elsif p_origin = 'shopify_form' then
    return case when p_shop ~ '\(US\)' then 'Website US'
                when p_shop ~ '\(IE\)' then 'Website IE'
                when p_shop ~ 'Murder Mystery' then 'MMC website'
                else 'Website UK' end;
  elsif p_origin = 'wix_mmc_form' then return 'MMC website';
  elsif p_origin in ('facebook','instagram') then
    select market into mkt from public.cx_meta_page_market where page_shop = p_shop;
    mkt := coalesce(mkt, case when p_shop ~* '\m(US|USA)\M' then 'US' when p_shop ~* '\mUK\M' then 'UK' end);
    return initcap(p_origin)||coalesce(' '||mkt,'');
  elsif p_origin = 'email_hey' then
    if amzcc is not null then return 'Amazon '||amzcc||' (by email)'; end if;
    if pre ~ '^(4\d\d|171)$' then return 'Amazon EU (by email)'; end if;
    if dom ~ '(^|\.)amazon\.co\.uk$' then return 'Amazon UK (notice)'; end if;
    if dom ~ '(^|\.)amazon\.(de|fr|it|es|nl|se|pl|ca)$' then return 'Amazon '||upper(substring(dom from 'amazon\.(..)$'))||' (notice)'; end if;
    if dom ~ '(^|\.)amazon\.com$' then return 'Amazon (notice)'; end if;
    if dom ~ 'walmart\.com$' then return 'Walmart US (notice)'; end if;
    if dom ~ 'tiktok\.com$' then return 'TikTok (notice)'; end if;
    if dom ~ '(facebookmail|facebook|fb)\.com$' then return 'Meta (notice)'; end if;
    if dom ~ 'faire\.com$' then return 'Faire'; end if;
    if p_shop = 'Murder Mystery Cases' then return 'Email (MMC)'; end if;
    if txt ~* '(#\s?\d{4,5}\M|order\s*(no\.?|number)?\s*#?\d{4,5}\M)' then return 'Website (by email)'; end if;
    return 'Email (hey@)';
  end if;
  return 'Unknown';
end $$;

-- Trigger: every importer gets the label -----------------------------------------
create or replace function public.trg_cx_set_marketplace()
returns trigger language plpgsql set search_path = public as $$
begin
  if coalesce(new.marketplace_source,'auto') <> 'auto' then
    if tg_op = 'INSERT' then return new; end if;
    if new.origin = old.origin then return new; end if;   -- origin changed: recompute below
  end if;
  new.marketplace := public.cx_marketplace_label(new.origin::text, new.shop, new.order_number, new.subject, new.customer_handle);
  new.marketplace_source := 'auto';
  return new;
end $$;
drop trigger if exists cx_set_marketplace on public.conversations;
create trigger cx_set_marketplace
  before insert or update of origin, shop, order_number, subject, customer_handle, marketplace_source
  on public.conversations for each row execute function public.trg_cx_set_marketplace();

-- TikTok EU country from linked order or stored shop_region ------------------------
create or replace function public.cx_fill_tiktok_eu_country(p_conv uuid)
returns text language plpgsql set search_path = public as $$
declare cc text; src text;
begin
  select substring(o.shop from 'TikTok EU \(([A-Z]{2})\)'), 'linked_order' into cc, src
    from cx_order_links l join cx_orders o on o.id = l.order_id
   where l.conversation_id = p_conv and o.shop ~ '^TikTok EU \([A-Z]{2}\)$' limit 1;
  if cc is null then
    select upper(substring(m.body_raw from '(?i)shop_region=([A-Za-z]{2})')), 'tiktok_shop_region' into cc, src
      from messages m where m.conversation_id = p_conv and m.body_raw ~* 'shop_region=(DE|FR|IT|ES|IE|NL|BE|AT|PL|SE|PT)'
     order by m.sent_at limit 1;
  end if;
  if cc is null then return null; end if;
  update conversations set marketplace = 'TikTok EU ('||cc||')', marketplace_source = src
   where id = p_conv and origin = 'tiktok_eu' and coalesce(marketplace_source,'auto') <> 'manual'
     and marketplace is distinct from 'TikTok EU ('||cc||')';
  return cc;
end $$;

create or replace function public.trg_cx_msg_tiktok_eu_country()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.body_raw ~* 'shop_region=' and exists (
       select 1 from conversations c where c.id = new.conversation_id and c.origin = 'tiktok_eu'
         and coalesce(c.marketplace,'TikTok EU') = 'TikTok EU') then
    perform public.cx_fill_tiktok_eu_country(new.conversation_id);
  end if;
  return new;
end $$;
drop trigger if exists cx_msg_tiktok_eu_country on public.messages;
create trigger cx_msg_tiktok_eu_country after insert on public.messages
  for each row execute function public.trg_cx_msg_tiktok_eu_country();

-- Backfill ------------------------------------------------------------------
update public.conversations
   set marketplace_source = 'auto'
 where marketplace_source is null;

select public.cx_fill_tiktok_eu_country(id)
  from public.conversations
 where origin = 'tiktok_eu' and marketplace = 'TikTok EU';
