-- When a replacement action has no tracking number, a draft must not state a blank,
-- placeholder, or made-up number. It says tracking will follow, in the reply's language,
-- and a note whose only job is to fill that number in does not block the draft.
-- A number that is already stored on an action or a linked order is left as written.
-- A refund or approval note is left in place, so those drafts still wait.
--
-- NOT APPLIED to production. Apply this file (supabase db push or the SQL editor)
-- before the scrub is live. This change does not send anything.

create or replace function public.cx_tracking_will_follow(p_language text)
returns text
language sql
immutable
set search_path to ''
as $$
  select case lower(left(coalesce(p_language, 'en'), 2))
    when 'de' then 'Die Sendungsnummer schicken wir Ihnen, sobald das Paket unterwegs ist.'
    when 'fr' then 'Nous vous enverrons le numéro de suivi dès que le colis sera en route.'
    when 'es' then 'Le enviaremos el número de seguimiento en cuanto el paquete esté en camino.'
    when 'it' then 'Le invieremo il numero di tracciamento non appena il pacco sarà in viaggio.'
    when 'nl' then 'We sturen u het trackingnummer zodra het pakket onderweg is.'
    else 'We''ll send the tracking number as soon as it''s on its way.'
  end;
$$;

create or replace function public.cx_sentence_claims_unknown_tracking(p_sentence text, p_known text[])
returns boolean
language plpgsql
immutable
set search_path to ''
as $$
declare
  s text := coalesce(p_sentence, '');
  rec record;
  token text;
  code text;
  unknown boolean := false;
  known text[] := coalesce(p_known, '{}'::text[]);
begin
  if s ~* '(as soon as|sobald|dès que|des que|en cuanto|non appena|zodra|will follow)' then
    return false;
  end if;
  if s ~* '\[[^\]]*(tracking number|sendungsnummer|num[eé]ro de suivi|n[uú]mero de seguimiento|numero di tracciamento|trackingnummer|carrier and tracking)[^\]]*\]' then
    return true;
  end if;
  for rec in
    select regexp_matches(
      s,
      '(tracking number|sendungsnummer|num[eé]ro de suivi|n[uú]mero de seguimiento|numero di tracciamento|trackingnummer)\s*(is\s*|:\s*)?(NUMBER|TBA|TBC|N/?A|X{4,}|0{4,}|[A-Za-z0-9][A-Za-z0-9-]{7,})?',
      'gi'
    ) as match
  loop
    token := coalesce(rec.match[3], '');
    if token = '' then
      if coalesce(rec.match[2], '') <> '' then
        unknown := true;
      end if;
      continue;
    end if;
    if token ~* '^(NUMBER|TBA|TBC|NA|N/A|X{4,}|0{4,})$' then
      unknown := true;
      continue;
    end if;
    -- A tracking code has a digit. Ordinary words do not.
    if token !~ '\d' then
      continue;
    end if;
    code := upper(regexp_replace(token, '\s', '', 'g'));
    if not exists (
      select 1 from unnest(known) k
      where upper(regexp_replace(k, '\s', '', 'g')) = code
    ) then
      unknown := true;
    end if;
  end loop;
  return unknown;
end;
$$;

create or replace function public.cx_scrub_invented_tracking(p_text text, p_language text, p_known text[])
returns text
language plpgsql
immutable
set search_path to ''
as $$
declare
  src text := coalesce(p_text, '');
  follow text := public.cx_tracking_will_follow(p_language);
  note text;
  kept text := '';
  lines text[];
  line text;
  bits text[];
  bit text;
  built_line text;
  built text := '';
  i int;
  j int;
begin
  if btrim(src) = '' then
    return follow;
  end if;
  loop
    note := (regexp_match(src, '^\s*\[([^\[\]]*)\]'))[1];
    exit when note is null;
    src := regexp_replace(src, '^\s*\[[^\[\]]*\]\s*', '');
    if not (
      note ~* '(tracking number|sendungsnummer|num[eé]ro de suivi|n[uú]mero de seguimiento|numero di tracciamento|trackingnummer|carrier and tracking)'
      and note !~* '(refund|approve|\mhatty\M|must decide|do not promise|don''t promise)'
    ) then
      if kept <> '' then
        kept := kept || E'\n\n';
      end if;
      kept := kept || '[' || note || ']';
    end if;
  end loop;
  src := regexp_replace(src, '^\s+', '');
  if btrim(src) = '' then
    if kept <> '' then
      return kept || E'\n\n' || follow;
    end if;
    return follow;
  end if;
  lines := regexp_split_to_array(src, E'\n');
  for i in 1 .. coalesce(array_length(lines, 1), 0) loop
    line := lines[i];
    bits := regexp_split_to_array(line, E'\\. ');
    built_line := '';
    for j in 1 .. coalesce(array_length(bits, 1), 0) loop
      bit := bits[j];
      if public.cx_sentence_claims_unknown_tracking(bit, p_known) then
        bit := follow;
      end if;
      if j > 1 then
        built_line := built_line || '. ';
      end if;
      built_line := built_line || bit;
    end loop;
    if i > 1 then
      built := built || E'\n';
    end if;
    built := built || built_line;
  end loop;
  built := regexp_replace(built, '[ \t]{2,}', ' ', 'g');
  built := regexp_replace(built, E'\n{3,}', E'\n\n', 'g');
  built := btrim(built);
  if built = '' then
    built := follow;
  end if;
  if kept <> '' then
    return kept || E'\n\n' || built;
  end if;
  return built;
end;
$$;

comment on function public.cx_scrub_invented_tracking(text, text, text[]) is
  'Replaces a blank, placeholder, or unknown tracking number with a "tracking will follow" sentence. Numbers in p_known are kept. Leading notes that only ask for a tracking number are removed.';

create or replace function public.cx_suggested_drafts_scrub_tracking()
returns trigger
language plpgsql
set search_path to ''
as $$
declare
  known text[];
  pre_en text;
  pre_from text;
begin
  if new.conversation_id is null then
    return new;
  end if;
  if not exists (
    select 1 from public.cx_actions a
    where a.conversation_id = new.conversation_id
      and a.type = 'replacement'
      and a.status not in ('cancelled', 'failed')
      and nullif(btrim(coalesce(a.tracking_number, '')), '') is null
  ) then
    return new;
  end if;
  select coalesce(array_agg(distinct n), '{}'::text[]) into known
    from (
      select nullif(btrim(a.tracking_number), '') as n
        from public.cx_actions a
       where a.conversation_id = new.conversation_id
      union
      select nullif(btrim(o.tracking_number), '')
        from public.cx_order_links l
        join public.cx_orders o on o.id = l.order_id
       where l.conversation_id = new.conversation_id
    ) s
   where n is not null;
  pre_en := new.body_en;
  pre_from := new.translated_from;
  if new.body is not null then
    new.body := public.cx_scrub_invented_tracking(new.body, coalesce(new.language, 'en'), known);
  end if;
  if new.body_en is not null then
    new.body_en := public.cx_scrub_invented_tracking(new.body_en, 'en', known);
  end if;
  if pre_from is not null
     and btrim(pre_from) is not distinct from btrim(coalesce(pre_en, ''))
     and new.body_en is distinct from pre_en
     and nullif(btrim(coalesce(new.body_en, '')), '') is not null then
    new.translated_from := btrim(new.body_en);
  end if;
  return new;
end;
$$;

drop trigger if exists suggested_drafts_aa_scrub_tracking on public.suggested_drafts;
create trigger suggested_drafts_aa_scrub_tracking
  before insert or update of body, body_en, language
  on public.suggested_drafts
  for each row
  execute function public.cx_suggested_drafts_scrub_tracking();

revoke all on function public.cx_tracking_will_follow(text) from public, anon;
revoke all on function public.cx_sentence_claims_unknown_tracking(text, text[]) from public, anon;
revoke all on function public.cx_scrub_invented_tracking(text, text, text[]) from public, anon;
revoke all on function public.cx_suggested_drafts_scrub_tracking() from public, anon, authenticated;
grant execute on function public.cx_tracking_will_follow(text) to authenticated, service_role;
grant execute on function public.cx_sentence_claims_unknown_tracking(text, text[]) to authenticated, service_role;
grant execute on function public.cx_scrub_invented_tracking(text, text, text[]) to authenticated, service_role;

do $$
declare
  placeholder text := public.cx_scrub_invented_tracking(
    'Hi there.' || E'\n\n' || 'Your replacement was sent on [dispatch date] with [carrier], tracking number [tracking number].',
    'en',
    '{}'::text[]
  );
  kept text := public.cx_scrub_invented_tracking(
    'It went with GLS (tracking number ZK656479915GB) yesterday.',
    'en',
    array['ZK656479915GB']
  );
  invented text := public.cx_scrub_invented_tracking(
    'It went with GLS (tracking number ZK656479915GB) yesterday.',
    'en',
    '{}'::text[]
  );
  noted text := public.cx_scrub_invented_tracking(
    '[Write the posting date, carrier and tracking number here. Then delete this note]' || E'\n\n' ||
    'We will email you the tracking number as soon as it has been dispatched.',
    'en',
    '{}'::text[]
  );
begin
  if placeholder ~ '\[tracking number\]' or placeholder !~ 'as soon as' then
    raise exception 'placeholder tracking must say it will follow';
  end if;
  if kept !~ 'ZK656479915GB' then
    raise exception 'a stored tracking number must stay';
  end if;
  if invented ~ 'ZK656479915GB' or invented !~ 'as soon as' then
    raise exception 'an unknown tracking number must not be sent';
  end if;
  if noted ~ '\[' or noted !~ 'as soon as it has been dispatched' then
    raise exception 'a tracking fill-in note must not block a follow sentence';
  end if;
  if public.cx_scrub_invented_tracking('Die Sendungsnummer ist [Sendungsnummer].', 'de', '{}'::text[])
     is distinct from 'Die Sendungsnummer schicken wir Ihnen, sobald das Paket unterwegs ist.' then
    raise exception 'German drafts say tracking will follow in German';
  end if;
end $$;
