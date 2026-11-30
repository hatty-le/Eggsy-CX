-- Ticket invoices: private bucket, attachment rows, seller entities, numbering,
-- and the hold that stops a reply which says the invoice is attached until the PDF exists.
-- Not applied by this change. Eggsy or Hatty apply it after review, then deploy
-- cx-invoice, send-email-reply and cx-actions.
--
-- supabase_realtime has no public tables, so cx_ticket_attachments is not added to it.
--
-- Fuzzy Stars Limited (VAT GB404478403, company 13677503) is a separate seller
-- account in the same Seller Central login. An order in that account must not
-- be invoiced as Lucky Egg.
-- Ireland, if a channel is added later: VAT IE4465052EH, rate 23%.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'cx-attachments',
  'cx-attachments',
  false,
  10485760,
  array['application/pdf', 'image/png', 'image/jpeg']::text[]
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists cx_attachments_staff_select on storage.objects;
create policy cx_attachments_staff_select on storage.objects
  for select to authenticated
  using (bucket_id = 'cx-attachments' and (select public.is_lucky_egg_staff()));

drop policy if exists cx_attachments_staff_insert on storage.objects;
create policy cx_attachments_staff_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'cx-attachments' and (select public.is_lucky_egg_staff()));

create table if not exists public.cx_ticket_attachments (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  kind text not null check (kind in ('invoice', 'credit_note', 'other')),
  storage_path text not null unique,
  filename text not null,
  mime_type text not null default 'application/pdf',
  size_bytes integer,
  invoice_number text unique,
  order_number text,
  platform text not null,
  upload_target text,
  totals jsonb,
  created_by text not null,
  created_at timestamptz not null default now(),
  attached_to_reply boolean not null default false,
  attached_at timestamptz,
  attached_by text,
  attached_reply_id uuid references public.reply_queue(id),
  platform_uploaded_at timestamptz,
  superseded boolean not null default false,
  constraint cx_ticket_attachments_path_safe check (storage_path !~ '\.\.' and storage_path !~ '^/')
);

comment on table public.cx_ticket_attachments is
  'PDFs and images kept on a ticket. Path inside bucket cx-attachments is <conversation_id>/<attachment_id>/<filename>.';
comment on column public.cx_ticket_attachments.totals is
  'Invoice totals for the record and the Amazon upload check: {currency, net, vat, gross, vat_rate}.';
comment on column public.cx_ticket_attachments.platform_uploaded_at is
  'Set after the Amazon order-page Upload invoice (or the equivalent on another marketplace) is done.';

create index if not exists cx_ticket_attachments_conversation_open_idx
  on public.cx_ticket_attachments (conversation_id)
  where not superseded;

alter table public.cx_ticket_attachments enable row level security;
alter table public.cx_ticket_attachments force row level security;

revoke all on public.cx_ticket_attachments from public, anon, authenticated;
grant select, insert on public.cx_ticket_attachments to authenticated;
grant update (
  attached_to_reply,
  attached_at,
  attached_by,
  platform_uploaded_at,
  superseded
) on public.cx_ticket_attachments to authenticated;
grant all on public.cx_ticket_attachments to service_role;

drop policy if exists cx_ticket_attachments_staff_select on public.cx_ticket_attachments;
create policy cx_ticket_attachments_staff_select on public.cx_ticket_attachments
  for select to authenticated
  using ((select public.is_lucky_egg_staff()));

drop policy if exists cx_ticket_attachments_staff_insert on public.cx_ticket_attachments;
create policy cx_ticket_attachments_staff_insert on public.cx_ticket_attachments
  for insert to authenticated
  with check ((select public.is_lucky_egg_staff()));

drop policy if exists cx_ticket_attachments_staff_update on public.cx_ticket_attachments;
create policy cx_ticket_attachments_staff_update on public.cx_ticket_attachments
  for update to authenticated
  using ((select public.is_lucky_egg_staff()))
  with check ((select public.is_lucky_egg_staff()));

create or replace function public.cx_ticket_attachments_guard_update()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  jwt_role text := coalesce((select auth.jwt()) ->> 'role', '');
begin
  if jwt_role in ('service_role', '') then
    return new;
  end if;
  if new.id is distinct from old.id
     or new.conversation_id is distinct from old.conversation_id
     or new.kind is distinct from old.kind
     or new.storage_path is distinct from old.storage_path
     or new.filename is distinct from old.filename
     or new.mime_type is distinct from old.mime_type
     or new.size_bytes is distinct from old.size_bytes
     or new.invoice_number is distinct from old.invoice_number
     or new.order_number is distinct from old.order_number
     or new.platform is distinct from old.platform
     or new.upload_target is distinct from old.upload_target
     or new.totals is distinct from old.totals
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
     or new.attached_reply_id is distinct from old.attached_reply_id
  then
    raise exception 'Only the attachment flags can be changed' using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists cx_ticket_attachments_guard_update on public.cx_ticket_attachments;
create trigger cx_ticket_attachments_guard_update
  before update on public.cx_ticket_attachments
  for each row execute function public.cx_ticket_attachments_guard_update();

revoke all on function public.cx_ticket_attachments_guard_update() from public, anon, authenticated;

-- Prefix is the part before the year. Finance can change it if Link My Books / Xero
-- already uses LE-CX-. The year and a never-reused sequence are appended.
insert into public.cx_settings (key, value, updated_at, updated_by)
values ('invoice_number_prefix', to_jsonb('LE-CX-'::text), now(), 'Eggsy')
on conflict (key) do nothing;

create sequence if not exists public.cx_invoice_seq as bigint increment 1 minvalue 1 start 1 no cycle;
revoke all on sequence public.cx_invoice_seq from public, anon, authenticated;
grant usage, select on sequence public.cx_invoice_seq to service_role;

create or replace function public.cx_next_invoice_number()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  prefix text;
  yr text;
begin
  select value #>> '{}' into prefix
    from public.cx_settings
   where key = 'invoice_number_prefix';
  if prefix is null or btrim(prefix) = '' then
    prefix := 'LE-CX-';
  end if;
  yr := to_char(now() at time zone 'Europe/London', 'YYYY');
  return prefix || yr || '-' || lpad(nextval('public.cx_invoice_seq')::text, 5, '0');
end $$;

comment on function public.cx_next_invoice_number() is
  'Next invoice number. The sequence is never reused. Prefix comes from cx_settings key invoice_number_prefix (default LE-CX-).';

revoke all on function public.cx_next_invoice_number() from public, anon, authenticated;
grant execute on function public.cx_next_invoice_number() to service_role;

create table if not exists public.cx_invoice_entities (
  origin public.cx_origin primary key,
  seller_name text not null,
  seller_address text not null,
  vat_number text,
  company_number text,
  vat_rate numeric,
  currency text,
  language text,
  channel_label text not null,
  platform text not null,
  upload_target text,
  note text,
  constraint cx_invoice_entities_rate check (vat_rate is null or (vat_rate >= 0 and vat_rate <= 100)),
  constraint cx_invoice_entities_language check (language is null or language ~ '^[a-z]{2}$')
);

comment on table public.cx_invoice_entities is
  'Seller legal entity per channel. Fuzzy Stars Limited (VAT GB404478403, company 13677503) is a separate seller account in the same Seller Central login. An order in that account must not be invoiced as Lucky Egg.';

alter table public.cx_invoice_entities enable row level security;
alter table public.cx_invoice_entities force row level security;
revoke all on public.cx_invoice_entities from public, anon;
grant select, insert, update on public.cx_invoice_entities to authenticated;
grant all on public.cx_invoice_entities to service_role;

drop policy if exists cx_invoice_entities_staff_select on public.cx_invoice_entities;
create policy cx_invoice_entities_staff_select on public.cx_invoice_entities
  for select to authenticated using ((select public.is_lucky_egg_staff()));
drop policy if exists cx_invoice_entities_staff_insert on public.cx_invoice_entities;
create policy cx_invoice_entities_staff_insert on public.cx_invoice_entities
  for insert to authenticated with check ((select public.is_lucky_egg_staff()));
drop policy if exists cx_invoice_entities_staff_update on public.cx_invoice_entities;
create policy cx_invoice_entities_staff_update on public.cx_invoice_entities
  for update to authenticated
  using ((select public.is_lucky_egg_staff()))
  with check ((select public.is_lucky_egg_staff()));

-- Seller for every origin is Lucky Egg Limited, 30 Brewer Street, London W1F 0SS,
-- company 13343407 (England & Wales). VAT numbers are the ones published for each
-- marketplace. US seller (Limited vs Inc) is unconfirmed: confirm with Hatty.
insert into public.cx_invoice_entities (
  origin, seller_name, seller_address, vat_number, company_number, vat_rate, currency, language, channel_label, platform, upload_target, note
) values
  ('shopify_form', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'GB380793762', '13343407', 20, 'GBP', 'en', 'Lucky Egg website', 'email',
    'Attached automatically when the reply is sent by email.', null),
  ('email_hey', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'GB380793762', '13343407', 20, 'GBP', 'en', 'Email', 'email',
    'Attached automatically when the reply is sent by email.', null),
  ('wix_mmc_form', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'GB380793762', '13343407', 20, 'GBP', 'en', 'Website form', 'email',
    'Attached automatically when the reply is sent by email.', 'UK entity, same as the website. Confirm if the sale is not a UK supply.'),
  ('amazon_uk', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'GB380793762', '13343407', 20, 'GBP', 'en', 'Amazon UK', 'amazon_seller_central',
    'Amazon UK Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.', null),
  ('tiktok_uk', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'GB380793762', '13343407', 20, 'GBP', 'en', 'TikTok Shop UK', 'tiktok_chat',
    'TikTok Shop chat: attach as an image (PDF not accepted in chat), or email it if the buyer gave an email address.', null),
  ('amazon_fr', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'FR38100382431', '13343407', 20, 'EUR', 'fr', 'Amazon FR', 'amazon_seller_central',
    'Amazon FR Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number/rate assume goods shipped within that country (FBA). If Amazon shows it collected the VAT (deemed supplier, e.g. UK-shipped ≤€150), do not issue a VAT invoice; Amazon issues it.'),
  ('amazon_de', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'DE461704827', '13343407', 19, 'EUR', 'de', 'Amazon DE', 'amazon_seller_central',
    'Amazon DE Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number/rate assume goods shipped within that country (FBA). If Amazon shows it collected the VAT (deemed supplier, e.g. UK-shipped ≤€150), do not issue a VAT invoice; Amazon issues it.'),
  ('tiktok_eu', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'DE461704827', '13343407', 19, 'EUR', 'de', 'TikTok Shop EU', 'tiktok_chat',
    'TikTok Shop chat: attach as an image (PDF not accepted in chat), or email it if the buyer gave an email address.',
    'VAT number/rate assume goods shipped within that country (FBA). If Amazon shows it collected the VAT (deemed supplier, e.g. UK-shipped ≤€150), do not issue a VAT invoice; Amazon issues it.'),
  ('amazon_es', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'ESN0380690H', '13343407', 21, 'EUR', 'es', 'Amazon ES', 'amazon_seller_central',
    'Amazon ES Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number/rate assume goods shipped within that country (FBA). If Amazon shows it collected the VAT (deemed supplier, e.g. UK-shipped ≤€150), do not issue a VAT invoice; Amazon issues it.'),
  ('amazon_it', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'IT00415529999', '13343407', 22, 'EUR', 'it', 'Amazon IT', 'amazon_seller_central',
    'Amazon IT Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number/rate assume goods shipped within that country (FBA). If Amazon shows it collected the VAT (deemed supplier, e.g. UK-shipped ≤€150), do not issue a VAT invoice; Amazon issues it.'),
  ('amazon_us', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, 'USD', 'en', 'Amazon US', 'amazon_seller_central',
    'Attach the PDF to the Buyer-Seller Messages reply in Seller Central (US).',
    'Sales tax collected by the marketplace. Seller entity unconfirmed (Lucky Egg Limited vs Lucky Egg Inc): confirm with Hatty.'),
  ('tiktok_us', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, 'USD', 'en', 'TikTok Shop US', 'tiktok_chat',
    'TikTok Shop chat: attach as an image (PDF not accepted in chat), or email it if the buyer gave an email address.',
    'Sales tax collected by the marketplace. Seller entity unconfirmed (Lucky Egg Limited vs Lucky Egg Inc): confirm with Hatty.'),
  ('amazon_nl', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, 'EUR', 'nl', 'Amazon NL', 'amazon_seller_central',
    'Amazon NL Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number and rate are not confirmed for this marketplace. Confirm them before issuing an invoice.'),
  ('amazon_se', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, 'EUR', 'en', 'Amazon SE', 'amazon_seller_central',
    'Amazon SE Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number and rate are not confirmed for this marketplace. Confirm them before issuing an invoice.'),
  ('amazon_pl', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, 'EUR', 'en', 'Amazon PL', 'amazon_seller_central',
    'Amazon PL Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number and rate are not confirmed for this marketplace. Confirm them before issuing an invoice.'),
  ('amazon_be', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, 'EUR', 'en', 'Amazon BE', 'amazon_seller_central',
    'Amazon BE Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number and rate are not confirmed for this marketplace. Confirm them before issuing an invoice.'),
  ('amazon_other', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, null, 'en', 'Amazon', 'amazon_seller_central',
    'Amazon Seller Central: open the order → Upload invoice (Document type: Invoice, number <invoice_number>), then attach the same PDF to the Buyer-Seller Messages reply.',
    'VAT number and rate are not confirmed for this marketplace. Confirm them before issuing an invoice.'),
  ('walmart', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, 'USD', 'en', 'Walmart', 'walmart',
    'Walmart Seller Center: attach to the reply.',
    'Sales tax collected by the marketplace.'),
  ('facebook', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, null, 'en', 'Facebook', 'meta',
    null, 'VAT treatment is not confirmed for this channel. Confirm before issuing an invoice.'),
  ('instagram', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', null, '13343407', null, null, 'en', 'Instagram', 'meta',
    null, 'VAT treatment is not confirmed for this channel. Confirm before issuing an invoice.'),
  ('judgeme', 'Lucky Egg Limited', '30 Brewer Street, London W1F 0SS, United Kingdom', 'GB380793762', '13343407', 20, 'GBP', 'en', 'Judge.me', 'judgeme',
    null, 'Reviews are not usually invoiced from this channel. Confirm the sale before issuing.')
on conflict (origin) do nothing;

-- A reply that tells the customer the invoice is already attached.
-- Either order, within 120 characters. A request ("can you provide an invoice") does not match.
create or replace function public.cx_invoice_claim(p_body text)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  b text := regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g');
begin
  if btrim(b) = '' then
    return false;
  end if;
  return b ~* '\minvoices?\M.{0,120}\m(attached|enclosed|attachment)\M'
      or b ~* '\m(attached|enclosed|attachment)\M.{0,120}\minvoices?\M'
      or b ~* '\mfactures?\M.{0,120}(ci-joint|en pièce jointe|en piece jointe|\mjointe\M)'
      or b ~* '(ci-joint|en pièce jointe|en piece jointe|\mjointe\M).{0,120}\mfactures?\M'
      or b ~* '\mrechnung\M.{0,120}(anbei|im anhang|\mangehängt\M|\mangehangt\M)'
      or b ~* '(anbei|im anhang|\mangehängt\M|\mangehangt\M).{0,120}\mrechnung\M'
      or b ~* '\mfacturas?\M.{0,120}\m(adjunta|adjunto)\M'
      or b ~* '\m(adjunta|adjunto)\M.{0,120}\mfacturas?\M'
      or b ~* '\mfatturas?\M.{0,120}(allegata|in allegato)'
      or b ~* '(allegata|in allegato).{0,120}\mfatturas?\M'
      or b ~* '\mfactu(u|e)r\M.{0,120}(bijgevoegd|in de bijlage)'
      or b ~* '(bijgevoegd|in de bijlage).{0,120}\mfactu(u|e)r\M';
end $$;

comment on function public.cx_invoice_claim(text) is
  'True when a reply says the invoice is attached (en/fr/de/es/it/nl). Used to hold the reply until a PDF exists.';

revoke all on function public.cx_invoice_claim(text) from public, anon;
grant execute on function public.cx_invoice_claim(text) to authenticated, service_role;

create or replace function public.cx_ticket_invoice_state(p_conversation uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  jwt_role text := coalesce((select auth.jwt()) ->> 'role', '');
  att public.cx_ticket_attachments;
begin
  if jwt_role = 'anon' or (jwt_role = 'authenticated' and not public.is_lucky_egg_staff()) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  select * into att
    from public.cx_ticket_attachments a
   where a.conversation_id = p_conversation
     and a.kind = 'invoice'
     and not a.superseded
   order by a.created_at desc
   limit 1;
  if not found then
    return jsonb_build_object(
      'has_invoice', false,
      'attachment_id', null,
      'filename', null,
      'invoice_number', null,
      'attached_to_reply', false,
      'platform_uploaded_at', null
    );
  end if;
  return jsonb_build_object(
    'has_invoice', true,
    'attachment_id', att.id,
    'filename', att.filename,
    'invoice_number', att.invoice_number,
    'attached_to_reply', att.attached_to_reply,
    'platform_uploaded_at', att.platform_uploaded_at
  );
end $$;

comment on function public.cx_ticket_invoice_state(uuid) is
  'Newest non-superseded invoice on a ticket. Staff and service_role only.';

revoke all on function public.cx_ticket_invoice_state(uuid) from public, anon;
grant execute on function public.cx_ticket_invoice_state(uuid) to authenticated, service_role;

-- Manual queue: same trigger that rejects [ ] placeholders.
create or replace function public.reply_queue_placeholder_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status in ('queued', 'sending', 'sent')
     and (tg_op = 'INSERT' or new.status is distinct from old.status or new.body is distinct from old.body)
     and public.cx_has_placeholder(new.body) then
    raise exception 'Fill in the [ ] items first: this reply still contains a placeholder (%)',
      substring(new.body from '\[[^\]]*\]')
      using errcode = 'check_violation';
  end if;
  if new.status in ('queued', 'sending', 'sent')
     and (tg_op = 'INSERT' or new.status is distinct from old.status or new.body is distinct from old.body)
     and public.cx_invoice_claim(new.body)
     and not exists (
       select 1 from public.cx_ticket_attachments a
        where a.conversation_id = new.conversation_id
          and a.kind = 'invoice'
          and not a.superseded
     ) then
    raise exception 'Attach the invoice first: generate it on this ticket (Invoice button), then send.'
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

-- invoice_request is not a greenlit auto-send type. Allow it to be saved, and do not
-- reclassify it as tracking / thank-you / wholesale.
create or replace function public.cx_save_draft(p_conversation_id uuid, p_body text, p_blocking_notes text[] default '{}'::text[], p_follow_up_actions jsonb default '[]'::jsonb, p_context text default null::text, p_language text default null::text, p_body_en text default null::text, p_author text default 'Eggsy'::text, p_reply_type text default null::text, p_reply_facts jsonb default null::jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  note text; body text; ctx text; lang text; draft_id uuid; act jsonb; desc_text text; team text;
  facts jsonb := case when jsonb_typeof(p_reply_facts) = 'object' then p_reply_facts else null end;
  allowed text[] := array['marketing','warehouse','product','cx','directors','ops','sales','finance'];
  ben_email text := 'ben.p@luckyegg.co';
  ben_name text := 'Ben Pullen';
  reply_type text := nullif(btrim(coalesce(p_reply_type, '')), '');
begin
  if jwt_role = 'anon' or (jwt_role = 'authenticated' and not public.is_lucky_egg_staff()) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  if p_conversation_id is null or not exists (select 1 from public.conversations c where c.id = p_conversation_id) then
    raise exception 'conversation not found';
  end if;
  if reply_type is not null and reply_type not in ('tracking_update','address_confirmation','wholesale_holding','thank_you','junk_decision','invoice_request') then
    raise exception 'reply_type must be a greenlit type, invoice_request, or null';
  end if;
  body := btrim(coalesce(p_body, ''));
  if body = '' then raise exception 'draft body is empty'; end if;
  lang := nullif(lower(btrim(coalesce(p_language, ''))), '');
  if lang is not null and lang !~ '^[a-z]{2}$' then raise exception 'language must be an ISO 639-1 code'; end if;
  ctx := nullif(btrim(coalesce(p_context, '')), '');
  if p_blocking_notes is not null then
    foreach note in array p_blocking_notes loop
      note := btrim(note);
      if note is null or note = '' then continue; end if;
      if note ~ '[\[\]]' then raise exception 'blocking notes cannot contain square brackets'; end if;
      if position('[' || note || ']' in body) = 0 then body := '[' || note || ']' || E'\n\n' || body; end if;
    end loop;
  end if;
  if jsonb_typeof(coalesce(p_follow_up_actions, '[]'::jsonb)) = 'array' then
    for act in select value from jsonb_array_elements(p_follow_up_actions) loop
      if coalesce(act->>'kind', '') in ('order_lookup', 'address_check') then
        facts := coalesce(facts, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
          'order_found', act->>'order_found', 'shipping_status', act->>'shipping_status',
          'exception', act->>'exception', 'shipped', act->>'shipped',
          'address_matches', act->>'address_matches', 'address_changed', act->>'address_changed',
          'source', coalesce(act->>'source', act->>'kind'), 'order_ref', act->>'order_ref'));
      end if;
    end loop;
  end if;
  update public.suggested_drafts set superseded = true, superseded_at = now()
   where conversation_id = p_conversation_id and not superseded;
  insert into public.suggested_drafts (conversation_id, body, body_en, language, author, context, reply_type, reply_facts)
  values (p_conversation_id, body, nullif(btrim(coalesce(p_body_en, '')), ''), lang,
          coalesce(nullif(btrim(p_author), ''), 'Eggsy'), ctx, reply_type, facts)
  returning id into draft_id;
  if jsonb_typeof(coalesce(p_follow_up_actions, '[]'::jsonb)) = 'array' then
    for act in select value from jsonb_array_elements(p_follow_up_actions) loop
      if coalesce(act->>'kind', '') in ('order_lookup', 'address_check') then continue; end if;
      desc_text := btrim(coalesce(act->>'description', act->>'note', ''));
      if desc_text = '' then continue; end if;
      team := lower(btrim(coalesce(act->>'owner_team', act->>'owner', act->>'team', 'cx')));
      if team is null or not (team = any (allowed)) then team := 'cx'; end if;
      if exists (select 1 from public.cx_actions a where a.conversation_id = p_conversation_id and a.type = 'follow_up' and a.status in ('pending','created') and a.details->>'description' = desc_text) then continue; end if;
      insert into public.cx_actions (conversation_id, type, status, details, created_by)
      values (p_conversation_id, 'follow_up', 'pending', jsonb_strip_nulls(jsonb_build_object(
        'description', desc_text, 'owner_team', team, 'source', 'auto:draft-follow-up', 'draft_id', draft_id,
        'to', nullif(act->>'to',''), 'to_name', nullif(act->>'to_name',''), 'kind', nullif(act->>'kind',''))),
        'Eggsy (draft follow-up)');
    end loop;
  end if;
  if reply_type = 'wholesale_holding' and to_regclass('public.cx_colleagues') is not null then
    select c.email, c.display_name into ben_email, ben_name from public.cx_colleagues c
     where c.active and (c.display_name = 'Ben Pullen' or c.email = 'ben.p@luckyegg.co')
     order by (c.display_name = 'Ben Pullen') desc limit 1;
    ben_email := coalesce(ben_email, 'ben.p@luckyegg.co');
    ben_name := coalesce(ben_name, 'Ben Pullen');
    if not exists (select 1 from public.cx_actions a where a.conversation_id = p_conversation_id and a.type = 'follow_up' and a.status in ('pending','created') and (a.details->>'to' = ben_email or coalesce(a.details->>'description','') ilike '%Ben Pullen%')) then
      insert into public.cx_actions (conversation_id, type, status, details, created_by)
      values (p_conversation_id, 'follow_up', 'pending', jsonb_build_object(
        'description', 'Forward this wholesale enquiry to Ben Pullen (sales)', 'owner_team', 'sales',
        'source', 'auto:draft-follow-up', 'draft_id', draft_id, 'to', ben_email, 'to_name', ben_name, 'kind', 'colleague'),
        'Eggsy (draft follow-up)');
    end if;
  end if;
  return draft_id;
end
$function$;

create or replace function public.cx_greenlit_prequeue_block(p_conversation uuid, p_body text, p_force boolean default false)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  stored_type text;
  stored_facts jsonb;
  drafted_at timestamptz;
  cutoff timestamptz;
  reply_type text;
  text_problem text;
  state jsonb;
  raw_cutoff text;
  all_complete boolean := public.cx_auto_queue_complete_on();
  asks_details boolean := public.cx_reply_requests_details(p_body);
begin
  select d.reply_type, d.reply_facts, d.drafted_at into stored_type, stored_facts, drafted_at
    from public.suggested_drafts d
   where d.conversation_id = p_conversation and not d.superseded
   order by d.drafted_at desc limit 1;
  if stored_type = 'invoice_request' then
    return null;
  end if;
  if not coalesce(p_force, false) then
    select value #>> '{}' into raw_cutoff from public.cx_settings where key = 'auto_send_greenlit_from';
    cutoff := nullif(raw_cutoff, '')::timestamptz;
    if stored_type is null and drafted_at is not null and cutoff is not null and drafted_at < cutoff then
      return null;
    end if;
  end if;
  reply_type := stored_type;
  if reply_type is null or reply_type not in ('tracking_update','address_confirmation','wholesale_holding','thank_you','junk_decision') then
    reply_type := public.cx_classify_greenlit_reply(p_conversation);
  end if;
  if reply_type is null then return null; end if;
  if not public.cx_greenlit_type_enabled(reply_type) then return 'greenlit_off:' || reply_type; end if;
  text_problem := public.cx_greenlit_text_problem(reply_type, p_body);
  state := public.cx_greenlit_order_state(p_conversation, stored_facts);
  if reply_type = 'tracking_update' then
    if text_problem is not null and not (all_complete and text_problem = 'tracking_remedy') then return text_problem; end if;
    if coalesce(state->>'found','false') <> 'true' and not (all_complete and asks_details) then return 'tracking_lookup_missing'; end if;
    if coalesce(state->>'exception','false') = 'true' then return 'tracking_exception_status'; end if;
    return null;
  elsif reply_type = 'address_confirmation' then
    if text_problem is not null and not public.cx_greenlit_address_change_recorded(p_conversation, stored_facts) then
      return 'address_change_unrecorded';
    end if;
    if coalesce(state->>'found','false') <> 'true' then return 'address_lookup_missing'; end if;
    if coalesce(state->>'unshipped','false') <> 'true' then return 'address_already_shipped'; end if;
    if coalesce(stored_facts->>'address_matches','') in ('false','f','no') then return 'address_mismatch'; end if;
    if coalesce(stored_facts->>'address_matches','') not in ('true','t','yes') then return 'address_lookup_missing'; end if;
    return null;
  elsif reply_type = 'wholesale_holding' then
    return text_problem;
  elsif reply_type = 'thank_you' then
    if public.cx_greenlit_creator_or_sample(p_conversation) and not all_complete then return 'thank_you_creator_or_sample'; end if;
    return text_problem;
  elsif reply_type = 'junk_decision' then
    return 'junk_no_draft';
  end if;
  return null;
end
$function$;

-- Auto-queue hold. Same decision as the manual-queue trigger, returned as invoice_not_ready
-- so cx_draft_note_split_report and cx_greenlit_dry_run (via cx_auto_send_preview) show it.
-- cx_apply_unsent_ready_hold is not called: that helper rewrites some drafts, and this hold must not add brackets.

create or replace function public.cx_queue_ready_draft(p_conversation uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $function$
declare
  c record;
  r record;
  last_in text;
  last_in_at timestamptz;
  already text;
  amazon_problem text;
  q_latest record;
  hold text;
  result text;
  depth int := coalesce(nullif(current_setting('eggsy.queue_ready_depth', true), ''), '0')::int;
begin
  if depth > 0 then
    return 'in_progress';
  end if;
  perform set_config('eggsy.queue_ready_depth', '1', true);

  begin
    if coalesce((select value from public.cx_settings where key = 'auto_send_ready'), 'false'::jsonb) <> 'true'::jsonb then
      result := 'disabled';
    else
      select conv.id, conv.origin, conv.shop, conv.status, conv.flag, conv.topic, conv.subject,
             conv.order_number, conv.kind, conv.customer_handle, conv.external_id, st.bucket,
             st.last_customer_at, st.last_reply_at
        into c
        from public.conversations conv
        join public.cx_conversation_state st on st.conversation_id = conv.id
       where conv.id = p_conversation;
      if not found then
        result := 'not_found';
      elsif c.bucket is distinct from 'inbox' then
        result := 'not_inbox';
      elsif c.status = 'ignored' then
        result := 'junk_ignored';
      elsif public.cx_meta_comment_should_ignore(c.origin, c.external_id, c.id) then
        result := 'meta_comment_no_reply';
      elsif c.flag is not null
         and c.flag !~* '^Not sending: a teammate or chatbot already replied' then
        result := 'flagged';
      elsif coalesce(c.order_number, '') like 'EGGSYTEST-%' then
        result := 'test_ticket';
      elsif coalesce(c.topic, '') ~* '(affiliate|spam|newsletter|sourcing)' then
        result := 'junk_topic';
      elsif exists (
        select 1 from public.reply_queue q
         where q.conversation_id = p_conversation
           and q.status in ('queued', 'sending')
      ) then
        result := 'already_queued';
      elsif public.cx_draft_hold_reason(p_conversation) is not null then
        result := 'held:' || public.cx_draft_hold_reason(p_conversation);
      else
        select x.conversation_id, x.notes, x.missing_actions, x.partial_history,
               x.attachment_missing, x.drafted_at, d0.body, d0.id as draft_id
          into r
          from public.cx_draft_readiness() x
          join public.suggested_drafts d0
            on d0.conversation_id = x.conversation_id and not d0.superseded
         where x.conversation_id = p_conversation
         order by d0.drafted_at desc
         limit 1;
        if not found or r.notes > 0 or cardinality(r.missing_actions) > 0
           or r.partial_history or r.attachment_missing or coalesce(btrim(r.body), '') = '' then
          result := 'not_ready';
        else
          select m.body, m.sent_at into last_in, last_in_at
            from public.messages m
           where m.conversation_id = p_conversation
             and m.direction = 'inbound'
           order by m.sent_at desc
           limit 1;

          if last_in_at is not null then
            select left(m.author || ': ' || m.body, 160) into already
              from public.messages m
             where m.conversation_id = p_conversation
               and m.sent_at >= last_in_at
               and (
                 (m.direction = 'outbound' and not public.cx_is_internal_outbound(m.author, m.body))
                 or (
                   m.direction = 'note'
                   and (
                     m.author ~* 'chatbot auto-reply'
                     or m.author ~* 'customer service[0-9]'
                     or (
                       m.author ~* 'lucky egg'
                       and m.author !~* 'automatic notice'
                       and m.body !~* '(eggsy log:|imported from|started the chat|chat ended|has been assigned|chat was assigned|timed out|order delivered|signed for|we''ve shipped)'
                     )
                   )
                 )
               )
             order by m.sent_at
             limit 1;
          end if;

          select q.status, q.cancelled_by, q.body, q.send_error
            into q_latest
            from public.reply_queue q
           where q.conversation_id = p_conversation
           order by q.queued_at desc nulls last
           limit 1;

          if already is not null then
            hold := 'already_replied';
            perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
            result := hold;
          elsif found
             and q_latest.status = 'cancelled'
             and (
               coalesce(q_latest.cancelled_by, '') ~* '(already replied|team already|teammate|chatbot already)'
               or q_latest.body is not distinct from r.body
             ) then
            hold := case
              when coalesce(q_latest.cancelled_by, '') ~* '(already replied|team already|teammate|chatbot already)'
                then 'cancelled_already_replied'
              else 'cancelled_same_draft'
            end;
            perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
            result := hold;
          elsif found and q_latest.status = 'failed' and q_latest.body is not distinct from r.body then
            result := 'previous_send_failed';
          elsif not public.cx_auto_queue_complete_on()
             and public.cx_is_us_eu_ticket(c.origin, c.shop)
             and (
               public.cx_is_refund_ticket(c.topic, c.subject, r.body, last_in)
               or exists (
                 select 1 from public.cx_actions a
                  where a.conversation_id = p_conversation and a.type = 'refund'
               )
             ) then
            hold := 'us_eu_refund_escalate';
            perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
            result := hold;
          else
            if c.origin::text like 'amazon%' then
              amazon_problem := public.cx_amazon_reply_problem(r.body);
            end if;
            if amazon_problem is not null then
              hold := 'amazon_not_plain:' || amazon_problem;
              perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
              result := hold;
            elsif c.origin = 'wix_mmc_form'
               and not exists (
                 select 1 from public.email_send_channels e
                  where e.origin = c.origin and e.enabled
               ) then
              hold := 'no_send_path';
              perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
              result := hold;
            elsif public.cx_invoice_claim(r.body)
              and not exists (
                select 1 from public.cx_ticket_attachments a
                 where a.conversation_id = p_conversation
                   and a.kind = 'invoice'
                   and not a.superseded
              ) then
              result := 'invoice_not_ready';
            else
              begin
                if public.cx_reply_window_block(p_conversation) is not null then
                  result := 'reply_window_expired';
                else
                  insert into public.reply_queue (conversation_id, body, queued_by, requires_action, auto_sent)
                  values (p_conversation, r.body, 'eggsy-auto', false, true);
                  result := 'queued';
                end if;
              exception when others then
                if sqlerrm like '%Attach the invoice first%' then
                  result := 'invoice_not_ready';
                else
                  hold := 'guard_blocked:' || sqlerrm;
                  perform public.cx_apply_unsent_ready_hold(p_conversation, hold);
                  result := hold;
                end if;
              end;
            end if;
          end if;
        end if;
      end if;
    end if;
  exception when others then
    perform set_config('eggsy.queue_ready_depth', '0', true);
    raise;
  end;

  perform set_config('eggsy.queue_ready_depth', '0', true);
  return result;
end
$function$;

create or replace function public.cx_auto_send_preview(p_conversation uuid, p_body text, p_notes integer default null::integer)
returns text
language plpgsql
stable
set search_path = ''
as $function$
declare
  c record;
  last_in text;
  last_in_at timestamptz;
  already text;
  q_latest record;
  has_q boolean;
  notes int;
  missing text[];
  partial boolean;
  attachment boolean;
  amazon_problem text;
  review_problem text;
begin
  if coalesce((select value from public.cx_settings where key = 'auto_send_ready'), 'false'::jsonb) <> 'true'::jsonb then
    return 'disabled';
  end if;
  select conv.id, conv.origin, conv.shop, conv.status, conv.flag, conv.topic, conv.subject,
         conv.order_number, conv.kind, conv.customer_handle, conv.external_id, st.bucket
    into c
    from public.conversations conv
    join public.cx_conversation_state st on st.conversation_id = conv.id
   where conv.id = p_conversation;
  if not found then return 'not_found';
  elsif c.bucket is distinct from 'inbox' then return 'not_inbox';
  elsif c.status::text = 'ignored' then return 'junk_ignored';
  elsif public.cx_meta_comment_should_ignore(c.origin, c.external_id, c.id) then return 'meta_comment_no_reply';
  elsif c.flag is not null and c.flag !~* '^Not sending: a teammate or chatbot already replied' then return 'flagged';
  elsif coalesce(c.order_number, '') like 'EGGSYTEST-%' then return 'test_ticket';
  elsif coalesce(c.topic, '') ~* '(affiliate|spam|newsletter|sourcing)' then return 'junk_topic';
  elsif exists (select 1 from public.reply_queue q where q.conversation_id = p_conversation and q.status in ('queued', 'sending')) then return 'already_queued';
  elsif public.cx_draft_hold_reason(p_conversation, p_body) is not null then return 'held:' || public.cx_draft_hold_reason(p_conversation, p_body);
  end if;
  notes := p_notes;
  if notes is null then
    notes := coalesce((select count(*)::int from regexp_matches(coalesce(p_body, ''), '\[[^\]]*\]', 'g')), 0);
  end if;
  missing := public.cx_draft_missing_actions(p_conversation, p_body);
  partial := exists (
    select 1 from public.messages s
    where s.conversation_id = p_conversation
      and s.direction::text in ('inbound', 'outbound')
      and s.body like '[Summary by Eggsy%'
      and not exists (
        select 1 from public.messages v
        where v.conversation_id = s.conversation_id and v.direction = s.direction
          and v.body not like '[Summary by Eggsy%'
          and abs(extract(epoch from v.sent_at - s.sent_at)) < 7200));
  attachment := exists (select 1 from public.messages x where x.conversation_id = p_conversation and x.attachment_missing);
  if notes > 0 or coalesce(cardinality(missing), 0) > 0 or partial or attachment or coalesce(btrim(p_body), '') = '' then
    return 'not_ready';
  end if;
  select m.body, m.sent_at into last_in, last_in_at
    from public.messages m where m.conversation_id = p_conversation and m.direction = 'inbound'
   order by m.sent_at desc limit 1;
  if last_in_at is not null then
    select left(m.author || ': ' || m.body, 160) into already
      from public.messages m
     where m.conversation_id = p_conversation and m.sent_at >= last_in_at
       and ((m.direction = 'outbound' and not public.cx_is_internal_outbound(m.author, m.body))
         or (m.direction = 'note' and (m.author ~* 'chatbot auto-reply' or m.author ~* 'customer service[0-9]'
           or (m.author ~* 'lucky egg' and m.author !~* 'automatic notice'
             and m.body !~* '(eggsy log:|imported from|started the chat|chat ended|has been assigned|chat was assigned|timed out|order delivered|signed for|we''ve shipped)'))))
     order by m.sent_at limit 1;
  end if;
  select q.status, q.cancelled_by, q.body, q.send_error into q_latest
    from public.reply_queue q where q.conversation_id = p_conversation
   order by q.queued_at desc nulls last limit 1;
  has_q := found;
  if already is not null then return 'already_replied';
  elsif has_q and q_latest.status::text = 'cancelled' and (coalesce(q_latest.cancelled_by, '') ~* '(already replied|team already|teammate|chatbot already)' or q_latest.body is not distinct from p_body) then
    return case when coalesce(q_latest.cancelled_by, '') ~* '(already replied|team already|teammate|chatbot already)' then 'cancelled_already_replied' else 'cancelled_same_draft' end;
  elsif has_q and q_latest.status::text = 'failed' and q_latest.body is not distinct from p_body then return 'previous_send_failed';
  elsif not public.cx_auto_queue_complete_on() and public.cx_is_us_eu_ticket(c.origin, c.shop) and (public.cx_is_refund_ticket(c.topic, c.subject, p_body, last_in) or exists (select 1 from public.cx_actions a where a.conversation_id = p_conversation and a.type = 'refund')) then
    return 'us_eu_refund_escalate';
  end if;
  if c.origin::text like 'amazon%' then amazon_problem := public.cx_amazon_reply_problem(p_body); end if;
  if amazon_problem is not null then return 'amazon_not_plain:' || amazon_problem;
  elsif c.origin::text = 'wix_mmc_form' and not exists (select 1 from public.email_send_channels e where e.origin = c.origin and e.enabled) then return 'no_send_path';
  end if;
  if coalesce(c.kind, 'message') = 'review' or c.origin::text = 'judgeme' then
    review_problem := public.cx_review_reply_problem(p_body);
    if review_problem is not null then return 'guard_blocked:' || review_problem; end if;
    if c.origin::text like 'amazon%' then
      if p_body ~* 'https?://|www\.' then return 'guard_blocked:Amazon review replies must be plain text with no links.';
      elsif p_body ~* '(discount|promo|voucher|coupon)\s*code|\mnewsletter\M|\mfollow\s+us\M|\m\d{1,2}\s?%\s*off\M' then return 'guard_blocked:Amazon review replies cannot include marketing';
      end if;
    end if;
  end if;
  if public.cx_has_placeholder(p_body) then return 'not_ready'; end if;
  if public.cx_greenlit_prequeue_block(p_conversation, p_body, false) is not null then
    return public.cx_greenlit_prequeue_block(p_conversation, p_body, false);
  end if;
  if public.cx_invoice_claim(p_body)
     and not exists (
       select 1 from public.cx_ticket_attachments a
        where a.conversation_id = p_conversation
          and a.kind = 'invoice'
          and not a.superseded
     ) then
    return 'invoice_not_ready';
  end if;
  if public.cx_reply_window_block(p_conversation) is not null then return 'reply_window_expired'; end if;
  return 'queued';
end
$function$;

comment on function public.cx_auto_send_preview(uuid, text, integer) is
  'Read-only twin of cx_queue_ready_draft. invoice_not_ready means the reply says an invoice is attached and the ticket has no invoice PDF yet.';

do $$
begin
  if public.cx_invoice_claim('Vous trouverez ci-joint la facture…') is not true then
    raise exception 'cx_invoice_claim should match a French attachment phrase';
  end if;
  if public.cx_invoice_claim('Merci') is not false then
    raise exception 'cx_invoice_claim should not match a thank-you';
  end if;
  if public.cx_invoice_claim('Can you provide an invoice') is not false then
    raise exception 'cx_invoice_claim should not match a request';
  end if;
  if public.cx_invoice_claim('The invoice is attached.') is not true then
    raise exception 'cx_invoice_claim should match an English attachment phrase';
  end if;
end $$;
