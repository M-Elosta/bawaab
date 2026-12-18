-- WhatsApp Business chat labels on each applicant's chat (Waiting, Accepted,
-- Rejected, Blacklisted). chat_label: the label the bot last put on the chat (NULL:
-- none). chat_label_state: the state it was set for; when the state moves on, the
-- label is updated. chat_label_failures: tries that failed for this chat.
-- Additive only: three new columns.
ALTER TABLE applications ADD COLUMN chat_label TEXT;
ALTER TABLE applications ADD COLUMN chat_label_state TEXT;
ALTER TABLE applications ADD COLUMN chat_label_failures INTEGER NOT NULL DEFAULT 0;

-- Applications already closed before labels existed keep their chats as they are:
-- only open ones (and every new one) get a label, so there is no burst of changes.
UPDATE applications SET chat_label_state = state WHERE state IN ('APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED');
