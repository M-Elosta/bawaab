-- Queued messages can be cancelled (intros and reminders from before the
-- "human first contact" flow are cancelled at every start). They stay in the
-- table, marked, so the history can say so. Additive only: one new column.
ALTER TABLE outbox ADD COLUMN cancelled_at TEXT;
