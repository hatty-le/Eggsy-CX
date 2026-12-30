-- Last translator failure on a message, so a DeepL quota or auth error is visible
-- and a later backlog batch can skip it. Null when the row is English or translated.
-- Not applied from the branch that adds it. Apply this file before relying on the column.
-- messages uses column grants, so the new column needs the same privileges as its neighbours
-- or the translate-message function (service_role) cannot write it.

alter table public.messages
  add column if not exists translate_error text;

comment on column public.messages.translate_error is
  'Last translator failure code (deepl_quota_exceeded, deepl_forbidden, deepl_timeout, translate_failed). Null when the message is English or an English translation was stored. The body is left untranslated.';

grant select (translate_error), insert (translate_error), update (translate_error), references (translate_error)
  on table public.messages to authenticated, service_role;
