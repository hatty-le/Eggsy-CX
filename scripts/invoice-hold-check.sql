-- Read-only check for the invoice hold. Run after
-- supabase/migrations/20261201120000_cx_ticket_attachments.sql is applied.
-- Does not write a ticket, send a reply, or allocate an invoice number.

select public.cx_invoice_claim('Vous trouverez ci-joint la facture…') as fr_attached,
       public.cx_invoice_claim('Merci') as thanks;

-- fr_attached must be true. thanks must be false.

do $$
begin
  if public.cx_invoice_claim('Vous trouverez ci-joint la facture…') is distinct from true then
    raise exception 'expected the French attachment phrase to match';
  end if;
  if public.cx_invoice_claim('Merci') is distinct from false then
    raise exception 'expected Merci to be false';
  end if;
  if public.cx_invoice_claim('The invoice is attached.') is distinct from true then
    raise exception 'expected the English attachment phrase to match';
  end if;
  if public.cx_invoice_claim('Can you provide an invoice') is distinct from false then
    raise exception 'a request for an invoice is not a claim that one is attached';
  end if;
end $$;
