-- Sending rules: each outbox message is cold (the bot reaches out first: intros,
-- reminders, expired) or warm (a reply to someone who wrote to the bot). Warm
-- messages go first and wait a short delay; cold ones keep a long gap between them.
-- Additive only: a new column, filled in for the messages already there.
ALTER TABLE outbox ADD COLUMN cold INTEGER NOT NULL DEFAULT 0;

UPDATE outbox SET cold = 1
WHERE kind IN ('intro', 'reminder', 'reask', 'expired')
   OR (kind IN ('approved', 'rejected') AND application_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.application_id = outbox.application_id AND m.direction = 'in'));
