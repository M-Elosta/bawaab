-- outbox.sending_at: set right before a message is handed to WhatsApp, cleared when
-- the result is recorded. A row still marked after a crash or restart may already
-- have arrived, so it is never sent again on its own (it shows as failed instead).
-- Additive only: one new column.
ALTER TABLE outbox ADD COLUMN sending_at TEXT;
