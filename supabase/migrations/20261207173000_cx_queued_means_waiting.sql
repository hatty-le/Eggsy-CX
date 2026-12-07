-- Queued replies count as answered on every channel (Hatty, 7 Dec 2026).
-- Before this, a reply queued for a channel whose posting is paused (posting_paused_origins,
-- e.g. TikTok EU) kept the ticket in the Inbox. Now any queued reply moves it to Waiting.
-- The Send queue page still shows those replies until they are posted.
create or replace view public.cx_conversation_state with (security_invoker = true) as
 WITH m AS (
         SELECT messages.conversation_id,
            max(messages.sent_at) FILTER (WHERE messages.direction = 'inbound'::cx_direction) AS last_customer_at,
            max(messages.sent_at) FILTER (WHERE messages.direction = 'outbound'::cx_direction AND NOT cx_is_internal_outbound(messages.author, messages.body)) AS last_our_message_at
           FROM messages
          GROUP BY messages.conversation_id
        ), q AS (
         SELECT reply_queue.conversation_id,
            max(COALESCE(reply_queue.sent_at, reply_queue.sending_at, reply_queue.queued_at)) AS last_queued_at
           FROM reply_queue
          WHERE reply_queue.status = 'sent'::cx_send_status OR reply_queue.status = 'sending'::cx_send_status OR reply_queue.status = 'queued'::cx_send_status AND ((reply_queue.origin::text = ANY (ARRAY['email_hey'::text, 'shopify_form'::text, 'wix_mmc_form'::text])) OR reply_queue.queued_at > (now() - '3 days'::interval))
          GROUP BY reply_queue.conversation_id
        ), s AS (
         SELECT c.id AS conversation_id,
            c.status,
            c.status_changed_at,
            c.closed_at,
            c.mail_kind,
            c.handled_at,
            m.last_customer_at,
            GREATEST(m.last_our_message_at, q.last_queued_at) AS last_reply_at
           FROM conversations c
             LEFT JOIN m ON m.conversation_id = c.id
             LEFT JOIN q ON q.conversation_id = c.id
          WHERE c.merged_into IS NULL
        ), s2 AS (
         SELECT s.conversation_id,
            s.status,
            s.status_changed_at,
            s.closed_at,
            s.mail_kind,
            s.handled_at,
            s.last_customer_at,
            s.last_reply_at,
            s.status = 'resolved'::cx_status AND NOT cx_has_new_customer_since(s.conversation_id, COALESCE(s.closed_at, s.status_changed_at)) AS closed
           FROM s
        )
 SELECT s2.conversation_id,
    s2.status,
    s2.last_customer_at,
    s2.last_reply_at,
        CASE
            WHEN s2.status = 'ignored'::cx_status THEN 'junk'::text
            WHEN s2.mail_kind = 'non_cs'::text AND s2.handled_at IS NOT NULL THEN 'resolved'::text
            WHEN s2.mail_kind = 'non_cs'::text THEN 'non_cs'::text
            WHEN s2.closed THEN 'resolved'::text
            WHEN s2.last_reply_at IS NOT NULL AND (s2.last_customer_at IS NULL OR s2.last_reply_at >= s2.last_customer_at) THEN 'waiting'::text
            ELSE 'inbox'::text
        END AS bucket,
        CASE
            WHEN s2.status <> 'ignored'::cx_status AND s2.mail_kind <> 'non_cs'::text AND NOT s2.closed AND s2.last_customer_at IS NOT NULL AND (s2.last_reply_at IS NULL OR s2.last_customer_at > s2.last_reply_at) THEN ( SELECT min(mm.sent_at) AS min
               FROM messages mm
              WHERE mm.conversation_id = s2.conversation_id AND mm.direction = 'inbound'::cx_direction AND (s2.last_reply_at IS NULL OR mm.sent_at > s2.last_reply_at))
            ELSE NULL::timestamp with time zone
        END AS needs_reply_since
   FROM s2
UNION ALL
 SELECT mc.id AS conversation_id,
    mc.status,
    NULL::timestamp with time zone AS last_customer_at,
    NULL::timestamp with time zone AS last_reply_at,
    'merged'::text AS bucket,
    NULL::timestamp with time zone AS needs_reply_since
   FROM conversations mc
  WHERE mc.merged_into IS NOT NULL;
