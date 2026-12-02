-- Link a stored ticket file to the message it belongs to (inbound marketplace
-- photos as well as invoices). Null means the file sits on the ticket as a whole.
-- Staff insert may set message_id; a later staff update cannot change it, same as
-- the other file-identity columns. service_role can still update for a backfill.
-- RLS policies stay table-level staff checks; the limited UPDATE grant is unchanged.

alter table public.cx_ticket_attachments
  add column if not exists message_id uuid references public.messages(id) on delete set null;

comment on column public.cx_ticket_attachments.message_id is
  'Message this file belongs to. Null means it sits on the ticket as a whole (for example an invoice).';

create index if not exists cx_ticket_attachments_message_id_idx
  on public.cx_ticket_attachments (message_id)
  where message_id is not null;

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
     or new.message_id is distinct from old.message_id
  then
    raise exception 'Only the attachment flags can be changed' using errcode = 'check_violation';
  end if;
  return new;
end $$;
