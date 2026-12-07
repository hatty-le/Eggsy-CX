-- Priority flags on customer tickets (Hatty, 7 Dec 2026).
--   red    = customer angry or upset, or the game is late, missing, broken or wrong
--   orange = order-related (order number, refund, return, delivery, address, cancel...)
--   yellow = general enquiry
-- Set automatically from the subject and the customer's last three messages, every time the
-- customer writes. Staff can override it; an override sticks until they set it back to Auto.

alter table public.conversations
  add column if not exists priority text,
  add column if not exists priority_set_by text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'conversations_priority_check') then
    alter table public.conversations
      add constraint conversations_priority_check check (priority is null or priority in ('red', 'orange', 'yellow'));
  end if;
end $$;

comment on column public.conversations.priority is
  'red = angry/upset or late/missing/broken/wrong; orange = order-related; yellow = general enquiry. Auto-set from customer messages unless priority_set_by is filled.';
comment on column public.conversations.priority_set_by is
  'Staff email when someone set the flag by hand (sticks). Null = automatic.';

create or replace function public.cx_priority_for(p_text text, p_has_order boolean)
 returns text
 language sql
 immutable
 set search_path to ''
as $function$
select case
 when p_text ~* '\m(angry|furious|livid|disgust\w*|unacceptable|ridiculous|appalling|outrageous|terrible|horrible|awful|worst|scam\w*|rip ?off|disappointed|disappointing|upset|fed up|sick of|frustrat\w*|complain\w*|trading standards|chargeback|small claims|1 star|one star|never (again|buy\w*)|(would not|wouldn''?t) buy|still waiting|no (response|reply)|being ignored)\M'
   or p_text ~ '(1★|★☆)'
   or p_text ~* '\m(not (yet )?(arrived|received|delivered|turned up)|(has|have)( not|n''?t) (arrived|come|been delivered|received|got)|never (arrived|received|came|turned up|got)|where(''?s| is) my|missing|lost|late|delayed|overdue|did( not|n''?t) (arrive|receive|come|get)|only (received|got))\M'
   or p_text ~* '\m(broken|broke|damaged|faulty|defective|smashed|crushed|dented|cracked|torn|ripped|leak\w*|(does not|doesn''?t|won''?t|isn''?t|not|stopped) (work\w*|snort\w*|play\w*|light\w* up|turn\w* on|charg\w*)|wrong (item|game|product|one|version))\M'
   or p_text ~* '(no (me )?ha llegado|no he recibido|no funciona|\mrot[oa]\M|dañad|defectuos|nicht (angekommen|erhalten|geliefert|zugestellt)|nichts (bekommen|erhalten)|nie (bekommen|erhalten|angekommen)|funktioniert nicht|\mfehl(en|t)\M|frechheit|kaputt|beschädigt|\mdefekt|pas (reçu|recu|arriv)|jamais reçu|ne fonctionne pas|marche pas|cassé|endommag|non (è )?arrivat|non (l'')?ho ricevuto|che fine ha fatto|non funzion|\mrott[oa]\M|danneggiat|\mmanca\w*)'
 then 'red'
 when p_has_order
   or p_text ~* '\m(order\w*|refund\w*|return\w*|exchange|replace\w*|cancel\w*|track\w*|deliver\w*|dispatch\w*|ship\w*|postage|parcel|package|address|invoice|receipt|charged|payment|paid|mistake|error|incorrect\w*|pedido|bestellung|commande|ordine|reembolso|rückerstattung|remboursement|rimborso)\M'
 then 'orange'
 else 'yellow' end
$function$;

create or replace function public.cx_recompute_priority(p_conversation uuid)
 returns text
 language plpgsql
 set search_path to ''
as $function$
declare
  t text;
  has_order boolean;
  p text;
begin
  select coalesce(c.subject, '') || E'\n' || coalesce((
           select string_agg(left(m.body, 1500), E'\n')
             from (select body from public.messages m
                    where m.conversation_id = c.id and m.direction = 'inbound'
                    order by m.sent_at desc limit 3) m), ''),
         c.order_number is not null
    into t, has_order
    from public.conversations c
   where c.id = p_conversation and c.priority_set_by is null;
  if not found then
    return null;
  end if;
  p := public.cx_priority_for(t, has_order);
  update public.conversations
     set priority = p, updated_at = now()
   where id = p_conversation and priority is distinct from p and priority_set_by is null;
  return p;
end $function$;

-- Every new customer message re-checks the flag.
create or replace function public.cx_priority_on_message()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  if new.direction = 'inbound' then
    perform public.cx_recompute_priority(new.conversation_id);
  end if;
  return new;
end $function$;

drop trigger if exists aac_priority_on_message on public.messages;
create trigger aac_priority_on_message after insert on public.messages
  for each row execute function public.cx_priority_on_message();

-- An order number arriving later lifts a yellow ticket to orange.
create or replace function public.cx_priority_on_order()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  if new.order_number is not null and old.order_number is null
     and new.priority_set_by is null and coalesce(new.priority, 'yellow') = 'yellow' then
    new.priority := 'orange';
  end if;
  return new;
end $function$;

drop trigger if exists aac_priority_on_order on public.conversations;
create trigger aac_priority_on_order before update of order_number on public.conversations
  for each row execute function public.cx_priority_on_order();

-- Staff override: red / orange / yellow, or auto to go back to automatic.
create or replace function public.cx_set_priority(p_conversation uuid, p_priority text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  who text := lower(coalesce((select auth.jwt()) ->> 'email', 'system'));
  p text;
begin
  if jwt_role = 'anon' or (jwt_role = 'authenticated' and not public.is_lucky_egg_staff()) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  if p_priority not in ('red', 'orange', 'yellow', 'auto') then
    raise exception 'priority must be red, orange, yellow or auto';
  end if;
  if p_priority = 'auto' then
    update public.conversations set priority_set_by = null where id = p_conversation;
    p := public.cx_recompute_priority(p_conversation);
  else
    update public.conversations
       set priority = p_priority, priority_set_by = who, updated_at = now()
     where id = p_conversation;
    p := p_priority;
  end if;
  return jsonb_build_object('ok', true, 'priority', p, 'manual', p_priority <> 'auto');
end $function$;

revoke all on function public.cx_set_priority(uuid, text) from public, anon;
grant execute on function public.cx_set_priority(uuid, text) to authenticated, service_role;
revoke all on function public.cx_recompute_priority(uuid) from public, anon, authenticated;

-- Flag-only updates must not wake the summary filler or the Meta comment guard
-- (they already skip marketplace-only updates; flags join that list).
create or replace function public.cx_conversations_fill_blank_summary()
 returns trigger
 language plpgsql
 security definer
 set search_path to public
as $function$
begin
  -- marketplace-only or flag-only update: leave the row alone
  if tg_op = 'UPDATE'
     and (to_jsonb(new) - array['marketplace','marketplace_source','priority','priority_set_by','updated_at'])
       = (to_jsonb(old) - array['marketplace','marketplace_source','priority','priority_set_by','updated_at']) then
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
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
BEGIN
  -- marketplace-only or flag-only update: leave the row alone
  IF TG_OP = 'UPDATE'
     AND (to_jsonb(NEW) - ARRAY['marketplace','marketplace_source','priority','priority_set_by','updated_at'])
       = (to_jsonb(OLD) - ARRAY['marketplace','marketplace_source','priority','priority_set_by','updated_at']) THEN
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

-- Backfill every existing ticket.
update public.conversations c
   set priority = public.cx_priority_for(
         coalesce(c.subject, '') || E'\n' || coalesce((
           select string_agg(left(m.body, 1500), E'\n')
             from (select body from public.messages m
                    where m.conversation_id = c.id and m.direction = 'inbound'
                    order by m.sent_at desc limit 3) m), ''),
         c.order_number is not null)
 where c.priority_set_by is null;
