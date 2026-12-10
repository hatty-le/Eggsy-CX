-- Knowledge article for invoice requests. Not a migration: run this in the SQL editor
-- after review. It publishes one article for every channel (applies_to null).
-- Do not put a customer address in the article.

insert into public.kb_articles (
  slug, title, category, body, applies_to, language,
  source_name, source_updated_at, status, notes, updated_by, published_at
) values (
  'invoice-requests',
  'Invoice requests',
  'Orders & cancellations',
  $kb$## When a customer asks for an invoice

The reply says the invoice is attached. On Amazon, also say it will be in Your Orders, then Invoice, once it has been uploaded on the order page.

Save the draft with `public.cx_save_draft`. Pass `p_reply_type` as `invoice_request` and this follow-up:

{"description":"Generate the invoice PDF and upload it on the platform","owner_team":"cx"}

Do not use square brackets. Brackets are only for a real gap.

The reply is not held for a missing invoice. Sending or queueing a reply that says the invoice is attached, when the ticket has no PDF yet, adds a pending follow-up action for CX to generate and upload it. An open invoice follow-up already on the ticket is kept, not duplicated. Creating the PDF marks that follow-up done.

Eggsy creates the PDF with the `cx-invoice` function. For Amazon, Eggsy uploads that PDF on the order page in the browser (Manage Orders, the order, Upload invoice). Sending the file only in Buyer-Seller Messages does not count for Amazon Business.

Email replies, including Amazon markets that use the hey@ relay, attach the PDF when the reply is sent.

For TikTok, if the buyer has not given a billing name and address, ask for those details and do not say the invoice is attached. TikTok chat may only take an image, so attach an image of the invoice, or email the PDF if the buyer gives an email address.

When the PDF exists, the invoice follow-up is marked done and the draft can queue under the normal rules.

Do not invoice a Fuzzy Stars order as Lucky Egg. Fuzzy Stars Limited is a separate seller in the same Seller Central login.
$kb$,
  null,
  'en',
  'Eggsy CX',
  date '2026-11-30',
  'published',
  'Confirm the invoice number prefix LE-CX- with finance (Link My Books / Xero) before the first live invoice. US seller entity is unconfirmed.',
  'Eggsy',
  now()
)
on conflict (slug) do update set
  title = excluded.title,
  category = excluded.category,
  body = excluded.body,
  applies_to = excluded.applies_to,
  status = excluded.status,
  notes = excluded.notes,
  source_name = excluded.source_name,
  source_updated_at = excluded.source_updated_at,
  updated_by = excluded.updated_by,
  published_at = coalesce(public.kb_articles.published_at, excluded.published_at);
