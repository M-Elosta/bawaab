-- Label past applicants' chats too. Migration 015 marked applications that were
-- already closed as done, so they were never labeled. Mark them as not done, so the
-- bot labels each past applicant's chat by where they ended (Accepted, Rejected or
-- Blacklisted). The bot does them one at a time, with a random wait between chats,
-- and open applications always go first. Only rows without a label are touched.
UPDATE applications SET chat_label_state = NULL
WHERE chat_label IS NULL AND chat_label_failures = 0 AND state IN ('APPROVED', 'REJECTED', 'EXPIRED');
