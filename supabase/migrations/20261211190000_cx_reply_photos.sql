-- Photos on replies: staff add photos in the reply box; they are stored on the ticket
-- (bucket cx-attachments, same as invoices) with kind 'photo'.
-- send-email-reply attaches pending photos to the next email reply on the ticket
-- (hey@ email, website form, Amazon by email). Other channels: staff attach them by hand
-- and press "Done" in the reply box, which sets attached_to_reply.
alter table public.cx_ticket_attachments drop constraint if exists cx_ticket_attachments_kind_check;
alter table public.cx_ticket_attachments
  add constraint cx_ticket_attachments_kind_check
  check (kind in ('invoice', 'credit_note', 'other', 'photo'));

comment on column public.cx_ticket_attachments.kind is
  'invoice, credit_note, other (stored by Eggsy, never sent automatically), photo (added in the reply box; sent with the next email reply).';

create index if not exists cx_ticket_attachments_pending_photo_idx
  on public.cx_ticket_attachments (conversation_id)
  where kind = 'photo' and not superseded and not attached_to_reply;
